// 合言葉の部屋の席を、同じタブで覚えておく（ページを読み直しても、元の部屋・元の席につなぎ直すため。
// CLAUDE.md の STEP 4「ページを読み直した・閉じて開き直した人は、同じタブなら元の部屋につなぎ直す」）。
// sessionStorage はタブごとなので、別のタブでは引き継がない。
import { sendOnlineAction } from './onlineClient';
import type { GameState } from './types';

const KEY = 'cf2_online_room';

export interface SavedOnlineRoom {
  token: string;
  playerId: 'p1' | 'p2';
  passphrase: string;
  /** どのサーバーの部屋か（違うサーバーではつなぎ直さない） */
  serverUrl: string;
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
  if (!saved || saved.serverUrl !== serverUrl) return null;
  try {
    const r = await sendOnlineAction(saved.token, 'getState', [], serverUrl || undefined);
    if (!r.state || r.state.phase === 'gameOver') {
      clearOnlineRoom();
      return null;
    }
    return { ...saved, state: r.state };
  } catch {
    // 鍵が古い（サーバーを起動し直した・部屋が消えた）
    clearOnlineRoom();
    return null;
  }
}
