// friendsClient の振る舞い：TS を JS にして読み込み、fetch をモックして URL・本文・reason の伝わり方を確かめる。
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const WEB_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// ensureIdentity / loadIdentity / saveIdentity の代わり（rankedClient は localStorage を使うので差し替える）
let identity;
let created;
let saved;
let pending = null;
function resetShared() {
  identity = { userId: 'u1', secret: 's1', server: 'x' };
  created = 0;
  saved = [];
  pending = null;
}
resetShared();
globalThis.__friendsTest = {
  loadIdentity: () => identity,
  ensureIdentity: async () => {
    if (identity) return identity;
    // 本物の ensureIdentity と同じく、作成中は1つの Promise を共有する
    pending ??= (async () => {
      created += 1;
      await new Promise((r) => setTimeout(r, 5));
      identity = { userId: `new${created}`, secret: 's', server: 'x' };
      pending = null;
      return identity;
    })();
    return pending;
  },
  saveIdentity: (v) => {
    saved.push(v);
    identity = v;
  },
};

async function load() {
  const src = fs.readFileSync(path.join(WEB_DIR, 'src/engine/friendsClient.ts'), 'utf8');
  const out = ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
  const js = out.replace(/import \{[^}]*\} from '\.\/rankedClient';/, 'const { ensureIdentity, loadIdentity, saveIdentity } = globalThis.__friendsTest;');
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

beforeEach(resetShared);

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

test('403 のときはゲストを作り直して1回だけやり直し、identityReset を付ける', async () => {
  const calls = mockFetch([{ status: 403, json: { ok: false, reason: '本人確認できません' } }, { json: { ok: true, code: 'ABCDEFGHJK' } }]);
  const r = await friendsApi.code('', 'n');
  assert.deepEqual(r, { ok: true, code: 'ABCDEFGHJK', identityReset: true });
  assert.equal(calls.length, 2);
  assert.deepEqual(saved, [null]);
  assert.equal(calls[0].body.userId, 'u1');
  assert.equal(calls[1].body.userId, 'new1');
});

test('2回目も 403 ならそこで止まる（fetch はちょうど2回・{ok:false}）', async () => {
  const calls = mockFetch([
    { status: 403, json: { ok: false, reason: '本人確認できません' } },
    { status: 403, json: { ok: false, reason: '本人確認できません' } },
    { json: { ok: true } },
  ]);
  const r = await friendsApi.list('', 'n');
  assert.equal(calls.length, 2);
  assert.equal(r.ok, false);
});

test('同時に2つ 403 が来ても identity を消すのは1回で、作り直しも1回', async () => {
  const calls = mockFetch([
    { status: 403, json: { ok: false, reason: 'x' } },
    { status: 403, json: { ok: false, reason: 'x' } },
    { json: { ok: true } },
    { json: { ok: true } },
  ]);
  const [a, b] = await Promise.all([friendsApi.list('', 'n'), friendsApi.code('', 'n')]);
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.equal(calls.length, 4);
  assert.deepEqual(saved, [null]);
  assert.equal(created, 1);
  assert.equal(calls[2].body.userId, 'new1');
  assert.equal(calls[3].body.userId, 'new1');
});

test('403 を受けた identity がすでに別のものに替わっていたら消さずにそれでやり直す', async () => {
  const calls = mockFetch([{ status: 403, json: { ok: false, reason: 'x' } }, { json: { ok: true } }]);
  const p = friendsApi.list('', 'n');
  identity = { userId: 'other', secret: 's', server: 'x' }; // 先に別の呼び出しが作り直した
  await p;
  assert.deepEqual(saved, []);
  assert.equal(calls[1].body.userId, 'other');
});

test('fetch 自体の失敗は「サーバーにつながりません」', async () => {
  globalThis.fetch = async () => {
    throw new TypeError('Failed to fetch');
  };
  await assert.rejects(() => friendsApi.list('', 'n'), /サーバーにつながりません/);
});

test('status 500 以上は「サーバーでエラーが起きました」', async () => {
  const calls = mockFetch([{ status: 502, json: {} }]);
  await assert.rejects(() => friendsApi.list('', 'n'), /サーバーでエラーが起きました。しばらくしてからやり直してください/);
  assert.equal(calls.length, 1);
});

test('ensureIdentity は作成中の Promise を共有して /api/account/guest を1回だけ呼ぶ（ソース検査）', () => {
  const src = fs.readFileSync(path.join(WEB_DIR, 'src/engine/rankedClient.ts'), 'utf8');
  const fn = src.slice(src.indexOf('export async function ensureIdentity'), src.indexOf('async function authed'));
  assert.match(src, /let creating: Promise<RankedIdentity> \| null = null;/);
  assert.match(fn, /if \(creating\) return creating;/);
  assert.equal((fn.match(/\/api\/account\/guest/g) || []).length, 1);
  assert.match(fn, /creating = null/); // 完了・失敗で解除
});

test('返事が JSON でないときはエラーを投げる', async () => {
  mockFetch(['badjson']);
  await assert.rejects(() => friendsApi.list('', 'n'), /サーバーにつながりません/);
});
