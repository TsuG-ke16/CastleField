// JS の Game.js と Rust（WASM）を比べるテストの共通の部品（wasm の呼び出し・設定・盤面の要約・比べるイベント）。
// js_vs_rust_stepwise.test.mjs（決まった手の打ち方）と js_vs_rust_cpu.test.mjs（CPU の戦い方）が使う
import fs from 'node:fs';
import { Game, EVENT_TYPES } from '../../js/game/Game.js';
import { STRATEGIES } from '../../js/game/strategies.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const read = (n) => JSON.parse(fs.readFileSync(path.join(ROOT, 'data', n), 'utf8'));
export const enc = new TextEncoder();
export const dec = new TextDecoder();
const { instance } = await WebAssembly.instantiate(fs.readFileSync(path.join(ROOT, 'web/public/wasm/castlefield_wasm.wasm')), {});
export const e = instance.exports;

export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export function call(fn, ...args) {
  const raw = [];
  const allocs = [];
  for (const a of args) {
    if (typeof a === 'string') {
      const b = enc.encode(a);
      if (b.length === 0) {
        raw.push(0, 0);
        continue;
      }
      const p = e.cf_alloc(b.length);
      new Uint8Array(e.memory.buffer, p, b.length).set(b);
      raw.push(p, b.length);
      allocs.push([p, b.length]);
    } else raw.push(a);
  }
  const rc = fn(...raw);
  for (const [p, l] of allocs) e.cf_dealloc(p, l);
  if (rc < 0) throw new Error('wasm call failed');
  return JSON.parse(dec.decode(new Uint8Array(e.memory.buffer, e.cf_last_ptr(), e.cf_last_len())));
}

// 'infantry+shield' のように + でつなぐと、混ぜた山札（30枚を種類の数で分ける）。書いた順のまま JS・Rust に渡す
// （Rust の DeckDef も decks.json の書かれた順を保つので、並べ替えなくても山札の並びがそろう）
function deckCards(spec) {
  const types = spec.split('+');
  return Object.fromEntries(types.map((t) => [t, Math.floor(30 / types.length)]));
}

// real：data/decks.json の見本デッキ（コスト制）をそのまま使う（a・b はデッキのID）
// world：魔物・夜・天候を rules.json のとおりに出す（false なら確率を0にして出さない）
// first：先攻（'p1' / 'p2'）
// shared：全員共通の山札（deckMode "shared"）。rarities を渡すので、排出率で rules.deckSize 枚を引き当てる（a・b は使わない）。
//   noRarities も付けると、rarities を渡さず count 枚ずつの山札になる
export function config(a, b, { seed = 11, real = false, world = false, first = 'p1', stage = 'meadow', shared = false, noRarities = false } = {}) {
  const decks = real ? read('decks.json') : { ...read('decks.json'), dA: { name: 'a', cards: deckCards(a), costDeck: false }, dB: { name: 'b', cards: deckCards(b), costDeck: false } };
  const off = world ? {} : { monsterSpawnChance: 0, weatherChangeChance: 0, nightChance: 0 };
  return {
    cards: read('cards.json'),
    rules: { ...read('rules.json'), deckMode: shared ? 'shared' : real ? 'cost' : 'own', mulligan: false, ...off },
    monsters: read('monsters.json'), upgrades: read('upgrades.json'), castles: read('castles.json'), decks,
    rarities: noRarities ? undefined : read('rarities.json'), stages: read('stages.json'), weather: read('weather.json'),
    setup: { stage, firstPlayer: first, castles: ['standard', 'standard'], ...(shared ? {} : { decks: real ? [a, b] : ['dA', 'dB'] }) },
    seed,
  };
}

const status = (s) => `${s.statuses.poison ? `p${s.statuses.poison.amount}/${s.statuses.poison.turns}` : ''}${s.statuses.frozen ? `f${s.statuses.frozen}` : ''}`;
export const snap = (st, viewer) => ({
  phase: st.phase, turn: st.turn, round: st.round, cur: st.currentPlayer, winner: st.winner, first: st.firstPlayer,
  time: st.time, night: st.nightRoundsLeft, weather: st.weather ? `${st.weather.type}/${st.weather.roundsLeft}` : null,
  piles: [st.deckCount, st.discardCount, st.exhaustedCount],
  monsters: st.monsters.map((m) => `${m.type}:${m.hp}/${m.maxHp}@${m.roadId}:${m.attackIn}:${m.castleAttack}`),
  roads: st.roads.map((r) => r.roadId),
  players: Object.fromEntries(['p1', 'p2'].map((id) => {
    const p = st.players[id];
    return [id, {
      hp: p.castleHp, armor: p.armor, coins: p.coins, mp: p.mp, poison: [p.castlePoison, p.castlePoisonTurns],
      spirit: p.spirit ? `${p.spirit.type}:${p.spirit.amount}/${p.spirit.turns}` : null,
      luck: [p.luck ? `${p.luck.draws}x${p.luck.boost}` : null, p.permLuck ? `${p.permLuck.chance.toFixed(4)}x${p.permLuck.boost}` : null],
      hand: id === viewer ? p.hand.map((c) => c.type) : p.handCount,
      soldiers: p.soldiers.map((s) => `${s.type}:${s.hp}/${s.shield}@${s.roadId}:${s.position}a${s.attack}${status(s)}`),
    }];
  })),
});

// イベントの種類の並びは、Rust も出しているものだけ比べる（Rust がまだ出さないイベント：spellCast・soldierShot の target など）
export const COMPARED_EVENTS = new Set([
  'turnStarted', 'roundStarted', 'cardDrawn', 'deckShuffled', 'cardPlayed', 'soldierDeployed', 'soldierMoved', 'soldiersClashed',
  'soldierDamaged', 'soldierDestroyed', 'castleDamaged', 'armorExpired', 'castlePoisoned', 'castleCured', 'statusCleared',
  'monsterAppeared', 'monsterAttackedCastle', 'monsterClashed', 'monsterDamaged', 'monsterDefeated', 'monsterEvolved',
  'defenseRequested', 'defenseEnded', 'spellReflected', 'soldierDecoyed', 'spiritSummoned', 'spiritTriggered', 'spiritEnded',
  'timeChanged', 'weatherChanged', 'weatherLightning', 'attackMissed', 'overdriveChanged', 'discardRequired', 'cardDiscarded',
  'cardStolen', 'stageEruption', 'gameOver',
]);

/**
 * 2人の戦い方 [p1, p2] で決着まで進め、最初に食い違った歩（なければ null）を返す。
 * o は config のオプション（real・world・stage・first・shared など）に、aiSeed（CPU の乱数の種）。
 * before(js, h) を渡すと、始める前に JS の Game と Rust の handle に手を入れられる（デバッグ用メソッドのテスト）
 */
export function runCpuPair(a, b, strategies, { aiSeed = 99, maxSteps = 3000, before = null, ...o } = {}) {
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
    if (before) before(js, h);
    js.start();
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

