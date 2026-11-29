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

/** friendsClient.ts と rankedClient.ts を .mjs に直して読み込む（localStorage と fetch は差し替える） */
async function loadClient() {
  const ts = require(path.join(WEB_DIR, 'node_modules/typescript/lib/typescript.js'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-friends-'));
  for (const name of ['rankedClient', 'friendsClient']) {
    const { outputText } = ts.transpileModule(read(`src/engine/${name}.ts`), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2020 },
    });
    fs.writeFileSync(path.join(dir, `${name}.mjs`), outputText.replaceAll("'./rankedClient'", "'./rankedClient.mjs'"));
  }
  return import(pathToFileURL(path.join(dir, 'friendsClient.mjs')).href);
}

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
    calls.push({ url: String(url), method: init?.method, body });
    const r = handler(String(url), body, calls.length);
    if (r instanceof Error) throw r;
    return { status: r.status ?? 200, json: async () => (r.badJson ? Promise.reject(new Error('x')) : r.json) };
  };
  return calls;
}

const GUEST = { ok: true, userId: 'u_me', secret: 's_me' };

test('friendsClient: 9本のAPIが、本人確認つきの正しいURL・本文で呼ばれる', async () => {
  fakeBrowser();
  const { friendsApi } = await loadClient();
  const calls = mockFetch((url) => (url.endsWith('/api/account/guest') ? { json: GUEST } : { json: { ok: true } }));
  const S = 'http://srv/';
  await friendsApi.code(S, 'たろう');
  await friendsApi.search(S, 'たろう', 'abc');
  await friendsApi.request(S, 'たろう', { targetId: 'u_x' });
  await friendsApi.request(S, 'たろう', { code: 'ABCDE23456' });
  await friendsApi.respond(S, 'たろう', 'u_x', true);
  await friendsApi.respond(S, 'たろう', 'u_x', false);
  await friendsApi.cancel(S, 'たろう', 'u_x');
  await friendsApi.remove(S, 'たろう', 'u_x');
  await friendsApi.list(S, 'たろう');
  await friendsApi.block(S, 'たろう', 'u_x');
  await friendsApi.unblock(S, 'たろう', 'u_x');
  const api = calls.filter((c) => c.url.includes('/api/friends/'));
  assert.deepEqual(
    api.map((c) => c.url),
    ['code', 'search', 'request', 'request', 'respond', 'respond', 'cancel', 'remove', 'list', 'block', 'unblock'].map((n) => `http://srv/api/friends/${n}`)
  );
  for (const c of api) {
    assert.equal(c.method, 'POST');
    assert.equal(c.body.userId, 'u_me');
    assert.equal(c.body.secret, 's_me');
  }
  assert.equal(api[1].body.q, 'abc');
  assert.equal(api[2].body.targetId, 'u_x');
  assert.equal('userId' in api[2].body && api[2].body.userId !== 'u_x', true, '相手は userId ではなく targetId で指す');
  assert.equal(api[3].body.code, 'ABCDE23456');
  assert.equal(api[4].body.accept, true);
  assert.equal(api[5].body.accept, false);
  // ゲスト登録は最初の1回だけ
  assert.equal(calls.filter((c) => c.url.endsWith('/api/account/guest')).length, 1);
});

test('friendsClient: サーバーの理由文はそのまま返し、ネットワーク失敗は日本語の例外にする', async () => {
  fakeBrowser();
  const { friendsApi } = await loadClient();
  mockFetch((url) => (url.endsWith('/guest') ? { json: GUEST } : { json: { ok: false, reason: '申請を送れませんでした' } }));
  const r = await friendsApi.request('', 'n', { targetId: 'u_x' });
  assert.deepEqual(r, { ok: false, reason: '申請を送れませんでした' });

  mockFetch((url) => (url.endsWith('/guest') ? { json: GUEST } : new TypeError('Failed to fetch')));
  await assert.rejects(() => friendsApi.list('', 'n'), /サーバーにつながりません/);

  mockFetch((url) => (url.endsWith('/guest') ? { json: GUEST } : { badJson: true }));
  await assert.rejects(() => friendsApi.list('', 'n'), /サーバーにつながりません/);
});

test('friendsClient: 403 ならゲストを作り直して1回だけやり直す', async () => {
  fakeBrowser();
  const { friendsApi } = await loadClient();
  let guests = 0;
  let lists = 0;
  const calls = mockFetch((url) => {
    if (url.endsWith('/guest')) return { json: { ok: true, userId: `u${++guests}`, secret: `s${guests}` } };
    lists += 1;
    return lists === 1 ? { status: 403, json: { ok: false, reason: '本人確認できません' } } : { json: { ok: true, friends: [] } };
  });
  const r = await friendsApi.list('', 'n');
  assert.equal(r.ok, true);
  assert.equal(guests, 2);
  assert.equal(calls.filter((c) => c.url.endsWith('/api/friends/list')).length, 2);
});

test('friendsClient: ゲスト登録がない端末では、バッジのための問い合わせをしない（勝手に登録もしない）', async () => {
  fakeBrowser();
  const { peekIncomingCount, hasFriendIdentity } = await loadClient();
  const calls = mockFetch(() => ({ json: { ok: true } }));
  assert.equal(hasFriendIdentity('http://srv'), false);
  assert.equal(await peekIncomingCount('http://srv'), 0);
  assert.equal(calls.length, 0);
});

test('friendsClient: peekIncomingCount は受信申請の数を返し、失敗では null', async () => {
  const store = fakeBrowser();
  const { peekIncomingCount } = await loadClient();
  store.set('castlefield_v2_ranked_identity', JSON.stringify({ userId: 'u_me', secret: 's_me', server: 'http://srv' }));
  mockFetch(() => ({ json: { ok: true, incoming: [{ userId: 'a' }, { userId: 'b' }], friends: [] } }));
  assert.equal(await peekIncomingCount('http://srv'), 2);
  mockFetch(() => ({ json: { ok: false, reason: 'x' } }));
  assert.equal(await peekIncomingCount('http://srv'), null);
  mockFetch(() => new TypeError('offline'));
  assert.equal(await peekIncomingCount('http://srv'), null);
});

test('画面の配線：メニューの行・App のルート・バッジ・文言・ポーリングの条件', () => {
  const app = read('src/App.tsx');
  assert.match(app, /import\('\.\/screens\/FriendsScreen'\)/);
  assert.match(app, /<FriendsScreen onBack=/);
  assert.match(app, /onOpenFriends=/);
  assert.match(app, /useFriendsBadge\(/);

  const menu = read('src/screens/MenuScreen.tsx');
  assert.match(menu, /label: 'フレンド'/);
  assert.match(menu, /action: onOpenFriends/);
  assert.match(menu, /friendIncoming/);

  const nav = read('src/components/nav/NavChrome.tsx');
  assert.match(nav, /claimableMissions \+ friendIncoming/);

  const store = read('src/stores/useAppStore.ts');
  assert.match(store, /setFriendIncoming/);

  const badge = read('src/screens/useFriendsBadge.ts');
  assert.match(badge, /FRIENDS_POLL_MS\s*=\s*30_000/);
  assert.match(badge, /visibilityState !== 'visible'/);
  assert.match(badge, /visibilitychange/);

  const screen = read('src/screens/FriendsScreen.tsx');
  for (const text of [
    'あなたのフレンドコード',
    'コピーしました',
    'ゲストで始める',
    'まだフレンドがいません',
    '届いている申請はありません',
    '読み込み中',
    '読み込めませんでした',
    '解除する',
    'ブロックする',
    'ブロック中',
    '申請中',
    '取り消し',
    '承認',
    '拒否',
  ]) {
    assert.ok(screen.includes(text), `FriendsScreen に文言がない: ${text}`);
  }
  // 9本のうち画面から使うもの：解除・ブロックは確認の2段階（armed → confirmArmed）を通る
  for (const fn of ['code', 'search', 'request', 'respond', 'cancel', 'remove', 'list', 'block', 'unblock']) {
    assert.match(screen, new RegExp(`friendsApi\\.${fn}\\(`), `画面が friendsApi.${fn} を使っていない`);
  }
  assert.match(screen, /arm\('remove'/);
  assert.match(screen, /arm\('block'/);
  assert.match(screen, /confirmArmed/);
  assert.match(screen, /document\.visibilityState === 'visible'/);
});

test('フレンド関連のファイルに SVG・!important・旧ボタン素材がない', () => {
  const forbidden = /<svg|\.svg|data:image\/svg|!important|btn-end-turn|button-end-turn|assets\/ui\/btn-|assets\/ui\/natural/i;
  for (const rel of [
    'src/engine/friendsClient.ts',
    'src/screens/FriendsScreen.tsx',
    'src/screens/FriendsScreen.module.css',
    'src/screens/useFriendsBadge.ts',
  ]) {
    assert.ok(!forbidden.test(read(rel)), `${rel} に禁止された記述がある`);
  }
  assert.ok(fs.existsSync(path.join(WEB_DIR, 'src/screens/FriendsScreen.module.css')), 'CSS Modules を使う');
});
