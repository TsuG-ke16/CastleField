// 端末のガチャ（お財布をサーバーに保存していないとき）の決まり。data/gacha.json を読み、
// Rust サーバーの rust/server/src/gacha.rs（roll_many / pick_item）と同じ手順で引く。
// ほかのファイルを import しない（node --test から直接読むため）。

export const RARITY_ORDER = ['common', 'uncommon', 'rare', 'epic', 'legendary'] as const;
export const RARITY_LABEL: Record<string, string> = {
  common: 'コモン',
  uncommon: 'アンコモン',
  rare: 'レア',
  epic: 'エピック',
  legendary: 'レジェンド',
};
export type GachaRarity = (typeof RARITY_ORDER)[number];

export interface GachaRules {
  costSingle: number;
  costTen: number;
  /** レアリティごとの重み（gacha.json の rates。合計が100とは限らない） */
  rates: Record<string, number>;
  /** 何回目でエピック以上を保証するか（0 なら保証なし） */
  epicAt: number;
  /** 10連の10回目に保証するレアリティ */
  tenGuarantee: GachaRarity;
  /** 持っている品が出たときのポイント */
  duplicatePoints: Record<string, number>;
  /** ポイントで景品を交換するときの値段（レアリティごと） */
  exchangeCost: Record<string, number>;
  /** 景品にする品の世界（品の world がこれか "all" の品だけ）。undefined なら絞らない */
  world?: string;
  /** 値段のある品も景品にするか（false なら gacha: true の品だけ） */
  includePriced: boolean;
}

export interface GachaPoolItem {
  id: string;
  name?: string;
  rarity?: string;
}

/** gacha.json が読めない・形が違うときに使う値（サーバーの GachaConfig::default と同じ） */
export const DEFAULT_GACHA_RULES: GachaRules = {
  costSingle: 100,
  costTen: 900,
  rates: { common: 60, uncommon: 25, rare: 11, epic: 3.5, legendary: 0.5 },
  epicAt: 40,
  tenGuarantee: 'rare',
  duplicatePoints: { common: 3, uncommon: 8, rare: 20, epic: 60, legendary: 150 },
  exchangeCost: { common: 20, uncommon: 50, rare: 120, epic: 350, legendary: 800 },
  world: 'kingdom',
  includePriced: true,
};

export function rarityRank(r: string | undefined): number {
  const i = RARITY_ORDER.indexOf((r || 'common') as GachaRarity);
  return i < 0 ? 0 : i;
}

function isRarity(k: string): k is GachaRarity {
  return (RARITY_ORDER as readonly string[]).includes(k);
}

/** data/gacha.json の中身から決まりを作る。おかしな値は、その項目だけ既定値にする */
export function parseGachaRules(raw: unknown): GachaRules {
  const d = DEFAULT_GACHA_RULES;
  const root = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const banners = (root.banners && typeof root.banners === 'object' ? root.banners : {}) as Record<string, unknown>;
  const hasBanner = !!banners.standard && typeof banners.standard === 'object';
  const b = (banners.standard && typeof banners.standard === 'object' ? banners.standard : {}) as Record<string, unknown>;
  const cost = (v: unknown, fallback: number) => (typeof v === 'number' && Number.isInteger(v) && v >= 1 ? v : fallback);

  let rates = d.rates;
  if (b.rates && typeof b.rates === 'object') {
    const r: Record<string, number> = {};
    let ok = true;
    for (const [k, v] of Object.entries(b.rates as Record<string, unknown>)) {
      if (!isRarity(k) || typeof v !== 'number' || !Number.isFinite(v) || v < 0) ok = false;
      else r[k] = v;
    }
    if (ok && Object.values(r).reduce((a, x) => a + x, 0) > 0) rates = r;
  }

  let duplicatePoints = d.duplicatePoints;
  if (root.duplicatePoints && typeof root.duplicatePoints === 'object') {
    const p: Record<string, number> = {};
    let ok = true;
    for (const [k, v] of Object.entries(root.duplicatePoints as Record<string, unknown>)) {
      if (!isRarity(k) || typeof v !== 'number' || !Number.isInteger(v) || v < 0) ok = false;
      else p[k] = v;
    }
    if (ok) duplicatePoints = p;
  }

  let exchangeCost = d.exchangeCost;
  if (root.exchangeCost && typeof root.exchangeCost === 'object') {
    const e: Record<string, number> = {};
    let ok = true;
    for (const [k, v] of Object.entries(root.exchangeCost as Record<string, unknown>)) {
      if (!isRarity(k) || typeof v !== 'number' || !Number.isInteger(v) || v < 1) ok = false;
      else e[k] = v;
    }
    if (ok && RARITY_ORDER.every((r) => r in e)) exchangeCost = e;
  }

  const pity = (b.pity && typeof b.pity === 'object' ? b.pity : {}) as Record<string, unknown>;
  const epicAt = typeof pity.epicAt === 'number' && Number.isInteger(pity.epicAt) && pity.epicAt >= 0 ? pity.epicAt : d.epicAt;
  const tg = typeof pity.tenGuaranteeRarity === 'string' && isRarity(pity.tenGuaranteeRarity) ? pity.tenGuaranteeRarity : d.tenGuarantee;

  // バナーがあるときは、書いていなければ world は絞らない・includePriced は false（サーバーの parse_gacha_config と同じ）。バナー自体がないときだけ既定値
  const world = hasBanner ? (typeof b.world === 'string' ? b.world : undefined) : d.world;
  const includePriced = hasBanner ? b.includePriced === true : d.includePriced;

  return {
    costSingle: cost(b.costSingle, d.costSingle),
    costTen: cost(b.costTen, d.costTen),
    rates,
    epicAt,
    tenGuarantee: tg,
    duplicatePoints,
    exchangeCost,
    world,
    includePriced,
  };
}

/** ガチャの景品（サーバーの gacha::gacha_pool と同じ決まり）：ランク報酬でない品のうち、
 *  gacha: true の品か、バナーの includePriced なら値段のある品も。そのうち world がバナーの world か "all" の品だけ
 *  （バナーに world がなければ絞らない。品に world がなければ、バナーに world があるとき除く） */
export function gachaPool(shop: unknown, rules: GachaRules = DEFAULT_GACHA_RULES): GachaPoolItem[] {
  const s = shop as { items?: unknown } | unknown[] | null | undefined;
  let items: Array<Record<string, unknown>> = [];
  if (Array.isArray(s)) items = s as Array<Record<string, unknown>>;
  else if (s && Array.isArray(s.items)) items = s.items as Array<Record<string, unknown>>;
  else if (s && s.items && typeof s.items === 'object') {
    items = Object.entries(s.items as Record<string, Record<string, unknown>>).map(([id, v]) => ({ id, ...v }));
  }
  return items
    .filter((x) => x.rankReward === undefined || x.rankReward === null)
    .filter((x) => x.gacha === true || rules.includePriced)
    .filter((x) => rules.world === undefined || x.world === rules.world || x.world === 'all')
    .map((x) => ({
      id: String(x.id),
      name: typeof x.name === 'string' ? x.name : String(x.id),
      rarity: typeof x.rarity === 'string' ? x.rarity : 'common',
    }));
}

/** 1回ぶん引く。minRarity 以上だけから選ぶ（なければ全部から）。先にレアリティを重みで選び、そのレアリティの品から選ぶ。
 *  景品のないレアリティは除いて重みを取り直す（サーバーの pick_item と同じ） */
/** 0〜len-1 の添字を1つ選ぶ。候補が1つ以下のときは乱数を使わない（Rust の Mulberry32::next_usize と同じ。使うと以後の抽選がずれる） */
function pickIndex(rand: () => number, len: number): number {
  if (len <= 1) return 0;
  return Math.min(Math.floor(rand() * len), len - 1);
}

export function pickItem(rules: GachaRules, items: GachaPoolItem[], rand: () => number, minRarity?: string): GachaPoolItem | null {
  const min = minRarity ? rarityRank(minRarity) : 0;
  let pool = items.filter((i) => rarityRank(i.rarity) >= min);
  if (pool.length === 0) pool = items;
  if (pool.length === 0) return null;
  const present = RARITY_ORDER.filter((r) => pool.some((i) => (i.rarity || 'common') === r));
  let cands = pool;
  if (present.length > 0) {
    const weights = present.map((r) => rules.rates[r] ?? 0);
    const total = weights.reduce((a, x) => a + x, 0);
    let chosen: string = present[present.length - 1];
    if (total <= 0) {
      chosen = present[pickIndex(rand, present.length)];
    } else {
      let x = rand() * total;
      for (let k = 0; k < present.length; k++) {
        if (x < weights[k]) {
          chosen = present[k];
          break;
        }
        x -= weights[k];
      }
    }
    cands = pool.filter((i) => (i.rarity || 'common') === chosen);
  }
  return cands[pickIndex(rand, cands.length)] ?? null;
}

/** count 回引く。pity はエピック以上が出ていない回数（出たら0に戻る）。10連の10回目は、それまでに保証のレアリティ以上がなければ保証 */
export function rollMany(
  rules: GachaRules,
  items: GachaPoolItem[],
  rand: () => number,
  pity: number,
  count: number
): { items: GachaPoolItem[]; pity: number } {
  const out: GachaPoolItem[] = [];
  let p = pity;
  for (let i = 0; i < count; i++) {
    p += 1;
    let min: string | undefined;
    if (rules.epicAt > 0 && p >= rules.epicAt) min = 'epic';
    else if (count === 10 && i === 9 && !out.some((x) => rarityRank(x.rarity) >= rarityRank(rules.tenGuarantee))) min = rules.tenGuarantee;
    const item = pickItem(rules, items, rand, min);
    if (!item) break;
    if (rarityRank(item.rarity) >= rarityRank('epic')) p = 0;
    out.push(item);
  }
  return { items: out, pity: p };
}

/** 画面に出す提供割合（%）。景品のないレアリティは0にして、残りで割り直す（実際の引き方と同じ） */
export function displayRates(rules: GachaRules, items: GachaPoolItem[]): Array<{ rarity: GachaRarity; percent: number }> {
  const present = RARITY_ORDER.filter((r) => items.some((i) => (i.rarity || 'common') === r));
  const total = present.reduce((a, r) => a + (rules.rates[r] ?? 0), 0);
  return RARITY_ORDER.map((r) => ({
    rarity: r,
    percent: total > 0 && present.includes(r) ? ((rules.rates[r] ?? 0) / total) * 100 : 0,
  }));
}

/** ショップの値段。サーバーの /api/economy/buy と同じ決まり（docs/accounts.md の「交換」）。
 *  - コイン：shop.json の price（null は売り物でない＝買えない。書いていなければ300）
 *  - ポイント：ガチャの景品（ランク報酬以外の全品。値段のない品も）を、レアリティごとの exchangeCost で交換
 *  買えないときは null */
export function shopPrice(
  item: { price?: number | null; rarity?: string; rankReward?: unknown },
  rules: GachaRules,
  usePoints: boolean
): number | null {
  if (item.rankReward !== undefined && item.rankReward !== null) return null;
  if (usePoints) return rules.exchangeCost[item.rarity || 'common'] ?? null;
  if (item.price === null) return null;
  return typeof item.price === 'number' ? item.price : 300;
}
