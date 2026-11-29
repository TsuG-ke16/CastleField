// ランクマッチ（v2 Phase 8）の通信。点数はサーバーが決める。ここは頼んで結果を受け取るだけ。
// 本人確認は、サーバーが発行するゲストの userId と secret（この端末の localStorage に保存）。
import type { GameState } from './types';

export interface RankedIdentity {
  userId: string;
  secret: string;
  /** どのサーバーで発行したか（別のサーバーでは使えない） */
  server: string;
}

export interface DisplayRank {
  tierId: string;
  name: string;
  division: number | null;
  divisionLabel: string;
  rp: number;
  rpIntoDivision: number | null;
  rpForNext: number | null;
  color: string;
  tierIndex: number;
  position: number | null;
}

/** ほかの人に見せるプロフィール（サーバーが決める。フレームはサーバーの所持品にあるものだけ） */
export interface PublicProfile {
  name: string;
  avatar: string | null;
  iconFrame: string | null;
  rank: DisplayRank | null;
}

export interface RankedChange {
  matchId: string;
  result: 'win' | 'loss';
  placement: boolean;
  placementLeft: number;
  placedNow: boolean;
  rpDelta: number | null;
  rpAfter: number;
  rankBefore: DisplayRank | null;
  rankAfter: DisplayRank | null;
  promoted: boolean;
  demoted: boolean;
  scaled: boolean;
  /** ランクマッチの報酬のコイン（サーバーが渡した量） */
  coins?: number;
}

export interface RankedSummary {
  ok: boolean;
  reason?: string;
  name?: string;
  season: number;
  seasonEndsAt?: number;
  placed: boolean;
  placementLeft: number;
  placementTotal: number;
  matches: number;
  wins: number;
  rank: DisplayRank | null;
  peak: DisplayRank | null;
  position: number | null;
  lastChange: RankedChange | null;
}

export type RankedStatus =
  | { ok: boolean; reason?: string; state: 'idle' }
  | { ok: boolean; reason?: string; state: 'timeout' }
  | { ok: boolean; reason?: string; state: 'queued'; waitedMs: number; range: number; timeoutMs: number; queued: number }
  | {
      ok: boolean;
      reason?: string;
      state: 'matched';
      token: string;
      playerId: 'p1' | 'p2';
      opponentName: string;
      opponent: PublicProfile | null;
      finished: boolean;
      gameState: GameState;
    };

export interface SeasonReward {
  season: number;
  eligible: boolean;
  claimed: boolean;
  peak: DisplayRank | null;
  items: string[];
  matches: number;
  minMatches: number;
}

export interface LeaderboardEntry {
  position: number;
  name: string;
  avatar?: string | null;
  iconFrame?: string | null;
  rp: number;
  matches: number;
  wins: number;
  rank: DisplayRank;
}

const ID_KEY = 'castlefield_v2_ranked_identity';

function base(serverUrl?: string): string {
  return (serverUrl || '').trim().replace(/\/+$/, '');
}

function serverKey(serverUrl?: string): string {
  return base(serverUrl) || (typeof window !== 'undefined' ? window.location.origin : '');
}

export function loadIdentity(serverUrl?: string): RankedIdentity | null {
  try {
    const raw = localStorage.getItem(ID_KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as RankedIdentity;
    if (!v?.userId || !v?.secret || v.server !== serverKey(serverUrl)) return null;
    return v;
  } catch {
    return null;
  }
}

function saveIdentity(id: RankedIdentity | null): void {
  try {
    if (id) localStorage.setItem(ID_KEY, JSON.stringify(id));
    else localStorage.removeItem(ID_KEY);
  } catch {
    // 保存できない（プライベートモードなど）ときは、その場かぎりのゲストになる
  }
}

const BACKUP_KEY = 'castlefield_v2_ranked_identity_backup';
/** 退避した鍵の履歴（新しいものが後ろ。上限 BACKUP_MAX 件、古いものから捨てる） */
const BACKUP_HISTORY_KEY = 'castlefield_v2_ranked_identity_backups';
const BACKUP_MAX = 5;

function pushBackup(raw: string): void {
  let list: string[] = [];
  try {
    const cur = JSON.parse(localStorage.getItem(BACKUP_HISTORY_KEY) || '[]');
    if (Array.isArray(cur)) list = cur.filter((x): x is string => typeof x === 'string');
  } catch {
    list = [];
  }
  // 前の版が BACKUP_KEY にだけ残した鍵も、履歴に引き継ぐ
  try {
    const old = localStorage.getItem(BACKUP_KEY);
    if (old && !list.includes(old)) list.push(old);
  } catch {
    // 読めなければ履歴だけで続ける
  }
  if (!list.includes(raw)) list.push(raw);
  try {
    localStorage.setItem(BACKUP_HISTORY_KEY, JSON.stringify(list.slice(-BACKUP_MAX)));
    localStorage.setItem(BACKUP_KEY, raw);
  } catch {
    // 退避できなくても作り直しは続ける
  }
}

/** 保存してある鍵の状態：なし／このサーバー用／別のサーバー用（読めない記録はなし扱い） */
export function inspectIdentity(serverUrl?: string): 'none' | 'ok' | 'otherServer' {
  try {
    const raw = localStorage.getItem(ID_KEY);
    if (!raw) return 'none';
    const v = JSON.parse(raw) as RankedIdentity;
    if (!v?.userId || !v?.secret) return 'none';
    return v.server === serverKey(serverUrl) ? 'ok' : 'otherServer';
  } catch {
    return 'none';
  }
}

// ゲストの発行は同時に1回だけ（読み込みが並んでも、ゲストを2人作らない）
let creating: Promise<RankedIdentity> | null = null;

async function createGuest(serverUrl: string | undefined, name: string): Promise<RankedIdentity> {
  const { json } = await postJson<{ ok: boolean; userId?: string; secret?: string; reason?: string }>(
    serverUrl,
    '/api/account/guest',
    { name }
  );
  if (!json.ok || !json.userId || !json.secret) throw new Error(json.reason || 'ゲスト登録に失敗しました');
  const id = { userId: json.userId, secret: json.secret, server: serverKey(serverUrl) };
  saveIdentity(id);
  return id;
}

function createOnce(serverUrl: string | undefined, name: string): Promise<RankedIdentity> {
  if (!creating) {
    creating = createGuest(serverUrl, name).finally(() => {
      creating = null;
    });
  }
  return creating;
}

/**
 * 新しいゲストを作って保存し直す（押した人の意思があるときだけ使う）。
 * 今の鍵は消さず、別のキーへ写してから作る（作れなかったら今の鍵のまま）。同時に呼ばれても1回だけ作る。
 */
export function replaceIdentity(serverUrl: string | undefined, name: string): Promise<RankedIdentity> {
  try {
    const raw = localStorage.getItem(ID_KEY);
    if (raw && !creating) pushBackup(raw);
  } catch {
    // 退避できなくても作り直しは続ける
  }
  return createOnce(serverUrl, name);
}

async function postJson<T>(serverUrl: string | undefined, path: string, body: unknown): Promise<{ status: number; json: T }> {
  const res = await fetch(`${base(serverUrl)}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  let json: T;
  try {
    json = (await res.json()) as T;
  } catch {
    throw new Error('サーバーにつながりません（ランクマッチはオンラインサーバーが必要です）');
  }
  return { status: res.status, json };
}

/**
 * 保存済みのゲストを返す。まったくなければ（初回）サーバーに発行してもらう。
 * 別のサーバー用の鍵があるときは、上書きせず RankedAuthError（作り直しは画面で押されたときだけ）
 */
export async function ensureIdentity(serverUrl: string | undefined, name: string): Promise<RankedIdentity> {
  const state = inspectIdentity(serverUrl);
  if (state === 'otherServer') throw new RankedAuthError('otherServer');
  const saved = loadIdentity(serverUrl);
  if (saved) return saved;
  return createOnce(serverUrl, name);
}

/** 本人確認の問題。画面は理由と「ゲストで始め直す」を出す。勝手にゲストを作り直さない */
export const RANKED_AUTH_MESSAGES = {
  rejected: 'この端末の登録は使えません。別の端末へ引き継いだか、サーバーのデータが消えた可能性があります',
  otherServer: 'この端末の登録は、別のサーバー用のものです',
} as const;

export class RankedAuthError extends Error {
  kind: 'rejected' | 'otherServer';
  constructor(kind: 'rejected' | 'otherServer' = 'rejected') {
    super(RANKED_AUTH_MESSAGES[kind]);
    this.name = 'RankedAuthError';
    this.kind = kind;
  }
}

/**
 * 本人確認つきで呼ぶ。登録がまったくなければ最初の1回だけ発行してもらう。
 * 403（サーバーが本人を知らない）・別サーバー用の鍵では、ゲストを作り直さずに RankedAuthError を投げる
 * （鍵はランクマッチ・お財布・フレンドで共通。作り直すと記録が戻らなくなるため、作り直しは画面で押されたときだけ）
 */
async function authed<T extends { ok: boolean; reason?: string }>(
  serverUrl: string | undefined,
  name: string,
  path: string,
  extra: Record<string, unknown> = {}
): Promise<T> {
  const id = await ensureIdentity(serverUrl, name);
  const r = await postJson<T>(serverUrl, path, { userId: id.userId, secret: id.secret, name, ...extra });
  if (r.status === 403) throw new RankedAuthError('rejected');
  return r.json;
}

export const rankedApi = {
  summary: (serverUrl: string | undefined, name: string) => authed<RankedSummary>(serverUrl, name, '/api/ranked/summary'),
  queue: (serverUrl: string | undefined, name: string) => authed<RankedStatus>(serverUrl, name, '/api/ranked/queue'),
  status: (serverUrl: string | undefined, name: string) => authed<RankedStatus>(serverUrl, name, '/api/ranked/status'),
  leave: (serverUrl: string | undefined, name: string) => authed<{ ok: boolean; reason?: string }>(serverUrl, name, '/api/ranked/leave'),
  seasonRewards: (serverUrl: string | undefined, name: string) =>
    authed<{ ok: boolean; reason?: string; season: number; rewards: SeasonReward[] }>(serverUrl, name, '/api/ranked/seasonRewards'),
  claimSeason: (serverUrl: string | undefined, name: string, season: number) =>
    authed<{ ok: boolean; reason?: string; items?: string[] }>(serverUrl, name, '/api/ranked/claimSeason', { season }),
  /** 名前・アバター・アイコンフレームをサーバーに伝える（ほかの人に見せる）。iconFrame は null で外す、省略で変えない */
  async updateProfile(
    serverUrl: string | undefined,
    name: string,
    patch: { avatar?: string; iconFrame?: string | null }
  ): Promise<(PublicProfile & { ok: boolean; reason?: string }) | null> {
    if (!loadIdentity(serverUrl)) return null; // まだランクマッチを遊んでいない端末は送らない（別サーバー用の鍵も触らない）
    return authed<PublicProfile & { ok: boolean; reason?: string }>(serverUrl, name, '/api/account/profile', patch);
  },
  async leaderboard(serverUrl?: string, limit = 20): Promise<{ ok: boolean; season: number; entries: LeaderboardEntry[] }> {
    const res = await fetch(`${base(serverUrl)}/api/ranked/leaderboard?limit=${limit}`);
    return (await res.json()) as { ok: boolean; season: number; entries: LeaderboardEntry[] };
  },
  async claimIdle(serverUrl: string | undefined, token: string): Promise<{ ok: boolean; reason?: string; state?: GameState }> {
    const { json } = await postJson<{ ok: boolean; reason?: string; state?: GameState }>(serverUrl, '/api/ranked/claimIdle', { token });
    return json;
  },
};

/** ホームなどに出す短い文：「Gold II・512RP」「認定戦 2/5」 */
export function rankLabel(s: RankedSummary | null): string {
  if (!s) return 'ランク未参加';
  if (!s.placed) {
    const done = s.placementTotal - s.placementLeft;
    return done === 0 ? 'ランク未参加' : `認定戦 ${done}/${s.placementTotal}`;
  }
  return s.rank ? `${s.rank.divisionLabel}・${s.rank.rp}RP` : 'ランク未参加';
}

/** 別の端末への引き継ぎ（引き継ぎコード。24時間・1回だけ。使うと元の端末の鍵は使えなくなる） */
export const transferApi = {
  async issue(serverUrl: string | undefined): Promise<{ ok: boolean; reason?: string; code?: string; expiresAt?: number }> {
    // 黙ってゲストを作り直さない（空のゲストのコードを出してしまうため）
    const id = loadIdentity(serverUrl);
    if (!id) return { ok: false, reason: 'まだサーバーに記録がありません（お財布をサーバーに保存するか、ランクマッチを遊んでください）' };
    const { json } = await postJson<{ ok: boolean; reason?: string; code?: string; expiresAt?: number }>(
      serverUrl,
      '/api/account/transferCode',
      { userId: id.userId, secret: id.secret }
    );
    return json;
  },
  /** コードを使って、この端末を引き継いだゲストにする（この端末の今のゲストの鍵は捨てる） */
  async redeem(serverUrl: string | undefined, code: string): Promise<{ ok: boolean; reason?: string; name?: string }> {
    const { json } = await postJson<{ ok: boolean; reason?: string; userId?: string; secret?: string; name?: string }>(
      serverUrl,
      '/api/account/redeem',
      { code }
    );
    if (json.ok && json.userId && json.secret) {
      saveIdentity({ userId: json.userId, secret: json.secret, server: serverKey(serverUrl) });
    }
    return { ok: json.ok, reason: json.reason, name: json.name };
  },
};
