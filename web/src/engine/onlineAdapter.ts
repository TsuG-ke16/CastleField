import type { GameEngineAdapter } from './adapter';
import { judgePlayable, readActionResult } from './onlineRules';
import { joinOnlineRoom, OnlineRoomSocket, sendOnlineAction, type PlayableEntry, type StreamPacket, type UpgradeAvailability } from './onlineClient';
import { loadOnlineRoom, storePacketStep } from './onlineResume';
import { resumeLastSeq, stepPacket } from './resumeRules';
import { parseSeatCosmetics, type SeatCosmeticsMap } from './seatCosmetics';
import type { ActionResult, CpuLevel, GameEvent, GameState, LoadedGameData, PlayTarget } from './types';

export type OnlineConnStatus = 'connecting' | 'open' | 'reconnecting' | 'closed' | 'waiting';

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
  /** いま画面に配っている gameOver を、端末の戦績に入れてよいか（false は送り直された記録済みの決着。結果画面だけ出す） */
  public recordThisGameOver = true;
  /** つなぎ始めてから、まだ盤面が届いていない（届いた最初の盤面で「送り直しが済んだ」とみなす） */
  private awaitingResync = true;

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
    private onResynced?: (state: GameState, recordFromSnapshot: boolean) => void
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
      /** つなぐたび、取りこぼしの送り直しのあとの最初の盤面を処理し終えたとき。recordFromSnapshot なら、その盤面から決着を記録する */
      onResynced?: (state: GameState, recordFromSnapshot: boolean) => void;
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
      options.onResynced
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
      onResynced?: (state: GameState, recordFromSnapshot: boolean) => void;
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
      options.onResynced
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
        // 記録するか・印をどう変えるかは resumeRules.ts の stepPacket（テストあり）。サーバーは「取りこぼしの送り直し → 盤面」の順で送る
        const first = !!pkt.state && this.awaitingResync;
        const now = Date.now();
        const step = stepPacket(loadOnlineRoom(), this.token, pkt, { firstStateOfConnection: first, now });
        this.recordThisGameOver = step.record === 'event';
        this.handlePacket(pkt);
        this.recordThisGameOver = true;
        if (first && pkt.state) {
          this.awaitingResync = false;
          this.onResynced?.(pkt.state, step.record === 'snapshot');
        }
        // 画面が処理し終えたあとで、印を覚える（受け取った直後に読み直されても、処理していない知らせは送り直される）
        storePacketStep(this.token, step, now);
      },
      (st) => {
        if (st === 'connecting' || st === 'reconnecting') this.awaitingResync = true;
        if (st === 'open' && this.cachedState.phase === 'ready') {
          this.onStatus?.('waiting');
        } else {
          this.onStatus?.(st);
        }
      },
      this.serverUrl,
      resumeLastSeq(loadOnlineRoom(), this.token, { phase: this.cachedState.phase, now: Date.now() })
    );
    this.socket.connect();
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
      })
      .catch(() => {
        // 回線が切れた：盤面はつなぎ直したときに届く
        this.onStatus?.('reconnecting');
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
    this.listeners.clear();
    this.stateListeners.clear();
    this.socket?.dispose();
    this.socket = null;
  }
}
