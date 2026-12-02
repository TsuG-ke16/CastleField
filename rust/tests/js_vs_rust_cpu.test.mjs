// CPU の戦い方を、JS（js/game/strategies.js）と Rust（castlefield-core の ai.rs）で比べる。
// JS は tests/sim/sim.js と同じ動かし方（防御はその人の戦い方が返事・手札が多ければ捨てる・メインは takeTurn → endTurn）、
// Rust は wasm の cf_sim_step（ai.rs の sim_step）で1歩ずつ進め、同じ CPU の乱数（種）で、1歩ごとに盤面とイベントの並びを比べる。
import test from 'node:test';
import assert from 'node:assert/strict';
import { Game, EVENT_TYPES } from '../../js/game/Game.js';
import { STRATEGIES } from '../../js/game/strategies.js';
import { e, mulberry32, call, config, snap, COMPARED_EVENTS, enc } from './parity-helpers.mjs';

/**
 * 2人の戦い方 [p1, p2] で決着まで進め、最初に食い違った歩（なければ null）を返す。
 * o は parity-helpers の config のオプション（real・world・stage・first・shared など）に、aiSeed（CPU の乱数の種）
 */
function runCpuPair(a, b, strategies, { aiSeed = 99, maxSteps = 3000, ...o } = {}) {
  const cfg = config(a, b, o);
  const js = new Game({ ...cfg, rules: { ...cfg.rules, defenseReaction: true }, rng: mulberry32(cfg.seed) });
  const jsEvents = [];
  for (const type of EVENT_TYPES) js.on(type, () => jsEvents.push(type));
  const aiRng = mulberry32(aiSeed);
  const strategyOf = (pid) => STRATEGIES[strategies[Number(pid.slice(1)) - 1]];
  const ctx = { cards: cfg.cards, rules: cfg.rules, discardCount: 0, upgrades: cfg.upgrades };
  js.on('discardRequired', (ev) => { ctx.discardCount = ev.count; });
  const settle = () => {
    for (let i = 0; i < 50 && js.getState(null).phase === 'defend'; i++) {
      const d = js.getState(null).defense.defenderId;
      strategyOf(d).respond(js, d, aiRng, ctx);
    }
  };
  ctx.onDefense = settle;
  js.start();

  const bytes = enc.encode(JSON.stringify({ ...cfg, rules: { ...cfg.rules, defenseReaction: true } }));
  const ptr = e.cf_alloc(bytes.length);
  new Uint8Array(e.memory.buffer, ptr, bytes.length).set(bytes);
  const h = e.cf_new(ptr, bytes.length);
  e.cf_dealloc(ptr, bytes.length);
  const rustEvents = [];
  const drain = () => { for (const ev of call((x) => e.cf_drain_events(x), h)) rustEvents.push(ev.type); };
  const strats = JSON.stringify({ p1: strategies[0], p2: strategies[1] });
  try {
    call((x) => e.cf_set_cpu_seed(x, aiSeed), h);
    drain();
    for (const ev of call((x) => e.cf_start(x), h)) rustEvents.push(ev.type);
    for (let step = 0; step < maxSteps; step++) {
      drain();
      const je = jsEvents.filter((t) => COMPARED_EVENTS.has(t));
      const re = rustEvents.filter((t) => COMPARED_EVENTS.has(t));
      if (JSON.stringify(je) !== JSON.stringify(re)) {
        const i = je.findIndex((t, k) => t !== re[k]);
        return { step, events: { at: i, js: je.slice(Math.max(0, i - 4), i + 6), rust: re.slice(Math.max(0, i - 4), i + 6) } };
      }
      const now = js.getState(null);
      const viewer = now.phase === 'defend' ? now.defense.defenderId : now.currentPlayer;
      const sa = snap(js.getState(viewer), viewer);
      const sb = snap(call((x, q, n) => e.cf_get_state(x, q, n), h, viewer), viewer);
      if (JSON.stringify(sa) !== JSON.stringify(sb)) return { step, js: sa, rust: sb };
      if (now.phase === 'gameOver') return null;
      // JS：sim.js のループの中身と同じ
      if (now.phase === 'defend') settle();
      else if (now.phase === 'discard') js.discard(strategyOf(now.currentPlayer).chooseDiscard(js, now.currentPlayer, aiRng, ctx));
      else {
        const pid = now.currentPlayer;
        strategyOf(pid).takeTurn(js, pid, aiRng, ctx);
        if (js.getState(null).phase !== 'gameOver') js.endTurn();
      }
      // Rust：同じ1歩
      call((x, q, n) => e.cf_sim_step(x, q, n), h, strats);
    }
    return { notFinished: `${maxSteps}歩で決着しなかった` };
  } finally {
    e.cf_free(h);
  }
}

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
