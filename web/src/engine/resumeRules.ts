// 読み直し・開き直しのあとのつなぎ直しの判断（純粋な関数。画面にも通信にも触らない）。
// 覚えておくもの（SavedOnlineRoom に足す）：
//   processedSeq    画面が「処理し終えた」最後の seq（受け取っただけでは進めない）。つなぎ直すときの lastSeq に使う
//   recordedOverSeq 端末の戦績に入れた gameOver の seq（同じ試合を二重に入れないための印）
//   inGame          盤面で「試合中」を見たあと、まだ決着を記録していない（true）。盤面だけ届いた決着の記録もれを埋める
//   overAt          決着を記録した時刻（その直後の読み直しで、結果画面・経験値の知らせを出し直せるように）

export interface ResumeMarks {
  token?: string;
  processedSeq?: number;
  recordedOverSeq?: number;
  inGame?: boolean;
  overAt?: number;
}

/** 決着を記録したあと、読み直してもこの間は結果画面へつなぎ直す（経験値・ランクの知らせの取りこぼし防止） */
export const RESUME_FINISHED_WINDOW_MS = 30000;

function validSeq(n: unknown): n is number {
  return typeof n === 'number' && Number.isFinite(n) && n > 0;
}

/** つなぎ直すときの lastSeq。同じ部屋（token）で処理し終えた seq があればそれ、なければ 0（盤面だけ） */
export function resumeLastSeq(saved: ResumeMarks | null | undefined, token: string): number {
  if (!saved || saved.token !== token || !validSeq(saved.processedSeq)) return 0;
  return Math.floor(saved.processedSeq);
}

/** パケットを処理し終えたときの記録の更新。seq は戻さない。試合中の盤面を見たら inGame を立てる */
export function applyProcessed<T extends ResumeMarks>(saved: T, seq: number | undefined, phase: string | undefined): T {
  const next = { ...saved };
  if (validSeq(seq) && seq > (saved.processedSeq ?? 0)) next.processedSeq = seq;
  if (phase && phase !== 'gameOver' && phase !== 'ready') next.inGame = true;
  return next;
}

/** gameOver の知らせを端末の戦績に入れてよいか。すでに入れた seq 以前のものは入れない（送り直しの二重記録を防ぐ） */
export function shouldRecordGameOverEvent(saved: ResumeMarks | null | undefined, token: string, seq: number | undefined): boolean {
  if (!saved || saved.token !== token || !validSeq(seq)) return true;
  return seq > (saved.recordedOverSeq ?? 0);
}

/** 盤面だけ届いた（リングからあふれて gameOver の知らせが来なかった）決着を、盤面から記録してよいか。
 *  盤面が決着済みで、試合中を見たあと、まだ記録していないときだけ */
export function shouldRecordFromSnapshot(saved: ResumeMarks | null | undefined, token: string, phase: string | undefined): boolean {
  return phase === 'gameOver' && !!saved && saved.token === token && saved.inGame === true;
}

/** 決着を記録した印 */
export function applyRecorded<T extends ResumeMarks>(saved: T, seq: number | undefined, now: number): T {
  const next = { ...saved, inGame: false, overAt: now };
  if (validSeq(seq) && seq > (saved.recordedOverSeq ?? 0)) next.recordedOverSeq = seq;
  return next;
}

/** 起動したとき、決着済みの盤面でも結果画面へつなぎ直すか（まだ記録していない、または記録した直後） */
export function shouldResumeFinished(saved: ResumeMarks | null | undefined, now: number): boolean {
  if (!saved) return false;
  if (saved.inGame === true) return true;
  return typeof saved.overAt === 'number' && now - saved.overAt >= 0 && now - saved.overAt < RESUME_FINISHED_WINDOW_MS;
}

/** 保存し直すとき（同じ部屋なら）引き継ぐ印。別の部屋なら捨てる */
export function carryMarks(prev: ResumeMarks | null | undefined, token: string): ResumeMarks {
  if (!prev || prev.token !== token) return {};
  const { processedSeq, recordedOverSeq, inGame, overAt } = prev;
  return { processedSeq, recordedOverSeq, inGame, overAt };
}
