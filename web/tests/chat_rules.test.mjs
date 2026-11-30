import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHAT_MAX, cpuReplyStamps, sanitizeChat } from '../src/engine/chatRules.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const stamps = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/stamps.json'), 'utf8'));

test('チャット：制御文字は空白・前後を取る・1〜40文字', () => {
  assert.deepEqual(sanitizeChat('  よろしく\n'), { ok: true, text: 'よろしく' });
  assert.deepEqual(sanitizeChat('a\u0007b'), { ok: true, text: 'a b' });
  assert.equal(sanitizeChat('   ').ok, false);
  assert.equal(sanitizeChat('あ'.repeat(CHAT_MAX)).ok, true);
  assert.equal(sanitizeChat('あ'.repeat(CHAT_MAX + 1)).ok, false);
  // 絵文字1つは1文字と数える
  assert.equal(sanitizeChat('🏰'.repeat(CHAT_MAX)).ok, true);
});

test('CPU の返事：文字に合うスタンプを選び、どれも data/stamps.json にある', () => {
  assert.deepEqual(cpuReplyStamps('よろしくお願いします'), ['hello']);
  assert.deepEqual(cpuReplyStamps('いい試合だった'), ['gg']);
  assert.deepEqual(cpuReplyStamps('なにそれ？'), ['think']);
  assert.deepEqual(cpuReplyStamps('zzz'), ['think', 'smug', 'go']);
  const ids = new Set((Array.isArray(stamps) ? stamps : stamps.stamps).map((s) => s.id));
  for (const t of ['よろしく', 'ありがと', 'ごめん', 'すごい', 'gg', 'もう1回', 'いくぞ', 'いたい', 'やった', '?', 'w', 'zzz']) {
    for (const id of cpuReplyStamps(t)) assert.ok(ids.has(id), `${t} → ${id}`);
  }
});

test('CPU の返事：hi は単語として入っているときだけ（this・chicken の途中には反応しない）', () => {
  assert.deepEqual(cpuReplyStamps('hi!'), ['hello']);
  assert.deepEqual(cpuReplyStamps('Oh, hi there'), ['hello']);
  assert.deepEqual(cpuReplyStamps('this is it'), ['think', 'smug', 'go']);
  assert.deepEqual(cpuReplyStamps('chicken'), ['think', 'smug', 'go']);
});
