import test from 'node:test';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import {
  parseSeatCosmetics,
  opponentCosmetics,
  cosmeticsToBoardFilters,
  localEquipmentToServerSlots,
  serverEquippedToLocal,
  serverItemFor,
} from '../src/engine/seatCosmetics.ts';

const data = {
  shop: {
    items: {
      castle_crimson: { slot: 'castle', filters: { blue: 'sepia(1) B', orange: 'sepia(1) O' } },
      unit_gold: { slot: 'unit', filters: { blue: 'gold B', orange: 'gold O' } },
    },
  },
};

test('parseSeatCosmetics: seatCosmetics だけ受け取り、壊れた値は捨てる', () => {
  assert.equal(parseSeatCosmetics({ type: 'rematchVotes' }), null);
  assert.equal(parseSeatCosmetics(null), null);
  const m = parseSeatCosmetics({ type: 'seatCosmetics', seats: { p1: { castle: 'castle_crimson', x: 3 }, p2: {} } });
  assert.deepEqual(m, { p1: { castle: 'castle_crimson' }, p2: {} });
});

test('opponentCosmetics: 自分以外の席', () => {
  const seats = { p1: { castle: 'a' }, p2: { castle: 'b' } };
  assert.deepEqual(opponentCosmetics(seats, 'p1'), { castle: 'b' });
  assert.deepEqual(opponentCosmetics(seats, 'p2'), { castle: 'a' });
  assert.deepEqual(opponentCosmetics(null, 'p1'), {});
});

test('cosmeticsToBoardFilters: 席の色の filter・shop に無い品や枠ちがいは既定', () => {
  assert.deepEqual(cosmeticsToBoardFilters(data, { castle: 'castle_crimson', unit: 'unit_gold' }, 'p2'), {
    castleFilter: 'sepia(1) O', soldierFilter: 'gold O',
  });
  assert.equal(cosmeticsToBoardFilters(data, { castle: 'castle_crimson' }, 'p1').castleFilter, 'sepia(1) B');
  assert.equal(cosmeticsToBoardFilters(data, { castle: 'unknown' }, 'p1').castleFilter, undefined);
  assert.equal(cosmeticsToBoardFilters(data, { unit: 'castle_crimson' }, 'p1').soldierFilter, undefined);
  assert.deepEqual(cosmeticsToBoardFilters(data, null, 'p1'), {});
});

test('cosmeticsToBoardFilters: orange が無い・空文字は既定、p2 キーの無い seats でも落ちない', () => {
  const d = { shop: { items: {
    castle_a: { slot: 'castle', filters: { blue: 'B' } },
    castle_b: { slot: 'castle', filters: { blue: 'B', orange: '  ' } },
  } } };
  assert.equal(cosmeticsToBoardFilters(d, { castle: 'castle_a' }, 'p2').castleFilter, undefined);
  assert.equal(cosmeticsToBoardFilters(d, { castle: 'castle_b' }, 'p2').castleFilter, undefined);
  assert.equal(cosmeticsToBoardFilters(d, { castle: 'castle_a' }, 'p1').castleFilter, 'B');
  assert.deepEqual(opponentCosmetics({ p1: { castle: 'x' } }, 'p1'), {});
  assert.deepEqual(opponentCosmetics({ p2: { castle: 'x' } }, 'p2'), {});
});

test('localEquipmentToServerSlots: 端末の装備をサーバーの枠に。既定の品は null（外す）', () => {
  const d = { shop: { items: {
    castle_crimson: { slot: 'castle' }, unit_gold: { slot: 'unit' }, frame_x: { slot: 'iconFrame' },
  } } };
  assert.deepEqual(
    localEquipmentToServerSlots(
      { selectedCastleSkin: 'castle_crimson', selectedSoldierSkin: 'infantry-blue', selectedBackSkin: 'card-back', selectedIconFrame: null }, d),
    [{ slot: 'castle', itemId: 'castle_crimson' }, { slot: 'unit', itemId: null }, { slot: 'cardBack', itemId: null }]
  );
  assert.deepEqual(
    localEquipmentToServerSlots({ selectedCastleSkin: 'castle-blue', selectedSoldierSkin: 'unit_gold', selectedBackSkin: 'x', selectedIconFrame: 'frame_x' }, d),
    [{ slot: 'castle', itemId: null }, { slot: 'unit', itemId: 'unit_gold' }, { slot: 'cardBack', itemId: null }, { slot: 'iconFrame', itemId: 'frame_x' }]
  );
  assert.equal(serverItemFor(d, 'castle', 'unit_gold'), null);
});

test('serverEquippedToLocal: サーバーに無い枠・shop に無い品は既定', () => {
  const d = { shop: { items: { castle_crimson: { slot: 'castle' } } } };
  assert.deepEqual(serverEquippedToLocal(d, { castle: 'castle_crimson', unit: 'nope' }), {
    selectedCastleSkin: 'castle_crimson',
    selectedSoldierSkin: 'infantry-blue',
    selectedBackSkin: 'card-back',
    selectedIconFrame: null,
  });
  assert.equal(serverEquippedToLocal(d, null).selectedCastleSkin, 'castle-blue');
});

test('OnlineEngineAdapter: seatCosmetics は onSeatCosmetics に渡し、ゲームのイベント（listeners）には流さない', () => {
  // adapter は拡張子なしの import があり Node で直接読めないので、ソースの並びで確かめる
  const src = readFileSync(new URL('../src/engine/onlineAdapter.ts', import.meta.url), 'utf8');
  const i = src.indexOf("ev.type === 'seatCosmetics'");
  const j = src.indexOf('for (const listener of this.listeners)');
  assert.ok(i > 0 && j > i, 'seatCosmetics の分岐が listeners より前にある');
  const branch = src.slice(i, j);
  assert.match(branch.slice(0, branch.indexOf("ev.type === 'rematchVotes'")), /onSeatCosmetics\?\.\(seats\)[\s\S]*return;/);
});
