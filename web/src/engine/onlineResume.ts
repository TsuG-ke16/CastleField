// 合言葉の部屋の席を、同じタブで覚えておく（ページを読み直しても、元の部屋・元の席につなぎ直すため。
// CLAUDE.md の STEP 4「ページを読み直した・閉じて開き直した人は、同じタブなら元の部屋につなぎ直す」）。
// sessionStorage はタブごとなので、別のタブでは引き継がない。
import { sendOnlineAction } from './onlineClient';
import type { GameState } from './types';
import { judgeResume } from './onlineRules';
import { loadIdentity, rankedApi, type RankedStatus } from './rankedClient';
import {
  addSharedRecord,
  carryMarks,
  decideRoomResume,
  mergeSharedRecords,
  shouldResumeFinished,
  type ResumeMarks,
} from './resumeRules';

const KEY = 'cf2_online_room';
/** 記録した決着（部屋の鍵と seq）。タブを複製しても同じ決着を二度記録しないように、タブをまたいで分け合う */
const SHARED_KEY = 'cf2_online_recorded';

export interface SavedOnlineRoom {
  token: string;
  playerId: 'p1' | 'p2';
  passphrase: string;
  /** どのサーバーの部屋か（違うサーバーではつなぎ直さない） */
  serverUrl: string;
  /** ランクマッチの席（つなぎ直すときは /api/ranked/status で確かめる） */
  ranked?: boolean;
  /** 画面が処理し終えた seq・記録済みの決着の印など（resumeRules.ts）。つなぎ直しの lastSeq と二重記録の防止に使う */
  processedSeq?: number;
  recordedOverSeq?: number;
  inGame?: boolean;
  inGameSeq?: number;
  overAt?: number;
}

export function saveOnlineRoom(room: SavedOnlineRoom): void {
  try {
    // 同じ部屋の保存し直し（もう1回・画面の作り直し）では、処理し終えた seq などを引き継ぐ
    const merged = { ...room, ...carryMarks(loadOnlineRoom(), room.token) };
    sessionStorage.setItem(KEY, JSON.stringify(merged));
  } catch {
    // 保存できない（プライベートモードなど）ときは、つなぎ直しをあきらめる
  }
}

function updateOnlineRoom(token: string, fn: (saved: SavedOnlineRoom) => SavedOnlineRoom): void {
  const saved = loadOnlineRoom();
  if (!saved || saved.token !== token) return;
  try {
    sessionStorage.setItem(KEY, JSON.stringify(fn(saved)));
  } catch {
    // 保存できないときは、つなぎ直しの印をあきらめる
  }
}

function loadShared(): unknown {
  try {
    const raw = localStorage.getItem(SHARED_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

/** 画面がパケットを処理し終えた（受け取っただけではなく、記録・表示まで済んだ）ときに、印を保存する（resumeRules.ts の stepPacket・confirmRecord の結果） */
export function storeMarks(token: string, marks: ResumeMarks): void {
  const { processedSeq, recordedOverSeq, inGame, inGameSeq, overAt } = marks;
  updateOnlineRoom(token, (s) => ({ ...s, processedSeq, recordedOverSeq, inGame, inGameSeq, overAt }));
}

/** 決着を記録したことを、ほかのタブ（同じ席の複製）にも分ける */
export function shareRecord(token: string, seq: number | undefined, now: number): void {
  if (typeof seq !== 'number') return;
  try {
    localStorage.setItem(SHARED_KEY, JSON.stringify(addSharedRecord(loadShared(), { token, seq, at: now })));
  } catch {
    // 保存できないときは、タブをまたいだ二重記録の防止をあきらめる（同じタブの印は sessionStorage にある）
  }
}

export type { ResumeMarks };

export function clearOnlineRoom(): void {
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    // なにもしない
  }
}

/** この部屋の記録だけを消す（別の部屋の記録は残す）。部屋がサーバーからなくなったときに使う */
export function forgetOnlineRoom(token: string): void {
  if (loadOnlineRoom()?.token === token) clearOnlineRoom();
}

export function loadOnlineRoom(): SavedOnlineRoom | null {
  try {
    const raw = sessionStorage.getItem(KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as SavedOnlineRoom;
    if (!v?.token || (v.playerId !== 'p1' && v.playerId !== 'p2') || typeof v.passphrase !== 'string') return null;
    // 別のタブ（複製したタブ）がもう記録した決着は、このタブでも記録済みとみなす
    return mergeSharedRecords({ ...v, serverUrl: v.serverUrl || '' }, loadShared());
  } catch {
    return null;
  }
}

/** 覚えている部屋がまだ続いていれば、今の盤面と一緒に返す。終わっている・なくなっていたら忘れて null */
export async function findResumableRoom(serverUrl: string): Promise<(SavedOnlineRoom & { state: GameState }) | null> {
  const saved = loadOnlineRoom();
  if (!saved || saved.serverUrl !== serverUrl || saved.ranked) return null;
  // 通信の失敗（回線の一時的な切れ・サーバーの不調）では記録を消さない。サーバーがはっきり断った（403 など）・試合が終わっているときだけ消す
  const v = await judgeResume<GameState>(() => sendOnlineAction(saved.token, 'getState', [], serverUrl || undefined));
  // 決着済みでも、まだ戦績に入れていない（読み直しの間に決着した）・入れた直後なら、結果画面へつなぎ直す（resumeRules.ts の decideRoomResume）。
  // 取りこぼした知らせは、resumeLastSeq の seq から送り直してもらう
  const action = decideRoomResume(v.kind, saved, Date.now());
  if (action === 'resume' && (v.kind === 'alive' || v.kind === 'finished')) return { ...saved, state: v.state };
  if (action === 'clear') clearOnlineRoom();
  return null;
}

/** 覚えているランクマッチの試合がまだ続いていれば、待合室と同じ形の知らせを返す。終わっていたら忘れて null。
 *  自分から出た（ホームへ戻った）ときは忘れているので、読み直しても勝手に試合へ戻らない */
export async function findResumableRanked(serverUrl: string, name: string): Promise<Extract<RankedStatus, { state: 'matched' }> | null> {
  const saved = loadOnlineRoom();
  if (!saved?.ranked || saved.serverUrl !== serverUrl || !loadIdentity(serverUrl || undefined)) return null;
  let st: RankedStatus;
  try {
    st = await rankedApi.status(serverUrl || undefined, name);
  } catch {
    // つながらない（通信の失敗）：記録は残して、読み直したときにまた試す
    return null;
  }
  if (st.state === 'matched' && st.token === saved.token && (!st.finished || shouldResumeFinished(saved, Date.now()))) return st;
  // サーバーが「もう試合はない」と返したときだけ忘れる
  clearOnlineRoom();
  return null;
}
