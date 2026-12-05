// マイデッキとクラウドのデッキを合わせる流れ（いつ import・get・put するか、競合・つながらないとき・タブどうし）。
// localStorage・通信・ストアは deps で受け取る（テストでは偽物を渡す。web/tests/deck_sync.test.mjs）。判断は deckSync.ts の純粋な関数。
//
// 考え方
// - 「最後に合わせたクラウドの中身」（userId・revision・synced）は同期の記録（localStorage・タブで共有）に置く。
//   「未送信あり」は、localStorage から読み直した端末のデッキがその中身と違うかで決める（タブで共有するしるしは持たない）
// - タブのデッキがどの revision から作られたか（base＝put の baseRevision）と、その元の中身（seen）はタブごとのメモリ
// - 端末に保存されたデッキの「系譜」を別のキーに置く。タブごとに「そのタブが書いた最後の通し番号」を持つ表
//   （ベクトル時計）。ほかのタブが、このタブの内容を含まないデッキを書いていたら、このタブの内容を控えにとってから読み直す
import {
  DECK_BACKUP_PREFIX,
  DECK_CONFLICT_BACKUP_PREFIX,
  DECK_CONFLICT_MESSAGE,
  DECK_INFLIGHT_MESSAGE,
  DECK_NO_BACKUP_MESSAGE,
  DECK_PUSH_DELAY_MS,
  DECK_SYNC_KEY,
  DECK_TAB_BACKUP_PREFIX,
  DECK_TAB_MESSAGE,
  DECK_TAB_NO_BACKUP_MESSAGE,
  activeChangeNote,
  classifyPutResult,
  decideAfterGet,
  decideAfterImport,
  fromCloudDecks,
  hasAnyCards,
  hasUnsentChanges,
  keepPresetMarks,
  latestBackupKey,
  parseCloudDeckSet,
  parseDeckBackup,
  parseSyncMeta,
  planDeckBackup,
  planDeckSync,
  problemsText,
  reflectSavedNames,
  resolveNewerCloud,
  sameCloudDecks,
  sameLocalDecks,
  serializeSyncMeta,
  sortDeckBackups,
  toCloudDecks,
  type CloudDeck,
  type CloudDeckSet,
  type CloudDecks,
  type DeckBackupEntry,
  type DeckBase,
  type DeckRules,
  type DeckSyncMeta,
  type DeckSyncStatus,
  type LocalDecks,
} from './deckSync.ts'; // .ts を付ける：Node のテストがそのまま読めるように

/** 端末に保存されたデッキの系譜（{ tabs: { タブの印: そのタブが書いた最後の通し番号 } }） */
export const DECK_LINEAGE_KEY = 'castlefield_v2_deck_lineage';
/** 系譜に残すタブの数（通し番号の新しいものから） */
const LINEAGE_MAX = 32;
type Lineage = Record<string, number>;

const lineageMax = (l: Lineage) => Object.values(l).reduce((a, b) => Math.max(a, b), 0);
const sameLineage = (a: Lineage, b: Lineage) => {
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => a[k] === b[k]);
};
/** 新しい通し番号のタブから LINEAGE_MAX 個 */
const trimLineage = (l: Lineage): Lineage =>
  Object.fromEntries(
    Object.entries(l)
      .sort((x, y) => y[1] - x[1])
      .slice(0, LINEAGE_MAX)
  );
/**
 * stored（端末のデッキの系譜）が mine（このタブのデッキの元）を含むか：mine のどのタブの番号も、stored で同じか先に進んでいる。
 * stored から押し出されたタブは、押し出された分より古ければ含むとみなす
 */
export function lineageIncludes(stored: Lineage, mine: Lineage): boolean {
  const entries = Object.values(stored);
  const full = entries.length >= LINEAGE_MAX;
  const floor = entries.length ? Math.min(...entries) : 0;
  return Object.entries(mine).every(([tab, n]) => {
    const s = stored[tab];
    if (s !== undefined) return s >= n;
    return full && n < floor;
  });
}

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
  /** このタブのデッキ */
  getLocal(): LocalDecks;
  /** localStorage から読み直した端末のデッキ（読めなければ null） */
  readStoredLocal(): LocalDecks | null;
  /** 端末のデッキを入れかえて保存する（送るしるしは付けない）。デッキの欄だけを書く（端末に今あるほかの値は、そのまま残す） */
  setLocal(next: LocalDecks): void;
  /** ほかのタブが書いた端末のデッキを、このタブに読み直す */
  reloadLocal(): void;
  setStatus(s: DeckSyncStatus): void;
  now(): number;
  /** 同じ端末のタブどうしで、同期を1つずつにする（navigator.locks。なければそのまま） */
  lock?: <T>(fn: () => Promise<T>) => Promise<T>;
  pushDelayMs?: number;
  /** 系譜の印を作る（テストで決まった値にするため） */
  newId?: () => string;
}

const OFFLINE = 'サーバーにつながりません';

/** 1回の同期の様子（書く段階に入ったか・途中でアカウントが変わってやめたか） */
interface Phase {
  write: boolean;
  stale: boolean;
}

export function createDeckSync(deps: DeckSyncDeps) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  /** 端末でデッキを変えた回数。通信中に変わったら、その結果で端末を黙って上書きしない */
  let editSeq = 0;
  /** 取り消し（端末保存へ・引き継ぎ・登録を外す）のたびに進める。進んでいたら、動いていた同期の結果は捨てる */
  let gen = 0;
  let running: Promise<void> | null = null;
  let queued: 'start' | 'push' | null = null;
  /** このタブのデッキが、どのアカウントのどの revision から作られたか（put の baseRevision）。まだなら null */
  let base: DeckBase | null = null;
  /** このタブのデッキの元の中身（サーバーがこれと同じなら、このタブはその続き＝送り直してよい） */
  let seen: CloudDecks | null = null;
  /** このタブのデッキの元になった系譜（このタブが最後に書いた・読み直したときのもの。null＝まだ読んでいない） */
  let myLineage: Lineage | null = null;
  /** 送信待ち・同期中に、ほかのタブが書いた（あとで読み直す） */
  let missed = false;
  /** ページを閉じるときに keepalive で送った（pageshow で戻ったら、確かめ直す） */
  let hiddenSent = false;
  /** このタブの内容を控えにとって読み直した（その回の結果の表示に出す） */
  let tabNote = false;
  let idCounter = 0;

  const st = deps.storage;
  const newId = deps.newId ?? (() => `${deps.now().toString(36)}-${(idCounter += 1).toString(36)}-${Math.random().toString(36).slice(2, 8)}`);
  /** このタブの印（系譜の表のキー） */
  const tabId = newId();

  const readMeta = (): DeckSyncMeta | null => {
    try {
      return parseSyncMeta(st ? st.getItem(DECK_SYNC_KEY) : null);
    } catch {
      return null;
    }
  };
  /** このアカウントの記録に重ねて書く（別のアカウントの記録なら、作り直す） */
  const patchMeta = (userId: string, patch: Partial<DeckSyncMeta>) => {
    const cur = readMeta();
    const baseMeta: DeckSyncMeta =
      cur && cur.userId === userId
        ? cur
        : { userId, revision: 0, synced: null, storedBase: null, unconfirmed: null, legacyDirty: false };
    try {
      st?.setItem(DECK_SYNC_KEY, serializeSyncMeta({ ...baseMeta, ...patch, userId }));
    } catch {
      // 保存できなくても動く（次の起動で取り込みからやり直す。取り込みは何度送っても同じ）
    }
  };
  const readLineage = (): Lineage => {
    try {
      const v = JSON.parse((st && st.getItem(DECK_LINEAGE_KEY)) || 'null') as { tabs?: unknown } | null;
      const out: Lineage = {};
      const tabs = v?.tabs;
      if (tabs && typeof tabs === 'object' && !Array.isArray(tabs)) {
        for (const [k, n] of Object.entries(tabs as Record<string, unknown>)) {
          if (typeof n === 'number' && Number.isSafeInteger(n) && n > 0) out[k] = n;
        }
      }
      return out;
    } catch {
      return {};
    }
  };
  /** このタブが端末のデッキを書く（書く前に呼ぶ：ほかのタブは、デッキと系譜を続けて受け取る）。系譜が書けなければ、覚えも進めない */
  const stampWrite = () => {
    const stored = readLineage();
    const mine = myLineage ?? stored;
    const next = trimLineage({ ...mine, [tabId]: Math.max(lineageMax(stored), lineageMax(mine)) + 1 });
    try {
      st?.setItem(DECK_LINEAGE_KEY, JSON.stringify({ tabs: next }));
      myLineage = next;
    } catch {
      // 書けなくても動く（タブどうしの見分けが甘くなるだけ）
    }
  };
  /** 端末に保存されたデッキが、このタブのデッキの元（このタブが最後に書いた・読んだもの）を含んでいるか */
  const storedIncludesMine = () => (myLineage ? lineageIncludes(readLineage(), myLineage) : true);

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

  /** 控えに書く持ち主：その中身を最後に合わせたアカウント（記録がなければ不明） */
  const contentOwner = (): string | null => readMeta()?.userId ?? null;
  /**
   * 端末のデッキを控えにとる。カードがない・直前の同じ種類の控えと同じならとらない（どちらも成功）。
   * 書けなかった（容量など）ら false：呼ぶ側は、その内容を消す入れかえをしない
   */
  const backup = (prefix: string, local: LocalDecks, userId: string | null): boolean => {
    if (!hasAnyCards(local.slots)) return true;
    if (!st) return false;
    let remove: string[] = [];
    try {
      const keys = storageKeys();
      const last = latestBackupKey(keys, prefix);
      if (last) {
        const prev = parseDeckBackup(last, st.getItem(last));
        if (prev && sameLocalDecks(prev.decks, local)) return true;
      }
      const now = deps.now();
      const plan = planDeckBackup(keys, now, prefix);
      st.setItem(plan.key, JSON.stringify({ at: now, userId, active: local.active, slots: local.slots }));
      remove = plan.remove;
    } catch {
      return false;
    }
    try {
      for (const k of remove) st.removeItem(k);
    } catch {
      // 古い控えが消せなくても、新しい控えは書けた
    }
    return true;
  };

  const setLocal = (next: LocalDecks) => {
    stampWrite();
    deps.setLocal(next);
  };

  /** サーバーの内容を端末に入れる（違うときだけ。入れる直前に控え）。使用中の枠が変わったら一言を返す */
  /** 控えが書けなかったときは false（入れかえない：呼ぶ側は noBackup に） */
  const replaceLocal = (cloud: CloudDecks, rules: DeckRules, prefix: string): string | null | false => {
    const cur = deps.getLocal();
    const next = keepPresetMarks(cur, fromCloudDecks(cloud, rules.presets));
    if (sameLocalDecks(cur, next)) return null;
    if (!backup(prefix, cur, contentOwner())) return false;
    setLocal(next);
    return activeChangeNote(cur, next);
  };

  const cloudOf = (l: LocalDecks, rules: DeckRules, fallback: CloudDecks | null): CloudDecks => {
    const c = toCloudDecks(l, rules, fallback);
    return { active: c.active, slots: c.slots };
  };
  const storedNow = (): LocalDecks => deps.readStoredLocal() ?? deps.getLocal();

  /** このタブのデッキを、この revision の中身に合わせた（タブの元を覚え、記録も書く） */
  const adopt = (userId: string, cloud: CloudDeckSet) => {
    base = { userId, revision: cloud.revision };
    seen = { active: cloud.active, slots: cloud.slots };
    const cur = readMeta();
    const ownsStored = sameLocalDecks(storedNow(), deps.getLocal());
    patchMeta(userId, {
      revision: cloud.revision,
      synced: seen,
      unconfirmed: null,
      storedBase: ownsStored ? cloud.revision : cur && cur.userId === userId ? cur.storedBase : null,
    });
  };

  const join = (...parts: Array<string | null | undefined>) => parts.filter(Boolean).join(' ') || null;
  const saved = (...notes: Array<string | null | undefined>) => {
    if (tabNote) {
      tabNote = false;
      return deps.setStatus({ status: 'conflict', message: join(DECK_TAB_MESSAGE, ...notes) });
    }
    deps.setStatus({ status: 'saved', message: join('クラウドに保存済み', ...notes) });
  };
  /** 合わない枠があって、その枠は送らなかった（サーバーには前の内容のまま） */
  const partialNote = (problems: ReturnType<typeof toCloudDecks>['problems']) =>
    problems.length ? `一部のデッキは送れませんでした（サーバーには前の内容のまま）：${problemsText(problems)}` : null;
  const saveFail = (reason: string) => deps.setStatus({ status: 'error', message: `保存できませんでした：${reason}` });
  const readFail = (reason: string) =>
    deps.setStatus({ status: 'error', message: `クラウドのデッキを読めませんでした：${reason}（この端末のデッキで続けます）` });
  const conflictStatus = (msg: string, note: string | null) => {
    tabNote = false;
    deps.setStatus({ status: 'conflict', message: join(msg, note) });
  };
  /** タブの内容を控えにとって読み直したことを出す（端末保存のときは出さずに消す） */
  const showTabNote = () => {
    if (!tabNote) return;
    if (deps.isServerMode()) saved();
    else tabNote = false;
  };
  /** 控えが書けないので、サーバーの内容を入れなかった（このタブのデッキのまま。次の同期でまた確かめる） */
  const noBackup = () => {
    tabNote = false;
    deps.setStatus({ status: 'error', message: DECK_NO_BACKUP_MESSAGE });
  };
  const reasonOf = (json: unknown) => {
    const r = (json as { reason?: unknown } | null)?.reason;
    return typeof r === 'string' && r ? r : 'サーバーの返事が読めませんでした';
  };

  const schedule = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void sync('push');
    }, deps.pushDelayMs ?? DECK_PUSH_DELAY_MS);
  };

  /** ほかのタブが書いた端末のデッキを読み直す。このタブの内容が含まれていなければ、先に控えにとる */
  const reloadFromStorage = () => {
    const lineage = readLineage();
    const stored = deps.readStoredLocal();
    const mine = deps.getLocal();
    if (myLineage && sameLineage(lineage, myLineage)) {
      // このタブのあとに、だれも系譜を進めていない
      if (!stored || sameLocalDecks(stored, mine)) return; // 記録だけ変わった：このタブのデッキと元はそのまま
      // 見本の印だけが違う（前の版の画面は印を書かない）：書き戻さず、印のない中身を受け入れる
      if (sameLocalDecks(stored, mine, true)) {
        deps.reloadLocal();
        return;
      }
      // 系譜の印なしで本体が書きかえられた（前の版の画面がデッキ以外の保存で古いデッキを書いた、など）。
      // このタブのデッキがいちばん新しいので書き戻す。書かれていた内容は控えに（書けなければ何もしない）
      if (!backup(DECK_TAB_BACKUP_PREFIX, stored, contentOwner())) return;
      setLocal(mine);
      return;
    }
    const meta = readMeta();
    const id = deps.loadIdentity();
    const rules = deps.rules();
    if (!storedIncludesMine()) {
      const onServer = !!(rules && meta?.synced && sameCloudDecks(cloudOf(mine, rules, meta.synced), meta.synced));
      if (stored && !sameLocalDecks(mine, stored) && !onServer) {
        if (!backup(DECK_TAB_BACKUP_PREFIX, mine, contentOwner())) {
          // 控えをとれない：このタブの内容を消さないよう、読み直さない
          tabNote = false;
          deps.setStatus({ status: 'error', message: DECK_TAB_NO_BACKUP_MESSAGE });
          return;
        }
        tabNote = true;
      }
    }
    deps.reloadLocal();
    myLineage = readLineage();
    if (meta && id && meta.userId === id.userId) {
      base = { userId: id.userId, revision: meta.storedBase ?? meta.revision };
      seen = rules ? cloudOf(deps.getLocal(), rules, meta.synced) : null;
    } else {
      base = null;
      seen = null;
    }
  };

  /** 1回の同期。identity・rules は最初に取ったものを最後まで使う。取り消された・アカウントが変わったら、何も書かずにやめる */
  async function run(trigger: 'start' | 'push', myGen: number, phase: Phase) {
    const id = deps.loadIdentity();
    if (!id) return saveFail('この端末のサーバーの記録が見つかりません');
    const rules = deps.rules();
    if (!rules) return;
    /** 取り消されていない・アカウントが同じ。取り消されていないのに変わっていたら（ほかのタブの引き継ぎなど）覚える（終わったら合わせ直す） */
    const alive = () => {
      if (myGen !== gen) return false;
      if (deps.isServerMode() && deps.loadIdentity()?.userId === id.userId) return true;
      phase.stale = true;
      return false;
    };
    if (myLineage === null) myLineage = readLineage();
    if (missed) {
      missed = false;
      reloadFromStorage();
    }
    const seq = editSeq;
    const meta = readMeta();

    /** サーバーの内容を入れたあと、端末の送る形がまだ違えば（使用中の見本など）続けて送る */
    const followUp = (cloud: CloudDecks) => {
      if (sameCloudDecks(cloudOf(deps.getLocal(), rules, cloud), cloud)) return;
      if (!timer) schedule();
      deps.setStatus({ status: 'saving', message: null });
    };

    const doImport = async (): Promise<void> => {
      phase.write = true;
      // 合わない枠・見本の枠は null（取り込みは何も消さない）
      const sent = toCloudDecks(deps.getLocal(), rules, null, false);
      const r = await deps.api.import(id, { active: sent.active, slots: sent.slots });
      if (!alive()) return;
      const cloud = parseCloudDeckSet(r.json);
      if (!cloud) return saveFail(reasonOf(r.json));
      const skipped = (r.json as { skipped?: unknown }).skipped;
      const skippedNote =
        typeof skipped === 'number' && skipped > 0 ? `（空き枠がなく入らなかったデッキ${skipped}個は、この端末の控えに残しました）` : null;
      const problemNote = sent.problems.length ? `（送れなかったデッキは控えに残しました：${problemsText(sent.problems)}）` : null;
      switch (decideAfterImport(sent, cloud, editSeq !== seq)) {
        case 'apply': {
          // 送れなかった枠・入らなかった枠は、入れかえる前の控えに残る
          const note = replaceLocal(cloud, rules, DECK_BACKUP_PREFIX);
          if (note === false) return noBackup();
          adopt(id.userId, cloud);
          saved(skippedNote, problemNote, note);
          return followUp(cloud);
        }
        case 'keepAndPush':
          // サーバーには送ったデッキだけ：端末の今の内容（読み込み中に変えたもの）を残し、続けて送る
          adopt(id.userId, cloud);
          if (!timer) schedule();
          return deps.setStatus({ status: 'saving', message: null });
        case 'conflict': {
          const note = replaceLocal(cloud, rules, DECK_CONFLICT_BACKUP_PREFIX);
          if (note === false) return noBackup();
          adopt(id.userId, cloud);
          return conflictStatus(DECK_INFLIGHT_MESSAGE, note);
        }
      }
    };

    /** サーバーが先に進んでいて、このタブにも送っていない内容があるとき */
    const takeNewer = async (cloud: CloudDeckSet, retried: boolean): Promise<void> => {
      const m = readMeta();
      const fallback = m && m.userId === id.userId ? m.synced : null;
      const local = cloudOf(deps.getLocal(), rules, fallback);
      const stored = cloudOf(storedNow(), rules, fallback);
      const known = retried
        ? { stored }
        : { stored, seen, unconfirmed: m && m.userId === id.userId ? m.unconfirmed : null };
      switch (resolveNewerCloud(local, cloud, known)) {
        case 'adopt':
          adopt(id.userId, cloud);
          return saved();
        case 'loadStored': {
          // ほかのタブの保存：このタブが遅れていただけ。端末の最新（＝サーバー）を読む
          const note = replaceLocal(cloud, rules, DECK_BACKUP_PREFIX);
          if (note === false) return noBackup();
          adopt(id.userId, cloud);
          return saved(note);
        }
        case 'retry':
          adopt(id.userId, cloud);
          return doPut(true);
        case 'conflict': {
          const note = replaceLocal(cloud, rules, DECK_CONFLICT_BACKUP_PREFIX);
          if (note === false) return noBackup();
          adopt(id.userId, cloud);
          return conflictStatus(DECK_CONFLICT_MESSAGE, note);
        }
      }
    };

    const doPut = async (retried = false): Promise<void> => {
      phase.write = true;
      if (!base || base.userId !== id.userId) return doGet();
      const putSeq = editSeq;
      const m = readMeta();
      const fallback = m && m.userId === id.userId ? m.synced : null;
      const sent = toCloudDecks(deps.getLocal(), rules, fallback);
      const body = { active: sent.active, slots: sent.slots };
      const problemNote = partialNote(sent.problems);
      const done = () => (problemNote ? deps.setStatus({ status: 'error', message: problemNote }) : saved());
      // 送るものがない（覚えている中身と同じ）
      if (m && m.userId === id.userId && m.synced && m.revision === base.revision && sameCloudDecks(body, m.synced)) return done();
      let r: Awaited<ReturnType<DeckSyncApi['put']>>;
      try {
        r = await deps.api.put(id, { ...body, baseRevision: base.revision });
      } catch (e) {
        // 届いたかどうか分からない：その内容がサーバーにあれば、次は（どのタブでも）この端末の保存とみなす
        if (myGen === gen) patchMeta(id.userId, { unconfirmed: body });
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
      adopt(id.userId, out.set);
      // 送っている間にまた変えていたら、そのまま（待っている送信がもう一度送る）
      if (editSeq !== putSeq) return;
      const fixed = reflectSavedNames(deps.getLocal(), out.set, sent.problems.map((p) => p.slot));
      if (fixed) {
        setLocal(fixed);
        adopt(id.userId, out.set);
      }
      done();
    };

    const doGet = async (): Promise<void> => {
      phase.write = false;
      const r = await deps.api.get(id);
      if (!alive()) return;
      const cloud = parseCloudDeckSet(r.json);
      if (!cloud) return readFail(reasonOf(r.json));
      if (editSeq !== seq) return; // 読んでいる間に変えた：待っている送信にまかせる（そのときもう一度 get から）
      const m = readMeta();
      if (!m || m.userId !== id.userId) return doImport(); // ほかのタブが記録を消した（引き継ぎなど）
      const stored = cloudOf(storedNow(), rules, m.synced);
      switch (decideAfterGet(m.revision, cloud.revision, hasUnsentChanges(stored, cloud, m))) {
        case 'none': {
          adopt(id.userId, cloud);
          // 送るものはないが、合わない枠があればそう言う（その枠はサーバーには前の内容のまま）
          const note = partialNote(toCloudDecks(deps.getLocal(), rules, cloud).problems);
          if (note && !tabNote) return deps.setStatus({ status: 'error', message: note });
          return saved();
        }
        case 'apply': {
          const note = replaceLocal(cloud, rules, DECK_BACKUP_PREFIX);
          if (note === false) return noBackup();
          adopt(id.userId, cloud);
          saved(note);
          return followUp(cloud);
        }
        case 'conflict':
          return takeNewer(cloud, false);
        case 'push':
          // 端末のデッキは記録の storedBase から作られた。その revision で送る（違えばサーバーが競合を返す）
          base = { userId: id.userId, revision: m.storedBase ?? m.revision };
          seen = base.revision === cloud.revision ? { active: cloud.active, slots: cloud.slots } : null;
          return doPut();
        case 'reimport':
          return doImport();
      }
    };

    const plan = planDeckSync(meta, id.userId, trigger, base);
    if (plan === 'import') return doImport();
    if (plan === 'put') return doPut();
    return doGet();
  }

  /** navigator.locks で包む。locks が使えない・失敗したら、そのまま動かす */
  const withLock = async (fn: () => Promise<void>) => {
    if (!deps.lock) return fn();
    let entered = false;
    try {
      return await deps.lock(() => {
        entered = true;
        return fn();
      });
    } catch (e) {
      if (entered) throw e;
      return fn();
    }
  };

  function cancel() {
    gen += 1;
    if (timer) clearTimeout(timer);
    timer = null;
    queued = null;
    base = null;
    seen = null;
    hiddenSent = false;
    tabNote = false;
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
    const phase: Phase = { write: trigger === 'push', stale: false };
    deps.setStatus({ status: 'saving', message: null });
    running = withLock(async () => {
      try {
        await run(trigger, myGen, phase);
      } catch (e) {
        if (myGen !== gen) return;
        // つながらない：端末で続ける。次に変えたとき・次の起動でまた送る
        const msg = e instanceof Error && e.message ? e.message : OFFLINE;
        if (phase.write) saveFail(`${msg}（この端末には残っています）`);
        else readFail(msg);
      }
    }).finally(() => {
      running = null;
      const q = queued;
      queued = null;
      // 途中でアカウントが変わった・端末保存になった（ほかのタブの引き継ぎ・登録を外すなど）。「保存中」のまま止めない
      const restart = phase.stale && myGen === gen;
      if (q && !timer) void sync(q);
      else if (restart && !timer && deps.isServerMode() && deps.loadIdentity()) void sync('start');
      else if (!timer) {
        if (restart) deps.setStatus({ status: 'idle', message: null });
        if (missed) {
          // 同期中にほかのタブが書いた：今読み直す
          missed = false;
          reloadFromStorage();
          showTabNote();
        }
      }
    });
    return running;
  }

  return {
    sync,
    /** 端末でデッキを変える（保存の前に呼ぶ）：系譜の印を付け、サーバー保存なら 600ms まとめて送る */
    noteEdit() {
      editSeq += 1;
      stampWrite();
      // 端末に保存するデッキは、このタブの元の revision から作られる（ほかのタブが読み直したときの baseRevision）
      if (base) {
        const m = readMeta();
        if (m && m.userId === base.userId && m.storedBase !== base.revision) patchMeta(base.userId, { storedBase: base.revision });
      }
      if (!deps.isServerMode()) return;
      schedule();
      deps.setStatus({ status: 'saving', message: null });
    },
    /** 端末のデッキを、編集ではなく書く（起動時の見本の手入れなど）：系譜の印だけ付ける（保存の前に呼ぶ） */
    noteWrite() {
      stampWrite();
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
    /** ほかのタブが localStorage を書いた（storage イベント） */
    storageChanged(key: string | null, saveKey: string) {
      if (key !== null && key !== DECK_SYNC_KEY && key !== saveKey && key !== DECK_LINEAGE_KEY) return;
      // 送信待ち・同期中は、あとで読み直す（そのとき、このタブの内容が含まれていなければ控えにとる）
      if (timer || running) {
        missed = true;
        return;
      }
      // 記録・系譜だけの知らせでは読み直さない：ブラウザによっては、系譜の知らせの時点でデッキ本体がまだ前のままに見える。
      // そこで読み直すと古いデッキを読み、系譜だけ進んで、本体の知らせを見落とす。本体（または全部消えた）の知らせで読み直す
      if (key === DECK_SYNC_KEY || key === DECK_LINEAGE_KEY) return;
      reloadFromStorage();
      showTabNote();
    },
    /** ページを閉じる：待っている送信があれば、返事を待たずに送る（keepalive）。送れないときは待ちを残す */
    flushOnHide() {
      if (!timer || running || !deps.isServerMode()) return;
      const id = deps.loadIdentity();
      const rules = deps.rules();
      const meta = readMeta();
      if (!id || !rules || !meta || meta.userId !== id.userId || !base || base.userId !== id.userId) return;
      const sent = toCloudDecks(deps.getLocal(), rules, meta.synced);
      clearTimeout(timer);
      timer = null;
      hiddenSent = true;
      const body = { active: sent.active, slots: sent.slots };
      // 返事は受け取れない：この内容がサーバーにあれば、どのタブでも「この端末の送信」とみなす
      patchMeta(id.userId, { unconfirmed: body });
      deps.api.put(id, { ...body, baseRevision: base.revision }, true).catch(() => undefined);
    },
    /** bfcache から戻った（pageshow persisted）：keepalive で送っていたら、確かめ直す */
    resumeAfterShow() {
      if (!hiddenSent) return;
      hiddenSent = false;
      if (deps.isServerMode()) schedule();
    },
    /** 控えの一覧（読み込み・競合・ほかのタブ、新しい順） */
    listBackups(): DeckBackupEntry[] {
      if (!st) return [];
      const keys = storageKeys().filter(
        (k) => k.startsWith(DECK_BACKUP_PREFIX) || k.startsWith(DECK_CONFLICT_BACKUP_PREFIX) || k.startsWith(DECK_TAB_BACKUP_PREFIX)
      );
      return sortDeckBackups(keys.map((k) => parseDeckBackup(k, st.getItem(k))));
    },
    /**
     * 控えから戻す内容（戻す前の今の内容を控えにとる）。戻すのは呼ぶ側（ふつうの編集として）。
     * gone＝控えがもうない（ほかのタブの新しい控えに押し出された など）、full＝今の内容を控えにとれない（容量）
     */
    takeBackup(key: string): { ok: true; decks: LocalDecks } | { ok: false; reason: 'gone' | 'full' } {
      const entry = st ? parseDeckBackup(key, st.getItem(key)) : null;
      if (!entry) return { ok: false, reason: 'gone' };
      // 今の内容を控えにとれなければ戻さない（今の内容が消えるので）
      if (!backup(DECK_BACKUP_PREFIX, deps.getLocal(), contentOwner())) return { ok: false, reason: 'full' };
      return { ok: true, decks: entry.decks };
    },
    /** テスト用：今の内部の状態 */
    debugState: () => ({ base, seen, pending: timer !== null, running: running !== null, editSeq, missed }),
  };
}

export type DeckSync = ReturnType<typeof createDeckSync>;
