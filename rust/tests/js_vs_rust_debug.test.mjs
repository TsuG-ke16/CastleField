// デバッグ用メソッド（debugSetCastleHp / debugSetHand / debugSetDeck。CLAUDE.md「デバッグ用」）を、JS と Rust（wasm）で比べる。
// 始める前に同じ手を入れ、そのあと CPU 同士で決着まで1歩ずつ一致するか、断るときの理由の文が同じかを確かめる。
import test from 'node:test';
import assert from 'node:assert/strict';
import { e, call, runCpuPair } from './parity-helpers.mjs';

const rustSetHp = (h, pid, hp) => call((x, p, l) => e.cf_debug_set_castle_hp(x, p, l, hp), h, pid);
const rustSetHand = (h, pid, types) => call((x, p, l, t, tl) => e.cf_debug_set_hand(x, p, l, t, tl), h, pid, JSON.stringify(types));
const rustSetDeck = (h, types, pid = '') => call((x, t, tl, p, l) => e.cf_debug_set_deck(x, t, tl, p, l), h, JSON.stringify(types), pid);

/** JS と Rust に同じデバッグの手を入れ、返事（ok と理由）が同じか確かめる */
function both(js, h, op) {
  const [kind, ...args] = op;
  let a;
  let b;
  if (kind === 'hp') {
    a = js.debugSetCastleHp(args[0], args[1]);
    b = rustSetHp(h, args[0], args[1]);
  } else if (kind === 'hand') {
    a = js.debugSetHand(args[0], args[1]);
    b = rustSetHand(h, args[0], args[1]);
  } else {
    a = js.debugSetDeck(args[0], args[1]);
    b = rustSetDeck(h, args[0], args[1] ?? '');
  }
  assert.equal(b.ok, a.ok, `${JSON.stringify(op)} js=${JSON.stringify(a)} rust=${JSON.stringify(b)}`);
  if (!a.ok) assert.equal(b.reason, a.reason, JSON.stringify(op));
}

const CASES = [
  {
    name: '手札・山札を決めて、城HPを背水の陣の線より下に',
    deck: ['costBalance', 'costAssault', { real: true, world: true, seed: 4 }],
    ops: [
      ['hand', 'p1', ['knight', 'fireball', 'flameSword', 'shield', 'heal']],
      ['deck', ['meteor', 'infantry', 'infantry', 'thunder', 'wall', 'knight', 'knight', 'fireball'], 'p1'],
      ['deck', ['giant', 'bolt', 'spearman', 'minorHeal'], 'p2'],
      ['hp', 'p2', 15],
      ['hp', 'p1', 55],
    ],
  },
  {
    name: '全員共通の山札',
    deck: ['infantry', 'knight', { shared: true, world: true, seed: 9 }],
    ops: [
      ['deck', ['heal', 'heal', 'fireball', 'knight', 'archer', 'mage', 'wall', 'thunder', 'meteor']],
      ['hand', 'p2', ['infantry', 'infantry', 'thunder']],
      ['hp', 'p1', 20],
    ],
  },
  {
    name: '断るとき（知らないカード・HPの範囲・知らないプレイヤー）は、同じ文で断って何も変えない',
    deck: ['costFortress', 'costBalance', { real: true, seed: 2, first: 'p2' }],
    ops: [
      ['hand', 'p1', ['infantry', 'noSuchCard']],
      ['deck', ['dragonBreath?'], 'p2'],
      ['hp', 'p1', 0],
      ['hp', 'p1', 999],
      ['hp', 'p9', 10],
      ['hand', 'p9', ['infantry']],
      ['deck', ['infantry'], 'p9'],
      ['hp', 'p2', 30],
    ],
  },
];

for (const c of CASES) {
  test(`デバッグ用メソッドが JS と同じ：${c.name}`, () => {
    const [a, b, o] = c.deck;
    const diff = runCpuPair(a, b, ['smart', 'rush'], {
      ...o,
      before: (js, h) => {
        for (const op of c.ops) both(js, h, op);
      },
    });
    assert.equal(diff, null, JSON.stringify(diff));
  });
}
