// オンライン対戦の判定の部品（src/engine/onlineRules.ts）：今出せるかの対象の比べ方・断られた返事の読み方・
// 「もう1回」が断られたときの戻し・つなぎ直しの記録を消すか残すか。Node 22.18 以上（.ts をそのまま読む）
import test from 'node:test';
import assert from 'node:assert/strict';
import { isWaitingMulligan, judgePlayable, judgeResume, readActionResult, settleRematch } from '../src/engine/onlineRules.ts';

test('canPlayCard の対象の比べ方：キーと値がちょうど一致するものだけ通す', () => {
  const known = { ok: true, targets: [{ playerId: 'p2' }, { playerId: 'p2', roadId: 'p1-p2#1' }] };
  assert.deepEqual(judgePlayable(known, { playerId: 'p2' }), { ok: true });
  assert.deepEqual(judgePlayable(known, { playerId: 'p2', roadId: 'p1-p2#1' }), { ok: true });
  // 余分なキー・足りないキー・違う値は断る
  assert.equal(judgePlayable(known, { playerId: 'p2', roadId: 'p1-p2#2' }).ok, false);
  assert.equal(judgePlayable(known, { playerId: 'p1' }).ok, false);
  assert.equal(judgePlayable(known, { soldierId: 's01' }).reason, 'そこには出せません');
  // 値が undefined のキーは無いものとみなす
  assert.equal(judgePlayable(known, { playerId: 'p2', roadId: undefined }).ok, true);
  // 対象を省略：2つ以上なら選ぶ必要あり、1つなら省略できる
  assert.deepEqual(judgePlayable(known), { ok: true, needsTarget: true });
  assert.deepEqual(judgePlayable({ ok: true, targets: [{ playerId: 'p2' }] }), { ok: true });
  assert.deepEqual(judgePlayable({ ok: true, targets: [] }), { ok: true });
  // 出せないときはサーバーの理由をそのまま（なければ既定の文）
  assert.deepEqual(judgePlayable({ ok: false, reason: 'MPが足りません', targets: [] }, { playerId: 'p2' }), { ok: false, reason: 'MPが足りません' });
  assert.equal(judgePlayable({ ok: false, targets: [] }).reason, '出せません');
});

test('サーバーの返事：result の断りも、最上位（部屋・席の確かめ）の断りも読む', () => {
  assert.deepEqual(readActionResult({ result: { ok: false, reason: '相手の番です' } }), { ok: false, reason: '相手の番です', left: undefined });
  assert.deepEqual(readActionResult({ ok: false, reason: 'そのカードは手札にありません' }), { ok: false, reason: 'そのカードは手札にありません', left: undefined });
  assert.equal(readActionResult({ result: { ok: true } }).ok, true);
  assert.equal(readActionResult({ state: {} }).ok, true);
  assert.equal(readActionResult(null).ok, false);
});

test('「もう1回」が断られたら、待たせたままにせず押せる状態に戻す', () => {
  assert.deepEqual(settleRematch({ ok: true }), { pending: true, opponentLeft: false, message: null });
  // 断られた：待ちをやめ、理由を出す
  assert.deepEqual(settleRematch({ ok: false, reason: '試合が終わってから押してください' }), {
    pending: false,
    opponentLeft: false,
    message: '試合が終わってから押してください',
  });
  // 理由がなくても何か出す
  assert.equal(settleRematch({ ok: false }).message, '送れませんでした');
  assert.equal(settleRematch(null).pending, false);
  // 相手が部屋を出ていたら、もう押せない（ボタンを無効にする）
  assert.deepEqual(settleRematch({ ok: false, left: true }), { pending: false, opponentLeft: true, message: '相手が部屋を出ました' });
});

test('つなぎ直しの記録：通信の失敗では残し、はっきり断られた（403 など）ときだけ消す。試合が終わっていたら finished', async () => {
  const alive = { result: { ok: true }, state: { phase: 'main' }, httpStatus: 200 };
  assert.deepEqual(await judgeResume(async () => alive), { kind: 'alive', state: { phase: 'main' } });
  // 回線が切れた（fetch が投げる）→ 消さない
  assert.deepEqual(await judgeResume(async () => { throw new TypeError('Failed to fetch'); }), { kind: 'unknown' });
  // 中継の不調（5xx）→ 消さない
  assert.deepEqual(await judgeResume(async () => ({ ok: false, reason: 'bad gateway', httpStatus: 502 })), { kind: 'unknown' });
  // 返事に盤面がない → 判断できないので消さない
  assert.deepEqual(await judgeResume(async () => ({ result: { ok: true }, httpStatus: 200 })), { kind: 'unknown' });
  // 知らない鍵（403）・部屋がない（404）→ 消す
  assert.deepEqual(await judgeResume(async () => ({ ok: false, reason: '知らない鍵です', httpStatus: 403 })), { kind: 'gone' });
  assert.deepEqual(await judgeResume(async () => ({ ok: false, httpStatus: 404 })), { kind: 'gone' });
  // 試合が終わっている → finished（盤面つき。つなぎ直すか消すかは resumeRules.ts の decideRoomResume が決める）
  assert.deepEqual(await judgeResume(async () => ({ result: { ok: true }, state: { phase: 'gameOver' }, httpStatus: 200 })), { kind: 'finished', state: { phase: 'gameOver' } });
});

test('マリガンの相手待ち：自分が pending から消えたら待ち。pending を送らないサーバーでは待ちにしない', () => {
  assert.equal(isWaitingMulligan({ phase: 'mulligan', mulligan: { pending: ['p2'] } }, 'p1'), true);
  assert.equal(isWaitingMulligan({ phase: 'mulligan', mulligan: { pending: ['p1', 'p2'] } }, 'p1'), false);
  assert.equal(isWaitingMulligan({ phase: 'mulligan' }, 'p1'), false);
  assert.equal(isWaitingMulligan({ phase: 'main', mulligan: { pending: ['p2'] } }, 'p1'), false);
});
