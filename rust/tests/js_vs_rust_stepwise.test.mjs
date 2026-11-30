// JS の Game.js と Rust（WASM）を、同じ手で1手ずつ、決着まで比べる（盤面・城・手札・兵士・魔物・山札の数・状態異常・精霊・攻撃力・
// 天候・昼夜と、Rust も出すイベントの種類の並び）。
// 手の打ち方：手番の人が、出せるカードを手札の左から順に、最初の対象で出す。出せなければターンを終える。
// 防御は聞かれたら受ける（defend: true の組は、出せる防御カードを左から出す）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Game, EVENT_TYPES } from '../../js/game/Game.js';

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
function config(a, b, { seed = 11, real = false, world = false, first = 'p1', stage = 'meadow', shared = false, noRarities = false } = {}) {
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
const snap = (st, viewer) => ({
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
const COMPARED_EVENTS = new Set([
  'turnStarted', 'roundStarted', 'cardDrawn', 'deckShuffled', 'cardPlayed', 'soldierDeployed', 'soldierMoved', 'soldiersClashed',
  'soldierDamaged', 'soldierDestroyed', 'castleDamaged', 'armorExpired', 'castlePoisoned', 'castleCured', 'statusCleared',
  'monsterAppeared', 'monsterAttackedCastle', 'monsterClashed', 'monsterDamaged', 'monsterDefeated', 'monsterEvolved',
  'defenseRequested', 'defenseEnded', 'spellReflected', 'soldierDecoyed', 'spiritSummoned', 'spiritTriggered', 'spiritEnded',
  'timeChanged', 'weatherChanged', 'weatherLightning', 'attackMissed', 'overdriveChanged', 'discardRequired', 'cardDiscarded',
  'cardStolen', 'stageEruption', 'gameOver',
]);

// 対象の一覧を、null・undefined のキーを除いた文字列にする（Rust は使わないキーを null で返す）
const targetKeys = (list) => JSON.stringify(list.map((t) => Object.fromEntries(Object.entries(t).filter(([, v]) => v !== null && v !== undefined))));

/**
 * 同じ手を打ちながら比べ、最初に食い違った手（なければ null）を返す。決着まで進める（maxSteps で決着しなければ食い違いとして返す）。
 * defend：防御を聞かれたら、出せる防御カードを手札の左から出す（なければ受ける）
 */
function runPair(a, b, { maxSteps = 4000, defend = false, buy = false, ...opts } = {}) {
  const cfg = config(a, b, opts);
  const js = new Game({ ...cfg, rng: mulberry32(cfg.seed) });
  const jsEvents = [];
  for (const type of EVENT_TYPES) js.on(type, () => jsEvents.push(type));
  js.start();
  const [p, l] = (() => {
    const bytes = enc.encode(JSON.stringify(cfg));
    const ptr = e.cf_alloc(bytes.length);
    new Uint8Array(e.memory.buffer, ptr, bytes.length).set(bytes);
    return [ptr, bytes.length];
  })();
  const h = e.cf_new(p, l);
  e.cf_dealloc(p, l);
  const rustEvents = [];
  const drainRust = (list) => {
    for (const ev of list) rustEvents.push(ev.type);
  };
  try {
    drainRust(call((x) => e.cf_start(x), h));
    for (let step = 0; step < maxSteps; step++) {
      drainRust(call((x) => e.cf_drain_events(x), h));
      const je = jsEvents.filter((t) => COMPARED_EVENTS.has(t));
      const re = rustEvents.filter((t) => COMPARED_EVENTS.has(t));
      if (JSON.stringify(je) !== JSON.stringify(re)) {
        const i = je.findIndex((t, k) => t !== re[k]);
        return { step, events: { at: i, js: je.slice(Math.max(0, i - 4), i + 6), rust: re.slice(Math.max(0, i - 4), i + 6) } };
      }
      const cur = js.getState('').currentPlayer;
      const viewer = js.getState('').phase === 'defend' ? js.getState('').defense.defenderId : cur;
      const ja = js.getState(viewer);
      const rb = call((x, q, n) => e.cf_get_state(x, q, n), h, viewer);
      const sa = snap(ja, viewer);
      const sb = snap(rb, viewer);
      if (JSON.stringify(sa) !== JSON.stringify(sb)) return { step, js: sa, rust: sb };
      if (ja.phase === 'gameOver') return null;
      if (ja.phase === 'defend') {
        const hand = ja.players[viewer].hand;
        // 防御を聞かれたとき、手札の全カードで、出せるか（canDefend）と理由の文も比べる
        for (let i = 0; i < hand.length; i++) {
          const jc = js.canDefend(hand[i].cardId);
          const rc = call((x, cp, cl, tp, tl) => e.cf_can_defend(x, cp, cl, tp, tl), h, rb.players[viewer].hand[i].cardId, '');
          if (jc.ok !== (rc.ok || !!rc.needsTarget) || (!jc.ok && jc.reason !== rc.reason)) return { step, canDefend: { type: hand[i].type, js: jc, rust: rc } };
        }
        let used = false;
        for (let i = 0; defend && i < hand.length && !used; i++) {
          const t = js.getDefenseTargets(hand[i].cardId);
          if (!t.length) continue;
          const rt = call((x, cp, cl) => e.cf_get_defense_targets(x, cp, cl), h, rb.players[viewer].hand[i].cardId);
          if (JSON.stringify(rt) !== JSON.stringify(t)) return { step, defenseTargets: { js: t, rust: rt } };
          if (!js.defend(hand[i].cardId, t[0]).ok) continue;
          const r = call((x, cp, cl, tp, tl) => e.cf_defend(x, cp, cl, tp, tl), h, rb.players[viewer].hand[i].cardId, JSON.stringify(t[0]));
          if (!r.ok) return { step, rustRefusedDefense: hand[i].type, reason: r.reason };
          used = true;
        }
        if (!used) {
          js.passDefense();
          call((x) => e.cf_pass_defense(x), h);
        }
        continue;
      }
      if (ja.phase === 'discard') {
        const n = ja.players[cur].hand.length - ja.players[cur].maxHand;
        js.discard(ja.players[cur].hand.slice(0, n).map((c) => c.cardId));
        call((x, q, k) => e.cf_discard(x, q, k), h, JSON.stringify(rb.players[cur].hand.slice(0, n).map((c) => c.cardId)));
        continue;
      }
      // 強化を買えるか（canBuyUpgrade）と、手札の2枚ずつで合成できるか（canFuse）も、理由の文まで比べる
      for (const u of Object.keys(cfg.upgrades)) {
        const jc = js.canBuyUpgrade(u);
        const rc = call((x, q, n) => e.cf_can_buy_upgrade(x, q, n), h, u);
        if (jc.ok !== rc.ok || (!jc.ok && jc.reason !== rc.reason)) return { step, canBuyUpgrade: { upgrade: u, js: jc, rust: rc } };
      }
      {
        const hd = ja.players[cur].hand;
        const rh = rb.players[cur].hand;
        for (let i = 0; i < hd.length; i++) {
          for (let j = i + 1; j < hd.length; j++) {
            const jc = js.canFuse(hd[i].cardId, hd[j].cardId);
            const rc = call((x, a1, a2, b1, b2) => e.cf_can_fuse(x, a1, a2, b1, b2), h, rh[i].cardId, rh[j].cardId);
            if (jc.ok !== rc.ok || (!jc.ok && jc.reason !== rc.reason)) return { step, canFuse: { types: [hd[i].type, hd[j].type], js: jc, rust: rc } };
          }
        }
      }
      // buy：買える強化があれば1つ買う（1手として数え、次の手で状態を比べる）。true なら upgrades.json の書かれた順、配列ならその順
      if (buy) {
        const order = buy === true ? Object.keys(cfg.upgrades) : buy;
        const u = order.find((id) => js.canBuyUpgrade(id).ok);
        if (u) {
          js.buyUpgrade(u);
          const r = call((x, q, n) => e.cf_buy_upgrade(x, q, n), h, u);
          if (!r.ok) return { step, rustRefusedUpgrade: u, reason: r.reason };
          continue;
        }
      }
      // 手札の全カードで、出せるか（canPlayCard）と、出せるときの対象（getTargets）も比べる（出しても何も起きないカードを Rust でも出せないように）
      for (let i = 0; i < ja.players[cur].hand.length; i++) {
        const jc = js.canPlayCard(ja.players[cur].hand[i].cardId);
        const rc = call((x, cp, cl, tp, tl) => e.cf_can_play_card(x, cp, cl, tp, tl), h, rb.players[cur].hand[i].cardId, '');
        const jok = jc.ok;
        const rok = rc.ok || !!rc.needsTarget;
        if (jok !== rok) return { step, playable: { type: ja.players[cur].hand[i].type, js: [jok, jc.reason], rust: [rok, rc.reason] } };
        if (!jok) {
          if (jc.reason !== rc.reason) return { step, reason: { type: ja.players[cur].hand[i].type, js: jc.reason, rust: rc.reason } };
          continue;
        }
        const jt = targetKeys(js.getTargets(ja.players[cur].hand[i].cardId));
        const rt = targetKeys(call((x, cp, cl) => e.cf_get_targets(x, cp, cl), h, rb.players[cur].hand[i].cardId));
        if (jt !== rt) return { step, targets: { type: ja.players[cur].hand[i].type, js: jt, rust: rt } };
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
    return { notFinished: `${maxSteps}手で決着しなかった`, js: snap(js.getState(null), null) };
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
      const diff = runPair(a, b, { seed, real: true });
      assert.equal(diff, null, JSON.stringify(diff));
    });
  }
}

// 先攻が p2（コイントス）・防御カードを出す手の打ち方・暗殺者（見えない兵士）とゴーレム（護衛）
const OPTION_PAIRS = [
  ['infantry', 'infantry', { first: 'p2' }], ['knight+wall', 'infantry+fireball', { first: 'p2' }],
  ['archer+infantry', 'mage+knight', { first: 'p2', seed: 4 }],
  ['infantry+flameSword+shield', 'knight+waterSpear+wall', { defend: true }], ['knight+decoy+reflect', 'infantry+fireball+wall', { defend: true }],
  ['infantry+sandbag+decoy', 'knight+fireball+bigShield', { defend: true, first: 'p2' }],
  ['assassin', 'beast_golem'], ['assassin+infantry', 'beast_golem+archer'], ['beast_golem+knight', 'assassin+thunder', { first: 'p2' }],
];
for (const [a, b, o] of OPTION_PAIRS) {
  test(`JS と Rust が1手ずつ一致する：${a} vs ${b}（${JSON.stringify(o ?? {})}）`, () => {
    const diff = runPair(a, b, o);
    assert.equal(diff, null, JSON.stringify(diff));
  });
}

// 魔物・夜・天候を rules.json のとおりに出す（周回の始めの 天候 → 夜 → 雷・砂嵐 → 魔物 の乱数の使い方も比べる）
const WORLD = [
  ['infantry', 'knight', { seed: 3 }], ['infantry+fireball+wall', 'knight+thunder+shield', { seed: 4, defend: true }],
  ['archer+infantry+fireSpirit', 'mage+waterSpirit+knight', { seed: 6 }], ['weatherCall+infantry', 'moonrise+knight+dawnbreak', { seed: 8 }],
  // 闇の森（ステージの nightChance・nightRoundsBonus）で、夜の獣・暗殺者
  ['assassin+beast_goblin+infantry', 'knight+archer', { seed: 2, stage: 'darkForest' }], ['assassin+beast_goblin', 'heavy+mage', { seed: 9, stage: 'darkForest', first: 'p2' }],
  ['costBalance', 'costAssault', { seed: 5, real: true }], ['costFortress', 'costBalance', { seed: 21, real: true, first: 'p2', defend: true }],
  ['costAssault', 'costFortress', { seed: 77, real: true, defend: true }],
];
for (const [a, b, o] of WORLD) {
  test(`JS と Rust が1手ずつ一致する（魔物・夜・天候あり）：${a} vs ${b}（${JSON.stringify(o)}）`, () => {
    const diff = runPair(a, b, { world: true, ...o });
    assert.equal(diff, null, JSON.stringify(diff));
  });
}

// ステージに合う属性の武器を持った兵士のダメージ（elementMultiplier 倍・切り上げ）。戦い・射撃・城へのダメージ
const STAGE_ELEMENT = [
  ['infantry+windBow', 'knight+heavy', { stage: 'darkForest', seed: 1 }], ['infantry+windBow', 'knight+heavy', { stage: 'darkForest', seed: 3, first: 'p2' }],
  ['mage+windBow', 'heavy+knight', { stage: 'darkForest', seed: 2 }], ['mage+windBow', 'heavy+knight', { stage: 'darkForest', seed: 4, first: 'p2' }],
  ['infantry+earthHammer', 'knight+heavy', { stage: 'desert', seed: 1 }], ['infantry+earthHammer', 'knight+heavy', { stage: 'desert', seed: 5, first: 'p2' }],
];
for (const [a, b, o] of STAGE_ELEMENT) {
  test(`JS と Rust が1手ずつ一致する（ステージの属性）：${a} vs ${b}（${JSON.stringify(o)}）`, () => {
    const diff = runPair(a, b, o);
    assert.equal(diff, null, JSON.stringify(diff));
  });
}

// ステージの魔法の増加（effectBonus）：古代遺跡の城・兵士へのダメージの魔法+2（攻撃を受けたときの防御の量も）
const STAGE_EFFECT = [
  ['mage+fireball', 'knight+thunder', { stage: 'ruins', seed: 1 }], ['infantry+fireball', 'knight+bolt', { stage: 'ruins', seed: 2, defend: true }],
  ['knight+thunder', 'infantry+fireball', { stage: 'ruins', seed: 3, first: 'p2' }], ['infantry+bigThunder', 'heavy+inferno', { stage: 'ruins', seed: 1, defend: true }],
  ['infantry+shield', 'knight+thunder', { stage: 'ruins', seed: 2, defend: true, first: 'p2' }],
];
for (const [a, b, o] of STAGE_EFFECT) {
  test(`JS と Rust が1手ずつ一致する（ステージの魔法の増加）：${a} vs ${b}（${JSON.stringify(o)}）`, () => {
    const diff = runPair(a, b, o);
    assert.equal(diff, null, JSON.stringify(diff));
  });
}

// 溶岩：ターンの終わりの灼熱・溶岩マスのやけど・周回の始めの噴火（stageEruption）・浄化でやけどが治る
const STAGE_LAVA = [
  ['infantry+flameSword', 'knight', { stage: 'lava', seed: 1 }], ['archer+infantry', 'mage+knight', { stage: 'lava', seed: 2, world: true }],
  ['infantry+purifyFlare', 'knight+flameSword', { stage: 'lava', seed: 3, first: 'p2' }], ['heavy+shield', 'infantry+thunder', { stage: 'lava', seed: 4, defend: true }],
  ['costBalance', 'costAssault', { stage: 'lava', seed: 3, real: true, world: true }], ['costAssault', 'costFortress', { stage: 'lava', seed: 4, real: true, world: true, first: 'p2', defend: true }],
];
for (const [a, b, o] of STAGE_LAVA) {
  test(`JS と Rust が1手ずつ一致する（溶岩）：${a} vs ${b}（${JSON.stringify(o)}）`, () => {
    const diff = runPair(a, b, o);
    assert.equal(diff, null, JSON.stringify(diff));
  });
}

// 氷：止められずに歩き切った兵士が滑って1マス余分に進む（slipChance）・凍結の休み+1・盾+1
const STAGE_ICE = [
  ['infantry+waterSpear', 'knight+frostBreath+shield', { stage: 'ice', seed: 1 }], ['cavalry+scout', 'infantry+glacier', { stage: 'ice', seed: 2, first: 'p2' }],
  ['heavy+bigShield', 'infantry+deepFreeze', { stage: 'ice', seed: 3, defend: true }], ['archer+infantry', 'mage+knight', { stage: 'ice', seed: 4, world: true }],
  ['costAssault', 'costFortress', { stage: 'ice', seed: 4, real: true, world: true }], ['costFortress', 'costBalance', { stage: 'ice', seed: 2, real: true, world: true, first: 'p2', defend: true }],
];
for (const [a, b, o] of STAGE_ICE) {
  test(`JS と Rust が1手ずつ一致する（氷）：${a} vs ${b}（${JSON.stringify(o)}）`, () => {
    const diff = runPair(a, b, o);
    assert.equal(diff, null, JSON.stringify(diff));
  });
}

// 砂漠：弓兵・魔法使いの射程−1（最低1）
const STAGE_DESERT = [
  ['archer+windBow', 'infantry+knight', { stage: 'desert', seed: 1 }], ['mage+knight', 'heavy+infantry', { stage: 'desert', seed: 2, first: 'p2' }],
  ['archer+infantry', 'mage+knight', { stage: 'desert', seed: 3, world: true }], ['apprenticeArcher+archer', 'sniper+scout', { stage: 'desert', seed: 4, defend: true }],
  ['costBalance', 'costAssault', { stage: 'desert', seed: 1, real: true, world: true }], ['costFortress', 'costBalance', { stage: 'desert', seed: 6, real: true, world: true, first: 'p2', defend: true }],
];
for (const [a, b, o] of STAGE_DESERT) {
  test(`JS と Rust が1手ずつ一致する（砂漠）：${a} vs ${b}（${JSON.stringify(o)}）`, () => {
    const diff = runPair(a, b, o);
    assert.equal(diff, null, JSON.stringify(diff));
  });
}

// コインで強化を買う（buy）：運命の祈り・幸運の加護（排出率を上げて引き当てる）・入手券・訓練・鍛錬・補充・修理
const LUCKY = ['permLuck', 'luck', 'ticketUncommon', 'ticketCommon', 'ticketRare', 'training', 'conditioning'];
const BUY_PAIRS = [
  ['infantry+treasure', 'knight+goldVein', { seed: 1, buy: LUCKY }], ['archer+treasure', 'mage+kingTreasure', { seed: 3, buy: LUCKY, world: true }],
  ['costBalance', 'costAssault', { seed: 5, real: true, buy: LUCKY, world: true }], ['costFortress', 'costBalance', { seed: 2, real: true, buy: true, first: 'p2', defend: true }],
  ['infantry', 'knight', { seed: 4, buy: true }],
];
for (const [a, b, o] of BUY_PAIRS) {
  test(`JS と Rust が1手ずつ一致する（強化を買う）：${a} vs ${b}（${JSON.stringify(o)}）`, () => {
    const diff = runPair(a, b, o);
    assert.equal(diff, null, JSON.stringify(diff));
  });
}

// 全員共通の山札（shared）：排出率で引き当てた山札（rarities あり）と、count 枚ずつの山札（noRarities）。強化・防御・魔物もまぜる
const SHARED = [
  { seed: 1, world: true }, { seed: 2, noRarities: true, defend: true }, { seed: 3, first: 'p2', buy: true }, { seed: 4, noRarities: true, world: true, first: 'p2' },
  { seed: 7, defend: true, world: true }, { seed: 9, noRarities: true, buy: true },
];
for (const o of SHARED) {
  test(`JS と Rust が1手ずつ一致する（全員共通の山札）：${JSON.stringify(o)}`, () => {
    const diff = runPair('infantry', 'knight', { shared: true, ...o });
    assert.equal(diff, null, JSON.stringify(diff));
  });
}

// cards.json の全カードから、1〜3種類の山札を決まった乱数で作って比べる（魔物・夜・天候・防御・先攻も混ぜる）。
// ステージも、6つ（草原・溶岩・氷・古代遺跡・闇の森・砂漠）を順に使う
const STAGE_IDS = Object.keys(read('stages.json'));
test('JS と Rust が1手ずつ一致する：全カードから作った山札の組み合わせ 80 組', () => {
  const types = Object.keys(read('cards.json'));
  let x = 20261130;
  const r = () => {
    x = (x * 1103515245 + 12345) % 2147483648;
    return x / 2147483648;
  };
  const pick = () => {
    const n = 1 + Math.floor(r() * 3);
    const set = new Set();
    while (set.size < n) set.add(types[Math.floor(r() * types.length)]);
    return [...set].join('+');
  };
  const bad = [];
  for (let i = 0; i < 80; i++) {
    const a = pick();
    const b = pick();
    const o = { seed: i + 1, world: r() < 0.6, defend: r() < 0.5, first: r() < 0.5 ? 'p2' : 'p1', stage: STAGE_IDS[i % STAGE_IDS.length] };
    const diff = runPair(a, b, o);
    if (diff) bad.push({ a, b, o, diff: JSON.stringify(diff).slice(0, 400) });
  }
  assert.deepEqual(bad, []);
});
