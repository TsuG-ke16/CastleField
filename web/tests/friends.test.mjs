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
  for (const [name, rel] of [['rankedClient', 'src/engine'], ['friendsClient', 'src/engine'], ['friendsLogic', 'src/screens']]) {
    const { outputText } = ts.transpileModule(read(`${rel}/${name}.ts`), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2020 },
    });
    fs.writeFileSync(path.join(dir, `${name}.mjs`), outputText.replaceAll("'./rankedClient'", "'./rankedClient.mjs'"));
  }
  const imp = (n) => import(pathToFileURL(path.join(dir, `${n}.mjs`)).href);
  return { ...(await imp('friendsClient')), ranked: await imp('rankedClient'), logic: await imp('friendsLogic') };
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
const ID_KEY = 'castlefield_v2_ranked_identity';
const seedIdentity = (store, server = 'http://srv') => store.set(ID_KEY, JSON.stringify({ userId: 'u_me', secret: 's_me', server }));

test('friendsClient: 9本のAPIが、本人確認つきの正しいURL・本文で呼ばれる', async () => {
  const store = fakeBrowser();
  seedIdentity(store);
  const { friendsApi } = await loadClient();
  const calls = mockFetch(() => ({ json: { ok: true } }));
  const S = 'http://srv/';
  await friendsApi.code(S);
  await friendsApi.search(S, 'abc');
  await friendsApi.request(S, { targetId: 'u_x' });
  await friendsApi.request(S, { code: 'ABCDE23456' });
  await friendsApi.respond(S, 'u_x', true);
  await friendsApi.respond(S, 'u_x', false);
  await friendsApi.cancel(S, 'u_x');
  await friendsApi.remove(S, 'u_x');
  await friendsApi.list(S);
  await friendsApi.block(S, 'u_x');
  await friendsApi.unblock(S, 'u_x');
  assert.deepEqual(
    calls.map((c) => c.url),
    ['code', 'search', 'request', 'request', 'respond', 'respond', 'cancel', 'remove', 'list', 'block', 'unblock'].map((n) => `http://srv/api/friends/${n}`)
  );
  for (const c of calls) {
    assert.equal(c.method, 'POST');
    assert.equal(c.body.userId, 'u_me', '本人確認は userId');
    assert.equal(c.body.secret, 's_me');
  }
  assert.equal(calls[1].body.q, 'abc');
  assert.equal(calls[2].body.targetId, 'u_x', '相手は targetId で指す');
  assert.equal(calls[3].body.code, 'ABCDE23456');
  assert.equal(calls[4].body.accept, true);
  assert.equal(calls[5].body.accept, false);
  assert.equal(calls[6].body.targetId, 'u_x');
});

test('friendsClient: サーバーの理由文はそのまま返し、ネットワーク失敗は日本語の例外にする', async () => {
  const store = fakeBrowser();
  seedIdentity(store, 'http://test.local');
  const { friendsApi } = await loadClient();
  mockFetch(() => ({ json: { ok: false, reason: '申請を送れませんでした' } }));
  assert.deepEqual(await friendsApi.request('', { targetId: 'u_x' }), { ok: false, reason: '申請を送れませんでした' });
  mockFetch(() => new TypeError('Failed to fetch'));
  await assert.rejects(() => friendsApi.list(''), /サーバーにつながりません/);
  mockFetch(() => ({ badJson: true }));
  await assert.rejects(() => friendsApi.list(''), /サーバーにつながりません/);
});

test('friendsClient: 403 は理由つきの FriendsAuthError。ゲストを作り直さず、鍵も消さない', async () => {
  const store = fakeBrowser();
  seedIdentity(store);
  const { friendsApi, FriendsAuthError, AUTH_MESSAGES } = await loadClient();
  const calls = mockFetch(() => ({ status: 403, json: { ok: false, reason: 'x' } }));
  await assert.rejects(
    () => friendsApi.list('http://srv'),
    (e) => e instanceof FriendsAuthError && e.kind === 'rejected' && e.message === AUTH_MESSAGES.rejected && /別の端末/.test(e.message)
  );
  assert.equal(calls.filter((c) => c.url.endsWith('/api/account/guest')).length, 0);
  assert.equal(JSON.parse(store.get(ID_KEY)).userId, 'u_me', '鍵は残る');
});

test('friendsClient: 最初の読み込みで list と code が同時に 403 でも、ゲストは増えない', async () => {
  const store = fakeBrowser();
  seedIdentity(store);
  const { friendsApi } = await loadClient();
  const calls = mockFetch(() => ({ status: 403, json: { ok: false } }));
  const r = await Promise.allSettled([friendsApi.list('http://srv'), friendsApi.code('http://srv')]);
  assert.deepEqual(r.map((x) => x.status), ['rejected', 'rejected']);
  assert.equal(calls.filter((c) => c.url.includes('/guest')).length, 0);
  assert.equal(JSON.parse(store.get(ID_KEY)).userId, 'u_me');
});

test('friendsClient: 登録がない・別サーバー用の鍵のとき、サーバーへ何も送らない（登録も消去もしない）', async () => {
  const store = fakeBrowser();
  const { friendsApi, FriendsAuthError, friendIdentityState, peekIncomingCount } = await loadClient();
  const calls = mockFetch(() => ({ json: { ok: true } }));
  assert.equal(friendIdentityState('http://srv'), 'none');
  await assert.rejects(() => friendsApi.list('http://srv'), (e) => e instanceof FriendsAuthError && e.kind === 'noIdentity');
  assert.equal(await peekIncomingCount('http://srv'), 0);
  seedIdentity(store, 'http://other');
  assert.equal(friendIdentityState('http://srv'), 'otherServer');
  await assert.rejects(() => friendsApi.code('http://srv'), (e) => e instanceof FriendsAuthError && e.kind === 'otherServer');
  assert.equal(await peekIncomingCount('http://srv'), 0);
  assert.equal(calls.length, 0, 'サーバーへの通信なし');
  assert.equal(JSON.parse(store.get(ID_KEY)).server, 'http://other', '別サーバーの鍵は消えない');
});

test('registerGuest: 同時に呼んでもゲストは1人。古い鍵は消さず別キーへ退避し、作れなければ今の鍵のまま', async () => {
  const store = fakeBrowser();
  seedIdentity(store, 'http://other');
  const { registerGuest, friendIdentityState } = await loadClient();
  let n = 0;
  const calls = mockFetch(() => ({ json: { ok: true, userId: `u${++n}`, secret: `s${n}` } }));
  await Promise.all([registerGuest('http://srv', 'a'), registerGuest('http://srv', 'a')]);
  assert.equal(calls.length, 1);
  assert.equal(friendIdentityState('http://srv'), 'ok');
  assert.equal(JSON.parse(store.get(ID_KEY)).userId, 'u1');
  const backup = JSON.parse(store.get('castlefield_v2_ranked_identity_backup'));
  assert.equal(backup.server, 'http://other');
  assert.equal(backup.userId, 'u_me');

  // 失敗したら今の鍵は変わらない
  mockFetch(() => ({ json: { ok: false, reason: '混雑' } }));
  await assert.rejects(() => registerGuest('http://srv', 'a'), /混雑/);
  assert.equal(JSON.parse(store.get(ID_KEY)).userId, 'u1');
});

test('friendsClient: peekIncomingCount は受信申請の数を返し、失敗・403 では null', async () => {
  const store = fakeBrowser();
  const { peekIncomingCount } = await loadClient();
  seedIdentity(store);
  mockFetch(() => ({ json: { ok: true, incoming: [{ userId: 'a' }, { userId: 'b' }], friends: [] } }));
  assert.equal(await peekIncomingCount('http://srv'), 2);
  mockFetch(() => ({ json: { ok: false, reason: 'x' } }));
  assert.equal(await peekIncomingCount('http://srv'), null);
  mockFetch(() => ({ status: 403, json: { ok: false } }));
  assert.equal(await peekIncomingCount('http://srv'), null);
  mockFetch(() => new TypeError('offline'));
  assert.equal(await peekIncomingCount('http://srv'), null);
});

test('createLatestGate: 最後に始めた読み込みだけ反映でき、片付け後は何も反映できない（StrictMode の二重実行も）', async () => {
  const { logic } = await loadClient();
  const g = logic.createLatestGate();
  const first = g.begin();
  const second = g.begin();
  assert.equal(first(), false, '古い応答は捨てる');
  assert.equal(second(), true);
  g.dispose(); // アンマウント
  assert.equal(second(), false, 'アンマウント後は更新しない');
  g.revive(); // StrictMode：片付けのあとにもう一度使い始める
  const third = g.begin();
  assert.equal(second(), false);
  assert.equal(third(), true);

  // 実際の使い方：遅れて届いた古い応答が、新しい結果を上書きしない
  const g2 = logic.createLatestGate();
  let shown = null;
  const load = async (value, delay) => {
    const ok = g2.begin();
    await new Promise((r) => setTimeout(r, delay));
    if (ok()) shown = value;
  };
  await Promise.all([load('古い', 30), load('新しい', 5)]);
  assert.equal(shown, '新しい');
});

test('createArmer: 1回目で確認待ち・5秒で元に戻る・2回目で実行できる', async () => {
  const { logic } = await loadClient();
  const pending = [];
  let now = 0;
  const timers = {
    set: (fn, ms) => {
      const t = { fn, at: now + ms, live: true };
      pending.push(t);
      return t;
    },
    clear: (t) => {
      t.live = false;
    },
  };
  const advance = (ms) => {
    now += ms;
    for (const t of pending) if (t.live && t.at <= now) {
      t.live = false;
      t.fn();
    }
  };
  const seen = [];
  const a = logic.createArmer(5000, (v) => seen.push(v), timers);
  assert.equal(a.take(), null, '確認前は実行できない');
  a.arm({ kind: 'remove', userId: 'u1' });
  assert.deepEqual(seen.at(-1), { kind: 'remove', userId: 'u1' }, '1回目で確認の帯');
  advance(4999);
  assert.deepEqual(seen.at(-1), { kind: 'remove', userId: 'u1' });
  advance(2);
  assert.equal(seen.at(-1), null, '5秒で戻る');
  assert.equal(a.take(), null, '戻ったあとの2回目は実行されない');

  a.arm({ kind: 'block', userId: 'u2' });
  advance(3000);
  assert.deepEqual(a.take(), { kind: 'block', userId: 'u2' }, '2回目で実行');
  assert.equal(seen.at(-1), null);
  assert.equal(a.take(), null, '実行は1回だけ');
  advance(10000);
  assert.equal(seen.at(-1), null);

  // 別の人を押し直したら、そちらの確認になる
  a.arm({ kind: 'remove', userId: 'u1' });
  a.arm({ kind: 'remove', userId: 'u3' });
  assert.deepEqual(a.take(), { kind: 'remove', userId: 'u3' });
});

test('reconcileResults / charLength / escapeShouldClose', async () => {
  const { logic } = await loadClient();
  const res = [
    { userId: 'a', name: 'A', isFriend: false, request: 'none' },
    { userId: 'b', name: 'B', isFriend: false, request: 'outgoing' },
    { userId: 'c', name: 'C', isFriend: false, request: 'incoming' },
    { userId: 'd', name: 'D', isFriend: true, request: 'none' },
    { userId: 'e', name: 'E', isFriend: false, request: 'none' },
  ];
  const list = {
    ok: true,
    friends: [{ userId: 'b' }], // 申請が承認された
    incoming: [{ userId: 'a' }], // 相手から申請が来た
    outgoing: [{ userId: 'c' }],
    blocked: [{ userId: 'e' }],
  };
  const out = logic.reconcileResults(res, list);
  assert.deepEqual(out.map((r) => [r.userId, r.isFriend, r.request]), [
    ['a', false, 'incoming'],
    ['b', true, 'none'],
    ['c', false, 'outgoing'],
    ['d', false, 'none'], // 解除された
  ]);

  assert.equal(logic.charLength('あいう'), 3);
  assert.equal(logic.charLength('😀'.repeat(16)), 16, '絵文字は1文字');
  assert.equal(logic.charLength('😀'.repeat(17)), 17);

  assert.equal(logic.escapeShouldClose('Escape', 'DIV'), true);
  assert.equal(logic.escapeShouldClose('Escape', 'INPUT'), false, '入力中は閉じない');
  assert.equal(logic.escapeShouldClose('Escape', 'DIV', true), false);
  assert.equal(logic.escapeShouldClose('Enter', 'DIV'), false);
});

test('画面の配線：メニューの行・App のルート・バッジ・文言・ポーリングの条件', () => {
  const app = read('src/App.tsx');
  assert.match(app, /import\('\.\/screens\/FriendsScreen'\)/);
  assert.match(app, /<FriendsScreen onBack=/);
  assert.match(app, /onOpenFriends=/);
  assert.match(app, /useFriendsBadge\(friendsOpen \|\| inBattle\)/, '対戦中はバッジを読まない');
  assert.match(app, /if \(inBattle\) setFriendsOpen\(false\)/);

  const menu = read('src/screens/MenuScreen.tsx');
  assert.match(menu, /label: 'フレンド'/);
  assert.match(menu, /action: onOpenFriends/);
  assert.match(menu, /friendIncoming/);

  const nav = read('src/components/nav/NavChrome.tsx');
  assert.match(nav, /claimableMissions \+ friendIncoming/);

  const store = read('src/stores/useAppStore.ts');
  assert.match(store, /setFriendIncoming/);
  assert.match(store, /set\(\{ tab, friendsOpen: false \}\)/, 'ドックのタブ（同じタブの再タップも）で閉じる');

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
    'src/screens/friendsLogic.ts',
  ]) {
    assert.ok(!forbidden.test(read(rel)), `${rel} に禁止された記述がある`);
  }
  assert.ok(fs.existsSync(path.join(WEB_DIR, 'src/screens/FriendsScreen.module.css')), 'CSS Modules を使う');
});
