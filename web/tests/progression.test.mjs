// プレイヤーレベルの計算（src/engine/progression.ts）。式は data/progression.json・サーバーの rust/server/src/progress.rs と同じ
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_PROGRESSION,
  deviceMatchXp,
  deviceXp,
  levelInfo,
  parseProgression,
  rewardCoinsFor,
  titleFor,
  viewFromXp,
  xpFraction,
  xpLabel,
} from '../src/engine/progression.ts';

const root = join(fileURLToPath(import.meta.url), '..', '..', '..');
const real = parseProgression(JSON.parse(readFileSync(join(root, 'data', 'progression.json'), 'utf8')));

test('実際の progression.json が読める（数値はコードに直書きしていない）', () => {
  assert.equal(real.maxLevel, 100);
  assert.equal(real.xpBase, 60);
  assert.equal(real.xpGrowth, 20);
  assert.equal(real.matchBase, 20);
  assert.equal(real.matchWin, 15);
  assert.equal(real.cpuMultiplier, 0.5);
  assert.equal(real.titles.length, 8);
});

test('Lv1：0xp・59xp・60xp の境目（progress.rs の levels_follow_the_formula と同じ）', () => {
  assert.deepEqual(levelInfo(real, 0), { level: 1, xp: 0, xpIntoLevel: 0, xpForNext: 60, maxed: false });
  assert.equal(levelInfo(real, 59).level, 1);
  assert.equal(levelInfo(real, 59).xpIntoLevel, 59);
  assert.deepEqual(levelInfo(real, 60), { level: 2, xp: 60, xpIntoLevel: 0, xpForNext: 80, maxed: false });
  assert.equal(levelInfo(real, 139).level, 2);
  assert.equal(levelInfo(real, 140).level, 3);
  assert.equal(levelInfo(real, 140).xpForNext, 100);
});

test('Lv99 → Lv100、最大で止まる', () => {
  // Lv1→Lv100 に要る経験値：Σ(60 + 20×(l−1)), l=1..99
  const total = 99 * 60 + 20 * ((98 * 99) / 2);
  assert.equal(levelInfo(real, total - 1).level, 99);
  assert.equal(levelInfo(real, total - 1).maxed, false);
  const top = levelInfo(real, total);
  assert.deepEqual(top, { level: 100, xp: total, xpIntoLevel: 0, xpForNext: 0, maxed: true });
  assert.equal(levelInfo(real, total * 1000).level, 100);
  assert.equal(levelInfo(real, total * 1000).maxed, true);
  assert.equal(xpFraction(viewFromXp(real, total)), 1);
  assert.equal(xpLabel(viewFromXp(real, total)), '最大レベル');
});

test('おかしい経験値（負・NaN・小数）は 0 か切り捨て', () => {
  assert.equal(levelInfo(real, -5).level, 1);
  assert.equal(levelInfo(real, NaN).xp, 0);
  assert.equal(levelInfo(real, 59.9).level, 1);
});

test('称号の切り替わり（progress.rs の real_progression_json_loads と同じ）', () => {
  assert.equal(titleFor(real, 1), '見習い兵');
  assert.equal(titleFor(real, 4), '見習い兵');
  assert.equal(titleFor(real, 5), '城の番人');
  assert.equal(titleFor(real, 10), '一人前の騎士');
  assert.equal(titleFor(real, 12), '一人前の騎士');
  assert.equal(titleFor(real, 34), '戦場の名手');
  assert.equal(titleFor(real, 35), '城攻めの達人');
  assert.equal(titleFor(real, 99), '王国の英雄');
  assert.equal(titleFor(real, 100), '伝説の城主');
});

test('レベル報酬：milestones のレベルはその値、ほかは coins', () => {
  assert.equal(rewardCoinsFor(real, 5), 100);
  assert.equal(rewardCoinsFor(real, 6), 20);
  assert.equal(rewardCoinsFor(real, 100), 3000);
});

test('端末の式：試合ごとに丸める（負け round(20×0.5)=10、勝ち round(35×0.5)=18）', () => {
  assert.equal(deviceMatchXp(real, false), 10);
  assert.equal(deviceMatchXp(real, true), 18);
  assert.equal(deviceXp(real, { matchesPlayed: 0, wins: 0 }), 0);
  assert.equal(deviceXp(real, { matchesPlayed: 6, wins: 0 }), 60);
  assert.equal(levelInfo(real, deviceXp(real, { matchesPlayed: 6, wins: 0 })).level, 2);
  assert.equal(levelInfo(real, deviceXp(real, { matchesPlayed: 5, wins: 0 })).level, 1);
  // 10試合・うち4勝 = 6×10 + 4×18
  assert.equal(deviceXp(real, { matchesPlayed: 10, wins: 4 }), 132);
  // 勝ちが試合数より多い・負の数は壊れた戦績。試合数までに丸める
  assert.equal(deviceXp(real, { matchesPlayed: 2, wins: 5 }), 36);
  assert.equal(deviceXp(real, { matchesPlayed: -3, wins: 1 }), 0);
});

test('端末の式：合計ではなく1試合ごとに四捨五入（.5 は切り上げ。Rust の round と同じ）', () => {
  const cfg = parseProgression({ match: { base: 21, win: 15, minTurns: 4, cpuMultiplier: 0.5 } });
  assert.equal(deviceMatchXp(cfg, false), 11); // 10.5 → 11
  assert.equal(deviceMatchXp(cfg, true), 18); // 18
  assert.equal(deviceXp(cfg, { matchesPlayed: 2, wins: 0 }), 22); // 合計を丸めると 21
});

test('progression.json が無い・空・壊れている → 既定（サーバーの ProgressConfig::default と同じ）', () => {
  for (const bad of [undefined, null, 5, 'x', [], {}]) {
    assert.deepEqual(parseProgression(bad), DEFAULT_PROGRESSION);
  }
  assert.equal(levelInfo(DEFAULT_PROGRESSION, 60).level, 2);
  assert.equal(titleFor(DEFAULT_PROGRESSION, 50), '見習い兵');
});

test('おかしい値の項目だけ既定に戻る（ほかの項目は使う）', () => {
  const cfg = parseProgression({
    maxLevel: 0, // 1 未満 → 既定の100
    xpToNext: { base: 0, growth: 5 }, // base は 1 以上 → まとめて既定
    match: { base: -1, win: 15, cpuMultiplier: 0.5 }, // 負 → まとめて既定
    levelReward: { coins: 30, milestones: { 5: 100, x: 1 } }, // milestones のキーがおかしい → milestones だけ空
    titles: [{ level: 1, name: '甲' }, { level: 'a', name: '乙' }], // おかしい → 既定
  });
  assert.equal(cfg.maxLevel, 100);
  assert.equal(cfg.xpBase, 60);
  assert.equal(cfg.xpGrowth, 20);
  assert.equal(cfg.matchBase, 20);
  assert.equal(cfg.rewardCoins, 30);
  assert.deepEqual(cfg.milestones, {});
  assert.deepEqual(cfg.titles, [{ level: 1, name: '見習い兵' }]);
});

test('最大レベルが小さい設定でも止まる・称号は並べ替える', () => {
  const cfg = parseProgression({
    maxLevel: 3,
    xpToNext: { base: 10, growth: 0 },
    titles: [{ level: 3, name: 'C' }, { level: 1, name: 'A' }, { level: 2, name: 'B' }],
  });
  assert.equal(levelInfo(cfg, 19).level, 2);
  assert.deepEqual(levelInfo(cfg, 20), { level: 3, xp: 20, xpIntoLevel: 0, xpForNext: 0, maxed: true });
  assert.equal(levelInfo(cfg, 999).level, 3);
  assert.equal(titleFor(cfg, 2), 'B');
  assert.equal(titleFor(cfg, 3), 'C');
});

test('画面用の見た目：ゲージの割合と文言', () => {
  const v = viewFromXp(real, 90); // Lv2、30/80
  assert.deepEqual(v, { level: 2, title: '見習い兵', xp: 90, currentLevelXp: 30, nextLevelXp: 80, maxed: false });
  assert.equal(xpFraction(v), 30 / 80);
  assert.equal(xpLabel(v), 'XP 30/80');
});
