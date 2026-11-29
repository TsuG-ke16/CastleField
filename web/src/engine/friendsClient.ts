// フレンド（Rust サーバーの /api/friends/*。docs/v2-redesign/09-friends.md）の通信。
// 本人確認はランクマッチ・お財布と同じゲスト（rankedClient の ensureIdentity）。
// 相手は targetId で指す（userId は本人確認に使うため）。
import { ensureIdentity } from './rankedClient';

export type FriendRequestState = 'none' | 'outgoing' | 'incoming';

export interface FriendSearchResult {
  userId: string;
  name: string;
  avatar?: string | null;
  iconFrame?: string | null;
  isFriend: boolean;
  request: FriendRequestState;
}

export interface FriendEntry {
  userId: string;
  name: string;
  /** プロフィールのアバター（カードの種類）。ランクマッチなどで設定した人だけ */
  avatar?: string | null;
  iconFrame?: string | null;
  addedAt?: number;
  /** フレンドの一覧だけに入る */
  status?: FriendStatus;
  requestedAt?: number;
  blockedAt?: number;
}

export interface FriendSettings {
  /** 申請を受けるか（false なら届く申請を断る） */
  acceptRequests: boolean;
  /** 名前検索に出るか（false でもフレンドコードでは見つかる） */
  searchable: boolean;
  /** 対戦の招待を受けるか */
  acceptInvites: boolean;
  /** フレンドにオンライン状態を見せるか */
  showOnline: boolean;
}

/** フレンドのオンライン状態。hidden は相手が見せない設定 */
export type FriendStatus = 'in_match' | 'online' | 'offline' | 'hidden';

export interface FriendInvite {
  inviteId: string;
  userId: string;
  name: string;
  avatar?: string | null;
  iconFrame?: string | null;
  at: number;
  expiresAt: number;
}

export interface FriendList {
  settings?: FriendSettings;
  friends: FriendEntry[];
  incoming: FriendEntry[];
  outgoing: FriendEntry[];
  blocked: FriendEntry[];
}

type Fail = { ok: false; reason: string };
type Ok<T> = { ok: true } & T;
export type FriendResult<T = Record<string, never>> = Ok<T> | Fail;

function base(serverUrl?: string): string {
  return (serverUrl || '').trim().replace(/\/+$/, '');
}

async function call<T>(serverUrl: string | undefined, name: string, path: string, body: Record<string, unknown> = {}): Promise<FriendResult<T>> {
  try {
    const id = await ensureIdentity(serverUrl, name);
    const res = await fetch(`${base(serverUrl)}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ userId: id.userId, secret: id.secret, ...body }),
    });
    const json = (await res.json()) as FriendResult<T>;
    if (!json || typeof json.ok !== 'boolean') return { ok: false, reason: 'サーバーの返事が読めませんでした' };
    return json;
  } catch (e) {
    const msg = e instanceof Error ? e.message : '';
    return { ok: false, reason: msg && !/fetch|JSON/i.test(msg) ? msg : 'サーバーにつながりません（フレンドはオンラインサーバーが必要です）' };
  }
}

/** フレンドコードの入力を、サーバーの形（大文字・英数字だけ）にそろえる */
export function normalizeFriendCode(input: string): string {
  return input.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/** 10文字のコードを「ABCDE-FGH23」の形で見せる */
export function formatFriendCode(code: string): string {
  return code.length === 10 ? `${code.slice(0, 5)}-${code.slice(5)}` : code;
}

export const friendsApi = {
  code: (s: string | undefined, name: string) => call<{ code: string }>(s, name, '/api/friends/code'),
  list: (s: string | undefined, name: string) => call<FriendList>(s, name, '/api/friends/list'),
  search: (s: string | undefined, name: string, q: string) =>
    call<{ results: FriendSearchResult[] }>(s, name, '/api/friends/search', { q }),
  requestById: (s: string | undefined, name: string, targetId: string) =>
    call<{ state: 'pending' | 'accepted' }>(s, name, '/api/friends/request', { targetId }),
  requestByCode: (s: string | undefined, name: string, code: string) =>
    call<{ state: 'pending' | 'accepted' }>(s, name, '/api/friends/request', { code: normalizeFriendCode(code) }),
  respond: (s: string | undefined, name: string, targetId: string, accept: boolean) =>
    call<{ state: 'accepted' | 'declined' }>(s, name, '/api/friends/respond', { targetId, accept }),
  cancel: (s: string | undefined, name: string, targetId: string) => call(s, name, '/api/friends/cancel', { targetId }),
  remove: (s: string | undefined, name: string, targetId: string) => call(s, name, '/api/friends/remove', { targetId }),
  block: (s: string | undefined, name: string, targetId: string) => call(s, name, '/api/friends/block', { targetId }),
  unblock: (s: string | undefined, name: string, targetId: string) => call(s, name, '/api/friends/unblock', { targetId }),
  /** 招く。返ってきた合言葉で、自分も部屋に入って待つ */
  invite: (s: string | undefined, name: string, targetId: string) =>
    call<{ inviteId: string; passphrase: string; expiresAt: number }>(s, name, '/api/friends/invite', { targetId }),
  /** 自分に届いている招待。呼ぶと自分がオンラインになる */
  invites: (s: string | undefined, name: string) => call<{ invites: FriendInvite[]; incomingRequests?: number }>(s, name, '/api/friends/invites'),
  respondInvite: (s: string | undefined, name: string, inviteId: string, accept: boolean) =>
    call<{ state: 'accepted' | 'declined'; passphrase?: string }>(s, name, '/api/friends/inviteRespond', { inviteId, accept }),
  updateSettings: (s: string | undefined, name: string, settings: Partial<FriendSettings>) =>
    call<{ settings: FriendSettings }>(s, name, '/api/friends/settings', { settings }),
};
