// 表示名の整え方（src/engine/nameRules.ts）：サーバーの trim_name と同じ。Node 22.18 以上（.ts をそのまま読む）
import test from 'node:test';
import assert from 'node:assert/strict';
import { PLAYER_NAME_MAX, trimPlayerName } from '../src/engine/nameRules.ts';

test('表示名は16文字まで・前後の空白は取る', () => {
  assert.equal(PLAYER_NAME_MAX, 16);
  assert.equal(trimPlayerName('あ'.repeat(20)), 'あ'.repeat(16));
  assert.equal(trimPlayerName('  りょう  '), 'りょう');
  assert.equal(trimPlayerName(''), '');
});

test('制御文字は空白にする・数えるのは文字（コードポイント）', () => {
  assert.equal(trimPlayerName('a\nb'), 'a b');
  assert.equal(Array.from(trimPlayerName('😀'.repeat(20))).length, 16);
});
