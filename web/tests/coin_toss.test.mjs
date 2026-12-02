import test from 'node:test';
import assert from 'node:assert/strict';
import { coinTossFirst } from '../src/engine/coinToss.ts';

test('コイントス：同じ種なら同じ。たくさん投げるとだいたい半分ずつ', () => {
  assert.equal(coinTossFirst(7), coinTossFirst(7));
  let p2 = 0;
  const n = 4000;
  for (let i = 0; i < n; i++) if (coinTossFirst(Date.UTC(2026, 0, 1) + i * 977) === 'p2') p2++;
  assert.ok(Math.abs(p2 / n - 0.5) < 0.05, `p2 の割合 ${p2 / n}`);
  // 連番の種でも偏らない
  let q = 0;
  for (let i = 0; i < n; i++) if (coinTossFirst(i) === 'p2') q++;
  assert.ok(Math.abs(q / n - 0.5) < 0.05, `連番 ${q / n}`);
});
