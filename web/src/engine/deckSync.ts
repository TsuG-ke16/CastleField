// マイデッキ（4枠）とサーバーの「クラウドのデッキ」を合わせるための、純粋な部品。
// 通信は deckSyncClient.ts、いつ呼ぶかは stores/useAppStore.ts。ここは形の変換と「どうするか」の判断だけ。
// サーバーの決まり：rust/server/src/decks.rs（docs/v2-redesign/08-server-wallet.md「クラウドのデッキ」・docs/accounts.md「端末のデッキとの関係」）

/** 枠の数（サーバーの DECK_SLOTS と同じ） */
export const DECK_SLOT_COUNT = 4;
/** v2 のマイデッキは王国のデッキとして送る（ほかのモードは送らない） */
export const DECK_SYNC_MODE = 'kingdom';
/** 変えてから送るまで待つ時間（まとめて送る） */
export const DECK_PUSH_DELAY_MS = 600;
/** 同期の記録（どのアカウントと、どの revision まで合わせたか・未送信の変更があるか） */
export const DECK_SYNC_KEY = 'castlefield_v2_deck_sync';
/** 上書きする前の端末のデッキの控え。キーは この接頭辞 + 時刻（ミリ秒・13桁ゼロ埋め） */
export const DECK_BACKUP_PREFIX = 'castlefield_v2_deck_backup_';
/** 控えは最新いくつまで残すか */
export const DECK_BACKUP_KEEP = 3;

/** 端末（v2）の1枠：カードID → 枚数 */
export interface LocalDeckSlot {
  name: string;
  cards: Record<string, number>;
}

/** サーバーの1枠：カードID → 枚数（list） */
export interface CloudDeck {
  name: string;
  list: Record<string, number>;
}

export interface CloudDeckSet {
  active: number;
  slots: Array<CloudDeck | null>;
  revision: number;
}

export interface DeckSyncMeta {
  /** 最後に合わせたアカウント（'' はまだどれとも合わせていない） */
  userId: string;
  /** そのとき知ったサーバーの revision */
  revision: number;
  /** 端末に、まだサーバーへ送っていない変更がある */
  dirty: boolean;
}

export const defaultDeckName = (i: number): string => `デッキ${i + 1}`;

/** 枚数の表から、1以上の整数の枚数だけを残す */
function cleanCounts(src: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!src || typeof src !== 'object' || Array.isArray(src)) return out;
  for (const [k, v] of Object.entries(src as Record<string, unknown>)) {
    if (typeof v === 'number' && Number.isInteger(v) && v >= 1) out[k] = v;
  }
  return out;
}

const totalOf = (cards: Record<string, number>): number => Object.values(cards).reduce((a, b) => a + b, 0);

/** どこかの枠にカードが入っているか（控えをとる意味があるか） */
export function hasAnyCards(slots: LocalDeckSlot[]): boolean {
  return slots.some((s) => s && totalOf(cleanCounts(s.cards)) > 0);
}

/**
 * 端末の4枠 → サーバーに送る形。カードが1枚もない枠は null（サーバーは0枚のデッキを断るため）。
 * 名前は前後の空白を取り、空なら「デッキN」
 */
export function toCloudDecks(slots: LocalDeckSlot[], active: number): { active: number; slots: Array<CloudDeck | null> } {
  const out: Array<CloudDeck | null> = [];
  for (let i = 0; i < DECK_SLOT_COUNT; i += 1) {
    const s = slots[i];
    const list = cleanCounts(s?.cards);
    if (!s || totalOf(list) === 0) {
      out.push(null);
      continue;
    }
    const name = (typeof s.name === 'string' ? s.name.trim() : '') || defaultDeckName(i);
    out.push({ name, list });
  }
  const a = Number.isInteger(active) && active >= 0 && active < DECK_SLOT_COUNT ? active : 0;
  return { active: a, slots: out };
}

/** サーバーの形 → 端末の4枠。null の枠は「デッキN」の空のデッキ */
export function fromCloudDecks(set: Pick<CloudDeckSet, 'active' | 'slots'>): { active: number; slots: LocalDeckSlot[] } {
  const slots: LocalDeckSlot[] = [];
  for (let i = 0; i < DECK_SLOT_COUNT; i += 1) {
    const d = set.slots[i];
    if (!d) {
      slots.push({ name: defaultDeckName(i), cards: {} });
      continue;
    }
    slots.push({ name: (typeof d.name === 'string' && d.name.trim()) || defaultDeckName(i), cards: cleanCounts(d.list) });
  }
  const active = Number.isInteger(set.active) && set.active >= 0 && set.active < DECK_SLOT_COUNT ? set.active : 0;
  return { active, slots };
}

/** サーバーの返事（get・put・import の成功）から、デッキの組を取り出す。形が違えば null */
export function parseCloudDeckSet(json: unknown): CloudDeckSet | null {
  if (!json || typeof json !== 'object') return null;
  const j = json as Record<string, unknown>;
  if (j.ok !== true || !Array.isArray(j.slots) || typeof j.revision !== 'number' || !Number.isInteger(j.revision)) return null;
  const slots: Array<CloudDeck | null> = [];
  for (let i = 0; i < DECK_SLOT_COUNT; i += 1) {
    const d = j.slots[i] as Record<string, unknown> | null | undefined;
    if (!d || typeof d !== 'object' || typeof d.name !== 'string') {
      slots.push(null);
      continue;
    }
    slots.push({ name: d.name, list: cleanCounts(d.list) });
  }
  const active = typeof j.active === 'number' && Number.isInteger(j.active) ? j.active : 0;
  return { active, slots, revision: j.revision };
}

/** localStorage の同期の記録を読む（壊れていれば null） */
export function parseSyncMeta(raw: string | null): DeckSyncMeta | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<DeckSyncMeta> | null;
    if (!v || typeof v !== 'object') return null;
    return {
      userId: typeof v.userId === 'string' ? v.userId : '',
      revision: typeof v.revision === 'number' && Number.isInteger(v.revision) && v.revision >= 0 ? v.revision : 0,
      dirty: v.dirty === true,
    };
  } catch {
    return null;
  }
}

/**
 * まず何をするか。
 * - import：この端末で、このアカウントとまだ合わせたことがない（端末のデッキを取り込んでから、サーバーの内容を入れる）
 * - put：合わせたことがあり、変えたので送る（baseRevision は覚えている revision）
 * - get：合わせたことがあり、起動したので読む（そのあと decideAfterGet）
 */
export function planDeckSync(meta: DeckSyncMeta | null, userId: string, trigger: 'start' | 'push'): 'import' | 'put' | 'get' {
  if (!meta || !meta.userId || meta.userId !== userId) return 'import';
  if (trigger === 'push' && meta.dirty) return 'put';
  return 'get';
}

/**
 * get のあと、どうするか。
 * - apply：サーバーの方が新しく、端末に未送信の変更はない → サーバーの内容を端末に入れる
 * - conflict：サーバーの方が新しく、端末にも未送信の変更がある → 端末の内容を控えにとって、サーバーの内容を入れる
 * - push：サーバーは知っているとおりで、端末に未送信の変更がある → 送る
 * - none：同じ
 * - reimport：サーバーの revision が覚えているものより古い（サーバーの記録が消えた・別のサーバー）→ 何も消さない取り込みからやり直す
 */
export function decideAfterGet(meta: DeckSyncMeta, serverRevision: number): 'apply' | 'conflict' | 'push' | 'none' | 'reimport' {
  if (serverRevision < meta.revision) return 'reimport';
  if (serverRevision > meta.revision) return meta.dirty ? 'conflict' : 'apply';
  return meta.dirty ? 'push' : 'none';
}

export type PutOutcome =
  | { kind: 'saved'; set: CloudDeckSet }
  | { kind: 'conflict'; revision: number | null }
  | { kind: 'rejected'; reason: string };

/** put の返事の読み分け。conflict は 200 の `{ ok:false, conflict:true }` でも 409 でも */
export function classifyPutResult(status: number, json: unknown): PutOutcome {
  const j = (json && typeof json === 'object' ? json : {}) as Record<string, unknown>;
  if (j.conflict === true || status === 409) {
    return { kind: 'conflict', revision: typeof j.revision === 'number' ? j.revision : null };
  }
  const set = parseCloudDeckSet(json);
  if (set) return { kind: 'saved', set };
  const reason = typeof j.reason === 'string' && j.reason ? j.reason : 'サーバーが受け付けませんでした';
  return { kind: 'rejected', reason };
}

/** 控えのキー（時刻を13桁にそろえて、文字の並びが時刻の並びになるように） */
export function deckBackupKey(now: number): string {
  return `${DECK_BACKUP_PREFIX}${String(Math.max(0, Math.floor(now))).padStart(13, '0')}`;
}

/** 新しい控えを書くキーと、最新 DECK_BACKUP_KEEP 個を残すために消すキー */
export function planDeckBackup(existingKeys: string[], now: number): { key: string; remove: string[] } {
  const key = deckBackupKey(now);
  const all = Array.from(new Set([...existingKeys.filter((k) => k.startsWith(DECK_BACKUP_PREFIX)), key])).sort();
  return { key, remove: all.slice(0, Math.max(0, all.length - DECK_BACKUP_KEEP)) };
}

