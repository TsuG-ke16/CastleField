// 図鑑のストーリー文（data/card-stories.json）が、カード定義と食い違っていないことを確かめる。
// v2（web/）はこの JSON を読む。v1 の js/ui/stories.js を消しても残るように、データとして持っている。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { loadJson } from './helpers.js';

const stories = loadJson('card-stories.json');
const dataFiles = readdirSync(new URL('../data/', import.meta.url)).filter((f) => /^cards.*\.json$/.test(f));
const keysOf = (file) => Object.keys(loadJson(file)).filter((k) => !k.startsWith('_'));

test('data/cards*.json の全カード種類にストーリーがある', () => {
  assert.ok(dataFiles.includes('cards.json'));
  for (const file of dataFiles) {
    const missing = keysOf(file).filter((k) => typeof stories[k] !== 'string' || !stories[k].trim());
    assert.deepEqual(missing, [], `${file} にストーリーがないカード：${missing.join(', ')}`);
  }
});

test('ストーリーに、存在しないカード種類（はみ出し）がない', () => {
  const known = new Set(dataFiles.flatMap(keysOf));
  const extra = Object.keys(stories).filter((k) => !known.has(k));
  assert.deepEqual(extra, [], `カードにないストーリー：${extra.join(', ')}`);
});

test('ストーリー文はすべて文字列で、v1 の js/ui/stories.js と同じ内容（v1 がある間だけ比べる）', async () => {
  for (const [k, v] of Object.entries(stories)) assert.equal(typeof v, 'string', k);
  let legacy = null;
  try { legacy = (await import('../js/ui/stories.js')).CARD_STORIES; } catch { /* v1 を消した後は比べない */ }
  if (legacy) assert.deepEqual(stories, legacy);
});

test('card-stories.json は読める JSON オブジェクト', () => {
  const raw = JSON.parse(readFileSync(new URL('../data/card-stories.json', import.meta.url), 'utf8'));
  assert.ok(raw && typeof raw === 'object' && !Array.isArray(raw));
});
