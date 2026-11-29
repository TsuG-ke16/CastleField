import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(WEB_DIR, rel), 'utf8');

async function loadRanked() {
  const ts = require(path.join(WEB_DIR, 'node_modules/typescript/lib/typescript.js'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-ranked-'));
  const { outputText } = ts.transpileModule(read('src/engine/rankedClient.ts'), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2020 },
  });
  fs.writeFileSync(path.join(dir, 'rankedClient.mjs'), outputText);
  return import(pathToFileURL(path.join(dir, 'rankedClient.mjs')).href);
}

const ID_KEY = 'castlefield_v2_ranked_identity';
function fakeBrowser() {
  const store = new Map();
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => void store.set(k, String(v)),
    removeItem: (k) => void store.delete(k),
  };
  globalThis.window = { location: { origin: 'http://test.local' } };
  return store;
}
function mockFetch(handler) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : null;
    calls.push({ url: String(url), body });
    const r = handler(String(url), body);
    return { status: r.status ?? 200, json: async () => r.json };
  };
  return calls;
}
const seed = (store) => store.set(ID_KEY, JSON.stringify({ userId: 'u_me', secret: 's_me', server: 'http://srv' }));

test('ランクマッチ: 403 は RankedAuthError。ゲストを作らず、鍵も消さない（summary/queue/status/leave/seasonRewards すべて）', async () => {
  const store = fakeBrowser();
  seed(store);
  const { rankedApi, RankedAuthError } = await loadRanked();
  const calls = mockFetch(() => ({ status: 403, json: { ok: false } }));
  for (const name of ['summary', 'queue', 'status', 'leave', 'seasonRewards']) {
    await assert.rejects(() => rankedApi[name]('http://srv', 'me'), (e) => e instanceof RankedAuthError && /別の端末|サーバー/.test(e.message), name);
  }
  assert.equal(calls.filter((c) => c.url.includes('/api/account/guest')).length, 0);
  assert.equal(calls.length, 5, '再試行しない');
  assert.equal(JSON.parse(store.get(ID_KEY)).userId, 'u_me', '鍵は残る');
});

test('ランクマッチ: 同時に403でもゲストは増えない', async () => {
  const store = fakeBrowser();
  seed(store);
  const { rankedApi } = await loadRanked();
  const calls = mockFetch(() => ({ status: 403, json: { ok: false } }));
  const r = await Promise.allSettled([rankedApi.summary('http://srv', 'me'), rankedApi.status('http://srv', 'me'), rankedApi.summary('http://srv', 'me')]);
  assert.deepEqual(r.map((x) => x.status), ['rejected', 'rejected', 'rejected']);
  assert.equal(calls.filter((c) => c.url.includes('/guest')).length, 0);
  assert.equal(JSON.parse(store.get(ID_KEY)).userId, 'u_me');
});

test('ランクマッチ: 登録がないときは最初の1回だけゲストを作り（同時でも1人）、正常時は今までどおり', async () => {
  const store = fakeBrowser();
  const { rankedApi } = await loadRanked();
  let n = 0;
  const calls = mockFetch((url) =>
    url.endsWith('/api/account/guest')
      ? { json: { ok: true, userId: `u${++n}`, secret: `s${n}` } }
      : { json: { ok: true, season: 1, placed: false } }
  );
  const [a, b] = await Promise.all([rankedApi.summary('http://srv', 'me'), rankedApi.summary('http://srv', 'me')]);
  assert.ok(a.ok && b.ok);
  assert.equal(calls.filter((c) => c.url.endsWith('/guest')).length, 1);
  assert.equal(JSON.parse(store.get(ID_KEY)).userId, 'u1');
  const sums = calls.filter((c) => c.url.endsWith('/summary'));
  assert.ok(sums.every((c) => c.body.userId === 'u1' && c.body.secret === 's1'));
});

test('ゲストで始め直す（replaceIdentity）: 押したときだけ作り、古い鍵は退避する', async () => {
  const store = fakeBrowser();
  seed(store);
  const { replaceIdentity } = await loadRanked();
  mockFetch(() => ({ json: { ok: true, userId: 'u_new', secret: 's_new' } }));
  await replaceIdentity('http://srv', 'me');
  assert.equal(JSON.parse(store.get(ID_KEY)).userId, 'u_new');
  assert.equal(JSON.parse(store.get('castlefield_v2_ranked_identity_backup')).userId, 'u_me');
});

test('ランクマッチ画面: 403 の理由と「ゲストで始め直す」（確認のあとだけ replaceIdentity）がある', () => {
  const lobby = read('src/screens/RankedLobby.tsx');
  assert.match(lobby, /RankedAuthError/);
  assert.match(lobby, /ゲストで始め直す/);
  assert.match(lobby, /restartArmed/);
  assert.equal((lobby.match(/replaceIdentity\(/g) || []).length, 1, 'replaceIdentity は始め直す処理の1か所だけ');
});
