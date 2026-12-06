import type { GameEngineAdapter } from './adapter';
import { judgePlayable, readActionResult } from './onlineRules';
import { joinOnlineRoom, OnlineRoomSocket, sendOnlineAction, type PlayableEntry, type StreamPacket, type UpgradeAvailability } from './onlineClient';
import { forgetOnlineRoom, loadOnlineRoom, shareRecord, storeMarks } from './onlineResume';
import {
  ROOM_GONE_CONFIRMATIONS,
  afterActionResponse,
  confirmRecord,
  nextRoomGoneCount,
  resumeLastSeq,
  roomProbeVerdict,
  shouldRecallOnResync,
  stepPacket,
  type RecordMode,
} from './resumeRules';
import { parseSeatCosmetics, type SeatCosmeticsMap } from './seatCosmetics';
import type { ActionResult, CpuLevel, GameEvent, GameState, LoadedGameData, PlayTarget } from './types';

/** gone：部屋がサーバーからなくなった（再起動・後片付け）。つなぎ直しはやめている */
export type OnlineConnStatus = 'connecting' | 'open' | 'reconnecting' | 'closed' | 'waiting' | 'gone';

/** 決着をどう扱うか。record：このタブで端末の戦績に入れる／replay：記録済みの決着（結果画面と経験値の行だけ出し直す）／
 *  elsewhere：別のタブ（同じ席の複製）が記録した（結果画面だけ出す。経験値の行は出さない） */
export interface MatchOverInfo {
  winner: string;
  state: GameState;
  outcome: 'record' | 'replay' | 'elsewhere';
}

/** タブをまたいだ鍵（Web Locks）。使えないブラウザでは null（そのときは、これまでどおりこのタブだけで判断する） */
function recordLocks(): LockManager | null {
  try {
    const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
    return locks && typeof locks.request === 'function' ? locks : null;
  } catch {
    return null;
  }
}

export class OnlineEngineAdapter implements GameEngineAdapter {
  private listeners = new Set<(event: GameEvent) => void>();
  private stateListeners = new Set<(state: GameState) => void>();
  private socket: OnlineRoomSocket | null = null;
  private cachedState: GameState;
  /** サーバーが送ってきた「今出せるか」。あればこちらを使い、画面で推測しない */
  private playable: Map<string, PlayableEntry> | null = null;
  /** サーバーが送ってきた「今買える強化」 */
  private upgradeAvail: UpgradeAvailability | null = null;
  public readonly seatId: 'p1' | 'p2';
  /** つなぎ始めてから、まだ盤面が届いていない（届いた最初の盤面で「送り直しが済んだ」とみなす） */
  private awaitingResync = true;
  /** この接続で gameOver の知らせが届いたか（送り直しを含む） */
  private sawGameOverThisConnection = false;
  /** 決着の記録を、タブをまたいだ鍵の中で確かめている間（その間は同じ決着をもう一度記録しようとしない） */
  private recording = false;
  private disposed = false;
  /** 切れたあと getState で確かめて、続けて「部屋がない」と言われた回数 */
  private goneCount = 0;
  private probing = false;
  private roomGone = false;

  private constructor(
    private data: LoadedGameData,
    private token: string,
    seatId: string,
    initialState: GameState,
    private serverUrl?: string,
    private onStatus?: (status: OnlineConnStatus) => void,
    private onOpponentConnection?: (connected: boolean) => void,
    private onRematchVotes?: (votes: string[]) => void,
    private onSeatCosmetics?: (seats: SeatCosmeticsMap) => void,
    private onMatchOver?: (info: MatchOverInfo) => void
  ) {
    this.seatId = seatId === 'p2' ? 'p2' : 'p1';
    this.cachedState = initialState;
  }

  static async connect(
    data: LoadedGameData,
    passphrase: string,
    options: {
      serverUrl?: string;
      name?: string;
      onStatus?: (status: OnlineConnStatus) => void;
      /** 相手の接続が切れた（false）・戻った（true）。サーバーの seatConnection / seatConnections から */
      onOpponentConnection?: (connected: boolean) => void;
      /** 「もう1回」を押した席（サーバーの rematchVotes） */
      onRematchVotes?: (votes: string[]) => void;
      /** 試合が始まるたびに来る、席ごとの装備（サーバーの seatCosmetics） */
      onSeatCosmetics?: (seats: SeatCosmeticsMap) => void;
      /** 決着を記録する・記録済みの決着を出し直すとき（判断は resumeRules.ts の stepPacket・confirmRecord） */
      onMatchOver?: (info: MatchOverInfo) => void;
    } = {}
  ): Promise<OnlineEngineAdapter> {
    options.onStatus?.('connecting');
    const joined = await joinOnlineRoom(passphrase, {
      name: options.name || 'プレイヤー',
      serverUrl: options.serverUrl,
    });
    if (!joined.ok || !joined.token || !joined.state || !joined.playerId) {
      throw new Error(joined.reason || 'ルーム参加に失敗しました');
    }
    const adapter = new OnlineEngineAdapter(
      data,
      joined.token,
      joined.playerId,
      joined.state,
      options.serverUrl,
      options.onStatus,
      options.onOpponentConnection,
      options.onRematchVotes,
      options.onSeatCosmetics,
      options.onMatchOver
    );
    adapter.setPlayable(joined.playable, joined.upgrades);
    if (!joined.started && joined.state.phase === 'ready') {
      options.onStatus?.('waiting');
    }
    return adapter;
  }

  /** サーバーが決めた席の鍵（ランクマッチ）でつなぐ。部屋に入る手続きはいらない */
  static attach(
    data: LoadedGameData,
    token: string,
    playerId: string,
    initialState: GameState,
    options: {
      serverUrl?: string;
      onStatus?: (status: OnlineConnStatus) => void;
      onOpponentConnection?: (connected: boolean) => void;
      onRematchVotes?: (votes: string[]) => void;
      /** 試合が始まるたびに来る、席ごとの装備（サーバーの seatCosmetics） */
      onSeatCosmetics?: (seats: SeatCosmeticsMap) => void;
      onMatchOver?: (info: MatchOverInfo) => void;
    } = {}
  ): OnlineEngineAdapter {
    options.onStatus?.('connecting');
    return new OnlineEngineAdapter(
      data,
      token,
      playerId,
      initialState,
      options.serverUrl,
      options.onStatus,
      options.onOpponentConnection,
      options.onRematchVotes,
      options.onSeatCosmetics,
      options.onMatchOver
    );
  }

  get roomToken(): string {
    return this.token;
  }

  onStateUpdate(handler: (state: GameState) => void): () => void {
    this.stateListeners.add(handler);
    return () => this.stateListeners.delete(handler);
  }

  private setPlayable(list: PlayableEntry[] | undefined, upgrades?: UpgradeAvailability): void {
    if (upgrades && typeof upgrades === 'object') this.upgradeAvail = upgrades;
    if (!Array.isArray(list)) return;
    this.playable = new Map(list.map((p) => [p.cardId, p]));
  }

  private emitState(st: GameState): void {
    this.cachedState = st;
    if (st.phase !== 'ready') {
      this.onStatus?.('open');
    }
    for (const fn of this.stateListeners) fn(st);
  }

  start(): void {
    this.socket = new OnlineRoomSocket(
      this.token,
      (pkt) => {
        // 記録するか・印をどう変えるかは resumeRules.ts の stepPacket（テストあり）。サーバーは「取りこぼしの送り直し → 盤面」の順で送る。
        // 同じ席のタブが2つつないでいると、両方が同じ決着を受け取るので、Web Locks が使えるときは鍵の中で読み直してから記録する
        const now = Date.now();
        const locks = recordLocks();
        const mode: RecordMode = this.recording ? 'hold' : locks ? 'defer' : 'record';
        const step = stepPacket(loadOnlineRoom(), this.token, pkt, { now, mode });
        const first = !!pkt.state && this.awaitingResync;
        const ev = pkt.event as { type?: string; winner?: unknown } | undefined;
        if (ev?.type === 'gameOver') this.sawGameOverThisConnection = true;
        this.handlePacket(pkt);
        // 画面が処理し終えたあとで、印を覚える（受け取った直後に読み直されても、処理していない知らせは送り直される）
        storeMarks(this.token, step.marks);
        const winner = String((step.record === 'snapshot' ? pkt.state?.winner : ev?.winner) ?? '');
        if (step.replay) this.emitMatchOver(winner, 'replay');
        if (step.record) {
          if (mode === 'record') {
            shareRecord(this.token, step.marks.recordedOverSeq, now);
            this.emitMatchOver(winner, 'record');
          } else if (locks) {
            this.claimRecord(locks, step.record, pkt.seq, winner);
          }
        }
        if (first && pkt.state) {
          this.awaitingResync = false;
          // 決着済みの試合へつなぎ直して、記録済みなのに送り直しが無かった（リングからあふれた）：経験値の行だけ出し直す
          if (shouldRecallOnResync(loadOnlineRoom(), this.token, pkt.state.phase, { sawGameOver: this.sawGameOverThisConnection, record: step.record })) {
            this.emitMatchOver(String(pkt.state.winner ?? ''), 'replay');
          }
        }
      },
      (st) => {
        // 部屋がないと確かめたあとは、ソケットを閉じた知らせ（closed）などで 'gone' を上書きしない
        if (this.roomGone) return;
        if (st === 'connecting' || st === 'reconnecting') {
          this.awaitingResync = true;
          this.sawGameOverThisConnection = false;
        }
        if (st === 'open' && this.cachedState.phase === 'ready') {
          this.onStatus?.('waiting');
        } else {
          this.onStatus?.(st);
        }
      },
      this.serverUrl,
      resumeLastSeq(loadOnlineRoom(), this.token, { phase: this.cachedState.phase, now: Date.now() }),
      () => void this.probeRoom()
    );
    this.socket.connect();
  }

  /** 切れたとき、部屋がまだあるかを確かめる。はっきり「ない」と ROOM_GONE_CONFIRMATIONS 回続けて言われたら、
   *  つなぎ直しをやめ、覚えている部屋を忘れて、画面に 'gone' を知らせる（一時的な切れ・サーバーの停止では止めない） */
  private async probeRoom(): Promise<void> {
    if (this.probing || this.roomGone || this.disposed) return;
    this.probing = true;
    try {
      let resp: Awaited<ReturnType<typeof sendOnlineAction>> | null = null;
      try {
        resp = await sendOnlineAction(this.token, 'getState', [], this.serverUrl);
      } catch {
        resp = null;
      }
      if (this.disposed) return;
      this.goneCount = nextRoomGoneCount(this.goneCount, roomProbeVerdict(resp));
      if (this.goneCount >= ROOM_GONE_CONFIRMATIONS) this.markRoomGone();
    } finally {
      this.probing = false;
    }
  }

  /** 部屋がないと確かめた：つなぎ直しをやめ、覚えている部屋を忘れて、画面に 'gone' を知らせる */
  private markRoomGone(): void {
    if (this.roomGone || this.disposed) return;
    this.roomGone = true;
    this.socket?.dispose();
    this.socket = null;
    forgetOnlineRoom(this.token);
    this.onStatus?.('gone');
  }

  /** 操作の返事から、部屋が消えていないかを見る（WebSocket が開いたままでも消えることがある）。
   *  1回の返事につき getState での確かめは多くて1回（probeRoom は同時に2つ走らない） */
  private noteActionResponse(resp: Awaited<ReturnType<typeof sendOnlineAction>>): void {
    if (this.roomGone || this.disposed) return;
    const next = afterActionResponse(this.goneCount, resp);
    this.goneCount = next.count;
    if (next.gone) this.markRoomGone();
    else if (next.probe) void this.probeRoom();
  }

  /** 部屋がサーバーからなくなったと確かめた */
  get isRoomGone(): boolean {
    return this.roomGone;
  }

  private emitMatchOver(winner: string, outcome: MatchOverInfo['outcome']): void {
    if (!this.disposed) this.onMatchOver?.({ winner, state: this.cachedState, outcome });
  }

  /** 決着を、タブをまたいだ鍵の中で読み直してから記録する。鍵は空くまで待つ（先に鍵を取ったタブが記録していれば elsewhere、
   *  記録しないまま閉じていれば、このタブが記録する。どちらでも合わせてちょうど1回）。待っている間の知らせ・盤面は hold で判断しない */
  private claimRecord(locks: LockManager, kind: 'event' | 'snapshot', seq: number | undefined, winner: string): void {
    this.recording = true;
    let ran = false;
    const confirmAndEmit = (): void => {
      ran = true;
      this.recording = false;
      // 画面を閉じた後は記録しない（印もつけないので、ほかのタブか、つぎにつないだときの送り直しで記録する）
      if (this.disposed) return;
      const now = Date.now();
      const marks = confirmRecord(loadOnlineRoom(), this.token, kind, seq, now);
      if (!marks) {
        this.emitMatchOver(winner, 'elsewhere');
        return;
      }
      storeMarks(this.token, marks);
      shareRecord(this.token, marks.recordedOverSeq, now);
      this.emitMatchOver(winner, 'record');
    };
    locks.request(`cf2-rec-${this.token}`, () => confirmAndEmit()).catch(() => {
      // 鍵が使えなかった（ブラウザの制限など）：これまでどおり、このタブだけで判断する
      if (!ran) confirmAndEmit();
    });
  }

  private handlePacket(pkt: StreamPacket): void {
    if (pkt.state) {
      this.setPlayable(pkt.playable, pkt.upgrades);
      this.emitState(pkt.state);
    }
    if (pkt.event) {
      // 接続の知らせはゲームのイベントではないので、ここで受け取って画面に伝える
      const ev = pkt.event as { type?: string; playerId?: string; connected?: boolean; seats?: Record<string, boolean> };
      const opp = this.seatId === 'p1' ? 'p2' : 'p1';
      if (ev.type === 'seatConnection') {
        if (ev.playerId === opp) this.onOpponentConnection?.(Boolean(ev.connected));
        return;
      }
      if (ev.type === 'seatCosmetics') {
        const seats = parseSeatCosmetics(pkt.event);
        if (seats) this.onSeatCosmetics?.(seats);
        return;
      }
      if (ev.type === 'rematchVotes') {
        const votes = (pkt.event as { votes?: string[] }).votes;
        this.onRematchVotes?.(Array.isArray(votes) ? votes : []);
        return;
      }
      if (ev.type === 'seatConnections') {
        // 相手がまだ入っていない（席がない）ときは、切れたとはみなさない
        if (ev.seats && opp in ev.seats) this.onOpponentConnection?.(Boolean(ev.seats[opp]));
        return;
      }
      for (const listener of this.listeners) listener(pkt.event);
    }
  }

  getState(_viewerId: string | null): GameState {
    return this.cachedState;
  }

  canPlayCard(cardId: string, target?: PlayTarget): ActionResult {
    const known = this.playable?.get(cardId);
    if (known) {
      return judgePlayable(known, target);
    }
    // サーバーが playable を送らない（古いサーバー）ときだけ、画面で推測する
    const st = this.cachedState;
    const me = st.players[this.seatId];
    if (!me) return { ok: false, reason: 'プレイヤー情報待機中' };
    const card = me.hand?.find((c) => c.cardId === cardId);
    if (!card) return { ok: false, reason: '手札にありません' };
    const def = this.data.cards[card.type];
    if (!def) return { ok: false, reason: '不明なカード' };

    if (st.phase === 'defend') {
      if (st.defense?.defenderId !== this.seatId) return { ok: false, reason: '相手の防御判定中です' };
      return def.kind === 'defense' ? { ok: true } : { ok: false, reason: '防御カードのみ出せます' };
    }
    if (st.phase !== 'main' || st.currentPlayer !== this.seatId) {
      return { ok: false, reason: '相手のターンです' };
    }
    if (def.effect === 'wild') return { ok: false, reason: '適応は合成専用です' };
    const free = (def.mpCost ?? 0) === 0 && (def.effect === 'gainMp' || def.effect === 'gainCoins' || def.dice === 'coin');
    if (!free && me.playedThisTurn) return { ok: false, reason: 'このターンはメインを出しました' };
    if ((def.mpCost ?? 0) > (me.mp ?? 0)) return { ok: false, reason: 'MPが足りません' };
    return { ok: true };
  }

  getTargets(cardId: string): PlayTarget[] {
    const known = this.playable?.get(cardId);
    if (known) return known.ok ? (known.targets as PlayTarget[]) : [];
    const st = this.cachedState;
    const me = st.players[this.seatId];
    const oppId = this.seatId === 'p1' ? 'p2' : 'p1';
    const opp = st.players[oppId];
    const card = me?.hand?.find((c) => c.cardId === cardId);
    const def = card ? this.data.cards[card.type] : undefined;
    if (!def) return [];

    if (st.phase === 'defend') {
      if (def.effect === 'shieldSoldier') {
        return (me?.soldiers || []).map((s) => ({ soldierId: s.soldierId }));
      }
      return [];
    }

    if (def.kind === 'soldier') {
      return st.roads.map((r) => ({ roadId: r.roadId }));
    }
    if (def.kind === 'weapon' || def.effect === 'shieldSoldier' || def.effect === 'buffSoldier') {
      return (me?.soldiers || []).map((s) => ({ soldierId: s.soldierId }));
    }
    if (def.scope === 'lane') {
      return st.roads.map((r) => ({ roadId: r.roadId }));
    }
    if (def.effect === 'damageEnemyCastle') {
      return [{ playerId: oppId }];
    }
    if (def.effect === 'damageEnemySoldiers' && !def.scope) {
      return [
        ...(opp?.soldiers || []).map((s) => ({ soldierId: s.soldierId })),
        ...st.monsters.map((m) => ({ monsterId: m.monsterId })),
      ];
    }
    return [];
  }

  private onRejected?: (reason: string) => void;

  /** サーバーに断られた操作の理由を受け取る（画面に出すため。出さないと「押しても何も起きない」になる） */
  setRejectHandler(fn: (reason: string) => void): void {
    this.onRejected = fn;
  }

  private fire(method: string, args: unknown[] = []): ActionResult {
    void sendOnlineAction(this.token, method, args, this.serverUrl)
      .then((resp) => {
        if (resp.state) {
          this.setPlayable(resp.playable, resp.upgrades);
          this.emitState(resp.state);
        }
        // 断られたとき：ふつうは result に、部屋・席の確かめで断られたときは一番上に ok:false と理由が入る
        const r = readActionResult(resp);
        if (!r.ok) this.onRejected?.(r.reason || 'できませんでした');
        this.noteActionResponse(resp);
      })
      .catch(() => {
        // 回線が切れた：盤面はつなぎ直したときに届く
        if (!this.roomGone) this.onStatus?.('reconnecting');
      });
    return { ok: true };
  }

  playCard(cardId: string, target?: PlayTarget): ActionResult {
    return this.fire('playCard', target ? [cardId, target] : [cardId]);
  }

  mulligan(playerId: string, cardIds: string[]): ActionResult {
    return this.fire('mulligan', [playerId, cardIds]);
  }

  discard(cardIds: string[]): ActionResult {
    return this.fire('discard', [cardIds]);
  }

  canBuyUpgrade(upgradeId: string): ActionResult {
    const known = this.upgradeAvail?.[upgradeId];
    if (known) return known.ok ? { ok: true } : { ok: false, reason: known.reason || '買えません' };
    // サーバーが upgrades を送らない（古いサーバー）ときだけ、画面で推測する
    const me = this.cachedState.players[this.seatId];
    const u = this.data.upgrades[upgradeId];
    if (!me || !u) return { ok: false };
    return me.coins >= u.cost ? { ok: true } : { ok: false, reason: 'コイン不足' };
  }

  buyUpgrade(upgradeId: string): ActionResult {
    return this.fire('buyUpgrade', [upgradeId]);
  }

  canDefend(cardId: string, target?: PlayTarget): ActionResult {
    return this.canPlayCard(cardId, target);
  }

  getDefenseTargets(cardId: string): PlayTarget[] {
    return this.getTargets(cardId);
  }

  defend(cardId: string, target?: PlayTarget): ActionResult {
    return this.fire('defend', target ? [cardId, target] : [cardId]);
  }

  passDefense(): ActionResult {
    return this.fire('passDefense', []);
  }

  canFuse(cardIdA: string, cardIdB: string): ActionResult {
    return cardIdA !== cardIdB ? { ok: true } : { ok: false };
  }

  fuse(cardIdA: string, cardIdB: string): ActionResult {
    return this.fire('fuse', [cardIdA, cardIdB]);
  }

  endTurn(): ActionResult {
    return this.fire('endTurn', []);
  }

  surrender(_playerId: string): ActionResult {
    return this.fire('surrender', []);
  }

  /** 合言葉の部屋の「もう1回」。全員が押すと、サーバーが同じ部屋・同じ席で新しい試合を始める */
  async rematch(): Promise<{ ok: boolean; reason?: string; left?: boolean }> {
    try {
      const resp = await sendOnlineAction(this.token, 'rematch', [], this.serverUrl);
      if (resp.state) {
        this.setPlayable(resp.playable, resp.upgrades);
        this.emitState(resp.state);
      }
      this.noteActionResponse(resp);
      return readActionResult(resp);
    } catch {
      return { ok: false, reason: 'つながりませんでした。もう一度押してください' };
    }
  }

  sendStamp(stampId: string): void {
    void sendOnlineAction(this.token, 'stamp', [stampId], this.serverUrl).catch(() => {});
  }

  /** 文字のチャット。断られたとき（長すぎる・つづけて送った）は理由を返す */
  async sendChat(text: string): Promise<{ ok: boolean; reason?: string }> {
    try {
      const r = readActionResult(await sendOnlineAction(this.token, 'chat', [{ text }], this.serverUrl));
      return r.ok ? { ok: true } : { ok: false, reason: r.reason || '送れませんでした' };
    } catch {
      return { ok: false, reason: '送れませんでした' };
    }
  }

  /** 自分から部屋を出る（もう戻れない。ランクマッチの試合中は降参と同じ）。読み直し・画面の作り直しでは呼ばない */
  leave(): void {
    // 先につなぐのをやめる（鍵が消えたあとに、つなぎ直しを繰り返さないように）
    this.socket?.dispose();
    this.socket = null;
    // 届かなくても画面は戻る（残った部屋は、サーバーが後で片付ける）
    void sendOnlineAction(this.token, 'leave', [], this.serverUrl).catch(() => {});
  }

  runCpuTurn(_playerId: string, _level: CpuLevel): void {
    // Handled authoritatively on the Rust server
  }

  onEvent(handler: (event: GameEvent) => void): () => void {
    this.listeners.add(handler);
    return () => this.listeners.delete(handler);
  }

  dispose(): void {
    this.disposed = true;
    this.listeners.clear();
    this.stateListeners.clear();
    this.socket?.dispose();
    this.socket = null;
  }
}
