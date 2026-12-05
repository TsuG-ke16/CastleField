// クラウドのデッキの通信（Rust サーバーの /api/decks/get・put・import）。
// 本人確認はランクマッチ・お財布と同じゲストの鍵。ここではゲストを作らない（呼ぶ側が loadIdentity で取った鍵を、1回の同期のあいだ渡し続ける）。
// 流れは deckSyncRunner.ts、判断は deckSync.ts。
import { DECK_FETCH_TIMEOUT_MS, DECK_SYNC_MODE } from './deckSync';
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
      // 返事が来ないまま同期が止まり続けないように
      signal: typeof AbortSignal !== 'undefined' && 'timeout' in AbortSignal ? AbortSignal.timeout(DECK_FETCH_TIMEOUT_MS) : undefined,
    });
  } catch (e) {
    const timedOut = e instanceof DOMException && (e.name === 'TimeoutError' || e.name === 'AbortError');
    throw new Error(timedOut ? 'サーバーの返事がありません' : 'サーバーにつながりません');
  }
  let json: unknown;
  try {
    json = await res.json();
  } catch {
    const reason = `サーバーの返事が読めませんでした（HTTP ${res.status}）`;
    // 5xx（途中の中継・サーバーの不具合）：届いたかどうか分からないので、つながらないときと同じに（put なら送った内容を覚えて送り直す）
    if (res.status >= 500) throw new Error(reason);
    // それ以外の JSON でない返事（大きすぎるなど）：断りとして扱う
    json = { ok: false, reason };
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
