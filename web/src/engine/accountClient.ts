// アカウントまわりの通信（Rust サーバーの /api/profile/*・/api/account/*。docs/v2-redesign/08・09）。
// 本人確認はランクマッチと同じゲスト（rankedClient の ensureIdentity）。
import { ensureIdentity, type DisplayRank } from './rankedClient';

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

async function call<T>(serverUrl: string | undefined, name: string, path: string, body: Record<string, unknown> = {}): Promise<T> {
  const id = await ensureIdentity(serverUrl, name);
  return post<T>(serverUrl, path, { userId: id.userId, secret: id.secret, ...body });
}

async function post<T>(serverUrl: string | undefined, path: string, body: Record<string, unknown>): Promise<T> {
  const res = await fetch(`${base(serverUrl)}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  try {
    return (await res.json()) as T;
  } catch {
    throw new Error('サーバーにつながりません');
  }
}

/** 公開設定の項目と値（data/profile.json） */
export async function loadProfileConfig(): Promise<ProfileConfig> {
  const res = await fetch('/data/profile.json');
  if (!res.ok) throw new Error('公開設定の項目が読めません');
  const j = (await res.json()) as Partial<ProfileConfig>;
  return { defaultPrivacy: j.defaultPrivacy ?? {}, privacyLevels: j.privacyLevels ?? [] };
}

export const accountApi = {
  /** targetId を省くと自分。ゲスト登録がなければ作る（呼ぶ前に loadIdentity で確かめる） */
  view: (serverUrl: string | undefined, name: string, targetId?: string) =>
    call<ProfileResult>(serverUrl, name, '/api/profile/view', targetId ? { targetId } : {}),
  setPrivacy: (serverUrl: string | undefined, name: string, privacy: Privacy) =>
    call<{ ok: true; privacy: Privacy } | { ok: false; reason: string }>(serverUrl, name, '/api/profile/settings', { privacy }),
  export: (serverUrl: string | undefined, name: string) =>
    call<({ ok: true } & Record<string, unknown>) | { ok: false; reason: string }>(serverUrl, name, '/api/account/export'),
  delete: (serverUrl: string | undefined, name: string) =>
    call<{ ok: true } | { ok: false; reason: string }>(serverUrl, name, '/api/account/delete', { confirm: 'delete' }),
};

/** 書き出しのファイル名 castlefield-account-YYYYMMDD.json */
export function exportFileName(d: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `castlefield-account-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}.json`;
}
