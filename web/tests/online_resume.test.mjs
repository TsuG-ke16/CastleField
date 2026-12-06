// 読み直しのあとのつなぎ直しの判断（src/engine/resumeRules.ts）。Node 22.18 以上（.ts をそのまま読む）
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  RESUME_FINISHED_WINDOW_MS,
  ROOM_GONE_CONFIRMATIONS,
  afterActionResponse,
  nextRoomGoneCount,
  roomProbeVerdict,
  SHARED_RECORD_LIMIT,
  addSharedRecord,
  applyPacket,
  applyRecorded,
  carryMarks,
  confirmRecord,
  decideRoomResume,
  mergeSharedRecords,
  resumeLastSeq,
  ringSeq,
  shouldRecallOnResync,
  shouldRecordFromSnapshot,
  shouldRecordGameOverEvent,
  shouldResumeFinished,
  stepPacket,
} from '../src/engine/resumeRules.ts';

// サーバー（rust/server/src/stream.rs・room.rs）が送るパケットの形
const ev = (seq, type, extra = {}) => ({ kind: 'event', seq, event: { type, ...extra } });
const st = (seq, phase) => ({ kind: 'state', seq, state: { phase, winner: phase === 'gameOver' ? 'p2' : undefined } });

/** 1本の接続で、パケットを順番どおりに処理する（adapter の start と同じ。Web Locks のないときの、その場で記録する流れ） */
function runConnection(marks, token, packets, now, shared = []) {
  const records = [];
  const replays = [];
  for (const p of packets) {
    const merged = marks ? mergeSharedRecords(marks, shared) : marks;
    const step = stepPacket(merged, token, p, { now });
    marks = step.marks;
    if (step.record) {
      records.push({ from: step.record, seq: marks.recordedOverSeq });
      shared = addSharedRecord(shared, { token, seq: marks.recordedOverSeq, at: now });
    }
    if (step.replay) replays.push(p.seq);
  }
  return { marks, records, replays, shared };
}

/** つないだときにサーバーが送る順（stream.rs の handle_ws）：取りこぼし（リングにあれば）→ 盤面 → seatCosmetics → seatConnections */
function serverReplay(ring, lastSeq, roomSeq, phase) {
  const oldest = ring.length ? ring[0].seq : roomSeq + 1;
  const missed = lastSeq > 0 && lastSeq + 1 >= oldest ? ring.filter((m) => m.seq > lastSeq) : [];
  return [...missed, st(roomSeq, phase), ev(roomSeq, 'seatCosmetics', { seats: {} }), ev(roomSeq, 'seatConnections', { seats: { p1: true, p2: true } })];
}

// 試合の終わりごろのリング（36〜39 は試合中、40 で城が落ち、41 gameOver、42 progressResult）
const RING = [ev(36, 'turnStarted'), ev(37, 'cardPlayed'), ev(38, 'soldierDeployed'), ev(39, 'turnStarted'), ev(40, 'castleDamaged'), ev(41, 'gameOver', { winner: 'p2' }), ev(42, 'progressResult', { changes: {} })];
const T0 = 1_000_000;

test('リングに入る知らせだけが seq を進める（盤面・seatCosmetics・seatConnections は今の seq を借りるので進めない）', () => {
  assert.equal(ringSeq(ev(5, 'cardPlayed')), 5);
  assert.equal(ringSeq(ev(6, 'seatConnection', { connected: true })), 6);
  assert.equal(ringSeq(ev(7, 'rankedResult')), 7);
  assert.equal(ringSeq(st(9, 'main')), undefined);
  assert.equal(ringSeq(ev(9, 'seatCosmetics')), undefined);
  assert.equal(ringSeq(ev(9, 'seatConnections')), undefined);
  assert.equal(ringSeq({ kind: 'event', event: { type: 'x' } }), undefined);
  // 盤面が先の seq を持ってきても、まだ届いていない知らせ（48・49）を飛び越えない
  let m = { token: 't', processedSeq: 47 };
  m = applyPacket(m, st(50, 'main'));
  m = applyPacket(m, ev(50, 'seatConnections'));
  assert.equal(m.processedSeq, 47);
  m = applyPacket(m, ev(48, 'cardPlayed'));
  assert.equal(m.processedSeq, 48);
  // seq は戻らない
  assert.equal(applyPacket({ token: 't', processedSeq: 9 }, ev(3, 'cardPlayed')).processedSeq, 9);
});

test('inGame はサーバーの盤面の phase だけで決める。記録済みの決着より前の盤面・決着・待機では立てない', () => {
  // 知らせのパケットでは立てない（知らせを処理している間の手元の盤面は、決着前の古いもののことがある）
  assert.equal(applyPacket({ token: 't' }, ev(5, 'cardPlayed')).inGame, undefined);
  assert.deepEqual(applyPacket({ token: 't' }, st(5, 'main')), { token: 't', inGame: true, inGameSeq: 5 });
  assert.equal(applyPacket({ token: 't' }, st(0, 'mulligan')).inGame, true);
  assert.equal(applyPacket({ token: 't' }, st(5, 'ready')).inGame, undefined);
  assert.equal(applyPacket({ token: 't' }, st(5, 'gameOver')).inGame, undefined);
  assert.equal(applyPacket({ token: 't', recordedOverSeq: 41, inGame: false }, st(41, 'main')).inGame, false);
  assert.equal(applyPacket({ token: 't', recordedOverSeq: 41, inGame: false }, st(50, 'mulligan')).inGame, true);
});

test('H1：生の決着（gameOver → progressResult → 盤面）のあと inGame は残らず、結果画面で読み直しても二度記録しない', () => {
  // 試合中に盤面を見ている
  let { marks } = runConnection({ token: 't' }, 't', [st(35, 'main'), ...RING.slice(0, 5)], T0);
  assert.equal(marks.inGame, true);
  assert.equal(marks.processedSeq, 40);
  // 決着：サーバーは gameOver の知らせ → progressResult → 盤面（sync）の順に送る
  const live = runConnection(marks, 't', [RING[5], RING[6], st(42, 'gameOver')], T0);
  assert.deepEqual(live.records, [{ from: 'event', seq: 41 }]);
  // 修正前は、知らせの処理のたびに手元の古い phase（main）で inGame を立て直し、{ processedSeq:42, inGame:true, recordedOverSeq:41 } になっていた
  assert.equal(live.marks.inGame, false);
  assert.equal(live.marks.processedSeq, 42);
  assert.equal(live.marks.recordedOverSeq, 41);
  assert.equal(live.marks.overAt, T0);
  assert.equal(shouldRecordFromSnapshot(live.marks, 't', 'gameOver'), false);
});

test('決着後 30 秒以内の読み直し：gameOver から送り直してもらい、結果画面の知らせは出し直すが、記録はしない', () => {
  const marks = { token: 't', processedSeq: 42, recordedOverSeq: 41, inGame: false, overAt: T0 };
  const now = T0 + 5000;
  assert.equal(decideRoomResume('finished', marks, now), 'resume');
  const lastSeq = resumeLastSeq(marks, 't', { phase: 'gameOver', now });
  assert.equal(lastSeq, 40);
  // つなぎ直すと、自分の接続の知らせ（seatConnection）がリングに入る
  const ring = [...RING, ev(43, 'seatConnection', { playerId: 'p1', connected: true })];
  const packets = serverReplay(ring, lastSeq, 43, 'gameOver');
  assert.deepEqual(packets.slice(0, 3).map((p) => p.event.type), ['gameOver', 'progressResult', 'seatConnection']);
  const r = runConnection(marks, 't', packets, now);
  assert.deepEqual(r.records, []);
  assert.deepEqual(r.replays, [41]);
  assert.equal(r.marks.inGame, false);
  assert.equal(r.marks.recordedOverSeq, 41);
  assert.equal(r.marks.processedSeq, 43);
  // 試合中の盤面からのつなぎ直しなら、さかのぼらない
  assert.equal(resumeLastSeq(marks, 't', { phase: 'main', now }), 42);
});

test('決着後 30 秒たってからの読み直し：結果画面へはつながず、記録を消す（ホームへ）。さかのぼりもしない', () => {
  const marks = { token: 't', processedSeq: 42, recordedOverSeq: 41, inGame: false, overAt: T0 };
  const now = T0 + RESUME_FINISHED_WINDOW_MS;
  assert.equal(decideRoomResume('finished', marks, now), 'clear');
  assert.equal(resumeLastSeq(marks, 't', { phase: 'gameOver', now }), 42);
});

test('読み直しの間に決着した（リングにある）：送り直しの gameOver から 1 回だけ記録する', () => {
  const marks = { token: 't', processedSeq: 39, inGame: true, inGameSeq: 38 };
  const now = T0 + 2000;
  assert.equal(decideRoomResume('finished', marks, now), 'resume');
  const lastSeq = resumeLastSeq(marks, 't', { phase: 'gameOver', now });
  assert.equal(lastSeq, 39);
  const r = runConnection(marks, 't', serverReplay(RING, lastSeq, 42, 'gameOver'), now);
  assert.deepEqual(r.records, [{ from: 'event', seq: 41 }]);
  assert.equal(r.marks.inGame, false);
  // もう一度読み直して送り直されても、記録しない
  const again = runConnection(r.marks, 't', serverReplay(RING, resumeLastSeq(r.marks, 't', { phase: 'gameOver', now }), 42, 'gameOver'), now + 1000);
  assert.deepEqual(again.records, []);
  assert.deepEqual(again.replays, [41]);
});

test('リングからあふれた（盤面だけ届いた）：決着済みの盤面で、盤面の seq を印にして 1 回だけ記録する', () => {
  const marks = { token: 't', processedSeq: 10, inGame: true, inGameSeq: 9 };
  const ring = RING.map((m) => ({ ...m, seq: m.seq + 300 })); // 11 からあとは捨てられている
  const now = T0 + 2000;
  const r = runConnection(marks, 't', serverReplay(ring, resumeLastSeq(marks, 't', { phase: 'gameOver', now }), 342, 'gameOver'), now);
  assert.deepEqual(r.records, [{ from: 'snapshot', seq: 342 }]);
  assert.equal(r.marks.inGame, false);
  // 盤面は processedSeq を進めない（つぎのつなぎ直しでも、取りこぼしを飛び越えない）
  assert.equal(r.marks.processedSeq, 10);
  // 読み直しても、もう記録しない
  const again = runConnection(r.marks, 't', serverReplay(ring, resumeLastSeq(r.marks, 't', { phase: 'gameOver', now }), 342, 'gameOver'), now + 500);
  assert.deepEqual(again.records, []);
});

test('接続の途中で Lagged（gameOver の知らせを飛ばして盤面だけ届いた）：2 枚目以降の盤面でも記録し、あとから知らせが来ても二重にしない', () => {
  const now = T0;
  // 試合中の盤面を見たあと、知らせが飛ばされて決着済みの盤面だけが届く
  const lag = runConnection({ token: 't' }, 't', [st(35, 'main'), ev(36, 'turnStarted'), st(42, 'gameOver')], now);
  assert.deepEqual(lag.records, [{ from: 'snapshot', seq: 42 }]);
  assert.equal(lag.marks.inGame, false);
  // 盤面が gameOver の知らせより先に届いた（sync の盤面が、そのあとの決着まで含んで作られた）：あとの知らせは送り直し扱い
  const early = runConnection({ token: 't' }, 't', [st(35, 'main'), st(42, 'gameOver'), RING[5], RING[6]], now);
  assert.deepEqual(early.records, [{ from: 'snapshot', seq: 42 }]);
  assert.deepEqual(early.replays, [41]);
});

test('決着済みの試合へつなぎ直して、記録済みなのに送り直しが無いとき（あふれた）だけ、経験値の行を出し直す', () => {
  const rec = { token: 't', recordedOverSeq: 41, inGame: false, overAt: T0 };
  assert.equal(shouldRecallOnResync(rec, 't', 'gameOver', { sawGameOver: false, record: null }), true);
  assert.equal(shouldRecallOnResync(rec, 't', 'gameOver', { sawGameOver: true, record: null }), false);
  assert.equal(shouldRecallOnResync(rec, 't', 'main', { sawGameOver: false, record: null }), false);
  assert.equal(shouldRecallOnResync(rec, 't', 'gameOver', { sawGameOver: false, record: 'snapshot' }), false);
  assert.equal(shouldRecallOnResync({ token: 't', inGame: true, inGameSeq: 3 }, 't', 'gameOver', { sawGameOver: false, record: null }), false);
  assert.equal(shouldRecallOnResync({ token: 't' }, 't', 'gameOver', { sawGameOver: false, record: null }), false);
  assert.equal(shouldRecallOnResync(rec, 'x', 'gameOver', { sawGameOver: false, record: null }), false);
});

test('もう1回：前の決着の印は残し、新しい試合の盤面で inGame が立ち、新しい gameOver は記録する', () => {
  let marks = { token: 't', processedSeq: 42, recordedOverSeq: 41, inGame: false, overAt: T0 };
  const rematch = [ev(43, 'rematchVotes', { votes: ['p1'] }), ev(44, 'rematchVotes', { votes: ['p1', 'p2'] }), ev(45, 'seatCosmetics', { seats: {} }), ev(46, 'gameStarted'), st(46, 'mulligan')];
  let r = runConnection(marks, 't', rematch, T0 + 3000);
  marks = r.marks;
  assert.equal(marks.inGame, true);
  assert.equal(marks.inGameSeq, 46);
  assert.equal(marks.processedSeq, 46);
  // 新しい試合の途中で読み直しても、前の gameOver まではさかのぼらない
  assert.equal(resumeLastSeq(marks, 't', { phase: 'main', now: T0 + 4000 }), 46);
  r = runConnection(marks, 't', [ev(90, 'gameOver', { winner: 'p1' }), st(90, 'gameOver')], T0 + 60000);
  assert.deepEqual(r.records, [{ from: 'event', seq: 90 }]);
  assert.equal(r.marks.inGame, false);
});

test('タブの複製：片方が記録した決着は、もう片方（同じ sessionStorage の写し）で記録しない', () => {
  // 試合中に複製した（両方のタブが同じ印を持つ）
  const copy = { token: 't', processedSeq: 40, inGame: true, inGameSeq: 38 };
  const a = runConnection({ ...copy }, 't', [RING[5], RING[6], st(42, 'gameOver')], T0);
  assert.deepEqual(a.records, [{ from: 'event', seq: 41 }]);
  // B も同じ gameOver を受け取るが、localStorage の印で記録済みとわかる
  const b = runConnection({ ...copy }, 't', [RING[5], RING[6], st(42, 'gameOver')], T0 + 10, a.shared);
  assert.deepEqual(b.records, []);
  assert.deepEqual(b.replays, [41]);
  // B が読み直したとき（B の sessionStorage は inGame のまま）：記録済みとみなし、結果画面へつないで送り直しを受けるが、記録しない
  const bSaved = mergeSharedRecords({ ...copy }, a.shared);
  assert.equal(bSaved.inGame, false);
  assert.equal(bSaved.recordedOverSeq, 41);
  assert.equal(decideRoomResume('finished', bSaved, T0 + 1000), 'resume');
  const lastSeq = resumeLastSeq(bSaved, 't', { phase: 'gameOver', now: T0 + 1000 });
  const br = runConnection(bSaved, 't', serverReplay(RING, lastSeq, 42, 'gameOver'), T0 + 1000, a.shared);
  assert.deepEqual(br.records, []);
  // リングからあふれていても（盤面だけ）、記録しない
  const bo = runConnection({ ...copy, processedSeq: 1 }, 't', [st(400, 'gameOver')], T0 + 1000, a.shared);
  assert.deepEqual(bo.records, []);
  // 記録より後の試合（もう1回）の inGame は下ろさない
  assert.equal(mergeSharedRecords({ token: 't', inGame: true, inGameSeq: 50, recordedOverSeq: 20 }, a.shared).inGame, true);
  // 別の部屋の印は関係ない
  assert.deepEqual(mergeSharedRecords({ token: 'x', inGame: true, inGameSeq: 3 }, a.shared), { token: 'x', inGame: true, inGameSeq: 3 });
});

test('同じ席のタブ2つが同時につないでいる：記録は鍵の中で読み直してから（defer → confirmRecord）。合計 1 回だけ', () => {
  // localStorage と Web Locks をまねる。鍵は順番に1つのタブだけが持つ
  let shared = [];
  const tab = (marks) => ({ marks, records: 0, elsewhere: 0, pending: [] });
  const copy = { token: 't', processedSeq: 40, inGame: true, inGameSeq: 38 };
  const a = tab({ ...copy });
  const b = tab({ ...copy });
  const load = (t) => mergeSharedRecords(t.marks, shared);
  const recv = (t, p, now) => {
    const step = stepPacket(load(t), 't', p, { now, mode: t.pending.length ? 'hold' : 'defer' });
    t.marks = step.marks;
    if (step.record) t.pending.push({ kind: step.record, seq: p.seq });
  };
  const lock = (t, available, now) => {
    const job = t.pending.shift();
    if (!job) return;
    if (!available) {
      t.elsewhere++;
      return;
    }
    const m = confirmRecord(load(t), 't', job.kind, job.seq, now);
    if (!m) {
      t.elsewhere++;
      return;
    }
    t.marks = m;
    shared = addSharedRecord(shared, { token: 't', seq: m.recordedOverSeq, at: now });
    t.records++;
  };
  // 両方のタブが、どちらも印を書く前に同じ gameOver を受け取る（レビューのプローブ5）
  for (const p of [RING[5], RING[6], st(42, 'gameOver')]) {
    recv(a, p, T0);
    recv(b, p, T0);
  }
  // 鍵を待っている間は、決着済みの盤面でもう一度記録しようとしない（hold）
  assert.equal(a.pending.length, 1);
  assert.equal(b.pending.length, 1);
  assert.equal(a.marks.inGame, true);
  // A が先に鍵を取って記録 → B は鍵の中で読み直すと記録済み
  lock(a, true, T0 + 1);
  lock(b, true, T0 + 2);
  assert.equal(a.records + b.records, 1);
  assert.equal(b.elsewhere, 1);
  // 鍵は空くまで待つ。先に鍵を取った A が、鍵の中で画面を閉じていた（記録も印もつけない）→ 待っていた B が記録する（レビューのプローブ3 の B）
  const a2 = tab({ ...copy });
  const b2 = tab({ ...copy });
  shared = [];
  for (const p of [RING[5], RING[6], st(42, 'gameOver')]) {
    recv(a2, p, T0);
    recv(b2, p, T0);
  }
  a2.pending.shift(); // A：disposed なので confirmRecord せずに鍵を返す
  lock(b2, true, T0 + 3);
  assert.equal(a2.records + b2.records, 1);
  assert.equal(b2.marks.inGame, false);
  // 記録したあとの盤面では、もう記録しようとしない
  recv(b2, st(43, 'gameOver'), T0 + 5);
  assert.equal(b2.pending.length, 0);
});

test('defer では印をつけず、confirmRecord が記録済みなら null を返す', () => {
  const s = stepPacket({ token: 't', inGame: true, inGameSeq: 3 }, 't', ev(9, 'gameOver'), { now: 1, mode: 'defer' });
  assert.equal(s.record, 'event');
  assert.equal(s.marks.recordedOverSeq, undefined);
  assert.equal(s.marks.inGame, true);
  const h = stepPacket({ token: 't', inGame: true, inGameSeq: 3 }, 't', st(9, 'gameOver'), { now: 1, mode: 'hold' });
  assert.equal(h.record, null);
  assert.deepEqual(confirmRecord({ token: 't', inGame: true }, 't', 'event', 9, 5), { token: 't', inGame: false, overAt: 5, recordedOverSeq: 9 });
  assert.equal(confirmRecord({ token: 't', recordedOverSeq: 9 }, 't', 'event', 9, 5), null);
  assert.equal(confirmRecord({ token: 't', inGame: false }, 't', 'snapshot', 12, 5), null);
  assert.equal(confirmRecord({ token: 't', inGame: true }, 't', 'snapshot', 12, 5).recordedOverSeq, 12);
});

test('分け合う印：同じ部屋は大きい seq だけ残し、上限を超えたら古いものから捨てる。壊れた値は読まない', () => {
  let list = addSharedRecord(null, { token: 'a', seq: 5, at: 1 });
  list = addSharedRecord(list, { token: 'a', seq: 9, at: 2 });
  list = addSharedRecord(list, { token: 'a', seq: 7, at: 3 });
  assert.deepEqual(list, [{ token: 'a', seq: 9, at: 2 }]);
  for (let i = 0; i < SHARED_RECORD_LIMIT + 3; i++) list = addSharedRecord(list, { token: `r${i}`, seq: 1, at: i });
  assert.equal(list.length, SHARED_RECORD_LIMIT);
  assert.equal(list.some((r) => r.token === 'a'), false);
  assert.deepEqual(addSharedRecord('broken', { token: 'b', seq: 2, at: 0 }), [{ token: 'b', seq: 2, at: 0 }]);
  assert.deepEqual(mergeSharedRecords({ token: 'b' }, [{ token: 'b', seq: 'x' }, null]), { token: 'b' });
});

test('起動したときの部屋の判断（findResumableRoom）：finished は未記録か記録直後だけつなぎ直す', () => {
  const now = 100000;
  assert.equal(decideRoomResume('alive', null, now), 'resume');
  assert.equal(decideRoomResume('finished', { inGame: true }, now), 'resume');
  assert.equal(decideRoomResume('finished', { inGame: false, overAt: now - 1000 }, now), 'resume');
  assert.equal(decideRoomResume('finished', { inGame: false, overAt: now - RESUME_FINISHED_WINDOW_MS - 1 }, now), 'clear');
  assert.equal(decideRoomResume('finished', { inGame: false }, now), 'clear');
  assert.equal(decideRoomResume('gone', { inGame: true }, now), 'clear');
  assert.equal(decideRoomResume('unknown', { inGame: true }, now), 'keep');
  assert.equal(shouldResumeFinished(null, now), false);
});

test('どの seq でつなぐか：同じ部屋で処理し終えた seq があればそれ、なければ 0', () => {
  assert.equal(resumeLastSeq({ token: 't1', processedSeq: 42 }, 't1'), 42);
  assert.equal(resumeLastSeq({ token: 't1', processedSeq: 42 }, 't2'), 0);
  assert.equal(resumeLastSeq({ token: 't1' }, 't1'), 0);
  assert.equal(resumeLastSeq(null, 't1'), 0);
  assert.equal(resumeLastSeq({ token: 't1', processedSeq: -3 }, 't1'), 0);
  assert.equal(resumeLastSeq({ token: 't1', processedSeq: NaN }, 't1'), 0);
  // 記録直後でも、試合中を見ている（もう1回の新しい試合）ならさかのぼらない
  assert.equal(resumeLastSeq({ token: 't', processedSeq: 50, recordedOverSeq: 41, inGame: true, overAt: 0 }, 't', { phase: 'gameOver', now: 10 }), 50);
});

test('送り直された gameOver：記録済みの seq 以前は記録しない（二重記録しない）', () => {
  const saved = { token: 't', recordedOverSeq: 20 };
  assert.equal(shouldRecordGameOverEvent(saved, 't', 20), false);
  assert.equal(shouldRecordGameOverEvent(saved, 't', 12), false);
  assert.equal(shouldRecordGameOverEvent(saved, 't', 55), true);
  assert.equal(shouldRecordGameOverEvent(null, 't', 20), true);
  assert.equal(shouldRecordGameOverEvent({ token: 'x', recordedOverSeq: 99 }, 't', 20), true);
  assert.equal(shouldRecordGameOverEvent(saved, 't', undefined), true);
});

test('記録の印：inGame を下ろし、seq と時刻を覚える（seq は戻らない）', () => {
  const s = applyRecorded({ token: 't', inGame: true, recordedOverSeq: 30 }, 20, 1000);
  assert.deepEqual(s, { token: 't', inGame: false, recordedOverSeq: 30, overAt: 1000 });
  assert.equal(applyRecorded({ token: 't', inGame: true }, 31, 5).recordedOverSeq, 31);
  assert.equal(shouldRecordFromSnapshot(s, 't', 'gameOver'), false);
  assert.equal(shouldRecordFromSnapshot({ token: 't', inGame: true }, 't', 'gameOver'), true);
  assert.equal(shouldRecordFromSnapshot({ token: 't', inGame: true }, 't', 'main'), false);
  assert.equal(shouldRecordFromSnapshot({ token: 'x', inGame: true }, 't', 'gameOver'), false);
  assert.equal(shouldRecordFromSnapshot(null, 't', 'gameOver'), false);
});

test('保存し直し：同じ部屋なら印を引き継ぎ、別の部屋なら捨てる', () => {
  const prev = { token: 't', processedSeq: 7, recordedOverSeq: 3, inGame: false, inGameSeq: 2, overAt: 9 };
  assert.deepEqual(carryMarks(prev, 't'), { processedSeq: 7, recordedOverSeq: 3, inGame: false, inGameSeq: 2, overAt: 9 });
  assert.deepEqual(carryMarks(prev, 'other'), {});
  assert.deepEqual(carryMarks(null, 't'), {});
});

test('部屋がなくなったかの見立て：サーバーの JSON の 403・404（ok:false）だけを「ない」とみなす', () => {
  // rust/server の api_action：知らない鍵 403、部屋がない 404（どちらも JSON の ok:false）
  assert.equal(roomProbeVerdict({ ok: false, reason: '部屋に入っていません', httpStatus: 403 }), 'gone');
  assert.equal(roomProbeVerdict({ ok: false, reason: '部屋が見つかりません', httpStatus: 404 }), 'gone');
  assert.equal(roomProbeVerdict({ result: { ok: true }, state: { phase: 'main' }, httpStatus: 200 }), 'alive');
  // 通信の失敗（fetch が投げた・中継の 404 ページで JSON でない）・5xx・その他の断りは「ない」とみなさない
  assert.equal(roomProbeVerdict(null), 'unknown');
  assert.equal(roomProbeVerdict({ ok: false, httpStatus: 502 }), 'unknown');
  assert.equal(roomProbeVerdict({ ok: false, httpStatus: 503 }), 'unknown');
  assert.equal(roomProbeVerdict({ ok: false, httpStatus: 429 }), 'unknown');
  assert.equal(roomProbeVerdict({ httpStatus: 404 }), 'unknown');
  assert.equal(roomProbeVerdict({ result: { ok: false }, httpStatus: 200 }), 'unknown');
});

test('部屋がなくなった：続けて「ない」と言われたときだけ、つなぎ直しをやめる', () => {
  const run = (verdicts) => {
    let n = 0;
    for (const v of verdicts) {
      n = nextRoomGoneCount(n, v);
      if (n >= ROOM_GONE_CONFIRMATIONS) return true;
    }
    return false;
  };
  // サーバーを止めて（つながらない）、部屋を捨てて起動し直した
  assert.equal(run(['unknown', 'unknown', 'gone', 'gone']), true);
  // 1 回だけ「ない」と言われても、まだやめない
  assert.equal(run(['gone']), false);
  // 間に盤面が返ったら、数え直す
  assert.equal(run(['gone', 'alive', 'gone']), false);
  // サーバーが止まっているだけ（何度つながらなくても）やめない
  assert.equal(run(['unknown', 'unknown', 'unknown', 'unknown', 'unknown']), false);
  // 通信の失敗をはさんでも、「ない」が続けばやめる
  assert.equal(run(['gone', 'unknown', 'gone']), true);
});

test('ソケットが開いたままでも：操作の返事が「部屋がない」なら、getState で1回だけ確かめ、続けて「ない」ならやめる', () => {
  const gone403 = { ok: false, reason: '部屋に入っていません', httpStatus: 403 };
  const alive = { result: { ok: true }, state: { phase: 'main' }, httpStatus: 200 };
  // 操作が 403 → 1回と数え、getState で確かめる
  let s = afterActionResponse(0, gone403);
  assert.deepEqual(s, { count: 1, gone: false, probe: true });
  // 確かめても 403 → やめる（probeRoom 側は nextRoomGoneCount で数える）
  assert.equal(nextRoomGoneCount(s.count, roomProbeVerdict({ ok: false, httpStatus: 403 })) >= ROOM_GONE_CONFIRMATIONS, true);
  // 確かめで盤面が返った → 数え直し（ふつうの断りだった）
  assert.equal(nextRoomGoneCount(s.count, roomProbeVerdict(alive)), 0);
  // 確かめの最中にもう1つの操作も 403 → それで2回目。確かめを重ねずにやめる
  s = afterActionResponse(1, { ok: false, httpStatus: 404 });
  assert.deepEqual(s, { count: 2, gone: true, probe: false });
  // ふつうの断り（200 で result.ok:false。「いまは防御できません」など）・盤面つきの返事では確かめない
  assert.deepEqual(afterActionResponse(0, { ok: false, reason: 'いまは防御できません', httpStatus: 200 }), { count: 0, gone: false, probe: false });
  assert.deepEqual(afterActionResponse(1, alive), { count: 0, gone: false, probe: false });
  // 通信の失敗・5xx では数えも確かめもしない
  assert.deepEqual(afterActionResponse(1, { ok: false, httpStatus: 502 }), { count: 1, gone: false, probe: false });
  assert.deepEqual(afterActionResponse(0, null), { count: 0, gone: false, probe: false });
});
