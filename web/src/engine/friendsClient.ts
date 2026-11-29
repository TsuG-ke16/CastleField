// フレンド（Rust サーバーの /api/friends/*。仕様は docs/v2-redesign/09-friends.md）。
// 本人確認は、ランクマッチ・お財布と同じゲスト（userId と secret）。相手を指すのは targetId（検索の結果の userId）か code。
// 断られたときの理由文はサーバーが日本語で返すので、そのまま画面に出す。ネットワークの失敗だけは throw する。
import { ensureIdentity, forgetIdentity, loadIdentity } from './rankedClient';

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

type Base = { ok: boolean; reason?: string };
export type CodeResult = Base & { code?: string };
export type SearchResponse = Base & { results?: SearchResult[] };
export type RequestResponse = Base & { state?: 'pending' | 'accepted' };
export type RespondResponse = Base & { state?: 'accepted' | 'declined' };
export type ListResponse = Base & {
  friends?: FriendEntry[];
  incoming?: RequestEntry[];
  outgoing?: RequestEntry[];
  blocked?: BlockedEntry[];
};

/** 画面に出す上限（サーバーと同じ数。docs 09） */
export const FRIEND_LIMITS = { friends: 50, incoming: 50, outgoing: 20, blocked: 200 } as const;

const NETWORK_ERROR = 'サーバーにつながりません（フレンドはオンラインサーバーが必要です）';

function base(serverUrl?: string): string {
  return (serverUrl || '').trim().replace(/\/+$/, '');
}

async function post<T extends Base>(serverUrl: string | undefined, path: string, body: Record<string, unknown>): Promise<{ status: number; json: T }> {
  let res: Response;
  try {
    res = await fetch(`${base(serverUrl)}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch {
    throw new Error(NETWORK_ERROR);
  }
  try {
    return { status: res.status, json: (await res.json()) as T };
  } catch {
    throw new Error(NETWORK_ERROR);
  }
}

/** 本人確認つきで呼ぶ。403（サーバーが本人を知らない）なら、ゲストを作り直して1回だけやり直す */
async function call<T extends Base>(serverUrl: string | undefined, name: string, path: string, extra: Record<string, unknown> = {}): Promise<T> {
  let id = await ensureIdentity(serverUrl, name);
  let r = await post<T>(serverUrl, path, { userId: id.userId, secret: id.secret, ...extra });
  if (r.status === 403) {
    forgetIdentity();
    id = await ensureIdentity(serverUrl, name);
    r = await post<T>(serverUrl, path, { userId: id.userId, secret: id.secret, ...extra });
  }
  return r.json;
}

/** この端末にゲスト登録があるか（なければフレンドは使えない。勝手にゲストを作らないために先に調べる） */
export function hasFriendIdentity(serverUrl?: string): boolean {
  return loadIdentity(serverUrl) !== null;
}

/** ゲストの登録だけ行う（「ゲストで始める」） */
export async function registerGuest(serverUrl: string | undefined, name: string): Promise<void> {
  await ensureIdentity(serverUrl, name);
}

export const friendsApi = {
  code: (s: string | undefined, name: string) => call<CodeResult>(s, name, '/api/friends/code'),
  search: (s: string | undefined, name: string, q: string) => call<SearchResponse>(s, name, '/api/friends/search', { q }),
  /** 検索の結果の userId（targetId）か、フレンドコード（code）で申請する */
  request: (s: string | undefined, name: string, to: { targetId: string } | { code: string }) =>
    call<RequestResponse>(s, name, '/api/friends/request', to),
  respond: (s: string | undefined, name: string, targetId: string, accept: boolean) =>
    call<RespondResponse>(s, name, '/api/friends/respond', { targetId, accept }),
  cancel: (s: string | undefined, name: string, targetId: string) => call<Base>(s, name, '/api/friends/cancel', { targetId }),
  remove: (s: string | undefined, name: string, targetId: string) => call<Base>(s, name, '/api/friends/remove', { targetId }),
  list: (s: string | undefined, name: string) => call<ListResponse>(s, name, '/api/friends/list'),
  block: (s: string | undefined, name: string, targetId: string) => call<Base>(s, name, '/api/friends/block', { targetId }),
  unblock: (s: string | undefined, name: string, targetId: string) => call<Base>(s, name, '/api/friends/unblock', { targetId }),
};

/**
 * 受信待ちの申請の数（バッジ用）。ゲスト登録がない端末では何もしない（バッジのために勝手に登録しない）。
 * 失敗しても例外にせず null を返す（バッジは出さないだけ）。
 */
export async function peekIncomingCount(serverUrl: string | undefined): Promise<number | null> {
  const id = loadIdentity(serverUrl);
  if (!id) return 0;
  try {
    const { json } = await post<ListResponse>(serverUrl, '/api/friends/list', { userId: id.userId, secret: id.secret });
    return json.ok ? (json.incoming ?? []).length : null;
  } catch {
    return null;
  }
}
