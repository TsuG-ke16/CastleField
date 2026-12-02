// 端末のガチャ（web/src/engine/gachaRules.ts）が、Rust サーバー（rust/server/src/gacha.rs の roll_many）と
// 同じ種で同じ結果になるかを、固定の見本（fixtures/gacha_rust_golden.json）と比べる。
//
// 見本の作り方（Rust を変えたら作り直す）：
//   1. fixtures/gen_gacha_golden.rs.txt を、cargo の新しい小さなプロジェクトの src/main.rs にする
//      （castlefield-core と serde_json に依存。gacha.rs は #[path] で取り込む。中の道を自分の場所に直す）
//   2. cargo run > web/tests/fixtures/gacha_rust_golden.json
// 見本は「作ったときの Rust」の結果なので、Rust だけを変えて見本を作り直さないと、この試験は食い違いに気づけない。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseGachaRules, rollMany } from '../src/engine/gachaRules.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const gachaJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/gacha.json'), 'utf8'));
const golden = JSON.parse(fs.readFileSync(path.join(HERE, 'fixtures/gacha_rust_golden.json'), 'utf8'));
const RARITIES = ['common', 'uncommon', 'rare', 'epic', 'legendary'];

// Rust の Mulberry32（rust/crates/castlefield-core/src/rng.rs）と同じ乱数
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pool(per) {
  const v = [];
  for (const r of RARITIES) for (let n = 0; n < per; n++) v.push({ id: `${r}_${n}`, rarity: r });
  return v;
}

test('同じ種なら Rust と同じ景品・同じ救済カウントになる（各レアリティ3品・1品）', () => {
  const rules = parseGachaRules(gachaJson);
  assert.ok(golden.cases.length >= 90);
  for (const c of golden.cases) {
    const r = rollMany(rules, pool(c.per), mulberry32(c.seed), c.pity, c.count);
    assert.deepEqual(
      r.items.map((i) => i.id),
      c.ids,
      `per=${c.per} seed=${c.seed} pity=${c.pity} count=${c.count}`
    );
    assert.equal(r.pity, c.pityAfter, `pity per=${c.per} seed=${c.seed}`);
  }
});
