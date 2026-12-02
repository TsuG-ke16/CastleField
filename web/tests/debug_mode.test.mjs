import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCardList, readDebugParams } from '../src/engine/debugMode.ts';

test('?debug=1 と ?seed= を読む', () => {
  assert.deepEqual(readDebugParams('?debug=1&seed=42'), { debug: true, seed: 42 });
  assert.deepEqual(readDebugParams(''), { debug: false, seed: null });
  assert.deepEqual(readDebugParams('?debug=0&seed=abc'), { debug: false, seed: null });
  assert.equal(readDebugParams('?debug=1&seed=-1').seed, 4294967295);
});

test('?seed= は ?debug=1 のときだけ効く（debug なしでは山札の順番を固定できない）', () => {
  assert.deepEqual(readDebugParams('?seed=42'), { debug: false, seed: null });
  assert.deepEqual(readDebugParams('?debug=0&seed=42'), { debug: false, seed: null });
  assert.deepEqual(readDebugParams('?debug=true&seed=42'), { debug: true, seed: 42 });
});

test('カードの並びを読む（数・×・知らない種類）', () => {
  const known = { infantry: {}, fireball: {} };
  assert.deepEqual(parseCardList('infantry, fireball 2', known), { types: ['infantry', 'fireball', 'fireball'], unknown: [] });
  assert.deepEqual(parseCardList('infantry×3\nnope', known), { types: ['infantry', 'infantry', 'infantry'], unknown: ['nope'] });
  assert.deepEqual(parseCardList('、 ,', known), { types: [], unknown: [] });
});
