// 読み直し・開き直しのあとのつなぎ直しの判断（純粋な関数。画面にも通信にも触らない）。
// 覚えておくもの（SavedOnlineRoom に足す）：
//   processedSeq    画面が「処理し終えた」最後の知らせの seq（リングに入る知らせだけで進める）。つなぎ直すときの lastSeq に使う
//   recordedOverSeq 端末の戦績に入れた決着の seq（gameOver の知らせの seq、盤面から記録したときはその盤面の seq）
//   inGame          サーバーの盤面で「試合中」を見たあと、まだ決着を記録していない（true）。盤面だけ届いた決着の記録もれを埋める
//   inGameSeq       inGame を立てた盤面の seq（別のタブが記録した決着より前の盤面か、あとの試合の盤面かを見分ける）
//   overAt          決着を記録した時刻（その直後の読み直しで、結果画面・経験値の知らせを出し直せるように）
//
// サーバー（rust/server/src/stream.rs・room.rs）の決まり：
//   - seq はリングに入る知らせ（push_event・push_raw）のたびに 1 ずつ増える
//   - 盤面（kind:"state"）と seatConnections は、リングに入らず、今の seq を借りる
//     （盤面は受け取った時点の部屋から作るので、まだ届いていない知らせより先の seq のことがある）
//   - seatCosmetics は、接続時と Lagged 時に送るものは seq を借りる。試合開始時のものはリングに入るが、
//     パケットからは見分けられないので、どちらも seq を進めない（1つ遅れても、送り直しで同じ装備がもう一度届くだけで害はない）
//   - つないだときは「取りこぼした知らせ（lastSeq より後。リングにあれば）→ 盤面 → seatCosmetics → seatConnections」の順

export interface ResumeMarks {
  token?: string;
  processedSeq?: number;
  recordedOverSeq?: number;
  inGame?: boolean;
  inGameSeq?: number;
  overAt?: number;
}

/** 決着を記録したあと、読み直してもこの間は結果画面へつなぎ直す（経験値・ランクの知らせの取りこぼし防止） */
export const RESUME_FINISHED_WINDOW_MS = 30000;

/** サーバーから届くパケットのうち、判断に使うところ */
export interface PacketLike {
  kind?: string;
  seq?: number;
  event?: { type?: unknown } | null;
  state?: { phase?: unknown } | null;
}

/** 別のタブ（タブの複製）とも分け合う「記録した決着」（localStorage） */
export interface SharedRecord {
  token: string;
  seq: number;
  at: number;
}

/** localStorage に残す「記録した決着」の数（古いものから捨てる） */
export const SHARED_RECORD_LIMIT = 8;

function validSeq(n: unknown): n is number {
  return typeof n === 'number' && Number.isFinite(n) && n > 0;
}

/** seq を進めない知らせ。seatConnections はいつも、seatCosmetics は接続時・Lagged 時に今の seq を借りて送られる
 *  （試合開始時の seatCosmetics はリングに入るが、見分けられないので進めない。害はない） */
const NOT_IN_RING = new Set(['seatCosmetics', 'seatConnections']);

/** リングに入る知らせなら、その seq。盤面・接続のたびの知らせ・seq のないものは undefined（lastSeq を進めない） */
export function ringSeq(pkt: PacketLike): number | undefined {
  if (pkt.kind !== 'event' || !pkt.event || pkt.state) return undefined;
  const type = typeof pkt.event.type === 'string' ? pkt.event.type : '';
  if (NOT_IN_RING.has(type)) return undefined;
  return validSeq(pkt.seq) ? Math.floor(pkt.seq) : undefined;
}

function isPlayingPhase(phase: unknown): boolean {
  return typeof phase === 'string' && phase !== '' && phase !== 'gameOver' && phase !== 'ready';
}

function isGameOverEvent(pkt: PacketLike): boolean {
  return pkt.kind === 'event' && !!pkt.event && pkt.event.type === 'gameOver';
}

function withinWindow(overAt: unknown, now: number): boolean {
  return typeof overAt === 'number' && now - overAt >= 0 && now - overAt < RESUME_FINISHED_WINDOW_MS;
}

/** つなぎ直すときの lastSeq。
 *  ふつうは処理し終えた seq。決着を記録した直後（RESUME_FINISHED_WINDOW_MS 以内）に決着済みの盤面へつなぎ直すときは、
 *  gameOver の知らせから送り直してもらう（結果画面の経験値・ランクの知らせを出し直す。記録は shouldRecordGameOverEvent が止める） */
export function resumeLastSeq(
  saved: ResumeMarks | null | undefined,
  token: string,
  ctx: { phase?: string; now: number } = { now: 0 }
): number {
  if (!saved || saved.token !== token) return 0;
  const processed = validSeq(saved.processedSeq) ? Math.floor(saved.processedSeq) : 0;
  if (ctx.phase === 'gameOver' && saved.inGame !== true && validSeq(saved.recordedOverSeq) && withinWindow(saved.overAt, ctx.now)) {
    const back = Math.floor(saved.recordedOverSeq) - 1;
    return processed > 0 ? Math.min(processed, back) : back;
  }
  return processed;
}

/** パケットを処理し終えたときの印の更新。
 *  processedSeq はリングに入る知らせだけで進める（盤面などは、まだ届いていない知らせを飛び越えることがある）。
 *  inGame はサーバーの盤面の phase だけで決める（知らせの処理中の盤面は古いことがある）。記録済みの決着より前の盤面では立てない */
export function applyPacket<T extends ResumeMarks>(saved: T, pkt: PacketLike): T {
  const next = { ...saved };
  const seq = ringSeq(pkt);
  if (seq !== undefined && seq > (saved.processedSeq ?? 0)) next.processedSeq = seq;
  if (pkt.state && isPlayingPhase(pkt.state.phase)) {
    const at = typeof pkt.seq === 'number' && Number.isFinite(pkt.seq) ? pkt.seq : 0;
    if (saved.recordedOverSeq === undefined || at > saved.recordedOverSeq) {
      next.inGame = true;
      next.inGameSeq = at;
    }
  }
  return next;
}

/** gameOver の知らせを端末の戦績に入れてよいか。すでに入れた seq 以前のものは入れない（送り直しの二重記録を防ぐ） */
export function shouldRecordGameOverEvent(saved: ResumeMarks | null | undefined, token: string, seq: number | undefined): boolean {
  if (!saved || saved.token !== token || !validSeq(seq)) return true;
  return seq > (saved.recordedOverSeq ?? 0);
}

/** 盤面だけ届いた（リングからあふれて gameOver の知らせが来なかった）決着を、盤面から記録してよいか。
 *  盤面が決着済みで、試合中を見たあと、まだ記録していないときだけ */
export function shouldRecordFromSnapshot(saved: ResumeMarks | null | undefined, token: string, phase: unknown): boolean {
  return phase === 'gameOver' && !!saved && saved.token === token && saved.inGame === true;
}

/** 決着を記録した印 */
export function applyRecorded<T extends ResumeMarks>(saved: T, seq: number | undefined, now: number): T {
  const next = { ...saved, inGame: false, overAt: now };
  if (validSeq(seq) && seq > (saved.recordedOverSeq ?? 0)) next.recordedOverSeq = seq;
  return next;
}

/** 1つのパケットを処理し終えたときの、印の変化と「決着を記録するか」。
 *  record：'event' は gameOver の知らせから、'snapshot' は決着済みの盤面から（試合中を見たあと、まだ記録していないとき。
 *          リングからあふれた・接続中に Lagged になって gameOver の知らせが来なかった決着）記録する。
 *          盤面の seq は gameOver の知らせの seq 以上なので、あとからその知らせが届いても replay になる。
 *  replay：送り直された、記録済みの gameOver（結果画面は出すが、戦績には入れない）。
 *  mode：'record' はここで記録の印までつける（タブをまたいだ鍵が使えないとき）。
 *        'defer' は「記録したい」だけ返し、印はつけない（タブをまたいだ鍵の中で confirmRecord する）。
 *        'hold' は記録の判断をしない（鍵を待っている間。同じ決着をもう一度記録しようとしない） */
export interface PacketStep<T extends ResumeMarks> {
  marks: T;
  record: 'event' | 'snapshot' | null;
  replay: boolean;
}

export type RecordMode = 'record' | 'defer' | 'hold';

export function stepPacket<T extends ResumeMarks>(
  saved: T | null | undefined,
  token: string,
  pkt: PacketLike,
  ctx: { now: number; mode?: RecordMode }
): PacketStep<T> {
  const mode = ctx.mode ?? 'record';
  const base = saved && saved.token === token ? saved : null;
  let marks = (base ?? { token }) as T;
  let record: PacketStep<T>['record'] = null;
  let replay = false;
  if (isGameOverEvent(pkt)) {
    if (!shouldRecordGameOverEvent(base, token, pkt.seq)) replay = true;
    else if (mode !== 'hold') {
      record = 'event';
      if (mode === 'record') marks = applyRecorded(marks, pkt.seq, ctx.now);
    }
  }
  marks = applyPacket(marks, pkt);
  if (pkt.state && mode !== 'hold' && record === null && shouldRecordFromSnapshot(marks, token, pkt.state.phase)) {
    record = 'snapshot';
    if (mode === 'record') marks = applyRecorded(marks, pkt.seq, ctx.now);
  }
  return { marks, record, replay };
}

/** タブをまたいだ鍵の中で、記録してよいかを読み直した印で確かめる。よければ記録の印をつけた印、だめ（別のタブが先に記録した）なら null */
export function confirmRecord<T extends ResumeMarks>(
  saved: T | null | undefined,
  token: string,
  kind: 'event' | 'snapshot',
  seq: number | undefined,
  now: number
): T | null {
  const base = saved && saved.token === token ? saved : null;
  const ok = kind === 'event' ? shouldRecordGameOverEvent(base, token, seq) : shouldRecordFromSnapshot(base, token, 'gameOver');
  return ok ? applyRecorded((base ?? { token }) as T, seq, now) : null;
}

/** つないで最初の盤面が決着済みで、記録済みなのに送り直しの gameOver が無かった（リングからあふれた）とき、
 *  結果画面の経験値の行を、記録済みの戦績から出し直すか */
export function shouldRecallOnResync(
  saved: ResumeMarks | null | undefined,
  token: string,
  phase: unknown,
  ctx: { sawGameOver: boolean; record: PacketStep<ResumeMarks>['record'] }
): boolean {
  if (phase !== 'gameOver' || ctx.sawGameOver || ctx.record !== null) return false;
  return !!saved && saved.token === token && saved.inGame !== true && validSeq(saved.recordedOverSeq);
}

/** 起動したとき、決着済みの盤面でも結果画面へつなぎ直すか（まだ記録していない、または記録した直後） */
export function shouldResumeFinished(saved: ResumeMarks | null | undefined, now: number): boolean {
  if (!saved) return false;
  if (saved.inGame === true) return true;
  return withinWindow(saved.overAt, now);
}

/** 起動したときの部屋の判断（findResumableRoom）。resume：つなぎ直す／clear：記録を消す／keep：消さずに今回はつながない */
export function decideRoomResume(
  verdict: 'alive' | 'finished' | 'gone' | 'unknown',
  saved: ResumeMarks | null | undefined,
  now: number
): 'resume' | 'clear' | 'keep' {
  if (verdict === 'alive') return 'resume';
  if (verdict === 'finished') return shouldResumeFinished(saved, now) ? 'resume' : 'clear';
  if (verdict === 'gone') return 'clear';
  return 'keep';
}

/** 保存し直すとき（同じ部屋なら）引き継ぐ印。別の部屋なら捨てる */
export function carryMarks(prev: ResumeMarks | null | undefined, token: string): ResumeMarks {
  if (!prev || prev.token !== token) return {};
  const { processedSeq, recordedOverSeq, inGame, inGameSeq, overAt } = prev;
  return { processedSeq, recordedOverSeq, inGame, inGameSeq, overAt };
}

function readShared(records: unknown): SharedRecord[] {
  if (!Array.isArray(records)) return [];
  return records.filter(
    (r): r is SharedRecord =>
      !!r && typeof r === 'object' && typeof (r as SharedRecord).token === 'string' && validSeq((r as SharedRecord).seq) && typeof (r as SharedRecord).at === 'number'
  );
}

/** 別のタブが記録した決着（localStorage）を、このタブの印に合わせる。
 *  その決着より前に立てた inGame は下ろす（同じ試合を二度記録しない）。あとの試合（もう1回）の inGame はそのまま */
export function mergeSharedRecords<T extends ResumeMarks>(saved: T, records: unknown): T {
  let best: SharedRecord | null = null;
  for (const r of readShared(records)) {
    if (r.token === saved.token && (!best || r.seq > best.seq)) best = r;
  }
  if (!best || best.seq <= (saved.recordedOverSeq ?? 0)) return saved;
  const next = { ...saved, recordedOverSeq: best.seq, overAt: Math.max(saved.overAt ?? 0, best.at) };
  if (next.inGame === true && !((saved.inGameSeq ?? -1) > best.seq)) next.inGame = false;
  return next;
}

/** 記録した決着を、分け合う一覧に足す（同じ部屋の古い印は置き換え、多すぎたら古いものから捨てる） */
export function addSharedRecord(records: unknown, rec: SharedRecord): SharedRecord[] {
  const rest = readShared(records).filter((r) => r.token !== rec.token || r.seq > rec.seq);
  const keepOld = rest.some((r) => r.token === rec.token);
  const next = keepOld ? rest : [...rest, rec];
  return next.slice(-SHARED_RECORD_LIMIT);
}

// ---- 部屋がサーバーからなくなった（再起動で捨てた・後片付けで消えた）かの判定 ----
// サーバー（rust/server/src/room.rs の api_action・ranked.rs）は、知らない席の鍵には 403 {ok:false,"部屋に入っていません"}、
// 鍵はあるが部屋がないときは 404 {ok:false,"部屋が見つかりません"} を JSON で返す。
// WebSocket（/api/ws）も 403・404 で断るが、ブラウザからは理由の見えない「切れた」にしか見えないので、切れたら getState で確かめる。
// 中継（プロキシ）の 404 ページなどは JSON でないので届かない（sendOnlineAction が投げて unknown になる）。5xx・通信の失敗も unknown。

/** 「部屋がない」と何回続けて言われたら、つなぎ直しをやめるか（1回だけなら、念のためもう一度確かめる） */
export const ROOM_GONE_CONFIRMATIONS = 2;

/** getState の返事の見立て。gone：サーバーがはっきり「その鍵・部屋は知らない」と言った／alive：盤面が返った／unknown：それ以外 */
export function roomProbeVerdict(
  resp: { ok?: unknown; httpStatus?: number; state?: unknown } | null | undefined
): 'gone' | 'alive' | 'unknown' {
  if (!resp) return 'unknown';
  if ((resp.httpStatus === 403 || resp.httpStatus === 404) && resp.ok === false) return 'gone';
  if (resp.httpStatus === 200 && resp.state && typeof resp.state === 'object') return 'alive';
  return 'unknown';
}

/** 続けて「部屋がない」と言われた回数。盤面が返ったら 0 に戻す。通信の失敗（unknown）は数えも戻しもしない */
export function nextRoomGoneCount(count: number, verdict: 'gone' | 'alive' | 'unknown'): number {
  if (verdict === 'gone') return count + 1;
  if (verdict === 'alive') return 0;
  return count;
}

/** 操作（fire・rematch）の返事を見たあとの判断。WebSocket が開いたままでも部屋が消えることがある（後片付けで同じ合言葉の部屋が作り直されたなど）ので、
 *  返事が「部屋がない」なら1回と数え、まだ確かめきっていなければ getState でもう一度だけ確かめる（probe）。
 *  盤面つきの返事は「ある」として数え直す。通信の失敗などは何もしない */
export function afterActionResponse(
  count: number,
  resp: { ok?: unknown; httpStatus?: number; state?: unknown } | null | undefined
): { count: number; gone: boolean; probe: boolean } {
  const verdict = roomProbeVerdict(resp);
  const next = nextRoomGoneCount(count, verdict);
  const gone = next >= ROOM_GONE_CONFIRMATIONS;
  return { count: next, gone, probe: verdict === 'gone' && !gone };
}
