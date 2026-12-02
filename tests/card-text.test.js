// v2 図鑑のカード説明文（web/src/engine/cardText.ts）が、3モードの全カードで壊れていないことを確かめる。
// TypeScript は esbuild（web/node_modules）で 1 ファイルにまとめて読み込む。web で npm ci していないときは飛ばす。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (path) => JSON.parse(readFileSync(join(ROOT, path), 'utf8'));
const cardsOf = (path) => Object.fromEntries(Object.entries(read(path)).filter(([k, v]) => !k.startsWith('_') && v && typeof v === 'object'));

const esbuildPath = join(ROOT, 'web/node_modules/esbuild/lib/main.js');
const haveEsbuild = existsSync(esbuildPath);

let text = null;
if (haveEsbuild) {
  const { build } = await import(esbuildPath);
  const out = await build({
    entryPoints: [join(ROOT, 'web/src/engine/cardText.ts')],
    bundle: true,
    format: 'esm',
    write: false,
    alias: { '@game': join(ROOT, 'js/game') },
    logLevel: 'silent',
  });
  text = await import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
}

const factionCards = Object.assign(
  {},
  ...readdirSync(join(ROOT, 'data/factions/cards')).filter((f) => f.endsWith('.json')).map((f) => cardsOf(`data/factions/cards/${f}`)),
);
const MODES = {
  kingdom: { cards: cardsOf('data/cards.json'), rules: read('data/rules.json'), elements: null, monsters: true },
  classic: { cards: cardsOf('data/classic/cards.json'), rules: read('data/classic/rules.json'), elements: read('data/classic/elements.json').elements, monsters: false },
  factions: { cards: factionCards, rules: read('data/factions/rules.json'), elements: read('data/factions/elements.json').elements, monsters: false },
};
const rarities = read('data/rarities.json');
const RING = { water: ['火'], fire: ['風'], wind: ['土'], earth: ['水'] };

for (const [mode, { cards, rules, elements, monsters }] of Object.entries(MODES)) {
  const opts = { monsters, elements };
  test(`図鑑の説明文：${mode} の全カードが予備の文・空・undefined・NaN にならない`, { skip: !haveEsbuild && 'web で npm ci してください' }, () => {
    assert.ok(Object.keys(cards).length > 0);
    for (const [type, def] of Object.entries(cards)) {
      const desc = text.cardDescription(def, rules, opts);
      assert.ok(desc.trim(), `${type} の説明が空`);
      assert.notEqual(desc, '効果の詳細は、実際に使って確かめてください。', `${type} が予備の文`);
      assert.doesNotMatch(desc, /undefined|NaN/, `${type}: ${desc}`);
      for (const [mark, value] of text.cardShort(def)) assert.doesNotMatch(`${mark}${value}`, /undefined|NaN/, `${type} の短い表示`);
      const mp = text.mpCostOf(def, rules, rarities);
      assert.ok(Number.isFinite(mp) && mp >= 0, `${type} の MP`);
    }
  });

  test(`図鑑の説明文：${mode} の武器の強弱の説明が属性の表と一致する`, { skip: !haveEsbuild && 'web で npm ci してください' }, () => {
    for (const [type, def] of Object.entries(cards)) {
      if (def.kind !== 'weapon' || !def.element || def.description) continue;
      const names = elements ? (elements[def.element].beats ?? []).map((id) => elements[id].name) : RING[def.element];
      const desc = text.cardDescription(def, rules, opts);
      if (names.length) assert.ok(desc.includes(`（${names.join('・')}の相手に+${rules.elementBonus}）`), `${type}: ${desc}`);
      else assert.doesNotMatch(desc, /の相手に/, `${type}: ${desc}`);
    }
  });
}

test('図鑑の説明文：城への魔法は castleSpellHitsFront のとき先頭の兵士を狙うと説明する', { skip: !haveEsbuild && 'web で npm ci してください' }, () => {
  const card = { name: 'x', kind: 'spell', effect: 'damageEnemyCastle', amount: 5 };
  assert.match(text.cardDescription(card, { castleSpellHitsFront: true }, {}), /先頭の兵士に5ダメージ/);
  assert.match(text.cardDescription(card, {}, { monsters: true }), /相手の城に5ダメージ（魔物も狙える）/);
  assert.doesNotMatch(text.cardDescription(card, {}, {}), /魔物/);
});

test('図鑑の MP コストは Game.mpCostOf と同じ（サイコロ・マナ回復・魔物のカードの扱い）', { skip: !haveEsbuild && 'web で npm ci してください' }, () => {
  const rules = { maxMp: 20, mpAllCards: true };
  assert.equal(text.mpCostOf({ kind: 'spell', effect: 'gainMp', mpCost: 2, rarity: 'common' }, rules, rarities), 0);
  assert.equal(text.mpCostOf({ kind: 'spell', effect: 'dice', dice: 'heal', mpCost: 2 }, rules, rarities), 0);
  assert.equal(text.mpCostOf({ kind: 'spell', effect: 'dice', dice: 'attack', mpCost: 3 }, rules, rarities), 3);
  assert.equal(text.mpCostOf({ kind: 'soldier', mpCost: 2 }, rules, rarities), 2);
  assert.equal(text.mpCostOf({ kind: 'spell', effect: 'damageEnemyCastle', monster: 'dragon', mpCost: 4 }, rules, rarities), 0);
  assert.equal(text.mpCostOf({ kind: 'soldier', mpCost: 2 }, { maxMp: 0, mpAllCards: true }, rarities), 0);
});
