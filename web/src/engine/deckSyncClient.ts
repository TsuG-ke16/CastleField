// クラウドのデッキの通信（Rust サーバーの /api/decks/get・put・import）と、端末に残す同期の記録・控え。
// 本人確認はランクマッチ・お財布と同じゲスト（rankedClient の ensureIdentity）。判断は deckSync.ts（純粋な関数）。
import { ensureIdentity } from './rankedClient';
import {
  DECK_BACKUP_PREFIX,
  DECK_SYNC_KEY,
  DECK_SYNC_MODE,
  hasAnyCards,
  parseSyncMeta,
  planDeckBackup,
  type CloudDeck,
  type DeckSyncMeta,
  type LocalDeckSlot,
} from './deckSync';

function base(serverUrl?: string): string {
  return (serverUrl || '').trim().replace(/\/+$/, '');
}

export interface DeckCallResult {
  status: number;
  json: unknown;
  userId: string;
}

async function call(
  serverUrl: string | undefined,
  name: string,
  path: string,
  body: Record<string, unknown> = {}
): Promise<DeckCallResult> {
  const id = await ensureIdentity(serverUrl, name);
  let res: Response;
  try {
    res = await fetch(`${base(serverUrl)}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ userId: id.userId, secret: id.secret, mode: DECK_SYNC_MODE, ...body }),
    });
  } catch {
    throw new Error('サーバーにつながりません');
  }
  let json: unknown;
  try {
    json = await res.json();
  } catch {
    throw new Error('サーバーにつながりません');
  }
  return { status: res.status, json, userId: id.userId };
}

export const deckApi = {
  /** 本人確認だけして userId を返す（どのアカウントと合わせるか決めるため） */
  async whoami(serverUrl: string | undefined, name: string): Promise<string> {
    return (await ensureIdentity(serverUrl, name)).userId;
  },
  get: (serverUrl: string | undefined, name: string) => call(serverUrl, name, '/api/decks/get'),
  put: (serverUrl: string | undefined, name: string, active: number, slots: Array<CloudDeck | null>, baseRevision: number) =>
    call(serverUrl, name, '/api/decks/put', { active, slots, baseRevision }),
  import: (serverUrl: string | undefined, name: string, active: number, slots: Array<CloudDeck | null>) =>
    call(serverUrl, name, '/api/decks/import', { active, slots }),
};

export function readDeckSyncMeta(): DeckSyncMeta | null {
  try {
    return parseSyncMeta(localStorage.getItem(DECK_SYNC_KEY));
  } catch {
    return null;
  }
}

export function writeDeckSyncMeta(meta: DeckSyncMeta): void {
  try {
    localStorage.setItem(DECK_SYNC_KEY, JSON.stringify(meta));
  } catch {
    // 保存できなくても動く（次の起動で取り込みからやり直す。取り込みは何度送っても同じ）
  }
}

/** 端末でデッキを変えた（送っていない変更がある）しるし */
export function markDeckSyncDirty(): void {
  const meta = readDeckSyncMeta() ?? { userId: '', revision: 0, dirty: false };
  if (!meta.dirty) writeDeckSyncMeta({ ...meta, dirty: true });
}

/** 上書きする前の端末のデッキを控えにとる（最新3つまで）。カードが1枚もなければとらない */
export function backupLocalDecks(slots: LocalDeckSlot[], active: number, userId: string): void {
  if (!hasAnyCards(slots)) return;
  try {
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i);
      if (k && k.startsWith(DECK_BACKUP_PREFIX)) keys.push(k);
    }
    const now = Date.now();
    const plan = planDeckBackup(keys, now);
    localStorage.setItem(plan.key, JSON.stringify({ at: now, userId, active, slots }));
    for (const k of plan.remove) localStorage.removeItem(k);
  } catch {
    // 容量がなければあきらめる
  }
}
