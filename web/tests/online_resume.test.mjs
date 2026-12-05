// 読み直しのあとのつなぎ直しの判断（src/engine/resumeRules.ts）。Node 22.18 以上（.ts をそのまま読む）
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  RESUME_FINISHED_WINDOW_MS,
  applyProcessed,
  applyRecorded,
  carryMarks,
  resumeLastSeq,
  shouldRecordFromSnapshot,
  shouldRecordGameOverEvent,
  shouldResumeFinished,
} from '../src/engine/resumeRules.ts';

test('どの seq でつなぐか：同じ部屋で処理し終えた seq があればそれ、なければ 0', () => {
  assert.equal(resumeLastSeq({ token: 't1', processedSeq: 42 }, 't1'), 42);
  assert.equal(resumeLastSeq({ token: 't1', processedSeq: 42 }, 't2'), 0);
  assert.equal(resumeLastSeq({ token: 't1' }, 't1'), 0);
  assert.equal(resumeLastSeq(null, 't1'), 0);
  assert.equal(resumeLastSeq({ token: 't1', processedSeq: -3 }, 't1'), 0);
  assert.equal(resumeLastSeq({ token: 't1', processedSeq: NaN }, 't1'), 0);
});

test('処理し終えた seq は戻らない。試合中の盤面を見たら inGame が立つ（決着・待機では立たない）', () => {
  let s = { token: 't' };
  s = applyProcessed(s, 5, 'ready');
  assert.deepEqual(s, { token: 't', processedSeq: 5 });
  s = applyProcessed(s, 3, 'main');
  assert.equal(s.processedSeq, 5);
  assert.equal(s.inGame, true);
  s = applyProcessed(s, 9, 'gameOver');
  assert.equal(s.processedSeq, 9);
  assert.equal(s.inGame, true);
  // seq なし（盤面を覚えるだけ）
  assert.equal(applyProcessed({ token: 't', processedSeq: 4 }, undefined, 'main').processedSeq, 4);
});

test('送り直された gameOver：記録済みの seq 以前は記録しない（二重記録しない）', () => {
  const saved = { token: 't', recordedOverSeq: 20 };
  assert.equal(shouldRecordGameOverEvent(saved, 't', 20), false);
  assert.equal(shouldRecordGameOverEvent(saved, 't', 12), false);
  // もう1回のあとの新しい決着は記録する
  assert.equal(shouldRecordGameOverEvent(saved, 't', 55), true);
  // 記録がない・別の部屋・seq なしは記録する
  assert.equal(shouldRecordGameOverEvent(null, 't', 20), true);
  assert.equal(shouldRecordGameOverEvent({ token: 'x', recordedOverSeq: 99 }, 't', 20), true);
  assert.equal(shouldRecordGameOverEvent(saved, 't', undefined), true);
});

test('記録の印：inGame を下ろし、seq と時刻を覚える（seq は戻らない）', () => {
  const s = applyRecorded({ token: 't', inGame: true, recordedOverSeq: 30 }, 20, 1000);
  assert.deepEqual(s, { token: 't', inGame: false, recordedOverSeq: 30, overAt: 1000 });
  assert.equal(applyRecorded({ token: 't', inGame: true }, 31, 5).recordedOverSeq, 31);
  // 記録したあとは盤面だけの決着で記録し直さない
  assert.equal(shouldRecordFromSnapshot(s, 't', 'gameOver'), false);
});

test('盤面だけ届いた決着（リングからあふれた）：試合中を見たあとで、未記録のときだけ盤面から記録する', () => {
  assert.equal(shouldRecordFromSnapshot({ token: 't', inGame: true }, 't', 'gameOver'), true);
  assert.equal(shouldRecordFromSnapshot({ token: 't', inGame: true }, 't', 'main'), false);
  assert.equal(shouldRecordFromSnapshot({ token: 't', inGame: false }, 't', 'gameOver'), false);
  assert.equal(shouldRecordFromSnapshot({ token: 't' }, 't', 'gameOver'), false);
  assert.equal(shouldRecordFromSnapshot({ token: 'x', inGame: true }, 't', 'gameOver'), false);
  assert.equal(shouldRecordFromSnapshot(null, 't', 'gameOver'), false);
});

test('起動したとき決着済みでも結果画面へつなぐか：未記録、または記録した直後だけ', () => {
  const now = 100000;
  assert.equal(shouldResumeFinished({ inGame: true }, now), true);
  assert.equal(shouldResumeFinished({ inGame: false, overAt: now - 1000 }, now), true);
  assert.equal(shouldResumeFinished({ inGame: false, overAt: now - RESUME_FINISHED_WINDOW_MS - 1 }, now), false);
  assert.equal(shouldResumeFinished({ inGame: false }, now), false);
  assert.equal(shouldResumeFinished(null, now), false);
});

test('保存し直し：同じ部屋なら印を引き継ぎ、別の部屋なら捨てる', () => {
  const prev = { token: 't', processedSeq: 7, recordedOverSeq: 3, inGame: false, overAt: 9 };
  assert.deepEqual(carryMarks(prev, 't'), { processedSeq: 7, recordedOverSeq: 3, inGame: false, overAt: 9 });
  assert.deepEqual(carryMarks(prev, 'other'), {});
  assert.deepEqual(carryMarks(null, 't'), {});
});
