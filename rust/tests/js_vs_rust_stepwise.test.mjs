// JS の Game.js と Rust（WASM）を、同じ手で1手ずつ比べる（盤面・城・手札・兵士・魔物）。
// 山札は1種類のカードだけ（JS と Rust でシャッフルの順番が違っても、引くカードが同じになる）。
// 魔物・天候・夜は出さない（乱数の使い方が違うと、出方がずれるため）。
// 手の打ち方：手番の人が、出せるカードを手札の左から順に、最初の対象で出す。出せなければターンを終える。防御は聞かれたら受ける。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Game } from '../../js/game/Game.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (n) => JSON.parse(fs.readFileSync(path.join(ROOT, 'data', n), 'utf8'));
const enc = new TextEncoder();
const dec = new TextDecoder();
const { instance } = await WebAssembly.instantiate(fs.readFileSync(path.join(ROOT, 'web/public/wasm/castlefield_wasm.wasm')), {});
const e = instance.exports;

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function call(fn, ...args) {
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

// 'infantry+shield' のように + でつなぐと、混ぜた山札（30枚を種類の数で分ける）。
// Rust のデッキは種類のキーが辞書順（BTreeMap）なので、JS も辞書順に並べて山札の並びをそろえる
function deckCards(spec) {
  const types = spec.split('+').sort();
  return Object.fromEntries(types.map((t) => [t, Math.floor(30 / types.length)]));
}

// real：data/decks.json の見本デッキ（コスト制）をそのまま使う（a・b はデッキのID）
function config(a, b, { seed = 11, real = false } = {}) {
  const decks = real ? read('decks.json') : { ...read('decks.json'), dA: { name: 'a', cards: deckCards(a), costDeck: false }, dB: { name: 'b', cards: deckCards(b), costDeck: false } };
  return {
    cards: read('cards.json'),
    rules: { ...read('rules.json'), deckMode: real ? 'cost' : 'own', mulligan: false, monsterSpawnChance: 0, weatherChangeChance: 0, nightChance: 0 },
    monsters: read('monsters.json'), upgrades: read('upgrades.json'), castles: read('castles.json'), decks,
    rarities: read('rarities.json'), stages: read('stages.json'), weather: read('weather.json'),
    setup: { stage: 'meadow', firstPlayer: 'p1', castles: ['standard', 'standard'], decks: real ? [a, b] : ['dA', 'dB'] },
    seed,
  };
}

const snap = (st, viewer) => ({
  phase: st.phase, turn: st.turn, cur: st.currentPlayer, winner: st.winner,
  players: Object.fromEntries(['p1', 'p2'].map((id) => {
    const p = st.players[id];
    return [id, { hp: p.castleHp, armor: p.armor, coins: p.coins, mp: p.mp, hand: id === viewer ? p.hand.map((c) => c.type) : p.handCount, soldiers: p.soldiers.map((s) => `${s.type}:${s.hp}/${s.shield}@${s.position}`) }];
  })),
});

/** 同じ手を打ちながら比べ、最初に食い違った手（なければ null）を返す */
function runPair(a, b, maxSteps = 300, opts = {}) {
  const cfg = config(a, b, opts);
  const js = new Game({ ...cfg, rng: mulberry32(cfg.seed) });
  js.start();
  const [p, l] = (() => {
    const bytes = enc.encode(JSON.stringify(cfg));
    const ptr = e.cf_alloc(bytes.length);
    new Uint8Array(e.memory.buffer, ptr, bytes.length).set(bytes);
    return [ptr, bytes.length];
  })();
  const h = e.cf_new(p, l);
  e.cf_dealloc(p, l);
  try {
    call((x) => e.cf_start(x), h);
    for (let step = 0; step < maxSteps; step++) {
      const cur = js.getState('').currentPlayer;
      const viewer = js.getState('').phase === 'defend' ? js.getState('').defense.defenderId : cur;
      const ja = js.getState(viewer);
      const rb = call((x, q, n) => e.cf_get_state(x, q, n), h, viewer);
      const sa = snap(ja, viewer);
      const sb = snap(rb, viewer);
      if (JSON.stringify(sa) !== JSON.stringify(sb)) return { step, js: sa, rust: sb };
      if (ja.phase === 'gameOver') return null;
      if (ja.phase === 'defend') {
        js.passDefense();
        call((x) => e.cf_pass_defense(x), h);
        continue;
      }
      if (ja.phase === 'discard') {
        const n = ja.players[cur].hand.length - ja.players[cur].maxHand;
        js.discard(ja.players[cur].hand.slice(0, n).map((c) => c.cardId));
        call((x, q, k) => e.cf_discard(x, q, k), h, JSON.stringify(rb.players[cur].hand.slice(0, n).map((c) => c.cardId)));
        continue;
      }
      let played = false;
      for (let i = 0; i < ja.players[cur].hand.length && !played; i++) {
        const t = js.getTargets(ja.players[cur].hand[i].cardId);
        if (!t.length || !js.playCard(ja.players[cur].hand[i].cardId, t[0]).ok) continue;
        const r = call((x, cp, cl, tp, tl) => e.cf_play_card(x, cp, cl, tp, tl), h, rb.players[cur].hand[i].cardId, JSON.stringify(t[0]));
        if (!r.ok) return { step, rustRefused: ja.players[cur].hand[i].type, target: t[0], reason: r.reason };
        played = true;
      }
      if (!played) {
        js.endTurn();
        call((x) => e.cf_end_turn(x), h);
      }
    }
    return null;
  } finally {
    e.cf_free(h);
  }
}

// 一致している組み合わせ（食い違いを直したら、ここに足す）
const PAIRS = [
  ['infantry', 'chainBlast'], ['knight', 'chainBlast'], ['infantry', 'moonrise'],
  ['infantry', 'infantry'], ['knight', 'spearman'], ['cavalry', 'scout'], ['hero', 'heavy'], ['giant', 'frostBreath'],
  ['archer', 'infantry'], ['apprenticeArcher', 'knight'], ['mage', 'heavy'], ['mage', 'cavalry'],
  ['infantry', 'fireball'], ['infantry', 'thunder'], ['infantry', 'bolt'], ['infantry', 'bigThunder'], ['infantry', 'heal'],
  ['infantry', 'minorHeal'], ['infantry', 'greatHeal'], ['infantry', 'inferno'], ['infantry', 'starfall'], ['infantry', 'raijin'],
  ['infantry', 'judgment'], ['infantry', 'galeForce'], ['infantry', 'ignitionBurst'], ['infantry', 'shieldBlast'],
  ['infantry', 'powderKeg'], ['infantry', 'manaRaid'], ['infantry', 'lifeSteal'], ['infantry', 'desperateShot'],
  ['infantry', 'fireSpirit'], ['infantry', 'fireKing'], ['infantry', 'treasure'], ['infantry', 'manaCrystal'],
  ['infantry', 'blessing'], ['infantry', 'thief'], ['infantry', 'frozenWorld'], ['infantry', 'dawnbreak'], ['infantry', 'antidote'],
  // 城の毒・凍結の重ねがけ・背水の陣
  ['infantry', 'poisonMist'], ['infantry', 'venom'], ['infantry', 'toxicRain'], ['infantry', 'deathMist'], ['infantry', 'plague'],
  ['infantry', 'deepFreeze'], ['infantry', 'glacier'], ['infantry', 'absoluteZero'], ['infantry', 'meteor'], ['infantry', 'apocalypse'],
  ['infantry', 'holyLight'], ['infantry', 'goddess'], ['infantry', 'greatFireSpirit'], ['infantry', 'adapt'], ['infantry', 'goldVein'],
  ['infantry', 'kingTreasure'], ['infantry', 'manaShard'], ['infantry', 'manaDrop'], ['infantry', 'manaSpring'], ['infantry', 'worldTreeDew'],
  ['infantry', 'manaDice'], ['infantry', 'buffDice'],
  // 精霊（自分に向ける水・風・土、土は軽減・風は速さ）・浄化
  ['infantry', 'waterSpirit'], ['infantry', 'greatWaterSpirit'], ['infantry', 'windSpirit'], ['infantry', 'greatWindSpirit'],
  ['infantry', 'earthSpirit'], ['infantry', 'greatEarthSpirit'], ['infantry', 'waterKing'], ['infantry', 'windKing'],
  ['infantry', 'earthKing'], ['infantry', 'purifyFlare'], ['knight', 'earthSpirit'], ['archer', 'windSpirit'],
  // 混ぜた山札（捨て札を混ぜ直す順・防御を聞くか・城壁の上限まで）
  ['infantry+flameSword', 'infantry+waterSpear'], ['knight+shield', 'infantry+thunder'], ['infantry+fireball', 'knight+wall'],
  ['archer+infantry', 'mage+knight'], ['archer+bigShield+fireball', 'mage+ironSword+minorHeal'], ['heavy+venom+antidote', 'scout+galeForce+meteor'],
  // 兵士が城に着いたときの防御（城壁・身代わり）と進軍の続き・周回の上限
  ['infantry+flameSword+shield', 'knight+waterSpear+wall'], ['knight+decoy', 'infantry+wall'], ['infantry+sandbag+decoy', 'knight+fireball'],
  ['spearman+heal+sandbag', 'cavalry+bolt+frostBreath'],
];

for (const [a, b] of PAIRS) {
  test(`JS と Rust が1手ずつ一致する：${a} の山札 vs ${b} の山札`, () => {
    const diff = runPair(a, b);
    assert.equal(diff, null, JSON.stringify(diff));
  });
}

// 見本のデッキ（data/decks.json の書かれた順のまま。Rust も JSON のキーの順を保つ）で、種を変えて最後まで一致する
const REAL = [['costBalance', 'costAssault'], ['costAssault', 'costFortress'], ['costFortress', 'costBalance']];
for (const [a, b] of REAL) {
  for (const seed of [1, 21, 55, 144]) {
    test(`JS と Rust が1手ずつ一致する：見本デッキ ${a} vs ${b}（種 ${seed}）`, () => {
      const diff = runPair(a, b, 300, { seed, real: true });
      assert.equal(diff, null, JSON.stringify(diff));
    });
  }
}
