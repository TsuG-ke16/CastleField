// クラウドのデッキの通信（Rust サーバーの /api/decks/get・put・import）。
// 本人確認はランクマッチ・お財布と同じゲストの鍵。ここではゲストを作らない（呼ぶ側が loadIdentity で取った鍵を、1回の同期のあいだ渡し続ける）。
// 流れは deckSyncRunner.ts、判断は deckSync.ts。
import { DECK_SYNC_MODE } from './deckSync';
import type { DeckApiResult, DeckSyncApi, DeckSyncIdentity } from './deckSyncRunner';

function base(serverUrl?: string): string {
  return (serverUrl || '').trim().replace(/\/+$/, '');
}

async function call(
  serverUrl: string | undefined,
  id: DeckSyncIdentity,
  path: string,
  body: Record<string, unknown> = {},
  keepalive = false
): Promise<DeckApiResult> {
  let res: Response;
  try {
    res = await fetch(`${base(serverUrl)}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ userId: id.userId, secret: id.secret, mode: DECK_SYNC_MODE, ...body }),
      keepalive,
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
  return { status: res.status, json };
}

/** サーバーURL（空なら同じオリジン）ごとの通信 */
export function deckApiFor(serverUrl: () => string | undefined): DeckSyncApi {
  return {
    get: (id) => call(serverUrl(), id, '/api/decks/get'),
    put: (id, body, keepalive) => call(serverUrl(), id, '/api/decks/put', body, keepalive === true),
    import: (id, body) => call(serverUrl(), id, '/api/decks/import', body),
  };
}
