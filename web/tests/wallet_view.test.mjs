// サーバーのお財布まわりの整形（src/engine/walletView.ts）
import test from 'node:test';
import assert from 'node:assert/strict';
import { countClaimable, formatDateTime, formatRemaining, groupGachaHistory, ledgerReasonLabel, progressPercent, recentLedger } from '../src/engine/walletView.ts';

test('reason を日本語にする。知らないものはそのまま', () => {
  assert.equal(ledgerReasonLabel('gacha'), 'ガチャ');
  assert.equal(ledgerReasonLabel('levelReward'), 'レベル報酬');
  assert.equal(ledgerReasonLabel('xyz'), 'xyz');
});

test('残り時間', () => {
  const now = 1_000_000_000_000;
  assert.equal(formatRemaining(now + 5 * 3600_000 + 10, now), 'あと5時間');
  assert.equal(formatRemaining(now + 3 * 86400_000 + 10, now), 'あと3日');
  assert.equal(formatRemaining(now + 20 * 60_000, now), 'あと20分');
  assert.equal(formatRemaining(now + 10, now), 'まもなく');
  assert.equal(formatRemaining(now - 1, now), '期限が切れました');
});

test('日時は日本時間', () => {
  assert.equal(formatDateTime(Date.UTC(2026, 11, 3, 15, 5)), '12/4 00:05');
});

test('進み具合・受取可の数', () => {
  assert.equal(progressPercent(3, 10), 30);
  assert.equal(progressPercent(20, 10), 100);
  assert.equal(progressPercent(0, 0), 100);
  assert.equal(countClaimable([{ missions: [{ completed: true, claimed: false }, { completed: true, claimed: true }] }, undefined]), 1);
});

test('出入りは新しい順に最大件数', () => {
  const l = [1, 3, 2].map((at) => ({ currency: 'coins', delta: at, reason: 'shop', balanceAfter: 0, at }));
  assert.deepEqual(recentLedger(l, 2).map((e) => e.at), [3, 2]);
  assert.deepEqual(recentLedger(undefined), []);
});

test('ガチャ履歴を group ごとにまとめる', () => {
  const mk = (group, i) => ({ group, itemId: `i${i}`, name: `n${i}`, rarity: 'common', duplicate: false, pointsGained: 0, at: group * 1000 + i });
  const h = [...Array.from({ length: 10 }, (_, i) => mk(5, i)), mk(4, 0)];
  const g = groupGachaHistory(h);
  assert.equal(g.length, 2);
  assert.equal(g[0].label, '10連');
  assert.equal(g[1].label, '1回');
  assert.equal(groupGachaHistory(h, 3)[0].entries.length, 3);
});
