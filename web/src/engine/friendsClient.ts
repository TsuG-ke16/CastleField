// フレンド（Rust サーバーの /api/friends/*。仕様は docs/v2-redesign/09-friends.md）。
// 本人確認は、ランクマッチ・お財布と同じゲスト（userId と secret）。相手を指すのは targetId（検索の結果の userId）か code。
// 断られたときの理由文はサーバーが日本語で返すので、そのまま画面に出す。ネットワークの失敗だけは throw する。
import { inspectIdentity, loadIdentity, replaceIdentity } from './rankedClient';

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

/** 本人確認の問題。画面はこれを見て「ゲストで始め直す」などを出す（勝手に登録し直さない） */
export class FriendsAuthError extends Error {
  kind: 'noIdentity' | 'otherServer' | 'rejected';
  constructor(kind: 'noIdentity' | 'otherServer' | 'rejected', message: string) {
    super(message);
    this.name = 'FriendsAuthError';
    this.kind = kind;
  }
}

export const AUTH_MESSAGES = {
  noIdentity: 'この端末にはまだゲスト登録がありません',
  otherServer: 'この端末の登録は、別のサーバー用のものです',
  rejected: 'この端末の登録は使えません。別の端末へ引き継いだ可能性があります',
} as const;

/**
 * 本人確認つきで呼ぶ。登録がなければ何も送らずに FriendsAuthError。
 * 403（サーバーが本人を知らない）でも、ゲストを作り直さずに FriendsAuthError（作り直しは、画面で押されたときだけ）。
 */
async function call<T extends Base>(serverUrl: string | undefined, path: string, extra: Record<string, unknown> = {}): Promise<T> {
  const state = inspectIdentity(serverUrl);
  const id = state === 'ok' ? loadIdentity(serverUrl) : null;
  if (!id) throw new FriendsAuthError(state === 'otherServer' ? 'otherServer' : 'noIdentity', AUTH_MESSAGES[state === 'otherServer' ? 'otherServer' : 'noIdentity']);
  const r = await post<T>(serverUrl, path, { userId: id.userId, secret: id.secret, ...extra });
  if (r.status === 403) throw new FriendsAuthError('rejected', AUTH_MESSAGES.rejected);
  return r.json;
}

/** 保存してある鍵の状態（なし／このサーバー用／別のサーバー用） */
export function friendIdentityState(serverUrl?: string): 'none' | 'ok' | 'otherServer' {
  return inspectIdentity(serverUrl);
}

/** 「ゲストで始める／始め直す」：新しいゲストを作る（古い鍵は別キーへ退避。同時に呼んでも1回だけ） */
export async function registerGuest(serverUrl: string | undefined, name: string): Promise<void> {
  await replaceIdentity(serverUrl, name);
}

export const friendsApi = {
  code: (s: string | undefined) => call<CodeResult>(s, '/api/friends/code'),
  search: (s: string | undefined, q: string) => call<SearchResponse>(s, '/api/friends/search', { q }),
  /** 検索の結果の userId（targetId）か、フレンドコード（code）で申請する */
  request: (s: string | undefined, to: { targetId: string } | { code: string }) =>
    call<RequestResponse>(s, '/api/friends/request', to),
  respond: (s: string | undefined, targetId: string, accept: boolean) =>
    call<RespondResponse>(s, '/api/friends/respond', { targetId, accept }),
  cancel: (s: string | undefined, targetId: string) => call<Base>(s, '/api/friends/cancel', { targetId }),
  remove: (s: string | undefined, targetId: string) => call<Base>(s, '/api/friends/remove', { targetId }),
  list: (s: string | undefined) => call<ListResponse>(s, '/api/friends/list'),
  block: (s: string | undefined, targetId: string) => call<Base>(s, '/api/friends/block', { targetId }),
  unblock: (s: string | undefined, targetId: string) => call<Base>(s, '/api/friends/unblock', { targetId }),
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
