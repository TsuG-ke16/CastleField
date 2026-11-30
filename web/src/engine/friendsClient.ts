// フレンド機能（v2）の通信。仕様は docs/v2-redesign/09-friends.md。
// 本人確認はランクマッチと同じゲストの userId と secret。相手を指すときは targetId。
import { ensureIdentity } from './rankedClient';

export type RequestState = 'none' | 'outgoing' | 'incoming';

export interface SearchResult {
  userId: string;
  name: string;
  isFriend: boolean;
  request: RequestState;
}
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
export interface FriendLists {
  friends: FriendEntry[];
  incoming: RequestEntry[];
  outgoing: RequestEntry[];
  blocked: BlockedEntry[];
}

interface Reply {
  ok: boolean;
  reason?: string;
}

function base(serverUrl?: string): string {
  return (serverUrl || '').trim().replace(/\/+$/, '');
}

/** 本人確認つきで呼ぶ。通信の失敗は日本語の reason にして返す（例外は投げない） */
async function call<T extends Reply>(
  serverUrl: string | undefined,
  name: string,
  action: string,
  extra: Record<string, unknown> = {}
): Promise<T> {
  try {
    const id = await ensureIdentity(serverUrl, name);
    const res = await fetch(`${base(serverUrl)}/api/friends/${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ userId: id.userId, secret: id.secret, ...extra }),
    });
    let json: T;
    try {
      json = (await res.json()) as T;
    } catch {
      return { ok: false, reason: 'サーバーにつながりません。しばらくしてからもう一度お試しください' } as T;
    }
    if (!json.ok && !json.reason) json.reason = `うまくいきませんでした（${res.status}）`;
    return json;
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : 'サーバーにつながりません' } as T;
  }
}

type S = string | undefined;

export const friendsApi = {
  code: (s: S, n: string) => call<Reply & { code?: string }>(s, n, 'code'),
  search: (s: S, n: string, q: string) => call<Reply & { results?: SearchResult[] }>(s, n, 'search', { q }),
  request: (s: S, n: string, target: { targetId: string } | { code: string }) =>
    call<Reply & { state?: 'pending' | 'accepted' }>(s, n, 'request', target),
  respond: (s: S, n: string, targetId: string, accept: boolean) =>
    call<Reply & { state?: 'accepted' | 'declined' }>(s, n, 'respond', { targetId, accept }),
  cancel: (s: S, n: string, targetId: string) => call<Reply>(s, n, 'cancel', { targetId }),
  remove: (s: S, n: string, targetId: string) => call<Reply>(s, n, 'remove', { targetId }),
  list: (s: S, n: string) => call<Reply & Partial<FriendLists>>(s, n, 'list'),
  block: (s: S, n: string, targetId: string) => call<Reply>(s, n, 'block', { targetId }),
  unblock: (s: S, n: string, targetId: string) => call<Reply>(s, n, 'unblock', { targetId }),
};
