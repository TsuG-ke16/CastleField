// アカウントまわりの通信（Rust サーバーの /api/profile/*・/api/account/*。docs/v2-redesign/08・09）。
// 本人確認はランクマッチと同じゲスト（rankedClient の ensureIdentity）。
import { ensureIdentity, loadIdentity, type DisplayRank } from './rankedClient';

export type PrivacyKey = string;
export type PrivacyLevel = string;
export type Privacy = Record<PrivacyKey, PrivacyLevel>;

export interface ProfileView {
  userId: string;
  name: string;
  avatar: string | null;
  iconFrame: string | null;
  rank: DisplayRank | null;
  self: boolean;
  isFriend: boolean;
  /** 戦績。見せない設定の相手は null */
  stats: { matches: number; wins: number } | null;
  /** 自分のプロフィールのときだけ入る */
  privacy?: Privacy;
}

export type ProfileResult = { ok: true; profile: ProfileView } | { ok: false; reason: string };

/** data/profile.json の公開設定の部分 */
export interface ProfileConfig {
  defaultPrivacy: Privacy;
  privacyLevels: PrivacyLevel[];
}

function base(serverUrl?: string): string {
  return (serverUrl || '').trim().replace(/\/+$/, '');
}

export const NO_ACCOUNT_REASON = 'まだサーバーに記録がありません';
/** 本人確認が通らなかった（引き継ぎで別の端末に移した・サーバーの記録が消えた） */
export const STALE_STATUS = 403;

type Failure = { ok: false; reason: string; status?: number };

/** 自分として呼ぶ。ゲスト登録がなければ作らずに断る（登録はランクマッチ・フレンドなどで作られる） */
async function call<T>(serverUrl: string | undefined, path: string, body: Record<string, unknown> = {}): Promise<T | Failure> {
  const id = loadIdentity(serverUrl);
  if (!id) return { ok: false, reason: NO_ACCOUNT_REASON };
  return post<T>(serverUrl, path, { userId: id.userId, secret: id.secret, ...body });
}

async function post<T>(serverUrl: string | undefined, path: string, body: Record<string, unknown>): Promise<T | Failure> {
  const res = await fetch(`${base(serverUrl)}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  let json: unknown;
  try {
    json = await res.json();
  } catch {
    throw new Error('サーバーにつながりません');
  }
  if (!json || typeof (json as { ok?: unknown }).ok !== 'boolean') throw new Error('サーバーの返事が読めません');
  const j = json as { ok: boolean; reason?: string };
  if (!j.ok) return { ok: false, reason: j.reason || 'うまくいきませんでした', status: res.status };
  return json as T;
}

/** 公開設定の項目と値（data/profile.json） */
export async function loadProfileConfig(): Promise<ProfileConfig> {
  const res = await fetch('/data/profile.json');
  if (!res.ok) throw new Error('公開設定の項目が読めません');
  const j = (await res.json()) as Partial<ProfileConfig>;
  return { defaultPrivacy: j.defaultPrivacy ?? {}, privacyLevels: j.privacyLevels ?? [] };
}

export const accountApi = {
  /** 自分のプロフィール（ゲスト登録がなければ作らずに断る） */
  async view(serverUrl: string | undefined): Promise<ProfileResult | Failure> {
    const r = await call<ProfileResult>(serverUrl, '/api/profile/view');
    if (r.ok && !(r as { profile?: unknown }).profile) throw new Error('サーバーの返事が読めません');
    return r;
  },
  /** 他人（フレンド）のプロフィール。フレンド画面から開くので、ゲスト登録はすでにある */
  async viewOther(serverUrl: string | undefined, name: string, targetId: string): Promise<ProfileResult | Failure> {
    const id = await ensureIdentity(serverUrl, name);
    const r = await post<ProfileResult>(serverUrl, '/api/profile/view', { userId: id.userId, secret: id.secret, targetId });
    if (r.ok && !(r as { profile?: unknown }).profile) throw new Error('サーバーの返事が読めません');
    return r;
  },
  async setPrivacy(serverUrl: string | undefined, privacy: Privacy): Promise<{ ok: true; privacy: Privacy } | Failure> {
    const r = await call<{ ok: true; privacy: Privacy }>(serverUrl, '/api/profile/settings', { privacy });
    if (r.ok && !(r as { privacy?: unknown }).privacy) throw new Error('サーバーの返事が読めません');
    return r;
  },
  export: (serverUrl: string | undefined) => call<{ ok: true } & Record<string, unknown>>(serverUrl, '/api/account/export'),
  delete: (serverUrl: string | undefined) => call<{ ok: true }>(serverUrl, '/api/account/delete', { confirm: 'delete' }),
};

/** 書き出しのファイル名 castlefield-account-YYYYMMDD.json */
export function exportFileName(d: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `castlefield-account-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}.json`;
}
