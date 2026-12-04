import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseSeatCosmetics,
  opponentCosmetics,
  cosmeticsToBoardFilters,
  localEquipmentToServerSlots,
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
    castleFilter: 'sepia(1) O', soldierFilter: 'gold O', backFilter: undefined,
  });
  assert.equal(cosmeticsToBoardFilters(data, { castle: 'castle_crimson' }, 'p1').castleFilter, 'sepia(1) B');
  assert.equal(cosmeticsToBoardFilters(data, { castle: 'unknown' }, 'p1').castleFilter, undefined);
  assert.equal(cosmeticsToBoardFilters(data, { unit: 'castle_crimson' }, 'p1').soldierFilter, undefined);
  assert.deepEqual(cosmeticsToBoardFilters(data, null, 'p1'), {});
});

test('localEquipmentToServerSlots: 端末の装備をサーバーの枠に', () => {
  assert.deepEqual(
    localEquipmentToServerSlots({ selectedCastleSkin: 'c', selectedSoldierSkin: 's', selectedBackSkin: 'b', selectedIconFrame: null }),
    [{ slot: 'castle', itemId: 'c' }, { slot: 'unit', itemId: 's' }, { slot: 'cardBack', itemId: 'b' }]
  );
});
