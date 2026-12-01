// friendsClient の振る舞い：TS を JS にして読み込み、fetch をモックして URL・本文・reason の伝わり方を確かめる。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const WEB_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let identity = { userId: 'u1', secret: 's1', server: 'x' };
const saved = [];
globalThis.__friendsTest = {
  ensureIdentity: async () => identity,
  saveIdentity: (v) => {
    saved.push(v);
    identity = { userId: 'u2', secret: 's2', server: 'x' };
  },
};

async function load() {
  const src = fs.readFileSync(path.join(WEB_DIR, 'src/engine/friendsClient.ts'), 'utf8');
  const out = ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
  const js = out.replace(/import \{[^}]*\} from '\.\/rankedClient';/, 'const { ensureIdentity, saveIdentity } = globalThis.__friendsTest;');
  assert.notEqual(js, out, 'rankedClient の import を差し替えられませんでした');
  return import('data:text/javascript;base64,' + Buffer.from(js).toString('base64'));
}

function mockFetch(responses) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body), method: init.method });
    const r = responses.shift();
    if (r === 'badjson') return { status: 200, json: async () => { throw new Error('x'); } };
    return { status: r.status ?? 200, json: async () => r.json };
  };
  return calls;
}

const { friendsApi } = await load();

test('各APIは POST で正しいURLに userId/secret と本文を送る', async () => {
  const cases = [
    [() => friendsApi.code('http://h/', 'n'), '/api/friends/code', {}],
    [() => friendsApi.search('http://h', 'n', 'abc'), '/api/friends/search', { q: 'abc' }],
    [() => friendsApi.request('http://h', 'n', { targetId: 't' }), '/api/friends/request', { targetId: 't' }],
    [() => friendsApi.request('http://h', 'n', { code: 'ABC' }), '/api/friends/request', { code: 'ABC' }],
    [() => friendsApi.respond('http://h', 'n', 't', false), '/api/friends/respond', { targetId: 't', accept: false }],
    [() => friendsApi.cancel('http://h', 'n', 't'), '/api/friends/cancel', { targetId: 't' }],
    [() => friendsApi.remove('http://h', 'n', 't'), '/api/friends/remove', { targetId: 't' }],
    [() => friendsApi.list('http://h', 'n'), '/api/friends/list', {}],
    [() => friendsApi.block('http://h', 'n', 't'), '/api/friends/block', { targetId: 't' }],
    [() => friendsApi.unblock('http://h', 'n', 't'), '/api/friends/unblock', { targetId: 't' }],
  ];
  for (const [fn, p, extra] of cases) {
    const calls = mockFetch([{ json: { ok: true } }]);
    await fn();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, `http://h${p}`);
    assert.equal(calls[0].method, 'POST');
    assert.deepEqual(calls[0].body, { userId: identity.userId, secret: identity.secret, ...extra });
  }
});

test('失敗の reason はそのまま返る', async () => {
  mockFetch([{ json: { ok: false, reason: 'フレンドが上限です' } }]);
  const r = await friendsApi.request('', 'n', { targetId: 't' });
  assert.deepEqual(r, { ok: false, reason: 'フレンドが上限です' });
});

test('403 のときはゲストを作り直して1回だけやり直す', async () => {
  identity = { userId: 'u1', secret: 's1', server: 'x' };
  const calls = mockFetch([{ status: 403, json: { ok: false, reason: '本人確認できません' } }, { json: { ok: true, code: 'ABCDEFGHJK' } }]);
  const r = await friendsApi.code('', 'n');
  assert.deepEqual(r, { ok: true, code: 'ABCDEFGHJK' });
  assert.equal(calls.length, 2);
  assert.equal(saved.at(-1), null);
  assert.equal(calls[1].body.userId, 'u2');
});

test('返事が JSON でないときはエラーを投げる', async () => {
  mockFetch(['badjson']);
  await assert.rejects(() => friendsApi.list('', 'n'), /サーバーにつながりません/);
});
