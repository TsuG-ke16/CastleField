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

// friendsClient.ts（と rankedClient.ts）を esbuild で 1 ファイルにまとめて読み込む
async function loadClient() {
  const esbuild = require(path.join(WEB_DIR, 'node_modules/esbuild'));
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cf-friends-')), 'client.mjs');
  await esbuild.build({
    entryPoints: [path.join(WEB_DIR, 'src/engine/friendsClient.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    outfile: out,
    logLevel: 'silent',
  });
  return import(pathToFileURL(out).href);
}

function installGlobals(handler) {
  const store = new Map();
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
  globalThis.window = { location: { origin: 'http://test.local' } };
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : {};
    calls.push({ url: String(url), body });
    const r = await handler(String(url), body);
    return {
      status: r.status ?? 200,
      json: async () => {
        if (r.badJson) throw new Error('bad json');
        return r.json;
      },
    };
  };
  return calls;
}

test('list と code を同時に呼んでも /api/account/guest は 1 回だけ（本人確認は同じ組）', async () => {
  const { friendsApi } = await loadClient();
  const calls = installGlobals(async (url) => {
    await new Promise((r) => setTimeout(r, 20));
    if (url.endsWith('/api/account/guest')) return { json: { ok: true, userId: 'g1', secret: 's1' } };
    if (url.endsWith('/friends/code')) return { json: { ok: true, code: 'ABCDE23456' } };
    return { json: { ok: true, friends: [], incoming: [], outgoing: [], blocked: [] } };
  });
  const [a, b, c] = await Promise.all([friendsApi.list('', 'n'), friendsApi.code('', 'n'), friendsApi.code('', 'n')]);
  assert.ok(a.ok && b.ok && c.ok);
  assert.equal(calls.filter((x) => x.url.endsWith('/api/account/guest')).length, 1);
  const authed = calls.filter((x) => x.url.includes('/api/friends/'));
  assert.equal(authed.length, 3);
  for (const x of authed) assert.deepEqual([x.body.userId, x.body.secret], ['g1', 's1']);
});

test('エラーは日本語の文にする。403 でもゲストを作り直さない', async () => {
  const { friendsApi } = await loadClient();
  let mode = 403;
  const calls = installGlobals(async (url) => {
    if (url.endsWith('/api/account/guest')) return { json: { ok: true, userId: 'g1', secret: 's1' } };
    if (mode === 'throw') throw new Error('Failed to fetch');
    return { status: mode, json: { ok: false } };
  });
  let r = await friendsApi.list('', 'n');
  assert.equal(r.ok, false);
  assert.match(r.reason, /引き継ぎコード/);
  mode = 500;
  assert.match((await friendsApi.list('', 'n')).reason, /保存できませんでした/);
  mode = 404;
  assert.match((await friendsApi.list('', 'n')).reason, /対応していません/);
  mode = 'throw';
  r = await friendsApi.list('', 'n');
  assert.match(r.reason, /つながりません/);
  assert.doesNotMatch(r.reason, /Failed to fetch/);
  assert.equal(calls.filter((x) => x.url.endsWith('/api/account/guest')).length, 1);
});

test('request / respond は targetId・accept・code を送る', async () => {
  const { friendsApi } = await loadClient();
  const calls = installGlobals(async (url) => {
    if (url.endsWith('/api/account/guest')) return { json: { ok: true, userId: 'g1', secret: 's1' } };
    return { json: { ok: true } };
  });
  await friendsApi.request('', 'n', { targetId: 'u2' });
  await friendsApi.request('', 'n', { code: 'ABCDE23456' });
  await friendsApi.respond('', 'n', 'u2', false);
  const bodies = calls.filter((x) => x.url.includes('/api/friends/')).map((x) => x.body);
  assert.equal(bodies[0].targetId, 'u2');
  assert.equal(bodies[1].code, 'ABCDE23456');
  assert.equal(bodies[2].accept, false);
});
