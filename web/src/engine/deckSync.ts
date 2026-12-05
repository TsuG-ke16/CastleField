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
/** 1回の通信を待つ上限（つながったまま返事が来ないときに、同期が止まり続けないように） */
export const DECK_FETCH_TIMEOUT_MS = 15_000;
/** 同期の記録（どのアカウントと、どの revision の、どんな中身まで合わせたか。端末のタブで共有） */
export const DECK_SYNC_KEY = 'castlefield_v2_deck_sync';
/** 上書きする前の端末のデッキの控え（取り込み・サーバーの新しい内容を入れるとき）。キーは 接頭辞 + 時刻（ミリ秒・13桁ゼロ埋め） */
export const DECK_BACKUP_PREFIX = 'castlefield_v2_deck_backup_';
/** 競合（ほかの端末で変わっていた）で上書きする前の控え。ふつうの控えに押し出されないよう別に数える */
export const DECK_CONFLICT_BACKUP_PREFIX = 'castlefield_v2_deck_conflict_';
/** ほかのタブが書いたデッキを読み直す前の、このタブのデッキの控え。競合の控えを押し出さないよう別に数える */
export const DECK_TAB_BACKUP_PREFIX = 'castlefield_v2_deck_tab_';
/** 控えは種類ごとに最新いくつまで残すか */
export const DECK_BACKUP_KEEP = 3;
/** 枠ごとの見本デッキ（data/decks.json のキー。起動時に空の枠へ入れるものと同じ） */
export const DECK_SLOT_PRESETS = ['costBalance', 'costAssault', 'costDefense', 'costSpell'] as const;

export const DECK_CONFLICT_MESSAGE = 'ほかの端末で変わっていたので、サーバーのデッキを読み込みました（この端末の内容は控えに残しました）';
export const DECK_INFLIGHT_MESSAGE = 'サーバーのデッキを読み込みました（読み込み中に変えた内容は控えに残しました）';
export const DECK_TAB_MESSAGE = 'ほかのタブで変わっていたので、読み込み直しました（このタブの内容は控えに残しました）';
/** 控えが書けない（端末の空きがない）ので、入れかえをやめた */
export const DECK_NO_BACKUP_MESSAGE = '端末の空きが足りず控えをとれないので、サーバーのデッキは読み込んでいません（この端末のデッキのままです）';
export const DECK_TAB_NO_BACKUP_MESSAGE = 'ほかのタブで変わりましたが、端末の空きが足りず控えをとれないので、読み直していません';

/** 端末（v2）の1枠：カードID → 枚数 */
export interface LocalDeckSlot {
  name: string;
  cards: Record<string, number>;
  /** 見本のまま（DECK_SLOT_PRESETS のキー）。手で変えたら外す。印のある枠は送らない（使用中の枠は送る） */
  preset?: string;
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
  /** その revision のサーバーの中身（知らなければ null：前の形の記録） */
  synced: CloudDecks | null;
  /** 端末に保存されているデッキが、どの revision から作られたか（タブが読み直したときの baseRevision） */
  storedBase: number | null;
  /** 返事が届かなかった送信の中身（keepalive・つながらなかった put）。サーバーにこれがあれば、この端末の送信とみなす */
  unconfirmed: CloudDecks | null;
  /** 前の形の記録の「未送信あり」（synced がないときだけ使う） */
  legacyDirty: boolean;
}

/** このタブの端末のデッキが、どのアカウントのどの revision から作られたか */
export interface DeckBase {
  userId: string;
  revision: number;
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

// Rust の char::is_control（一般カテゴリ Cc）と str::trim（White_Space）に合わせる。
// 対になっていないサロゲート（Cs）は JSON にするとサーバーが読めないので、置き換え文字にする
const CONTROL_RE = /\p{Cc}/gu;
const SURROGATE_RE = /\p{Cs}/gu;
const TRIM_RE = /^\p{White_Space}+|\p{White_Space}+$/gu;

/**
 * デッキ名をサーバーの clean_slots と同じ手順で直す：制御文字→空白、前後の空白を取る、24文字まで。
 * 空になったら「デッキN」（サーバーは空の名前を断るため）
 */
export function cleanDeckName(raw: unknown, i: number): string {
  const s = typeof raw === 'string' ? raw : '';
  const trimmed = s.replace(SURROGATE_RE, '\uFFFD').replace(CONTROL_RE, ' ').replace(TRIM_RE, '');
  const cut = Array.from(trimmed).slice(0, DECK_NAME_MAX).join('');
  return cut || defaultDeckName(i);
}

/** 1枠を送る形に直す。none＝送らない（空）、bad＝決まりに合わない（そのままでは送れない。理由つき） */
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
  return { kind: 'deck', deck: { name: cleanDeckName(slot.name, i), list } };
}

/**
 * 端末の4枠 → サーバーに送る形。
 * - 空の枠は null。見本のままの印がある枠も null（ただし put では使用中の枠は送る：サーバーの使用中がずれないように。
 *   取り込みでは送らない：ほかの端末のデッキの空き枠に見本の写しを入れないように）
 * - 決まりに合わない枠は problems に入れ、fallback（最後に知っているクラウドの中身）のその枠を送る（なければ null）。
 *   ほかの枠の変更は送れる。import は fallback なし（null＝何も消さない）
 * - active はサーバーと同じく、デッキのある枠を指さなければ最初のデッキのある枠（なければ 0）
 */
export function toCloudDecks(
  local: LocalDecks,
  rules: DeckRules,
  fallback: CloudDecks | null = null,
  sendActivePreset = true
): CloudDecks & { problems: Array<{ slot: number; name: string; reason: string }> } {
  const slots: Array<CloudDeck | null> = [];
  const problems: Array<{ slot: number; name: string; reason: string }> = [];
  const src = Array.isArray(local.slots) ? local.slots : [];
  for (let i = 0; i < DECK_SLOT_COUNT; i += 1) {
    const raw = src[i] as LocalDeckSlot | undefined;
    if (isPresetSlot(raw, i, rules.presets) && (!sendActivePreset || i !== local.active)) {
      slots.push(null);
      continue;
    }
    const r = cleanSlotForCloud(raw, i, rules);
    if (r.kind === 'deck') slots.push(r.deck);
    else if (r.kind === 'none') slots.push(null);
    else {
      slots.push(fallback?.slots[i] ? { name: fallback.slots[i]!.name, list: { ...fallback.slots[i]!.list } } : null);
      problems.push({ slot: i, name: cleanDeckName((raw as { name?: unknown } | undefined)?.name, i), reason: r.reason });
    }
  }
  return { active: cloudActive(local.active, slots), slots, problems };
}

/** 枠のカードのうち、data/cards.json にないもの（画面で「知らないカード」として名前（ID）を出す） */
export function unknownCardIds(cards: unknown, knownCards: ReadonlySet<string>): string[] {
  return isPlainObject(cards) ? Object.keys(cards).filter((k) => !knownCards.has(k)) : [];
}

/** 名前が「デッキN」で、カードがその枠の見本と同じ */
function looksLikePreset(slot: unknown, i: number, presets: DeckRules['presets']): boolean {
  const p = presets[i];
  if (!p || !isPlainObject(slot)) return false;
  return cleanDeckName(slot.name, i) === defaultDeckName(i) && sameCounts(positiveCounts(slot.cards), positiveCounts(p));
}

/**
 * 見本のままの枠か。印があり、しかも中身が今も見本と同じときだけ（印だけ残った枠＝前の版の画面が変えた枠は、デッキとして扱う）
 */
export function isPresetSlot(slot: unknown, i: number, presets: DeckRules['presets']): boolean {
  return isPlainObject(slot) && typeof slot.preset === 'string' && slot.preset !== '' && looksLikePreset(slot, i, presets);
}

/**
 * 起動時の見本の印の手入れ：印がなく、名前が「デッキN」でカードが枠の見本と同じなら印を付ける（前の保存の移行）。
 * 印があっても中身が見本と違えば外す（前の版の画面が印を残したまま変えた）
 */
export function markPresetSlots(slots: LocalDeckSlot[], presets: DeckRules['presets']): LocalDeckSlot[] {
  return slots.map((s, i) => {
    if (!s) return s;
    const same = looksLikePreset(s, i, presets);
    if (s.preset && !same) {
      const rest: LocalDeckSlot = { ...s };
      delete rest.preset;
      return rest;
    }
    return !s.preset && same ? { ...s, preset: DECK_SLOT_PRESETS[i] } : s;
  });
}

function cloudActive(active: unknown, slots: Array<CloudDeck | null>): number {
  if (typeof active === 'number' && Number.isInteger(active) && slots[active]) return active;
  const first = slots.findIndex((d) => d !== null);
  return first >= 0 ? first : 0;
}

/** サーバーの形 → 端末の4枠。null の枠は「デッキN」の見本デッキ（起動時に空の枠へ入れるものと同じ。見本の印を付ける） */
export function fromCloudDecks(set: CloudDecks, presets: DeckRules['presets'] = []): LocalDecks {
  const slots: LocalDeckSlot[] = [];
  for (let i = 0; i < DECK_SLOT_COUNT; i += 1) {
    const d = set.slots[i];
    if (!d) slots.push({ name: defaultDeckName(i), cards: { ...(presets[i] ?? {}) }, preset: DECK_SLOT_PRESETS[i] });
    else slots.push({ name: cleanDeckName(d.name, i), cards: positiveCounts(d.list) });
  }
  const active = Number.isInteger(set.active) && set.active >= 0 && set.active < DECK_SLOT_COUNT ? set.active : 0;
  return { active, slots };
}

/**
 * サーバーの内容を入れるとき、見本の印を引き継ぐ：端末で印のあった枠が、名前もカードも同じまま返ってきたら印を残す
 * （使用中の見本はデッキとして送るので、サーバーからは印なしで返ってくる）
 */
export function keepPresetMarks(cur: LocalDecks, next: LocalDecks): LocalDecks {
  const slots = next.slots.map((s, i) => {
    const c = cur.slots[i];
    if (!s || s.preset || !c?.preset) return s;
    const same = c.name === s.name && sameCounts(positiveCounts(c.cards), positiveCounts(s.cards));
    return same ? { ...s, preset: c.preset } : s;
  });
  return { active: next.active, slots };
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

/** 2つのクラウドの形の枠が同じか（並びも見る・名前・枚数。active は見ない） */
export function sameCloudSlots(a: Pick<CloudDecks, 'slots'>, b: Pick<CloudDecks, 'slots'>): boolean {
  for (let i = 0; i < DECK_SLOT_COUNT; i += 1) if (!sameCloudDeck(a.slots[i], b.slots[i])) return false;
  return true;
}

/** 並びを見ずに、同じデッキの組か（取り込みは空き枠へ入れるので、並びが変わる） */
export function sameCloudDeckSet(a: Pick<CloudDecks, 'slots'>, b: Pick<CloudDecks, 'slots'>): boolean {
  const key = (d: CloudDeck | null | undefined) =>
    d ? JSON.stringify([d.name, Object.keys(d.list).sort().map((k) => [k, d.list[k]])]) : '';
  const ka = a.slots.slice(0, DECK_SLOT_COUNT).map(key).filter(Boolean).sort();
  const kb = b.slots.slice(0, DECK_SLOT_COUNT).map(key).filter(Boolean).sort();
  return ka.length === kb.length && ka.every((k, i) => k === kb[i]);
}

/** 2つのクラウドの形が同じか（枠と active） */
export function sameCloudDecks(a: CloudDecks, b: CloudDecks): boolean {
  return a.active === b.active && sameCloudSlots(a, b);
}

/** 端末の4枠どうしが同じか（名前・枚数・使用中の枠） */
export function sameLocalDecks(a: LocalDecks, b: LocalDecks, ignorePresetMarks = false): boolean {
  if (a.active !== b.active) return false;
  for (let i = 0; i < DECK_SLOT_COUNT; i += 1) {
    const x = a.slots[i];
    const y = b.slots[i];
    if (!x || !y) {
      if (x || y) return false;
      continue;
    }
    if (
      x.name !== y.name ||
      (!ignorePresetMarks && (x.preset || '') !== (y.preset || '')) ||
      !sameCounts(positiveCounts(x.cards), positiveCounts(y.cards))
    )
      return false;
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

function parseCloudDecks(v: unknown): CloudDecks | null {
  if (!isPlainObject(v)) return null;
  const set = parseCloudDeckSet({ ok: true, revision: 0, ...v });
  return set ? { active: set.active, slots: set.slots } : null;
}

const natural = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null);

/** localStorage の同期の記録を読む（壊れていれば null。前の形 { userId, revision, dirty } も読む） */
export function parseSyncMeta(raw: string | null): DeckSyncMeta | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as unknown;
    if (!isPlainObject(v)) return null;
    return {
      userId: typeof v.userId === 'string' ? v.userId : '',
      revision: natural(v.revision) ?? 0,
      synced: parseCloudDecks(v.synced),
      storedBase: natural(v.storedBase),
      unconfirmed: parseCloudDecks(v.unconfirmed),
      legacyDirty: v.dirty === true,
    };
  } catch {
    return null;
  }
}

/** 同期の記録を書く形（legacyDirty は書かない） */
export function serializeSyncMeta(m: DeckSyncMeta): string {
  return JSON.stringify({ userId: m.userId, revision: m.revision, synced: m.synced, storedBase: m.storedBase, unconfirmed: m.unconfirmed });
}

/**
 * まず何をするか。
 * - import：この端末で、このアカウントとまだ合わせたことがない（端末のデッキを取り込んでから、サーバーの内容を入れる）
 * - put：変えたので送る。baseRevision は「このタブのデッキがどの revision から作られたか」（base。アカウントも見る）。
 *   このタブがこのアカウントでまだ合わせていないなら、ほかのタブ・アカウントの変更を黙って消さないよう、先に get
 * - get：起動・切りかえ（そのあと decideAfterGet）
 */
export function planDeckSync(
  meta: DeckSyncMeta | null,
  userId: string,
  trigger: 'start' | 'push',
  base: DeckBase | null
): 'import' | 'put' | 'get' {
  if (!meta || !meta.userId || meta.userId !== userId) return 'import';
  if (trigger === 'push' && base && base.userId === userId) return 'put';
  return 'get';
}

/**
 * 端末に、まだ送っていない変更があるか（タブで共有するしるしではなく、中身で決める）。
 * stored は localStorage から読み直した端末のデッキ（送る形）、server は今読んだサーバーの中身。
 * サーバーが覚えている revision のままなら、サーバーの中身と比べる。進んでいれば、覚えている中身（synced）と比べる
 */
export function hasUnsentChanges(stored: CloudDecks, server: CloudDeckSet, meta: DeckSyncMeta): boolean {
  if (server.revision === meta.revision) return !sameCloudDecks(stored, server);
  if (meta.synced) return !sameCloudDecks(stored, meta.synced);
  return meta.legacyDirty;
}

/**
 * get のあと、どうするか。
 * - apply：サーバーの方が新しく、端末に未送信の変更はない → サーバーの内容を端末に入れる
 * - conflict：サーバーの方が新しく、端末にも未送信の変更がある → resolveNewerCloud で決める
 * - push：サーバーは知っているとおりで、端末の中身が違う → 送る
 * - none：同じ
 * - reimport：サーバーの revision が覚えているものより古い（サーバーの記録が消えた・別のサーバー）→ 何も消さない取り込みからやり直す
 */
export function decideAfterGet(metaRevision: number, serverRevision: number, unsent: boolean): 'apply' | 'conflict' | 'push' | 'none' | 'reimport' {
  if (serverRevision < metaRevision) return 'reimport';
  if (serverRevision > metaRevision) return unsent ? 'conflict' : 'apply';
  return unsent ? 'push' : 'none';
}

/**
 * このタブの put より先に、サーバーが進んでいたとき。
 * - adopt：サーバーの中身がこのタブと同じ（返事が届かなかった自分の保存など）→ revision だけ覚える。競合と言わない
 * - loadStored：サーバーの中身が、この端末に保存されている最新のデッキと同じ（ほかのタブの保存）→ 読み込むだけ。競合と言わない
 * - retry：サーバーの中身が、このタブのデッキの元（seen）か、この端末の届かなかった送信（unconfirmed）と同じ → その revision で送り直す
 * - conflict：本当にほかの端末で変わっていた → このタブの内容を控えにとって、サーバーの内容を入れる
 */
export function resolveNewerCloud(
  local: CloudDecks,
  cloud: CloudDecks,
  known: { stored?: CloudDecks | null; seen?: CloudDecks | null; unconfirmed?: CloudDecks | null }
): 'adopt' | 'loadStored' | 'retry' | 'conflict' {
  if (sameCloudDecks(local, cloud)) return 'adopt';
  if (known.stored && sameCloudDecks(known.stored, cloud)) return 'loadStored';
  if (known.seen && sameCloudDecks(known.seen, cloud)) return 'retry';
  if (known.unconfirmed && sameCloudDecks(known.unconfirmed, cloud)) return 'retry';
  return 'conflict';
}

/**
 * 取り込み（import）の返事が来たとき。送った時点から端末で変えていたか（edited）で分ける。
 * - apply：変えていない → サーバーの内容を入れる
 * - keepAndPush：変えていたが、サーバーには送ったデッキだけ（並びは見ない）→ 端末の今の内容を残して、続けて put
 * - conflict：変えていて、サーバーには別のデッキもあった → 今の端末の内容を控えにとって、サーバーの内容を入れる
 */
export function decideAfterImport(sent: Pick<CloudDecks, 'slots'>, cloud: Pick<CloudDecks, 'slots'>, edited: boolean): 'apply' | 'keepAndPush' | 'conflict' {
  if (!edited) return 'apply';
  return sameCloudDeckSet(sent, cloud) ? 'keepAndPush' : 'conflict';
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
 * 送らなかった枠（見本・空）・決まりに合わず前の内容を送った枠（skip）と、使用中の枠はそのまま。変わらなければ null
 */
export function reflectSavedNames(local: LocalDecks, saved: CloudDecks, skip: number[] = []): LocalDecks | null {
  let changed = false;
  const slots = local.slots.map((s, i) => {
    const d = saved.slots[i];
    if (!d || !s || skip.includes(i) || s.name === d.name) return s;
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

export interface DeckBackupEntry {
  key: string;
  /** backup＝読み込みのとき、conflict＝競合のとき、tab＝ほかのタブのとき */
  kind: 'backup' | 'conflict' | 'tab';
  at: number;
  decks: LocalDecks;
}

/** 控えの中身を読む（壊れていれば null）。戻す画面で使う */
export function parseDeckBackup(key: string, raw: string | null): DeckBackupEntry | null {
  const kinds = [
    ['conflict', DECK_CONFLICT_BACKUP_PREFIX],
    ['backup', DECK_BACKUP_PREFIX],
    ['tab', DECK_TAB_BACKUP_PREFIX],
  ] as const;
  const hit = kinds.find(([, prefix]) => key.startsWith(prefix));
  if (!hit || !raw) return null;
  const [kind, prefix] = hit;
  try {
    const v = JSON.parse(raw) as unknown;
    if (!isPlainObject(v) || !Array.isArray(v.slots)) return null;
    const slots: LocalDeckSlot[] = [];
    for (let i = 0; i < DECK_SLOT_COUNT; i += 1) {
      const d = v.slots[i];
      slots.push(
        isPlainObject(d)
          ? { name: cleanDeckName(d.name, i), cards: positiveCounts(d.cards), ...(typeof d.preset === 'string' ? { preset: d.preset } : {}) }
          : { name: defaultDeckName(i), cards: {} }
      );
    }
    const a = v.active;
    const active = typeof a === 'number' && Number.isInteger(a) && a >= 0 && a < DECK_SLOT_COUNT ? a : 0;
    const at = natural(v.at) ?? (Number(key.slice(prefix.length)) || 0);
    return { key, kind, at, decks: { active, slots } };
  } catch {
    return null;
  }
}

/** 控えを新しい順に（ふつう・競合をまぜて） */
export function sortDeckBackups(entries: Array<DeckBackupEntry | null>): DeckBackupEntry[] {
  return entries.filter((e): e is DeckBackupEntry => e !== null).sort((a, b) => b.at - a.at || (a.key < b.key ? 1 : -1));
}

/** いちばん新しい控えのキー（なければ null） */
export function latestBackupKey(existingKeys: string[], prefix: string): string | null {
  const mine = existingKeys.filter((k) => k.startsWith(prefix)).sort();
  return mine.length ? mine[mine.length - 1] : null;
}
