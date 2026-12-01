// フレンド機能の通信（Rust サーバーの /api/friends/*。仕様は docs/v2-redesign/09-friends.md）。
// 本人確認はランクマッチと同じゲスト。返事は { ok:true, ... } か { ok:false, reason }（reason は日本語でそのまま出せる）。
import { ensureIdentity, loadIdentity, saveIdentity } from './rankedClient';

export type FriendRequestState = 'none' | 'outgoing' | 'incoming';

export interface FriendEntry {
  userId: string;
  name: string;
  addedAt: number;
}
export interface RequestEntry {
  userId: string;
  name: string;
  requestedAt: number;
}
export interface BlockedEntry {
  userId: string;
  name: string;
  blockedAt: number;
}
export interface SearchResult {
  userId: string;
  name: string;
  isFriend: boolean;
  request: FriendRequestState;
}

/** identityReset: 本人確認が通らず、ゲストを作り直した（以前のフレンド・コード・ランクは引き継がれない） */
export type Flag = { identityReset?: boolean };
export type Fail = { ok: false; reason: string } & Flag;
export type FriendsList =
  | ({
      ok: true;
      friends: FriendEntry[];
      incoming: RequestEntry[];
      outgoing: RequestEntry[];
      blocked: BlockedEntry[];
    } & Flag)
  | Fail;
export type ActionResult = ({ ok: true; state?: string } & Flag) | Fail;

function base(serverUrl?: string): string {
  return (serverUrl || '').trim().replace(/\/+$/, '');
}

async function post<T>(
  serverUrl: string | undefined,
  name: string,
  path: string,
  body: Record<string, unknown>,
): Promise<T> {
  const send = async () => {
    const id = await ensureIdentity(serverUrl, name);
    let res: Response;
    try {
      res = await fetch(`${base(serverUrl)}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ userId: id.userId, secret: id.secret, ...body }),
      });
    } catch {
      // fetch 自体の失敗（TypeError：圏外・サーバー停止・CORS など）
      throw new Error('サーバーにつながりません');
    }
    if (res.status >= 500) throw new Error('サーバーでエラーが起きました。しばらくしてからやり直してください');
    let json: T;
    try {
      json = (await res.json()) as T;
    } catch {
      throw new Error('サーバーにつながりません');
    }
    return { status: res.status, json, userId: id.userId };
  };
  let r = await send();
  if (r.status !== 403) return r.json;
  // サーバーが本人を知らない（データが消えた）：ゲストを作り直して1回だけやり直す。
  // 消すのは「403 を受けた identity が今の保存と同じ」ときだけ（同時に走った別の呼び出しが先に作り直していたら、それを使う）
  if (loadIdentity(serverUrl)?.userId === r.userId) saveIdentity(null);
  r = await send();
  const json = r.json as unknown;
  return (json && typeof json === 'object' ? { ...(json as object), identityReset: true } : json) as T;
}

type S = string | undefined;

export const friendsApi = {
  code: (s: S, name: string) => post<({ ok: true; code: string } & Flag) | Fail>(s, name, '/api/friends/code', {}),
  search: (s: S, name: string, q: string) =>
    post<({ ok: true; results: SearchResult[] } & Flag) | Fail>(s, name, '/api/friends/search', { q }),
  /** 相手は targetId か フレンドコード（code）のどちらか */
  request: (s: S, name: string, target: { targetId: string } | { code: string }) =>
    post<ActionResult>(s, name, '/api/friends/request', { ...target }),
  respond: (s: S, name: string, targetId: string, accept: boolean) =>
    post<ActionResult>(s, name, '/api/friends/respond', { targetId, accept }),
  cancel: (s: S, name: string, targetId: string) => post<ActionResult>(s, name, '/api/friends/cancel', { targetId }),
  remove: (s: S, name: string, targetId: string) => post<ActionResult>(s, name, '/api/friends/remove', { targetId }),
  list: (s: S, name: string) => post<FriendsList>(s, name, '/api/friends/list', {}),
  block: (s: S, name: string, targetId: string) => post<ActionResult>(s, name, '/api/friends/block', { targetId }),
  unblock: (s: S, name: string, targetId: string) => post<ActionResult>(s, name, '/api/friends/unblock', { targetId }),
};
