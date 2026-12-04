// マイデッキ（4枠）とサーバーの「クラウドのデッキ」を合わせるための、純粋な部品。
// 通信は deckSyncClient.ts、流れ（いつ・どの順で呼ぶか）は deckSyncRunner.ts、つなぎは stores/useAppStore.ts。
// ここは形の変換と「どうするか」の判断だけ（localStorage・fetch・時刻に触らない）。
// サーバーの決まり：rust/server/src/decks.rs（docs/v2-redesign/08-server-wallet.md「クラウドのデッキ」・docs/accounts.md「端末のデッキとの関係」）

/** 枠の数（サーバーの DECK_SLOTS と同じ） */
export const DECK_SLOT_COUNT = 4;
/** デッキ名の長さの上限（サーバーの MAX_DECK_NAME と同じ。文字＝コードポイントで数える） */
export const DECK_NAME_MAX = 24;
/** 1種類の枚数の上限・デッキの合計の上限（サーバーの clean_slots と同じ） */
export const DECK_CARD_MAX = 99;
export const DECK_TOTAL_MAX = 300;
/** v2 のマイデッキは王国のデッキとして送る（ほかのモードは送らない） */
export const DECK_SYNC_MODE = 'kingdom';
/** 変えてから送るまで待つ時間（まとめて送る） */
export const DECK_PUSH_DELAY_MS = 600;
/** 同期の記録（どのアカウントと、どの revision まで合わせたか・未送信の変更があるか） */
export const DECK_SYNC_KEY = 'castlefield_v2_deck_sync';
/** 上書きする前の端末のデッキの控え（取り込み・サーバーの新しい内容を入れるとき）。キーは 接頭辞 + 時刻（ミリ秒・13桁ゼロ埋め） */
export const DECK_BACKUP_PREFIX = 'castlefield_v2_deck_backup_';
/** 競合（ほかの端末で変わっていた）で上書きする前の控え。ふつうの控えに押し出されないよう別に数える */
export const DECK_CONFLICT_BACKUP_PREFIX = 'castlefield_v2_deck_conflict_';
/** 控えは種類ごとに最新いくつまで残すか */
export const DECK_BACKUP_KEEP = 3;
/** 枠ごとの見本デッキ（data/decks.json のキー。起動時に空の枠へ入れるものと同じ） */
export const DECK_SLOT_PRESETS = ['costBalance', 'costAssault', 'costDefense', 'costSpell'] as const;

export const DECK_CONFLICT_MESSAGE = 'ほかの端末で変わっていたので、サーバーのデッキを読み込みました（この端末の内容は控えに残しました）';
export const DECK_INFLIGHT_MESSAGE = 'サーバーのデッキを読み込みました（読み込み中に変えた内容は控えに残しました）';

/** 端末（v2）の1枠：カードID → 枚数 */
export interface LocalDeckSlot {
  name: string;
  cards: Record<string, number>;
}

export interface LocalDecks {
  active: number;
  slots: LocalDeckSlot[];
}

/** サーバーの1枠：カードID → 枚数（list） */
export interface CloudDeck {
  name: string;
  list: Record<string, number>;
}

export interface CloudDecks {
  active: number;
  slots: Array<CloudDeck | null>;
}

export interface CloudDeckSet extends CloudDecks {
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

/** 送るときに使う data の決まり（知っているカード・枠ごとの見本） */
export interface DeckRules {
  /** data/cards.json のカードID。null なら確かめない */
  knownCards: ReadonlySet<string> | null;
  /** 枠ごとの見本デッキのカード（DECK_SLOT_PRESETS の順）。ない枠は null */
  presets: Array<Record<string, number> | null>;
}

/** マイデッキとクラウドの同期のようす（お財布をサーバーに保存しているときだけ動く。デッキ画面に小さく出す） */
export interface DeckSyncStatus {
  status: 'idle' | 'saving' | 'saved' | 'error' | 'conflict';
  message: string | null;
}

export const defaultDeckName = (i: number): string => `デッキ${i + 1}`;

const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

// Rust の char::is_control（一般カテゴリ Cc）と str::trim（White_Space）に合わせる
const CONTROL_RE = /\p{Cc}/gu;
const TRIM_RE = /^\p{White_Space}+|\p{White_Space}+$/gu;

/**
 * デッキ名をサーバーの clean_slots と同じ手順で直す：制御文字→空白、前後の空白を取る、24文字まで。
 * 空になったら「デッキN」（サーバーは空の名前を断るため）
 */
export function cleanDeckName(raw: unknown, i: number): string {
  const s = typeof raw === 'string' ? raw : '';
  const trimmed = s.replace(CONTROL_RE, ' ').replace(TRIM_RE, '');
  const cut = Array.from(trimmed).slice(0, DECK_NAME_MAX).join('');
  return cut || defaultDeckName(i);
}

/** 1枠を送る形に直す。none＝送らない（空・見本のまま）、bad＝決まりに合わない（送らない。理由つき） */
export function cleanSlotForCloud(
  slot: unknown,
  i: number,
  rules: DeckRules
): { kind: 'deck'; deck: CloudDeck } | { kind: 'none' } | { kind: 'bad'; reason: string } {
  if (slot === null || slot === undefined) return { kind: 'none' };
  if (!isPlainObject(slot) || !isPlainObject(slot.cards)) return { kind: 'bad', reason: 'デッキの形が正しくありません' };
  const list: Record<string, number> = {};
  let total = 0;
  for (const [k, v] of Object.entries(slot.cards)) {
    if (v === 0) continue; // 0枚は入っていないのと同じ
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > DECK_CARD_MAX) {
      return { kind: 'bad', reason: 'カードの枚数が正しくありません' };
    }
    if (rules.knownCards && !rules.knownCards.has(k)) return { kind: 'bad', reason: '知らないカードが入っています' };
    list[k] = v;
    total += v;
  }
  if (total === 0) return { kind: 'none' };
  if (total > DECK_TOTAL_MAX) return { kind: 'bad', reason: 'デッキの枚数が正しくありません' };
  const name = cleanDeckName(slot.name, i);
  const preset = rules.presets[i];
  if (preset && name === defaultDeckName(i) && sameCounts(list, preset)) return { kind: 'none' };
  return { kind: 'deck', deck: { name, list } };
}

/**
 * 端末の4枠 → サーバーに送る形。空の枠・見本のままの枠・決まりに合わない枠は null（送らない）。
 * 決まりに合わない枠は problems に入れる（put では送る前に止める。import は null のまま送る＝何も消さない）。
 * active はサーバーと同じく、デッキのある枠を指さなければ最初のデッキのある枠（なければ 0）
 */
export function toCloudDecks(
  local: LocalDecks,
  rules: DeckRules
): CloudDecks & { problems: Array<{ slot: number; name: string; reason: string }> } {
  const slots: Array<CloudDeck | null> = [];
  const problems: Array<{ slot: number; name: string; reason: string }> = [];
  const src = Array.isArray(local.slots) ? local.slots : [];
  for (let i = 0; i < DECK_SLOT_COUNT; i += 1) {
    const r = cleanSlotForCloud(src[i], i, rules);
    if (r.kind === 'deck') slots.push(r.deck);
    else {
      slots.push(null);
      if (r.kind === 'bad') {
        const raw = src[i] as { name?: unknown } | undefined;
        problems.push({ slot: i, name: cleanDeckName(raw?.name, i), reason: r.reason });
      }
    }
  }
  return { active: cloudActive(local.active, slots), slots, problems };
}

function cloudActive(active: unknown, slots: Array<CloudDeck | null>): number {
  if (typeof active === 'number' && Number.isInteger(active) && slots[active]) return active;
  const first = slots.findIndex((d) => d !== null);
  return first >= 0 ? first : 0;
}

/** サーバーの形 → 端末の4枠。null の枠は「デッキN」の見本デッキ（起動時に空の枠へ入れるものと同じ。見本は送らない） */
export function fromCloudDecks(set: CloudDecks, presets: DeckRules['presets'] = []): LocalDecks {
  const slots: LocalDeckSlot[] = [];
  for (let i = 0; i < DECK_SLOT_COUNT; i += 1) {
    const d = set.slots[i];
    if (!d) slots.push({ name: defaultDeckName(i), cards: { ...(presets[i] ?? {}) } });
    else slots.push({ name: cleanDeckName(d.name, i), cards: positiveCounts(d.list) });
  }
  const active = Number.isInteger(set.active) && set.active >= 0 && set.active < DECK_SLOT_COUNT ? set.active : 0;
  return { active, slots };
}

function positiveCounts(src: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!isPlainObject(src)) return out;
  for (const [k, v] of Object.entries(src)) {
    if (typeof v === 'number' && Number.isInteger(v) && v >= 1) out[k] = v;
  }
  return out;
}

function sameCounts(a: Record<string, number>, b: Record<string, number>): boolean {
  const ka = Object.keys(a).filter((k) => a[k] > 0);
  const kb = Object.keys(b).filter((k) => b[k] > 0);
  return ka.length === kb.length && ka.every((k) => a[k] === b[k]);
}

const sameCloudDeck = (a: CloudDeck | null | undefined, b: CloudDeck | null | undefined): boolean =>
  !a || !b ? !a && !b : a.name === b.name && sameCounts(a.list, b.list);

/** 2つのクラウドの形の枠が同じか（並び・名前・枚数。active は見ない） */
export function sameCloudSlots(a: Pick<CloudDecks, 'slots'>, b: Pick<CloudDecks, 'slots'>): boolean {
  for (let i = 0; i < DECK_SLOT_COUNT; i += 1) if (!sameCloudDeck(a.slots[i], b.slots[i])) return false;
  return true;
}

/** 2つのクラウドの形が同じか（枠と active） */
export function sameCloudDecks(a: CloudDecks, b: CloudDecks): boolean {
  return a.active === b.active && sameCloudSlots(a, b);
}

/** 端末の4枠どうしが同じか（名前・枚数・使用中の枠） */
export function sameLocalDecks(a: LocalDecks, b: LocalDecks): boolean {
  if (a.active !== b.active) return false;
  for (let i = 0; i < DECK_SLOT_COUNT; i += 1) {
    const x = a.slots[i];
    const y = b.slots[i];
    if (!x || !y) {
      if (x || y) return false;
      continue;
    }
    if (x.name !== y.name || !sameCounts(positiveCounts(x.cards), positiveCounts(y.cards))) return false;
  }
  return true;
}

/** どこかの枠にカードが入っているか（控えをとる意味があるか） */
export function hasAnyCards(slots: unknown): boolean {
  return Array.isArray(slots) && slots.some((s) => isPlainObject(s) && Object.keys(positiveCounts(s.cards)).length > 0);
}

/** サーバーの返事（get・put・import の成功）から、デッキの組を取り出す。形が違えば null */
export function parseCloudDeckSet(json: unknown): CloudDeckSet | null {
  if (!isPlainObject(json)) return null;
  if (json.ok !== true || !Array.isArray(json.slots)) return null;
  const rev = json.revision;
  if (typeof rev !== 'number' || !Number.isInteger(rev) || rev < 0) return null;
  const slots: Array<CloudDeck | null> = [];
  for (let i = 0; i < DECK_SLOT_COUNT; i += 1) {
    const d = json.slots[i];
    if (!isPlainObject(d) || typeof d.name !== 'string') {
      slots.push(null);
      continue;
    }
    const list = positiveCounts(d.list);
    slots.push(Object.keys(list).length ? { name: d.name, list } : null);
  }
  const a = json.active;
  const active = typeof a === 'number' && Number.isInteger(a) && a >= 0 && a < DECK_SLOT_COUNT ? a : 0;
  return { active, slots, revision: rev };
}

/** localStorage の同期の記録を読む（壊れていれば null） */
export function parseSyncMeta(raw: string | null): DeckSyncMeta | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as unknown;
    if (!isPlainObject(v)) return null;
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
 * - put：変えたので送る。baseRevision は「このタブが最後に合わせた revision」（tabRevision）。
 *   このタブがまだ合わせていない（null）なら、ほかのタブの変更を黙って消さないよう、先に get
 * - get：起動・切りかえ（そのあと decideAfterGet）
 */
export function planDeckSync(
  meta: DeckSyncMeta | null,
  userId: string,
  trigger: 'start' | 'push',
  tabRevision: number | null
): 'import' | 'put' | 'get' {
  if (!meta || !meta.userId || meta.userId !== userId) return 'import';
  if (trigger === 'push' && meta.dirty && tabRevision !== null) return 'put';
  return 'get';
}

/**
 * get のあと、どうするか。
 * - apply：サーバーの方が新しく、端末に未送信の変更はない → サーバーの内容を端末に入れる
 * - conflict：サーバーの方が新しく、端末にも未送信の変更がある → resolveNewerCloud で決める
 * - push：サーバーは知っているとおりで、端末に未送信の変更がある → 送る
 * - none：同じ
 * - reimport：サーバーの revision が覚えているものより古い（サーバーの記録が消えた・別のサーバー）→ 何も消さない取り込みからやり直す
 */
export function decideAfterGet(meta: DeckSyncMeta, serverRevision: number): 'apply' | 'conflict' | 'push' | 'none' | 'reimport' {
  if (serverRevision < meta.revision) return 'reimport';
  if (serverRevision > meta.revision) return meta.dirty ? 'conflict' : 'apply';
  return meta.dirty ? 'push' : 'none';
}

/**
 * 端末に未送信の変更があるのに、サーバーが先に進んでいたとき。
 * - adopt：サーバーの内容が今の端末と同じ（返事が届かなかった自分の保存など）→ revision だけ覚える。競合と言わない
 * - retry：サーバーの内容が、返事の届かなかった自分の送信と同じ → その revision を元に、今の端末の内容を送り直す
 * - conflict：本当にほかの端末で変わっていた → 端末の内容を控えにとって、サーバーの内容を入れる
 */
export function resolveNewerCloud(
  localAsCloud: CloudDecks,
  cloud: CloudDecks,
  unconfirmedSent: CloudDecks | null
): 'adopt' | 'retry' | 'conflict' {
  if (sameCloudDecks(localAsCloud, cloud)) return 'adopt';
  if (unconfirmedSent && sameCloudDecks(unconfirmedSent, cloud)) return 'retry';
  return 'conflict';
}

/**
 * 取り込み（import）の返事が来たとき。送った時点から端末で変えていたか（edited）で分ける。
 * - apply：変えていない → サーバーの内容を入れる
 * - keepAndPush：変えていたが、サーバーの結果は送ったものと同じ → 端末の今の内容を残して、続けて put
 * - conflict：変えていて、サーバーには別のデッキもあった → 今の端末の内容を控えにとって、サーバーの内容を入れる
 */
export function decideAfterImport(sent: Pick<CloudDecks, 'slots'>, cloud: Pick<CloudDecks, 'slots'>, edited: boolean): 'apply' | 'keepAndPush' | 'conflict' {
  if (!edited) return 'apply';
  return sameCloudSlots(sent, cloud) ? 'keepAndPush' : 'conflict';
}

export type PutOutcome =
  | { kind: 'saved'; set: CloudDeckSet }
  | { kind: 'conflict'; revision: number | null }
  | { kind: 'rejected'; reason: string };

/** put の返事の読み分け。conflict は 200 の `{ ok:false, conflict:true }` でも 409 でも */
export function classifyPutResult(status: number, json: unknown): PutOutcome {
  const j = isPlainObject(json) ? json : {};
  if (j.conflict === true || status === 409) {
    return { kind: 'conflict', revision: typeof j.revision === 'number' ? j.revision : null };
  }
  const set = parseCloudDeckSet(json);
  if (set) return { kind: 'saved', set };
  const reason = typeof j.reason === 'string' && j.reason ? j.reason : 'サーバーが受け付けませんでした';
  return { kind: 'rejected', reason };
}

/**
 * put が通ったあと、サーバーが直した名前を端末に写す（制御文字・長さ）。
 * 送らなかった枠（見本・空）と使用中の枠はそのまま。変わらなければ null
 */
export function reflectSavedNames(local: LocalDecks, saved: CloudDecks): LocalDecks | null {
  let changed = false;
  const slots = local.slots.map((s, i) => {
    const d = saved.slots[i];
    if (!d || !s || s.name === d.name) return s;
    changed = true;
    return { ...s, name: d.name };
  });
  return changed ? { active: local.active, slots } : null;
}

/** サーバーの内容を入れて使用中の枠が変わったら、一言 */
export function activeChangeNote(before: LocalDecks, after: LocalDecks): string | null {
  if (before.active === after.active) return null;
  const name = after.slots[after.active]?.name || defaultDeckName(after.active);
  return `使用中のデッキは「${name}」になりました`;
}

/** 送れなかった枠の説明（put を止めたとき・取り込みで送らなかったとき） */
export function problemsText(problems: Array<{ slot: number; name: string; reason: string }>): string {
  return problems.map((p) => `${p.name}：${p.reason}`).join('、');
}

/** 控えのキー（時刻を13桁にそろえて、文字の並びが時刻の並びになるように） */
export function deckBackupKey(now: number, prefix: string = DECK_BACKUP_PREFIX): string {
  return `${prefix}${String(Math.max(0, Math.floor(now))).padStart(13, '0')}`;
}

/**
 * 新しい控えを書くキーと、最新 DECK_BACKUP_KEEP 個を残すために消すキー（同じ接頭辞のものだけ数える）。
 * 同じミリ秒（や、それより新しい）キーがあれば、その次のミリ秒にずらす（上書きしない）
 */
export function planDeckBackup(existingKeys: string[], now: number, prefix: string = DECK_BACKUP_PREFIX): { key: string; remove: string[] } {
  const mine = existingKeys.filter((k) => k.startsWith(prefix) && /^\d{13,}$/.test(k.slice(prefix.length)));
  // 新しい控えは、いつも今ある控えより後ろに並ぶ（同じミリ秒・時計の戻りでも上書きしない・すぐ消されない）
  let t = Math.max(0, Math.floor(now));
  for (const k of mine) {
    const n = Number(k.slice(prefix.length));
    if (n >= t) t = n + 1;
  }
  const key = deckBackupKey(t, prefix);
  const all = [...mine, key].sort();
  return { key, remove: all.slice(0, Math.max(0, all.length - DECK_BACKUP_KEEP)) };
}

/** いちばん新しい控えのキー（なければ null） */
export function latestBackupKey(existingKeys: string[], prefix: string): string | null {
  const mine = existingKeys.filter((k) => k.startsWith(prefix)).sort();
  return mine.length ? mine[mine.length - 1] : null;
}
