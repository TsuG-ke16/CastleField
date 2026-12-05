// v2 のお財布をサーバーで持つときの通信（Rust サーバーの /api/economy/*）。
// 本人確認はランクマッチと同じゲスト（rankedClient の ensureIdentity）。コインの増減はすべてサーバーが決める。
import { ensureIdentity, loadIdentity } from './rankedClient';
import type { GachaHistoryEntry, LedgerEntry } from './walletView';

export interface ServerWallet {
  coins: number;
  points: number;
  pityCount: number;
  ownedSkins: string[];
  matches: number;
  wins: number;
  gachaRolls: number;
  claimedMissions: string[];
  migrated: boolean;
  matchRewardsLeft: number;
  /** 出入りの記録（新しい順・30件。サーバーが返したときだけ） */
  ledger?: LedgerEntry[];
}

export interface PeriodMission {
  id: string;
  name: string;
  metric: string;
  target: number;
  coins: number;
  progress: number;
  completed: boolean;
  claimed: boolean;
}

export interface MissionPeriod {
  key: string;
  resetsAt: number;
  missions: PeriodMission[];
}

export interface PeriodMissionsView {
  daily: MissionPeriod;
  weekly: MissionPeriod;
  season: MissionPeriod;
}

export type PeriodMissionsResult = { ok: true; daily: MissionPeriod; weekly: MissionPeriod; season: MissionPeriod } | { ok: false; reason: string };


export type WalletResult = ({ ok: true } & ServerWallet & { granted?: number; added?: string[] }) | { ok: false; reason: string };

function base(serverUrl?: string): string {
  return (serverUrl || '').trim().replace(/\/+$/, '');
}

async function call<T>(serverUrl: string | undefined, name: string, path: string, body: Record<string, unknown> = {}): Promise<T> {
  const id = await ensureIdentity(serverUrl, name);
  let res: Response;
  try {
    res = await fetch(`${base(serverUrl)}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ userId: id.userId, secret: id.secret, ...body }),
    });
  } catch {
    throw new Error('サーバーにつながりません');
  }
  try {
    return (await res.json()) as T;
  } catch {
    throw new Error('サーバーにつながりません');
  }
}

export const economyApi = {
  wallet: (serverUrl: string | undefined, name: string) => call<WalletResult>(serverUrl, name, '/api/economy/wallet'),
  /** 端末の所持品をサーバーに移す（1回だけ。コインは移らない） */
  migrate: (serverUrl: string | undefined, name: string, ownedSkins: string[]) =>
    call<WalletResult>(serverUrl, name, '/api/economy/migrate', { ownedSkins }),
  matchReward: (serverUrl: string | undefined, name: string, won: boolean) =>
    call<WalletResult>(serverUrl, name, '/api/economy/matchReward', { won }),
  mission: (serverUrl: string | undefined, name: string, missionId: string) =>
    call<WalletResult>(serverUrl, name, '/api/economy/mission', { missionId }),
  async gacha(
    serverUrl: string | undefined,
    name: string,
    count: 1 | 10
  ): Promise<{ ok: true; results: Array<{ id: string; name: string; rarity: string; isNew: boolean }>; wallet: ServerWallet } | { ok: false; reason: string }> {
    return call(serverUrl, name, '/api/economy/gacha', { count });
  },
  async buy(
    serverUrl: string | undefined,
    name: string,
    itemId: string,
    usePoints: boolean
  ): Promise<{ ok: true; wallet: ServerWallet } | { ok: false; reason: string }> {
    return call(serverUrl, name, '/api/economy/buy', { itemId, usePoints });
  },
  /** 期間つきのミッション（今日・今週・シーズン。進み具合はサーバーが数える） */
  missions: (serverUrl: string | undefined, name: string) => call<PeriodMissionsResult>(serverUrl, name, '/api/missions'),
  claimMission: (serverUrl: string | undefined, name: string, missionId: string) =>
    call<({ ok: true; missionId: string; granted: number; coins: number } & PeriodMissionsView) | { ok: false; reason: string }>(serverUrl, name, '/api/missions/claim', { missionId }),
  gachaHistory: (serverUrl: string | undefined, name: string, limit = 30) =>
    call<{ ok: true; history: GachaHistoryEntry[] } | { ok: false; reason: string }>(serverUrl, name, '/api/economy/gachaHistory', { limit }),
  /** 装備をサーバーにも伝える（持っていない品などは断られる。呼ぶ側は黙って無視してよい）。ゲストの記録が無ければ送らない */
  equip: async (serverUrl: string | undefined, name: string, slot: string, itemId: string | null) =>
    loadIdentity(serverUrl)
      ? call<{ ok: true; equipped: Record<string, string> } | { ok: false; reason: string }>(serverUrl, name, '/api/collection/equip', { slot, itemId })
      : ({ ok: false, reason: 'ゲストの記録がありません' } as const),
  /** サーバーの所持品と装備（枠 → 品） */
  collection: async (serverUrl: string | undefined, name: string) =>
    loadIdentity(serverUrl)
      ? call<{ ok: true; owned: string[]; equipped: Record<string, string> } | { ok: false; reason: string }>(serverUrl, name, '/api/collection')
      : ({ ok: false, reason: 'ゲストの記録がありません' } as const),
};

/** サーバーのプレイヤーレベル（/api/progress。式はサーバーが持つ） */
export interface ServerProgress {
  xp: number;
  level: number;
  xpIntoLevel: number;
  xpForNext: number;
  maxed: boolean;
  title: string;
  /** 受け取れるレベル報酬 */
  rewards: Array<{ level: number; coins: number }>;
  coins: number;
}

export type ProgressResult = ({ ok: true } & ServerProgress & { claimed?: number[]; coinsGained?: number }) | { ok: false; reason: string };

const NO_IDENTITY: ProgressResult = { ok: false, reason: 'ゲストの記録がありません' };

export const progressApi = {
  /** ゲストの記録が無ければ送らない（equip・collection と同じ） */
  get: async (serverUrl: string | undefined, name: string): Promise<ProgressResult> =>
    loadIdentity(serverUrl) ? call<ProgressResult>(serverUrl, name, '/api/progress') : NO_IDENTITY,
  /** レベル報酬を受け取る（level を省略すると受け取れるものを全部） */
  claim: async (serverUrl: string | undefined, name: string, level?: number): Promise<ProgressResult> =>
    loadIdentity(serverUrl) ? call<ProgressResult>(serverUrl, name, '/api/progress/claim', level === undefined ? {} : { level }) : NO_IDENTITY,
};
