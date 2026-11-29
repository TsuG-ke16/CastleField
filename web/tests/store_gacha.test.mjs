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
const REPO = path.resolve(WEB_DIR, '..');
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(REPO, rel), 'utf8'));
const SAVE_KEY = 'castlefield_v2_save_v1';
const ID_KEY = 'castlefield_v2_ranked_identity';

function fakeBrowser(save) {
  const store = new Map();
  if (save) store.set(SAVE_KEY, JSON.stringify(save));
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => void store.set(k, String(v)),
    removeItem: (k) => void store.delete(k),
  };
  globalThis.window = { location: { origin: 'http://test.local' }, setTimeout, clearTimeout };
  return store;
}

/** useAppStore.ts を、音と data の読み込みだけ差し替えて 1 本にまとめて読み込む（実物のストアを動かす） */
async function loadStore() {
  const esbuild = require(path.join(WEB_DIR, 'node_modules/esbuild'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-store-'));
  const stub = {
    name: 'stubs',
    setup(b) {
      b.onResolve({ filter: /audio\/soundManager$/ }, () => ({ path: 'sm', namespace: 'stub' }));
      b.onResolve({ filter: /engine\/dataLoader$/ }, () => ({ path: 'dl', namespace: 'stub' }));
      b.onLoad({ filter: /^sm$/, namespace: 'stub' }, () => ({
        contents: 'export const soundManager = new Proxy({}, { get: () => () => {} });',
      }));
      b.onLoad({ filter: /^dl$/, namespace: 'stub' }, () => ({ contents: 'export const loadAllGameData = async () => null;' }));
    },
  };
  const out = path.join(dir, 'store.mjs');
  await esbuild.build({
    entryPoints: [path.join(WEB_DIR, 'src/stores/useAppStore.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    outfile: out,
    plugins: [stub],
    logLevel: 'silent',
    nodePaths: [path.join(WEB_DIR, 'node_modules')],
  });
  return import(pathToFileURL(out).href + `?t=${Math.random()}`);
}

const gameData = () => ({ gacha: readJson('data/gacha.json'), shop: readJson('data/shop.json') });

const snap = (st) => JSON.stringify({ c: st.coins, p: st.pityCount, o: st.ownedSkins, pt: st.points, h: st.gachaHistory });

test('ストアのガチャ: 1回・10連で価格どおりコインが減り、結果と所持品・履歴が入る', async () => {
  fakeBrowser({ coins: 2000, pityCount: 3, ownedSkins: [] });
  const { useAppStore } = await loadStore();
  useAppStore.setState({ data: gameData() });
  const one = useAppStore.getState().spendCoinsAndRollGacha(1);
  assert.equal(one.length, 1);
  assert.equal(useAppStore.getState().coins, 1900);
  const ten = useAppStore.getState().spendCoinsAndRollGacha(10);
  assert.equal(ten.length, 10);
  const st = useAppStore.getState();
  assert.equal(st.coins, 1000);
  assert.ok(ten.some((r) => ['rare', 'epic', 'legendary'].includes(r.rarity)), '10連はレア以上が入る');
  for (const r of [...one, ...ten]) assert.ok(st.ownedSkins.includes(r.id));
  assert.equal(st.stats.gachaRolls, 11);
});

test('ストアのガチャ: コイン不足は拒否して coins・pity・ownedSkins・points・履歴が変わらない', async () => {
  fakeBrowser({ coins: 899, pityCount: 7, ownedSkins: ['x'], points: 5 });
  const { useAppStore } = await loadStore();
  useAppStore.setState({ data: gameData() });
  const before = snap(useAppStore.getState());
  assert.equal(useAppStore.getState().spendCoinsAndRollGacha(10), null);
  assert.equal(snap(useAppStore.getState()), before);
  assert.match(useAppStore.getState().walletMessage, /コインが足りません/);
});

test('ストアのガチャ: gacha.json が壊れている・読めないときは簡易値で引かず、状態が変わらない', async () => {
  fakeBrowser({ coins: 5000, pityCount: 7, ownedSkins: ['x'] });
  const { useAppStore } = await loadStore();
  for (const gacha of [{}, null, { banners: { standard: { costSingle: 0 } } }]) {
    useAppStore.setState({ data: { ...gameData(), gacha }, walletMessage: null });
    const before = snap(useAppStore.getState());
    assert.equal(useAppStore.getState().spendCoinsAndRollGacha(1), null);
    assert.equal(snap(useAppStore.getState()), before);
    assert.match(useAppStore.getState().walletMessage, /いま使えません/);
  }
  // 景品が空でも拒否
  useAppStore.setState({ data: { ...gameData(), shop: { items: {} } }, walletMessage: null });
  const before = snap(useAppStore.getState());
  assert.equal(useAppStore.getState().spendCoinsAndRollGacha(1), null);
  assert.equal(snap(useAppStore.getState()), before);
});

test('別サーバー用の鍵のとき、ランクマッチ・お財布は鍵を上書きせず RankedAuthError(otherServer)', async () => {
  const store = fakeBrowser();
  store.set(ID_KEY, JSON.stringify({ userId: 'u_o', secret: 's_o', server: 'http://other' }));
  const ranked = await import(pathToFileURL(await bundleOne('src/engine/rankedClient.ts')).href + `?t=${Math.random()}`);
  const eco = await import(pathToFileURL(await bundleOne('src/engine/economyClient.ts')).href + `?t=${Math.random()}`);
  let fetched = 0;
  globalThis.fetch = async () => {
    fetched++;
    return { status: 200, json: async () => ({ ok: true, userId: 'u_new', secret: 's_new' }) };
  };
  const isOther = (e) => e.name === 'RankedAuthError' && e.kind === 'otherServer';
  await assert.rejects(() => ranked.rankedApi.summary('http://srv', 'me'), isOther);
  await assert.rejects(() => ranked.rankedApi.claimSeason('http://srv', 'me', 1), isOther);
  await assert.rejects(() => eco.economyApi.wallet('http://srv', 'me'), isOther);
  assert.equal(fetched, 0, '何も送らない');
  assert.equal(JSON.parse(store.get(ID_KEY)).userId, 'u_o', '鍵は残る');
  assert.equal(await ranked.rankedApi.updateProfile('http://srv', 'me', { avatar: 'a' }), null, 'プロフィール送信は別サーバーの鍵を触らない');
  assert.equal(fetched, 0);
});

test('claimSeason・updateProfile・お財布の 403 は例外（ゲストを作らず鍵も残る）', async () => {
  const store = fakeBrowser();
  store.set(ID_KEY, JSON.stringify({ userId: 'u_me', secret: 's_me', server: 'http://srv' }));
  const ranked = await import(pathToFileURL(await bundleOne('src/engine/rankedClient.ts')).href + `?t=${Math.random()}`);
  const eco = await import(pathToFileURL(await bundleOne('src/engine/economyClient.ts')).href + `?t=${Math.random()}`);
  const urls = [];
  globalThis.fetch = async (url) => {
    urls.push(String(url));
    return { status: 403, json: async () => ({ ok: false }) };
  };
  const rej = (e) => e.name === 'RankedAuthError' && e.kind === 'rejected';
  await assert.rejects(() => ranked.rankedApi.claimSeason('http://srv', 'me', 2), rej);
  await assert.rejects(() => ranked.rankedApi.updateProfile('http://srv', 'me', { iconFrame: null }), rej);
  await assert.rejects(() => eco.economyApi.gacha('http://srv', 'me', 1), rej);
  assert.ok(!urls.some((u) => u.includes('/guest')));
  assert.equal(JSON.parse(store.get(ID_KEY)).userId, 'u_me');
});

test('ストア: お財布サーバーの 403 は walletMessage に理由が出る（refreshWallet）', async () => {
  const store = fakeBrowser({ walletMode: 'server' });
  // サーバーの指定がなければ、この画面と同じ場所（origin）が相手
  store.set(ID_KEY, JSON.stringify({ userId: 'u_me', secret: 's_me', server: 'http://test.local' }));
  const { useAppStore } = await loadStore();
  globalThis.fetch = async () => ({ status: 403, json: async () => ({ ok: false }) });
  await useAppStore.getState().refreshWallet();
  assert.match(useAppStore.getState().walletMessage, /登録は使えません/);
});

test('始め直しを2回しても、最初の鍵が退避の履歴に残る（上限5件で古いものから捨てる）', async () => {
  const store = fakeBrowser();
  store.set(ID_KEY, JSON.stringify({ userId: 'u0', secret: 's0', server: 'http://srv' }));
  const ranked = await import(pathToFileURL(await bundleOne('src/engine/rankedClient.ts')).href + `?t=${Math.random()}`);
  let n = 0;
  globalThis.fetch = async () => {
    n++;
    return { status: 200, json: async () => ({ ok: true, userId: `u${n}`, secret: `s${n}` }) };
  };
  await ranked.replaceIdentity('http://srv', 'me');
  await ranked.replaceIdentity('http://srv', 'me');
  const hist = () => JSON.parse(store.get('castlefield_v2_ranked_identity_backups')).map((x) => JSON.parse(x).userId);
  assert.deepEqual(hist(), ['u0', 'u1']);
  assert.equal(JSON.parse(store.get(ID_KEY)).userId, 'u2');
  for (let i = 0; i < 6; i++) await ranked.replaceIdentity('http://srv', 'me');
  assert.equal(hist().length, 5);
  assert.ok(!hist().includes('u0'), '古いものから捨てる');
  assert.equal(hist().at(-1), 'u7');
});

async function bundleOne(rel) {
  const esbuild = require(path.join(WEB_DIR, 'node_modules/esbuild'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-b1-'));
  const out = path.join(dir, 'm.mjs');
  await esbuild.build({ entryPoints: [path.join(WEB_DIR, rel)], bundle: true, format: 'esm', platform: 'node', outfile: out, logLevel: 'silent' });
  return out;
}
