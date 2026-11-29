// 端末のガチャの抽選（data/gacha.json の banners.standard のとおり）。画面にもお財布にも依存しない純粋な関数。
// rust/server/src/gacha.rs に合わせる（Node版 economy.js とは rankReward・epicAt=0・world 絞り込みで違いがあり、別PRで直す）。
// 乱数 rng は 0以上1未満を返す関数（テストでは種つきを渡す）。

export const RARITY_ORDER = ['common', 'uncommon', 'rare', 'epic', 'legendary'] as const;

function rank(r: string): number {
  const i = (RARITY_ORDER as readonly string[]).indexOf(r);
  return i < 0 ? 0 : i;
}

export interface GachaConfig {
  costSingle: number;
  costTen: number;
  rates: Record<string, number>;
  /** この回数ぶん引いて（エピック以上が出ずに）エピック以上を保証する。0 なら救済なし */
  epicAt: number;
  tenGuarantee: string;
  duplicatePoints: Record<string, number>;
}

export interface GachaPrize {
  id: string;
  name: string;
  rarity: string;
}

export type ConfigResult = { ok: true; config: GachaConfig } | { ok: false; reason: string };

const I32_MAX = 2147483647; // rust の i32
const U32_MAX = 4294967295; // rust の u32

const bad = (what: string): ConfigResult => ({ ok: false, reason: `gacha.json: ${what}` });
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** gacha.json を検証して設定にする。読めない・形が違うときは理由つきで失敗（黙って簡易値にしない） */
export function parseGachaConfig(raw: unknown): ConfigResult {
  if (!isObj(raw)) return bad('読み込めていません');
  const banners = raw.banners;
  const b = isObj(banners) ? banners.standard : undefined;
  if (!isObj(b)) return bad('banners.standard がありません');
  const cost = (key: string): number | null => {
    const n = b[key];
    return typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= I32_MAX ? n : null;
  };
  const costSingle = cost('costSingle');
  const costTen = cost('costTen');
  if (costSingle === null) return bad('costSingle は1以上の整数にしてください');
  if (costTen === null) return bad('costTen は1以上（2147483647以下）の整数にしてください');

  const rates: Record<string, number> = {};
  if (!isObj(b.rates)) return bad('rates がありません');
  for (const [k, v] of Object.entries(b.rates)) {
    if (!(RARITY_ORDER as readonly string[]).includes(k)) return bad(`rates のキー「${k}」は使えません`);
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) return bad(`rates.${k} は0以上の数にしてください`);
    rates[k] = v;
  }
  if (Object.values(rates).reduce((a, x) => a + x, 0) <= 0) return bad('rates の合計は0より大きくしてください');

  const duplicatePoints: Record<string, number> = {};
  if (!isObj(raw.duplicatePoints)) return bad('duplicatePoints がありません');
  for (const [k, v] of Object.entries(raw.duplicatePoints)) {
    if (!(RARITY_ORDER as readonly string[]).includes(k)) return bad(`duplicatePoints のキー「${k}」は使えません`);
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > I32_MAX) return bad(`duplicatePoints.${k} は0以上（2147483647以下）の整数にしてください`);
    duplicatePoints[k] = v;
  }

  const pity = b.pity;
  if (!isObj(pity)) return bad('pity がありません');
  const epicAt = pity.epicAt;
  if (typeof epicAt !== 'number' || !Number.isInteger(epicAt) || epicAt < 0 || epicAt > U32_MAX) return bad('pity.epicAt は0以上（4294967295以下）の整数にしてください');
  const tenGuarantee = pity.tenGuaranteeRarity;
  if (typeof tenGuarantee !== 'string' || !(RARITY_ORDER as readonly string[]).includes(tenGuarantee)) {
    return bad('pity.tenGuaranteeRarity が使えません');
  }
  return { ok: true, config: { costSingle, costTen, rates, epicAt, tenGuarantee, duplicatePoints } };
}

/** 景品：shop.json の items から、ランク報酬（rankReward あり）を除いたもの（rust の load_config_from_dir と同じ） */
export function gachaPrizes(shop: unknown): GachaPrize[] {
  let entries: Array<[string, Record<string, unknown>]> = [];
  const items = Array.isArray(shop) ? shop : isObj(shop) ? shop.items : undefined;
  if (Array.isArray(items)) {
    entries = items.filter(isObj).map((x) => [String(x.id), x]);
  } else if (isObj(items)) {
    entries = Object.entries(items).filter((e): e is [string, Record<string, unknown>] => isObj(e[1]));
  }
  const out: GachaPrize[] = [];
  for (const [id, it] of entries) {
    if (it.rankReward !== undefined && it.rankReward !== null) continue;
    out.push({
      id,
      name: typeof it.name === 'string' ? it.name : id,
      rarity: typeof it.rarity === 'string' ? it.rarity : 'common',
    });
  }
  return out;
}

const pickIndex = (rng: () => number, n: number) => Math.min(n - 1, Math.floor(rng() * n));

/**
 * 1回ぶんの抽選。minRarity 以上だけから、レアリティを rates の重みで選び、その中から景品を一様に選ぶ。
 * 景品のあるレアリティだけで重みを取り直す。条件に合う景品が1つもなければ全景品から選ぶ。景品が空なら null
 */
export function pickPrize(config: GachaConfig, prizes: GachaPrize[], rng: () => number, minRarity?: string): GachaPrize | null {
  const min = minRarity ? rank(minRarity) : 0;
  let pool = prizes.filter((p) => rank(p.rarity) >= min);
  if (pool.length === 0) pool = prizes;
  if (pool.length === 0) return null;
  const present = RARITY_ORDER.filter((r) => pool.some((p) => p.rarity === r));
  let cands = pool;
  if (present.length > 0) {
    const weights = present.map((r) => config.rates[r] ?? 0);
    const total = weights.reduce((a, x) => a + x, 0);
    let chosen: string;
    if (total <= 0) {
      chosen = present[pickIndex(rng, present.length)];
    } else {
      let x = rng() * total;
      chosen = present[present.length - 1];
      for (let i = 0; i < present.length; i++) {
        if (x < weights[i]) {
          chosen = present[i];
          break;
        }
        x -= weights[i];
      }
    }
    cands = pool.filter((p) => p.rarity === chosen);
  }
  return cands[pickIndex(rng, cands.length)];
}

/**
 * count 回引く。pity は引くたびに1増え、epicAt に達した回は epic 以上を保証して0に戻す。
 * epic 以上が出たときも0に戻す。10連は、1〜9回目に tenGuarantee 以上が1つもなかったときだけ10回目で保証する（救済と重なったら救済優先）
 */
export function rollMany(config: GachaConfig, prizes: GachaPrize[], rng: () => number, pity: number, count: number): { picks: GachaPrize[]; pity: number } {
  const picks: GachaPrize[] = [];
  for (let i = 0; i < count; i++) {
    pity += 1;
    let min: string | undefined;
    if (config.epicAt > 0 && pity >= config.epicAt) {
      min = 'epic';
    } else if (count === 10 && i === 9 && !picks.some((p) => rank(p.rarity) >= rank(config.tenGuarantee))) {
      min = config.tenGuarantee;
    }
    const item = pickPrize(config, prizes, rng, min);
    if (!item) break;
    if (rank(item.rarity) >= rank('epic')) pity = 0;
    picks.push(item);
  }
  return { picks, pity };
}

export interface GachaResult extends GachaPrize {
  isNew: boolean;
}

export type GachaPlan =
  | { ok: false; reason: string }
  | { ok: true; cost: number; results: GachaResult[]; pity: number; bonusPoints: number; owned: string[] };

/** 引く前の状態から、引いたあとの状態を作る（状態は書き換えない。拒否のときは何も変わらない） */
export function planGacha(args: {
  config: GachaConfig;
  prizes: GachaPrize[];
  owned: string[];
  coins: number;
  pity: number;
  count: 1 | 10;
  rng: () => number;
}): GachaPlan {
  const { config, prizes, coins, count, rng } = args;
  if (prizes.length === 0) return { ok: false, reason: 'ガチャの景品がありません' };
  const cost = count === 10 ? config.costTen : config.costSingle;
  if (coins < cost) return { ok: false, reason: 'コインが足りません' };
  const { picks, pity } = rollMany(config, prizes, rng, args.pity, count);
  const owned = new Set(args.owned);
  let bonusPoints = 0;
  const results: GachaResult[] = picks.map((p) => {
    const isNew = !owned.has(p.id);
    if (isNew) owned.add(p.id);
    else bonusPoints += config.duplicatePoints[p.rarity] ?? 0;
    return { ...p, isNew };
  });
  return { ok: true, cost, results, pity, bonusPoints, owned: Array.from(owned) };
}

/** 排出率の表示用：景品のあるレアリティだけで割った%（抽選と同じ。小数2桁、高いレアリティから） */
export function ratePercents(config: GachaConfig, prizes: GachaPrize[]): Array<{ rarity: string; percent: number }> {
  const present = [...RARITY_ORDER].filter((r) => prizes.some((p) => p.rarity === r));
  const total = present.reduce((a, r) => a + (config.rates[r] ?? 0), 0);
  if (total <= 0) return present.reverse().map((rarity) => ({ rarity, percent: Math.round(10000 / present.length) / 100 }));
  return present
    .reverse()
    .filter((r) => (config.rates[r] ?? 0) > 0)
    .map((r) => ({ rarity: r, percent: Math.round(((config.rates[r] ?? 0) / total) * 10000) / 100 }));
}
