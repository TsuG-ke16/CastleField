// マイデッキとクラウドのデッキを合わせる流れ（いつ import・get・put するか、競合・つながらないとき）。
// localStorage・通信・ストアは deps で受け取る（テストでは偽物を渡す。web/tests/deck_sync.test.mjs）。判断は deckSync.ts の純粋な関数。
import {
  DECK_BACKUP_PREFIX,
  DECK_CONFLICT_BACKUP_PREFIX,
  DECK_CONFLICT_MESSAGE,
  DECK_INFLIGHT_MESSAGE,
  DECK_PUSH_DELAY_MS,
  DECK_SYNC_KEY,
  activeChangeNote,
  classifyPutResult,
  decideAfterGet,
  decideAfterImport,
  fromCloudDecks,
  hasAnyCards,
  latestBackupKey,
  parseCloudDeckSet,
  parseSyncMeta,
  planDeckBackup,
  planDeckSync,
  problemsText,
  reflectSavedNames,
  resolveNewerCloud,
  sameLocalDecks,
  toCloudDecks,
  type CloudDeck,
  type CloudDeckSet,
  type CloudDecks,
  type DeckRules,
  type DeckSyncMeta,
  type DeckSyncStatus,
  type LocalDecks,
} from './deckSync.ts'; // .ts を付ける：Node のテストがそのまま読めるように

export interface DeckSyncIdentity {
  userId: string;
  secret: string;
}

export interface DeckApiResult {
  status: number;
  json: unknown;
}

/** 通信。つながらないときは throw する。identity は1回の同期のあいだ同じものを渡す */
export interface DeckSyncApi {
  get(id: DeckSyncIdentity): Promise<DeckApiResult>;
  put(id: DeckSyncIdentity, body: { active: number; slots: Array<CloudDeck | null>; baseRevision: number }, keepalive?: boolean): Promise<DeckApiResult>;
  import(id: DeckSyncIdentity, body: { active: number; slots: Array<CloudDeck | null> }): Promise<DeckApiResult>;
}

export interface DeckSyncStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  key(index: number): string | null;
  readonly length: number;
}

export interface DeckSyncDeps {
  storage: DeckSyncStorage | null;
  api: DeckSyncApi;
  /** 保存済みのゲストだけ（同期のためにゲストを作らない） */
  loadIdentity(): DeckSyncIdentity | null;
  isServerMode(): boolean;
  /** data が読めていなければ null（同期しない） */
  rules(): DeckRules | null;
  getLocal(): LocalDecks;
  /** 端末のデッキを入れかえる（送るしるしは付けない） */
  setLocal(next: LocalDecks): void;
  /** ほかのタブが書いた端末のデッキを読み直す */
  reloadLocal(): void;
  setStatus(s: DeckSyncStatus): void;
  now(): number;
  /** 同じ端末のタブどうしで、同期を1つずつにする（navigator.locks。なければそのまま） */
  lock?: <T>(fn: () => Promise<T>) => Promise<T>;
  pushDelayMs?: number;
}

const OFFLINE = 'サーバーにつながりません';

export function createDeckSync(deps: DeckSyncDeps) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  /** 端末でデッキを変えた回数。通信中に変わったら、その結果で端末を黙って上書きしない */
  let editSeq = 0;
  /** 取り消し（端末保存へ・引き継ぎ・登録を外す）のたびに進める。進んでいたら、動いていた同期の結果は捨てる */
  let gen = 0;
  let running: Promise<void> | null = null;
  let queued: 'start' | 'push' | null = null;
  /** このタブが最後にサーバーと合わせた revision（put の baseRevision）。まだなら null */
  let tabRevision: number | null = null;
  /** 返事が届かなかった送信（その内容がサーバーにあれば、自分の保存とみなす） */
  let unconfirmedSent: CloudDecks | null = null;

  const st = deps.storage;
  const readMeta = (): DeckSyncMeta | null => {
    try {
      return parseSyncMeta(st ? st.getItem(DECK_SYNC_KEY) : null);
    } catch {
      return null;
    }
  };
  const writeMeta = (m: DeckSyncMeta) => {
    try {
      st?.setItem(DECK_SYNC_KEY, JSON.stringify(m));
    } catch {
      // 保存できなくても動く（次の起動で取り込みからやり直す。取り込みは何度送っても同じ）
    }
  };
  const storageKeys = (): string[] => {
    const out: string[] = [];
    try {
      if (!st) return out;
      for (let i = 0; i < st.length; i += 1) {
        const k = st.key(i);
        if (k) out.push(k);
      }
    } catch {
      // 読めなければ控えはとれない
    }
    return out;
  };

  /** 端末のデッキを控えにとる。カードがない・直前の同じ種類の控えと同じならとらない */
  const backup = (prefix: string, local: LocalDecks, userId: string) => {
    if (!st || !hasAnyCards(local.slots)) return;
    try {
      const keys = storageKeys();
      const last = latestBackupKey(keys, prefix);
      if (last) {
        const prev = JSON.parse(st.getItem(last) || 'null') as LocalDecks | null;
        if (prev && Array.isArray(prev.slots) && sameLocalDecks(prev, local)) return;
      }
      const now = deps.now();
      const plan = planDeckBackup(keys, now, prefix);
      st.setItem(plan.key, JSON.stringify({ at: now, userId, active: local.active, slots: local.slots }));
      for (const k of plan.remove) st.removeItem(k);
    } catch {
      // 容量がなければあきらめる
    }
  };

  /** サーバーの内容を端末に入れる（違うときだけ。入れる直前に控え）。使用中の枠が変わったら一言を返す */
  const replaceLocal = (cloud: CloudDecks, rules: DeckRules, prefix: string, userId: string): string | null => {
    const cur = deps.getLocal();
    const next = fromCloudDecks(cloud, rules.presets);
    if (sameLocalDecks(cur, next)) return null;
    backup(prefix, cur, userId);
    deps.setLocal(next);
    return activeChangeNote(cur, next);
  };

  const join = (...parts: Array<string | null | undefined>) => parts.filter(Boolean).join(' ') || null;
  const saved = (...notes: Array<string | null | undefined>) =>
    deps.setStatus({ status: 'saved', message: join('クラウドに保存済み', ...notes) });
  const saveFail = (reason: string) => deps.setStatus({ status: 'error', message: `保存できませんでした：${reason}` });
  const readFail = (reason: string) =>
    deps.setStatus({ status: 'error', message: `クラウドのデッキを読めませんでした：${reason}（この端末のデッキで続けます）` });
  const reasonOf = (json: unknown) => {
    const r = (json as { reason?: unknown } | null)?.reason;
    return typeof r === 'string' && r ? r : 'サーバーの返事が読めませんでした';
  };

  const markDirty = () => {
    const meta = readMeta() ?? { userId: '', revision: 0, dirty: false };
    if (!meta.dirty) writeMeta({ ...meta, dirty: true });
  };

  const schedule = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void sync('push');
    }, deps.pushDelayMs ?? DECK_PUSH_DELAY_MS);
  };

  /** 1回の同期。identity・rules は最初に取ったものを最後まで使う。取り消された・アカウントが変わったら、何も書かずにやめる */
  async function run(trigger: 'start' | 'push', myGen: number, phase: { write: boolean }) {
    const id = deps.loadIdentity();
    if (!id) return saveFail('この端末のサーバーの記録が見つかりません');
    const rules = deps.rules();
    if (!rules) return;
    const alive = () => myGen === gen && deps.isServerMode() && deps.loadIdentity()?.userId === id.userId;
    const seq = editSeq;
    const meta = readMeta();

    const doImport = async (): Promise<void> => {
      phase.write = true;
      const sentLocal = deps.getLocal();
      const sent = toCloudDecks(sentLocal, rules);
      const r = await deps.api.import(id, { active: sent.active, slots: sent.slots });
      if (!alive()) return;
      const cloud = parseCloudDeckSet(r.json);
      if (!cloud) return saveFail(reasonOf(r.json));
      const skipped = (r.json as { skipped?: unknown }).skipped;
      const skippedNote =
        typeof skipped === 'number' && skipped > 0 ? `（空き枠がなく入らなかったデッキ${skipped}個は、この端末の控えに残しました）` : null;
      const problemNote = sent.problems.length ? `（送れなかったデッキは控えに残しました：${problemsText(sent.problems)}）` : null;
      // 取り込みが通ったら、端末を変えていても、このアカウントと合わせた記録は書く
      tabRevision = cloud.revision;
      switch (decideAfterImport(sent, cloud, editSeq !== seq)) {
        case 'apply': {
          // 送れなかった枠・入らなかった枠は、入れかえる前の控えに残る
          const note = replaceLocal(cloud, rules, DECK_BACKUP_PREFIX, id.userId);
          writeMeta({ userId: id.userId, revision: cloud.revision, dirty: false });
          return saved(skippedNote, problemNote, note);
        }
        case 'keepAndPush':
          // サーバーには送ったものだけ：端末の今の内容（読み込み中に変えたもの）を残し、続けて送る
          writeMeta({ userId: id.userId, revision: cloud.revision, dirty: true });
          if (!timer) schedule();
          return deps.setStatus({ status: 'saving', message: null });
        case 'conflict': {
          const note = replaceLocal(cloud, rules, DECK_CONFLICT_BACKUP_PREFIX, id.userId);
          writeMeta({ userId: id.userId, revision: cloud.revision, dirty: false });
          return deps.setStatus({ status: 'conflict', message: join(DECK_INFLIGHT_MESSAGE, note) });
        }
      }
    };

    /** サーバーが先に進んでいて、端末にも未送信の変更があるとき */
    const takeNewer = async (cloud: CloudDeckSet, retried: boolean): Promise<void> => {
      const local = toCloudDecks(deps.getLocal(), rules);
      const how = resolveNewerCloud(local, cloud, retried ? null : unconfirmedSent);
      tabRevision = cloud.revision;
      if (how === 'adopt') {
        unconfirmedSent = null;
        writeMeta({ userId: id.userId, revision: cloud.revision, dirty: editSeq !== seq });
        return saved();
      }
      if (how === 'retry') {
        unconfirmedSent = null;
        writeMeta({ userId: id.userId, revision: cloud.revision, dirty: true });
        return doPut(true);
      }
      unconfirmedSent = null;
      const note = replaceLocal(cloud, rules, DECK_CONFLICT_BACKUP_PREFIX, id.userId);
      writeMeta({ userId: id.userId, revision: cloud.revision, dirty: false });
      deps.setStatus({ status: 'conflict', message: join(DECK_CONFLICT_MESSAGE, note) });
    };

    const doPut = async (retried = false): Promise<void> => {
      phase.write = true;
      const putSeq = editSeq;
      const local = deps.getLocal();
      const sent = toCloudDecks(local, rules);
      // 決まりに合わない枠があれば送らない（端末の内容はそのまま、未送信のしるしも残す）
      if (sent.problems.length) return saveFail(problemsText(sent.problems));
      if (tabRevision === null) return; // まだ合わせていない（呼ぶ側で get を先にする）
      let r;
      try {
        r = await deps.api.put(id, { active: sent.active, slots: sent.slots, baseRevision: tabRevision });
      } catch (e) {
        // 届いたかどうか分からない：その内容がサーバーにあれば、次は自分の保存とみなす
        unconfirmedSent = { active: sent.active, slots: sent.slots };
        throw e;
      }
      if (!alive()) return;
      const out = classifyPutResult(r.status, r.json);
      if (out.kind === 'rejected') return saveFail(out.reason);
      if (out.kind === 'conflict') {
        phase.write = false;
        const g = await deps.api.get(id);
        if (!alive()) return;
        const cloud = parseCloudDeckSet(g.json);
        if (!cloud) return readFail(reasonOf(g.json));
        return takeNewer(cloud, retried);
      }
      unconfirmedSent = null;
      tabRevision = out.set.revision;
      // 送っている間にまた変えていたら、未送信のしるしは残す（待っている送信がもう一度送る）
      const edited = editSeq !== putSeq;
      writeMeta({ userId: id.userId, revision: out.set.revision, dirty: edited });
      if (edited) return;
      const fixed = reflectSavedNames(deps.getLocal(), out.set);
      if (fixed) deps.setLocal(fixed);
      saved();
    };

    const plan = planDeckSync(meta, id.userId, trigger, tabRevision);
    if (plan === 'import' || !meta) return doImport();
    if (plan === 'put') return doPut();
    phase.write = false;
    const r = await deps.api.get(id);
    if (!alive()) return;
    const cloud = parseCloudDeckSet(r.json);
    if (!cloud) return readFail(reasonOf(r.json));
    if (editSeq !== seq) return; // 読んでいる間に変えた：待っている送信にまかせる（そのときもう一度 get から）
    const now = readMeta() ?? meta;
    switch (decideAfterGet(now, cloud.revision)) {
      case 'none':
        tabRevision = cloud.revision;
        return saved();
      case 'apply': {
        tabRevision = cloud.revision;
        const note = replaceLocal(cloud, rules, DECK_BACKUP_PREFIX, id.userId);
        writeMeta({ userId: id.userId, revision: cloud.revision, dirty: false });
        return saved(note);
      }
      case 'conflict':
        return takeNewer(cloud, false);
      case 'push':
        tabRevision = cloud.revision;
        return doPut();
      case 'reimport':
        return doImport();
    }
  }

  function cancel() {
    gen += 1;
    if (timer) clearTimeout(timer);
    timer = null;
    queued = null;
    tabRevision = null;
    unconfirmedSent = null;
    deps.setStatus({ status: 'idle', message: null });
  }

  async function sync(trigger: 'start' | 'push' = 'start'): Promise<void> {
    if (!deps.isServerMode()) return; // 端末保存のときは通信しない
    if (!deps.rules()) return; // data が読めていない
    if (running) {
      // 動いている同期が終わったら、もう一度（start は push も含む：未送信があれば送る）
      queued = queued === 'start' || trigger === 'start' ? 'start' : 'push';
      return running;
    }
    const myGen = gen;
    const phase = { write: trigger === 'push' };
    deps.setStatus({ status: 'saving', message: null });
    const body = async () => {
      try {
        await run(trigger, myGen, phase);
      } catch (e) {
        if (myGen !== gen) return;
        // つながらない：端末で続ける。次に変えたとき・次の起動でまた送る
        const msg = e instanceof Error && e.message ? e.message : OFFLINE;
        if (phase.write) saveFail(`${msg}（この端末には残っています）`);
        else readFail(msg);
      }
    };
    running = (deps.lock ? deps.lock(body) : body()).finally(() => {
      running = null;
      const q = queued;
      queued = null;
      if (q && !timer) void sync(q);
    });
    return running;
  }

  return {
    sync,
    /** 端末でデッキを変えた：しるしを付け、サーバー保存なら 600ms まとめて送る */
    noteEdit() {
      editSeq += 1;
      markDirty();
      if (!deps.isServerMode()) return;
      schedule();
      deps.setStatus({ status: 'saving', message: null });
    },
    /** 端末保存に戻した：待っている送信と、動いている同期の結果を捨てる */
    cancel,
    /** アカウントが変わる・外れる（引き継ぎ・削除）：取り消して、同期の記録を消す（控えは残す） */
    reset() {
      cancel();
      try {
        st?.removeItem(DECK_SYNC_KEY);
      } catch {
        // 消せなくても、userId が違えば取り込みからになる
      }
    },
    /** ほかのタブが端末のデッキ・同期の記録を書いた */
    storageChanged(key: string | null, saveKey: string) {
      if (key !== null && key !== DECK_SYNC_KEY && key !== saveKey) return;
      // このタブに送っていない変更・動いている同期があれば読み直さない（その put は古い revision で競合になり、控えをとってから読む）
      if (timer || running) return;
      deps.reloadLocal();
      const meta = readMeta();
      const id = deps.loadIdentity();
      tabRevision = meta && id && meta.userId === id.userId ? meta.revision : null;
    },
    /** ページを閉じる：待っている送信があれば、返事を待たずに送る（keepalive） */
    flushOnHide() {
      if (!timer) return;
      clearTimeout(timer);
      timer = null;
      if (!deps.isServerMode() || running || tabRevision === null) return;
      const id = deps.loadIdentity();
      const rules = deps.rules();
      const meta = readMeta();
      if (!id || !rules || !meta || meta.userId !== id.userId || !meta.dirty) return;
      const sent = toCloudDecks(deps.getLocal(), rules);
      if (sent.problems.length) return;
      unconfirmedSent = { active: sent.active, slots: sent.slots };
      deps.api.put(id, { active: sent.active, slots: sent.slots, baseRevision: tabRevision }, true).catch(() => undefined);
    },
    /** テスト用：今の内部の状態 */
    debugState: () => ({ tabRevision, pending: timer !== null, running: running !== null, editSeq }),
  };
}

export type DeckSync = ReturnType<typeof createDeckSync>;
