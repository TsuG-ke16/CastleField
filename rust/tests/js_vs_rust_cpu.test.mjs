// CPU の戦い方を、JS（js/game/strategies.js）と Rust（castlefield-core の ai.rs）で比べる。
// JS は tests/sim/sim.js と同じ動かし方（防御はその人の戦い方が返事・手札が多ければ捨てる・メインは takeTurn → endTurn）、
// Rust は wasm の cf_sim_step（ai.rs の sim_step）で1歩ずつ進め、同じ CPU の乱数（種）で、1歩ごとに盤面とイベントの並びを比べる。
import test from 'node:test';
import assert from 'node:assert/strict';
import { runCpuPair } from './parity-helpers.mjs';

// 戦い方の組み合わせ（ひとりで遊ぶの強さ：よわい＝defensive・ふつう＝rush・つよい＝smart。ほかの戦い方も）
const MATCHES = [
  ['smart', 'smart'], ['smart', 'random'], ['rush', 'defensive'], ['defensive', 'smart'], ['rush', 'smart'],
  ['aggro', 'guard'], ['guard', 'random'], ['random', 'random'], ['pass', 'smart'],
];

for (const strategies of MATCHES) {
  for (const [a, b, o] of [
    ['costBalance', 'costAssault', { real: true, world: true, seed: 3 }],
    ['costFortress', 'costBalance', { real: true, world: true, seed: 8, first: 'p2' }],
    ['infantry', 'knight', { shared: true, world: true, seed: 5 }],
  ]) {
    test(`CPU の戦い方が JS と1歩ずつ一致する：${strategies.join(' vs ')}（${a} vs ${b} ${JSON.stringify(o)}）`, () => {
      const diff = runCpuPair(a, b, strategies, o);
      assert.equal(diff, null, JSON.stringify(diff));
    });
  }
}
