// フレンド機能の通信（Rust サーバーの /api/friends/*。仕様は docs/v2-redesign/09-friends.md）。
// 本人確認はランクマッチと同じゲスト。返事は { ok:true, ... } か { ok:false, reason }（reason は日本語でそのまま出せる）。
import { ensureIdentity, saveIdentity } from './rankedClient';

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

export type Fail = { ok: false; reason: string };
export type FriendsList = { ok: true; friends: FriendEntry[]; incoming: RequestEntry[]; outgoing: RequestEntry[]; blocked: BlockedEntry[] } | Fail;
export type ActionResult = { ok: true; state?: string } | Fail;

function base(serverUrl?: string): string {
  return (serverUrl || '').trim().replace(/\/+$/, '');
}

async function post<T>(serverUrl: string | undefined, name: string, path: string, body: Record<string, unknown>): Promise<T> {
  const send = async () => {
    const id = await ensureIdentity(serverUrl, name);
    const res = await fetch(`${base(serverUrl)}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ userId: id.userId, secret: id.secret, ...body }),
    });
    let json: T;
    try {
      json = (await res.json()) as T;
    } catch {
      throw new Error('サーバーにつながりません');
    }
    return { status: res.status, json };
  };
  let r = await send();
  if (r.status === 403) {
    // サーバーが本人を知らない（データが消えた）：ゲストを作り直して1回だけやり直す
    saveIdentity(null);
    r = await send();
  }
  return r.json;
}

type S = string | undefined;

export const friendsApi = {
  code: (s: S, name: string) => post<{ ok: true; code: string } | Fail>(s, name, '/api/friends/code', {}),
  search: (s: S, name: string, q: string) =>
    post<{ ok: true; results: SearchResult[] } | Fail>(s, name, '/api/friends/search', { q }),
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
