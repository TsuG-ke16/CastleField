// サーバーのお財布まわりの整形（src/engine/walletView.ts）
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { countClaimable, earliestReset, formatDateTime, formatDelta, formatRemaining, groupGachaHistory, ledgerReasonLabel, progressPercent, recentLedger } from '../src/engine/walletView.ts';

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

test('残り時間の境界: 期限ちょうどは切れている扱い（サーバーも、その時刻から次の期間）', () => {
  const now = 1_000_000_000_000;
  const at = (ms) => formatRemaining(now + ms, now);
  assert.equal(at(0), '期限が切れました');
  assert.equal(at(-1), '期限が切れました');
  assert.equal(at(-86_400_000), '期限が切れました');
  assert.equal(at(1), 'まもなく');
  assert.equal(at(59_999), 'まもなく');
  assert.equal(at(60_000), 'あと1分');
  assert.equal(at(3_599_999), 'あと59分');
  assert.equal(at(3_600_000), 'あと1時間');
  assert.equal(at(86_399_999), 'あと23時間');
  assert.equal(at(86_400_000), 'あと1日');
});

test('残り時間: 時刻が読めないときは空', () => {
  const now = 1_000_000_000_000;
  assert.equal(formatRemaining(NaN, now), '');
  assert.equal(formatRemaining(undefined, now), '');
  assert.equal(formatRemaining(now + 1000, NaN), '');
});

test('日時は日本時間', () => {
  assert.equal(formatDateTime(Date.UTC(2026, 11, 3, 15, 5)), '12/4 00:05');
});

test('日時: 日本時間で日付が変わる境界', () => {
  const now = Date.UTC(2026, 11, 4, 0, 0);
  assert.equal(formatDateTime(Date.UTC(2026, 11, 3, 14, 59), now), '12/3 23:59');
  assert.equal(formatDateTime(Date.UTC(2026, 11, 3, 15, 0), now), '12/4 00:00');
});

test('日時: 年をまたぐとき、今年でなければ年を付ける', () => {
  const at = Date.UTC(2026, 11, 31, 15, 0); // 日本時間 2027/1/1 00:00
  assert.equal(formatDateTime(at, Date.UTC(2026, 11, 31, 0, 0)), '2027/1/1 00:00'); // now は 2026 年
  assert.equal(formatDateTime(at, Date.UTC(2027, 0, 1, 0, 0)), '1/1 00:00'); // now も 2027 年
  assert.equal(formatDateTime(Date.UTC(2026, 11, 1, 0, 0), Date.UTC(2027, 0, 5)), '2026/12/1 09:00');
  assert.equal(formatDateTime(Date.UTC(2026, 11, 3, 15, 0), NaN), '12/4 00:00'); // now が読めないときは年を付けない
});

test('日時: 読めない時刻は空。負の値（1970年より前）も日本時間で出る', () => {
  assert.equal(formatDateTime(NaN, 0), '');
  assert.equal(formatDateTime(undefined, 0), '');
  assert.equal(formatDateTime(0, 0), '1/1 09:00');
  assert.equal(formatDateTime(-1, 0), '1/1 08:59');
});

test('進み具合・受取可の数', () => {
  assert.equal(progressPercent(3, 10), 30);
  assert.equal(progressPercent(20, 10), 100);
  assert.equal(progressPercent(0, 0), 100);
  assert.equal(countClaimable([{ missions: [{ completed: true, claimed: false }, { completed: true, claimed: true }] }, undefined]), 1);
});

test('進み具合: 割り切れない割合は切り捨て、範囲外は 0〜100 に収める', () => {
  assert.equal(progressPercent(1, 3), 33);
  assert.equal(progressPercent(2, 3), 66);
  assert.equal(progressPercent(9.99, 10), 99);
  assert.equal(progressPercent(10, 10), 100);
  assert.equal(progressPercent(50, 10), 100);
  assert.equal(progressPercent(-5, 10), 0);
  assert.equal(progressPercent(NaN, 10), 0);
});

test('進み具合: 目標が0以下・読めないときは達成扱い（100）', () => {
  assert.equal(progressPercent(5, 0), 100);
  assert.equal(progressPercent(5, -3), 100);
  assert.equal(progressPercent(5, NaN), 100);
});

test('受取可の数: 達成していない・受け取り済み・欠けた期間は数えない', () => {
  assert.equal(countClaimable([{ missions: [{ completed: false, claimed: false }] }]), 0);
  assert.equal(countClaimable([{ missions: [{ completed: true, claimed: true }] }]), 0);
  assert.equal(countClaimable([null, undefined]), 0);
  assert.equal(countClaimable([{}]), 0);
  assert.equal(countClaimable([{ missions: [] }]), 0);
  assert.equal(countClaimable([]), 0);
  assert.equal(countClaimable([
    { missions: [{ completed: true, claimed: false }] },
    null,
    { missions: [{ completed: true, claimed: false }, { completed: true, claimed: false }] },
  ]), 3);
});

test('出入りは新しい順に最大件数', () => {
  const l = [1, 3, 2].map((at) => ({ currency: 'coins', delta: at, reason: 'shop', balanceAfter: 0, at }));
  assert.deepEqual(recentLedger(l, 2).map((e) => e.at), [3, 2]);
  assert.deepEqual(recentLedger(undefined), []);
});

test('出入り: 同じ日時は元の順を保つ', () => {
  const e = (at, reason) => ({ currency: 'coins', delta: 1, reason, balanceAfter: 0, at });
  const l = [e(5, 'a'), e(7, 'top'), e(5, 'b'), e(5, 'c')];
  assert.deepEqual(recentLedger(l).map((x) => x.reason), ['top', 'a', 'b', 'c']);
});

test('出入り: 日時が数でないものは除く', () => {
  const e = (at, reason) => ({ currency: 'coins', delta: 1, reason, balanceAfter: 0, at });
  const l = [null, e('9', 'str'), e(null, 'null'), e(undefined, 'undef'), e(NaN, 'nan'), e(3, 'ok')];
  assert.deepEqual(recentLedger(l).map((x) => x.reason), ['ok']);
});

test('出入り: limit が 0 以下なら空、30件を超えない', () => {
  const e = (at) => ({ currency: 'coins', delta: 1, reason: 'shop', balanceAfter: 0, at });
  const l = Array.from({ length: 35 }, (_, i) => e(i));
  assert.deepEqual(recentLedger(l, 0), []);
  assert.deepEqual(recentLedger(l, -1), []);
  const top = recentLedger(l);
  assert.equal(top.length, 30);
  assert.equal(top[0].at, 34);
  assert.equal(top[29].at, 5);
  assert.equal(recentLedger(l, 100).length, 35);
  assert.equal(l[0].at, 0, '入力の順は変えない');
});

test('出入りの差分の表示: 正は +、負は -、0 と読めない値は 0', () => {
  assert.equal(formatDelta(150), '+150');
  assert.equal(formatDelta(1500), '+1,500');
  assert.equal(formatDelta(-100), '-100');
  assert.equal(formatDelta(-1500), '-1,500');
  assert.equal(formatDelta(0), '0');
  assert.equal(formatDelta(NaN), '0');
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

const mkG = (group, at, i = 0) => ({ group, itemId: `i${i}`, name: `n${i}`, rarity: 'common', duplicate: false, pointsGained: 0, at });

test('ガチャ履歴: 1回と10連が交ざる並び（新しい順）', () => {
  const h = [
    mkG(12, 1200),
    ...Array.from({ length: 10 }, (_, i) => mkG(2, 209 - i)),
    mkG(1, 100),
  ];
  const g = groupGachaHistory(h);
  assert.deepEqual(g.map((x) => [x.group, x.label, x.partial, x.entries.length]), [
    [12, '1回', false, 1],
    [2, '10連', false, 10],
    [1, '1回', false, 1],
  ]);
  assert.equal(g[1].at, 209);
});

test('ガチャ履歴: まとまりの at は最大のもの', () => {
  const ats = [500, 900, 700, 100, 200, 300, 400, 600, 800, 150];
  const h = [mkG(12, 1200), ...ats.map((at) => mkG(2, at)), mkG(1, 100)];
  const g = groupGachaHistory(h);
  assert.equal(g[1].label, '10連');
  assert.equal(g[1].partial, false);
  assert.equal(g[1].at, 900);
});

test('ガチャ履歴: 30件で切れた10連は「10連（一部）」、切れていなければ通常の「10連」', () => {
  const full = [
    mkG(40, 400),
    ...Array.from({ length: 10 }, (_, i) => mkG(30, 300 - i)),
    ...Array.from({ length: 10 }, (_, i) => mkG(20, 200 - i)),
    ...Array.from({ length: 10 }, (_, i) => mkG(10, 100 - i)),
  ];
  assert.equal(full.length, 31);
  const cut = groupGachaHistory(full);
  assert.deepEqual(cut.map((x) => [x.group, x.label, x.partial]), [
    [40, '1回', false],
    [30, '10連', false],
    [20, '10連', false],
    [10, '10連（一部）', true],
  ]);
  assert.equal(cut[3].entries.length, 9);
  assert.equal(groupGachaHistory(full.slice(0, 21)).at(-1).partial, false);
  assert.equal(groupGachaHistory(full, 5).at(-1).label, '10連（一部）');
});

test('ガチャ履歴: 空・配列でない値・0件は空の配列', () => {
  assert.deepEqual(groupGachaHistory([]), []);
  assert.deepEqual(groupGachaHistory(undefined), []);
  assert.deepEqual(groupGachaHistory(null), []);
  assert.deepEqual(groupGachaHistory('abc'), []);
  assert.deepEqual(groupGachaHistory({}), []);
  assert.deepEqual(groupGachaHistory([mkG(1, 1)], 0), []);
});

test('ガチャ履歴: ラベルは「1回」「10連」「10連（一部）」だけ。partial は一部のときだけ', () => {
  // 1回と10連が交ざる長い履歴（新しい順）。30件で切る
  const starts = [];
  let n = 1;
  for (let k = 0; n < 80; k++) {
    const size = k % 3 === 0 ? 1 : 10;
    starts.push([n, size]);
    n += size;
  }
  const list = [];
  for (const [start, size] of starts.reverse()) {
    for (let j = 0; j < size; j++) list.push(mkG(start, 10_000 - list.length));
  }
  const g = groupGachaHistory(list);
  const allowed = new Set(['1回', '10連', '10連（一部）']);
  assert.equal(g.reduce((s, x) => s + x.entries.length, 0), 30);
  for (const x of g) {
    assert.ok(allowed.has(x.label), `想定外のラベル: ${x.label}`);
    assert.equal(x.partial, x.label === '10連（一部）');
  }
});

test('いちばん早い切り替わり: 3つの中で一番早い', () => {
  assert.equal(earliestReset([{ resetsAt: 300 }, { resetsAt: 100 }, { resetsAt: 200 }]), 100);
  assert.equal(earliestReset([{ resetsAt: 0 }, { resetsAt: 50 }]), 0);
});

test('いちばん早い切り替わり: 無い期間・時刻が数でない期間は数えない', () => {
  assert.equal(earliestReset([null, undefined, {}, { resetsAt: undefined }, { resetsAt: NaN }, { resetsAt: '100' }, { resetsAt: 500 }]), 500);
});

test('いちばん早い切り替わり: 全部無ければ null', () => {
  assert.equal(earliestReset([]), null);
  assert.equal(earliestReset([null, {}]), null);
});

test('reason の網羅: サーバーの add_coins / add_points の reason がすべて日本語表にある', () => {
  const dir = fileURLToPath(new URL('../../rust/server/src/', import.meta.url));
  const files = readdirSync(dir, { recursive: true }).map(String).filter((f) => f.endsWith('.rs'));
  // 呼び出し（定義の fn add_coins( などは除く）と、2番目の引数が文字列リテラルの呼び出し
  const anyCall = /(?<!fn )add_(?:coins|points)\(/g;
  const literal = /add_(?:coins|points)\(\s*[^,()\n]+,\s*"([^"]+)"/g;
  const reasons = [];
  let calls = 0;
  for (const f of files) {
    const src = readFileSync(join(dir, f), 'utf8');
    calls += (src.match(anyCall) ?? []).length;
    for (const m of src.matchAll(literal)) reasons.push(m[1]);
  }
  assert.ok(reasons.length > 0, 'reason の文字列リテラルが1件も拾えない（正規表現か場所が違う）');
  assert.equal(reasons.length, calls, '2番目の引数が文字列リテラルでない呼び出しがある');
  for (const r of new Set(reasons)) {
    assert.notEqual(ledgerReasonLabel(r), r, `reason「${r}」の日本語が walletView に無い`);
  }
});
