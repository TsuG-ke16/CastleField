// 端末のガチャの決まり（web/src/engine/gachaRules.ts）。Node 22.18 以上は .ts をそのまま読める
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_GACHA_RULES,
  displayRates,
  gachaPool,
  parseGachaRules,
  pickItem,
  rollMany,
  shopPrice,
} from '../src/engine/gachaRules.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const gachaJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/gacha.json'), 'utf8'));
const shopJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/shop.json'), 'utf8'));

/** 決まった並びの乱数 */
function seeded(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('gacha.json を読む・おかしな値は既定値にする', () => {
  const r = parseGachaRules(gachaJson);
  const b = gachaJson.banners.standard;
  assert.equal(r.costSingle, b.costSingle);
  assert.equal(r.costTen, b.costTen);
  assert.deepEqual(r.rates, b.rates);
  assert.equal(r.epicAt, b.pity.epicAt);
  assert.equal(r.tenGuarantee, b.pity.tenGuaranteeRarity);
  assert.deepEqual(r.duplicatePoints, gachaJson.duplicatePoints);
  assert.deepEqual(r.exchangeCost, gachaJson.exchangeCost);

  assert.deepEqual(parseGachaRules(undefined), DEFAULT_GACHA_RULES);
  const bad = parseGachaRules({ banners: { standard: { costSingle: 0, world: 'kingdom', includePriced: true, rates: { mythic: 5 }, pity: { epicAt: -1, tenGuaranteeRarity: 'x' } } } });
  assert.deepEqual(bad, DEFAULT_GACHA_RULES);
});

test('景品はショップの品からランク報酬を除いたもの', () => {
  const pool = gachaPool(shopJson);
  const items = Object.entries(shopJson.items);
  assert.equal(pool.length, items.filter(([, v]) => v.rankReward == null).length);
  assert.ok(pool.length > 0);
  for (const it of pool) assert.equal(shopJson.items[it.id].rankReward ?? null, null, it.id);
});

test('レアリティは rates の重みどおりに出る（天井がかからない1回引き）', () => {
  const rules = parseGachaRules(gachaJson);
  const pool = gachaPool(shopJson);
  const rand = seeded(7);
  const n = 40000;
  const counts = {};
  for (let i = 0; i < n; i++) {
    const it = pickItem(rules, pool, rand);
    counts[it.rarity] = (counts[it.rarity] || 0) + 1;
  }
  const total = Object.values(rules.rates).reduce((a, x) => a + x, 0);
  for (const [r, w] of Object.entries(rules.rates)) {
    const expected = w / total;
    const got = (counts[r] || 0) / n;
    assert.ok(Math.abs(got - expected) < Math.max(0.01, expected * 0.25), `${r}: ${got} vs ${expected}`);
  }
});

test('天井：エピック以上が出ないまま epicAt 回目になると確定し、0に戻る', () => {
  const rules = parseGachaRules(gachaJson);
  const pool = gachaPool(shopJson);
  const allZero = () => 0; // いつもいちばん出やすい（コモン）を選ぶ乱数
  const before = rollMany(rules, pool, allZero, rules.epicAt - 2, 1);
  assert.equal(before.items[0].rarity, 'common');
  assert.equal(before.pity, rules.epicAt - 1);
  const hit = rollMany(rules, pool, allZero, before.pity, 1);
  assert.ok(['epic', 'legendary'].includes(hit.items[0].rarity));
  assert.equal(hit.pity, 0);
});

test('10連：9回目までに保証のレアリティ以上がなければ10回目で確定', () => {
  const rules = parseGachaRules(gachaJson);
  const pool = gachaPool(shopJson);
  const r = rollMany(rules, pool, () => 0, 0, 10);
  assert.equal(r.items.length, 10);
  assert.deepEqual(r.items.slice(0, 9).map((x) => x.rarity), Array(9).fill('common'));
  assert.equal(r.items[9].rarity, rules.tenGuarantee);
  // 1回引きでは保証しない
  const one = rollMany(rules, pool, () => 0, 0, 1);
  assert.equal(one.items[0].rarity, 'common');
});

test('提供割合：合計100%。景品のないレアリティは0にして割り直す', () => {
  const rules = parseGachaRules(gachaJson);
  const pool = gachaPool(shopJson);
  const rates = displayRates(rules, pool);
  assert.ok(Math.abs(rates.reduce((a, r) => a + r.percent, 0) - 100) < 1e-9);
  const noLegend = pool.filter((i) => i.rarity !== 'legendary');
  const r2 = displayRates(rules, noLegend);
  assert.equal(r2.find((r) => r.rarity === 'legendary').percent, 0);
  assert.ok(Math.abs(r2.reduce((a, r) => a + r.percent, 0) - 100) < 1e-9);
  // 景品がなければ引けない
  assert.equal(pickItem(rules, [], () => 0), null);
});

test('ショップの値段：コインは price（null は買えない）、ポイントはレアリティごとの exchangeCost。ランク報酬はどちらも不可', () => {
  const rules = parseGachaRules(gachaJson);
  const items = Object.entries(shopJson.items).map(([id, v]) => ({ id, ...v }));
  const priced = items.find((i) => typeof i.price === 'number' && i.rankReward == null);
  const gachaOnly = items.find((i) => i.price === null && i.rankReward == null);
  const rank = items.find((i) => i.rankReward != null);
  assert.equal(shopPrice(priced, rules, false), priced.price);
  assert.equal(shopPrice(priced, rules, true), gachaJson.exchangeCost[priced.rarity]);
  assert.equal(shopPrice(gachaOnly, rules, false), null);
  assert.equal(shopPrice(gachaOnly, rules, true), gachaJson.exchangeCost[gachaOnly.rarity]);
  assert.equal(shopPrice(rank, rules, false), null);
  assert.equal(shopPrice(rank, rules, true), null);
  // 値段を書いていない品はサーバーと同じく300
  assert.equal(shopPrice({ rarity: 'common' }, rules, false), 300);
});

test('景品：includePriced false なら gacha:true の品だけ。world が違う品は出ず、"all" は出る。ランク報酬は出ない', () => {
  const shop = {
    items: {
      a: { gacha: true, world: 'kingdom' },
      b: { price: 100, world: 'kingdom' },
      c: { gacha: true, world: 'japan' },
      d: { gacha: true, world: 'all' },
      e: { price: 100, world: 'all' },
      f: { gacha: true, world: 'kingdom', rankReward: 'season1' },
      g: { gacha: true },
    },
  };
  const ids = (rules) => gachaPool(shop, rules).map((x) => x.id);
  const base = { ...DEFAULT_GACHA_RULES, world: 'kingdom' };
  assert.deepEqual(ids({ ...base, includePriced: false }), ['a', 'd']);
  assert.deepEqual(ids({ ...base, includePriced: true }), ['a', 'b', 'd', 'e']);
  // world を書かなければ絞らない（world のない品も入る。ランク報酬は常に除く）
  assert.deepEqual(ids({ ...base, world: undefined, includePriced: false }), ['a', 'c', 'd', 'g']);
  // バナーの読み取り：書いてあれば従い、書いていなければ サーバーと同じ（world は絞らない・includePriced は false）
  const rules = parseGachaRules({ banners: { standard: { world: 'japan', includePriced: false } } });
  assert.equal(rules.world, 'japan');
  assert.equal(rules.includePriced, false);
  assert.deepEqual(ids(rules), ['c', 'd']);
  const bare = parseGachaRules({ banners: { standard: {} } });
  assert.equal(bare.world, undefined);
  assert.equal(bare.includePriced, false);
});

test('景品：実データでは、ランク報酬以外の全品が景品になる', () => {
  const rules = parseGachaRules(gachaJson);
  const pool = gachaPool(shopJson, rules);
  const expected = Object.entries(shopJson.items).filter(([, v]) => v.rankReward == null).map(([id]) => id);
  assert.deepEqual(pool.map((x) => x.id), expected);
});
