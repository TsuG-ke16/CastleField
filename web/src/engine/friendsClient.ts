// フレンド機能の通信（Rust サーバーの /api/friends/*。docs/v2-redesign/09-friends.md）。
// 本人確認はランクマッチ・お財布と同じゲスト（rankedClient の ensureIdentity）。
import { ensureIdentity } from './rankedClient';

export type FriendRequestState = 'none' | 'outgoing' | 'incoming';

export interface FriendEntry {
  userId: string;
  name: string;
  addedAt: number;
}

export interface FriendPending {
  userId: string;
  name: string;
  requestedAt: number;
}

export interface FriendBlocked {
  userId: string;
  name: string;
  blockedAt: number;
}

export interface FriendSearchHit {
  userId: string;
  name: string;
  isFriend: boolean;
  request: FriendRequestState;
}

export interface FriendList {
  friends: FriendEntry[];
  incoming: FriendPending[];
  outgoing: FriendPending[];
  blocked: FriendBlocked[];
}

type Fail = { ok: false; reason: string };
export type FriendResult<T> = ({ ok: true } & T) | Fail;

function base(serverUrl?: string): string {
  return (serverUrl || '').trim().replace(/\/+$/, '');
}

/** 入力のフレンドコードを、サーバーと同じ形（大文字・英数字だけ）にそろえる */
export function normalizeFriendCode(input: string): string {
  return input.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/** 10文字のコードを 5-5 で区切って見せる */
export function formatFriendCode(code: string): string {
  return code.length === 10 ? `${code.slice(0, 5)}-${code.slice(5)}` : code;
}

// 最初の1回はゲストがまだない。同時に2つ呼ぶと、ゲストが2人できてしまうので、作っている途中のものを使い回す
let pendingIdentity: Promise<Awaited<ReturnType<typeof ensureIdentity>>> | null = null;
function identity(serverUrl: string | undefined, name: string) {
  if (!pendingIdentity) {
    pendingIdentity = ensureIdentity(serverUrl, name).finally(() => {
      pendingIdentity = null;
    });
  }
  return pendingIdentity;
}

async function call<T>(serverUrl: string | undefined, name: string, path: string, body: Record<string, unknown> = {}): Promise<FriendResult<T>> {
  let res: Response;
  try {
    const id = await identity(serverUrl, name);
    res = await fetch(`${base(serverUrl)}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ userId: id.userId, secret: id.secret, ...body }),
    });
  } catch (e) {
    return { ok: false, reason: e instanceof Error && e.message ? e.message : 'サーバーにつながりません' };
  }
  try {
    const json = (await res.json()) as FriendResult<T>;
    if (!json.ok && !json.reason) return { ok: false, reason: 'うまくいきませんでした' };
    return json;
  } catch {
    return { ok: false, reason: 'サーバーにつながりません' };
  }
}

export const friendsApi = {
  code: (s: string | undefined, name: string) => call<{ code: string }>(s, name, '/api/friends/code'),
  list: (s: string | undefined, name: string) => call<FriendList>(s, name, '/api/friends/list'),
  search: (s: string | undefined, name: string, q: string) => call<{ results: FriendSearchHit[] }>(s, name, '/api/friends/search', { q }),
  requestById: (s: string | undefined, name: string, targetId: string) =>
    call<{ state: 'pending' | 'accepted' }>(s, name, '/api/friends/request', { targetId }),
  requestByCode: (s: string | undefined, name: string, code: string) =>
    call<{ state: 'pending' | 'accepted' }>(s, name, '/api/friends/request', { code: normalizeFriendCode(code) }),
  respond: (s: string | undefined, name: string, targetId: string, accept: boolean) =>
    call<{ state: 'accepted' | 'declined' }>(s, name, '/api/friends/respond', { targetId, accept }),
  cancel: (s: string | undefined, name: string, targetId: string) => call<object>(s, name, '/api/friends/cancel', { targetId }),
  remove: (s: string | undefined, name: string, targetId: string) => call<object>(s, name, '/api/friends/remove', { targetId }),
  block: (s: string | undefined, name: string, targetId: string) => call<object>(s, name, '/api/friends/block', { targetId }),
  unblock: (s: string | undefined, name: string, targetId: string) => call<object>(s, name, '/api/friends/unblock', { targetId }),
};
