// 合言葉の部屋の席を、同じタブで覚えておく（ページを読み直しても、元の部屋・元の席につなぎ直すため。
// CLAUDE.md の STEP 4「ページを読み直した・閉じて開き直した人は、同じタブなら元の部屋につなぎ直す」）。
// sessionStorage はタブごとなので、別のタブでは引き継がない。
import { sendOnlineAction } from './onlineClient';
import type { GameState } from './types';
import { judgeResume } from './onlineRules';
import { loadIdentity, rankedApi, type RankedStatus } from './rankedClient';

const KEY = 'cf2_online_room';

export interface SavedOnlineRoom {
  token: string;
  playerId: 'p1' | 'p2';
  passphrase: string;
  /** どのサーバーの部屋か（違うサーバーではつなぎ直さない） */
  serverUrl: string;
  /** ランクマッチの席（つなぎ直すときは /api/ranked/status で確かめる） */
  ranked?: boolean;
}

export function saveOnlineRoom(room: SavedOnlineRoom): void {
  try {
    sessionStorage.setItem(KEY, JSON.stringify(room));
  } catch {
    // 保存できない（プライベートモードなど）ときは、つなぎ直しをあきらめる
  }
}

export function clearOnlineRoom(): void {
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    // なにもしない
  }
}

export function loadOnlineRoom(): SavedOnlineRoom | null {
  try {
    const raw = sessionStorage.getItem(KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as SavedOnlineRoom;
    if (!v?.token || (v.playerId !== 'p1' && v.playerId !== 'p2') || typeof v.passphrase !== 'string') return null;
    return { ...v, serverUrl: v.serverUrl || '' };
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
  if (v.kind === 'alive') return { ...saved, state: v.state };
  if (v.kind === 'gone') clearOnlineRoom();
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
  if (st.state === 'matched' && !st.finished && st.token === saved.token) return st;
  // サーバーが「もう試合はない」と返したときだけ忘れる
  clearOnlineRoom();
  return null;
}
