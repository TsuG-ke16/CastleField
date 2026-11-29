import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(__dirname, '..');
const REPO = path.resolve(WEB_DIR, '..');
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(REPO, rel), 'utf8'));

/** gachaLogic.ts を .mjs に直して読み込む */
async function load() {
  const ts = require(path.join(WEB_DIR, 'node_modules/typescript/lib/typescript.js'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-gacha-'));
  const { outputText } = ts.transpileModule(fs.readFileSync(path.join(WEB_DIR, 'src/engine/gachaLogic.ts'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2020 },
  });
  fs.writeFileSync(path.join(dir, 'gachaLogic.mjs'), outputText);
  return import(pathToFileURL(path.join(dir, 'gachaLogic.mjs')).href);
}

function mulberry32(a) {
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const RAR = ['common', 'uncommon', 'rare', 'epic', 'legendary'];
const rank = (r) => RAR.indexOf(r);
const prizes = RAR.flatMap((r) => [0, 1, 2].map((n) => ({ id: `${r}_${n}`, name: `${r}${n}`, rarity: r })));

async function setup() {
  const L = await load();
  const parsed = L.parseGachaConfig(readJson('data/gacha.json'));
  assert.ok(parsed.ok, parsed.reason);
  return { L, config: parsed.config };
}

test('設定: data/gacha.json の価格・救済・重複ポイントを読む。壊れていれば理由つきで失敗', async () => {
  const { L, config } = await setup();
  assert.deepEqual([config.costSingle, config.costTen, config.epicAt, config.tenGuarantee], [100, 900, 40, 'rare']);
  assert.equal(config.duplicatePoints.legendary, 150);
  assert.equal(config.rates.epic, 3.5);
  const raw = readJson('data/gacha.json');
  for (const broken of [null, {}, { banners: {} }, { ...raw, duplicatePoints: undefined }]) {
    const r = L.parseGachaConfig(broken);
    assert.equal(r.ok, false);
    assert.match(r.reason, /gacha\.json/);
  }
  const mut = (f) => {
    const c = structuredClone(raw);
    f(c);
    return L.parseGachaConfig(c);
  };
  assert.equal(mut((c) => (c.banners.standard.costSingle = 0)).ok, false);
  assert.equal(mut((c) => (c.banners.standard.rates = { common: 0 })).ok, false);
  assert.equal(mut((c) => (c.banners.standard.rates.mythic = 1)).ok, false);
  assert.equal(mut((c) => (c.banners.standard.pity.tenGuaranteeRarity = 'x')).ok, false);
});

test('価格: 1回は costSingle、10連は costTen。コイン不足は拒否で状態不変', async () => {
  const { L, config } = await setup();
  const base = { config, prizes, owned: [], pity: 5, rng: mulberry32(1) };
  const one = L.planGacha({ ...base, coins: 100, count: 1 });
  assert.ok(one.ok);
  assert.equal(one.cost, 100);
  assert.equal(one.results.length, 1);
  const ten = L.planGacha({ ...base, coins: 900, count: 10 });
  assert.ok(ten.ok);
  assert.equal(ten.cost, 900);
  assert.equal(ten.results.length, 10);
  const owned = ['a'];
  const short = L.planGacha({ ...base, owned, coins: 899, count: 10 });
  assert.deepEqual(short, { ok: false, reason: 'コインが足りません' });
  assert.deepEqual(owned, ['a']);
  assert.equal(L.planGacha({ ...base, coins: 99, count: 1 }).ok, false);
});

test('レアリティ分布: rates に概ね従う（シード固定・多数回。救済・保証は除いて1回ずつ）', async () => {
  const { L, config } = await setup();
  const rng = mulberry32(12345);
  const N = 40000;
  const cnt = Object.fromEntries(RAR.map((r) => [r, 0]));
  for (let i = 0; i < N; i++) cnt[L.pickPrize(config, prizes, rng).rarity]++;
  const total = Object.values(config.rates).reduce((a, x) => a + x, 0);
  for (const r of RAR) {
    const expect = config.rates[r] / total;
    const got = cnt[r] / N;
    assert.ok(Math.abs(got - expect) < 0.01, `${r}: ${got} vs ${expect}`);
  }
});

test('景品のあるレアリティだけで重みを取り直す', async () => {
  const { L, config } = await setup();
  const only = [
    { id: 'c', name: 'c', rarity: 'common' },
    { id: 'l', name: 'l', rarity: 'legendary' },
  ];
  const rng = mulberry32(7);
  let leg = 0;
  const N = 20000;
  for (let i = 0; i < N; i++) if (L.pickPrize(config, only, rng).rarity === 'legendary') leg++;
  assert.ok(Math.abs(leg / N - 0.5 / 60.5) < 0.005, `legendary ${leg / N}`);
});

test('救済: epicAt 回目は epic 以上を保証して pity が 0 に戻る。epic 以上が出ても 0', async () => {
  const { L, config } = await setup();
  for (let seed = 0; seed < 100; seed++) {
    const { picks, pity } = L.rollMany(config, prizes, mulberry32(seed), config.epicAt - 1, 1);
    assert.ok(rank(picks[0].rarity) >= rank('epic'), `seed ${seed}`);
    assert.equal(pity, 0);
  }
  // 自然に epic 以上が出たら 0
  let sawReset = false;
  for (let seed = 0; seed < 300 && !sawReset; seed++) {
    const { picks, pity } = L.rollMany(config, prizes, mulberry32(seed), 0, 1);
    if (rank(picks[0].rarity) >= rank('epic')) {
      assert.equal(pity, 0);
      sawReset = true;
    } else assert.equal(pity, 1);
  }
  assert.ok(sawReset);
  // epicAt が 0 なら救済なし
  const noPity = { ...config, epicAt: 0 };
  const r = L.rollMany({ ...noPity, rates: { common: 1 } }, prizes, mulberry32(1), 999, 1);
  assert.equal(r.picks[0].rarity, 'common');
});

test('10連保証: 1〜9回目に tenGuarantee 以上がなかったときだけ10回目で保証。救済と重なれば救済優先', async () => {
  const { L, config } = await setup();
  // 1〜9回目は common だけ（rates を common のみにして確かめ、10回目だけ rare 以上になる）
  const commonOnly = { ...config, rates: { common: 1, rare: 0, uncommon: 0, epic: 0, legendary: 0 } };
  const rng = mulberry32(3);
  // 1回目から9回目まで common しか出ない設定。10回目は rare 以上の中から選ぶ（rare だけ重み0なので均等に選ばれる）
  const r = L.rollMany(commonOnly, prizes, rng, 0, 10);
  assert.ok(r.picks.slice(0, 9).every((p) => p.rarity === 'common'));
  assert.ok(rank(r.picks[9].rarity) >= rank('rare'), r.picks[9].rarity);

  // 全10回が rare 以上になる条件を作らず、シード多数で「10連の結果に必ず rare 以上が1つ入る」ことを確認
  for (let seed = 0; seed < 300; seed++) {
    const res = L.rollMany(config, prizes, mulberry32(seed), 0, 10);
    assert.equal(res.picks.length, 10);
    assert.ok(res.picks.some((p) => rank(p.rarity) >= rank('rare')), `seed ${seed}`);
  }
  // 保証が要らない場合（1〜9回目に rare 以上がある）は10回目が common でもよい：rare 以上が1枚もなければ10回目は必ず rare 以上
  let commonTenth = 0;
  for (let seed = 0; seed < 300; seed++) {
    const res = L.rollMany(config, prizes, mulberry32(seed), 0, 10);
    const early = res.picks.slice(0, 9).some((p) => rank(p.rarity) >= rank('rare'));
    if (!early) assert.ok(rank(res.picks[9].rarity) >= rank('rare'));
    else if (res.picks[9].rarity === 'common') commonTenth++;
  }
  assert.ok(commonTenth > 0, '1〜9回目に保証以上があれば、10回目は保証されず common も出る');

  // 救済と重なったら救済優先（epic 以上）
  for (let seed = 0; seed < 50; seed++) {
    const res = L.rollMany(commonOnly, prizes, mulberry32(seed), config.epicAt - 1 - 9, 10);
    assert.ok(rank(res.picks[9].rarity) >= rank('epic'), `seed ${seed}`);
  }
});

test('重複: 持っている景品は duplicatePoints[レアリティ] を加算し、isNew は false', async () => {
  const { L, config } = await setup();
  const only = [{ id: 'e1', name: 'e1', rarity: 'epic' }];
  const plan = L.planGacha({ config, prizes: only, owned: ['e1'], coins: 900, pity: 0, count: 10, rng: mulberry32(9) });
  assert.ok(plan.ok);
  assert.equal(plan.results.length, 10);
  assert.ok(plan.results.every((r) => !r.isNew));
  assert.equal(plan.bonusPoints, config.duplicatePoints.epic * 10);
  // 新規は1回だけ isNew、2回目以降は重複
  const fresh = L.planGacha({ config, prizes: only, owned: [], coins: 100, pity: 0, count: 1, rng: mulberry32(9) });
  assert.equal(fresh.results[0].isNew, true);
  assert.deepEqual(fresh.owned, ['e1']);
  assert.equal(fresh.bonusPoints, 0);
  const ten = L.planGacha({ config, prizes: only, owned: [], coins: 900, pity: 0, count: 10, rng: mulberry32(9) });
  assert.equal(ten.results.filter((r) => r.isNew).length, 1);
  assert.equal(ten.bonusPoints, config.duplicatePoints.epic * 9);
});

test('景品が空なら拒否（コインは減らさない）', async () => {
  const { L, config } = await setup();
  const r = L.planGacha({ config, prizes: [], owned: [], coins: 9999, pity: 0, count: 1, rng: mulberry32(1) });
  assert.deepEqual(r, { ok: false, reason: 'ガチャの景品がありません' });
});

test('景品: shop.json の items から rankReward のあるものを除く（rust と同じ）', async () => {
  const { L } = await setup();
  const shop = readJson('data/shop.json');
  const all = Object.keys(shop.items);
  const ranked = all.filter((id) => shop.items[id].rankReward);
  assert.ok(ranked.length > 0);
  const list = L.gachaPrizes(shop);
  assert.equal(list.length, all.length - ranked.length);
  for (const id of ranked) assert.ok(!list.some((p) => p.id === id));
  // 配列形式でも同じ
  const arr = L.gachaPrizes({ items: [{ id: 'a', rarity: 'rare' }, { id: 'b', rarityx: 1, rankReward: 'gold' }] });
  assert.deepEqual(arr.map((p) => p.id), ['a']);
  // 実データの抽選に rankReward の品が混ざらない
  const { config } = await setup();
  const rng = mulberry32(5);
  for (let i = 0; i < 2000; i++) assert.ok(!ranked.includes(L.pickPrize(config, list, rng).id));
});

test('排出率の表示は景品のあるレアリティだけで割った%（小数2桁）。抽選と同じ分母', async () => {
  const { L, config } = await setup();
  const p = L.ratePercents(config, prizes);
  assert.deepEqual(p.map((x) => x.rarity), ['legendary', 'epic', 'rare', 'uncommon', 'common']);
  assert.equal(p.find((x) => x.rarity === 'epic').percent, 3.5);
  assert.equal(p.find((x) => x.rarity === 'common').percent, 60);
  // 景品のないレアリティは分母に入れない：common と legendary だけなら 60:0.5
  const two = L.ratePercents(config, [
    { id: 'c', name: 'c', rarity: 'common' },
    { id: 'l', name: 'l', rarity: 'legendary' },
  ]);
  assert.deepEqual(two, [
    { rarity: 'legendary', percent: 0.83 },
    { rarity: 'common', percent: 99.17 },
  ]);
});

test('検証の上限: 価格・重複ポイントは i32、epicAt は u32 まで（rust と同じ。超えたら拒否）', async () => {
  const { L } = await setup();
  const raw = readJson('data/gacha.json');
  const mut = (f) => {
    const c = structuredClone(raw);
    f(c);
    return L.parseGachaConfig(c).ok;
  };
  assert.equal(mut((c) => (c.banners.standard.costSingle = 2147483647)), true);
  assert.equal(mut((c) => (c.banners.standard.costSingle = 2147483648)), false);
  assert.equal(mut((c) => (c.banners.standard.costTen = 2147483648)), false);
  assert.equal(mut((c) => (c.duplicatePoints.rare = 2147483648)), false);
  assert.equal(mut((c) => (c.banners.standard.pity.epicAt = 4294967295)), true);
  assert.equal(mut((c) => (c.banners.standard.pity.epicAt = 4294967296)), false);
});

