// マイデッキとクラウドのデッキを合わせる部品。Node 22.18 以上（.ts をそのまま読む）
// - 純粋な判断と形の変換（src/engine/deckSync.ts）
// - 流れ（src/engine/deckSyncRunner.ts）：fetch と localStorage の代わりに偽物（decks.rs と同じ決まりの小さなサーバー）を渡して確かめる
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DECK_BACKUP_KEEP,
  DECK_BACKUP_PREFIX,
  DECK_CARD_MAX,
  DECK_CONFLICT_BACKUP_PREFIX,
  DECK_CONFLICT_MESSAGE,
  DECK_INFLIGHT_MESSAGE,
  DECK_NAME_MAX,
  DECK_SLOT_COUNT,
  DECK_SYNC_KEY,
  DECK_TOTAL_MAX,
  activeChangeNote,
  classifyPutResult,
  cleanDeckName,
  decideAfterGet,
  decideAfterImport,
  deckBackupKey,
  fromCloudDecks,
  hasAnyCards,
  latestBackupKey,
  parseCloudDeckSet,
  parseSyncMeta,
  planDeckBackup,
  planDeckSync,
  reflectSavedNames,
  resolveNewerCloud,
  sameLocalDecks,
  toCloudDecks,
} from '../src/engine/deckSync.ts';
import { createDeckSync } from '../src/engine/deckSyncRunner.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CARDS = new Set(['infantry', 'knight', 'fireball', 'shield', 'heal', 'giant', 'hero', 'wall']);
const PRESETS = [{ infantry: 4, shield: 2 }, { knight: 3 }, { wall: 2 }, { heal: 2 }];
const RULES = { knownCards: CARDS, presets: PRESETS };
const presetLocal = () => ({
  active: 0,
  slots: PRESETS.map((p, i) => ({ name: `デッキ${i + 1}`, cards: { ...p } })),
});

// ---------------------------------------------------------------- 純粋な部品

test('枠の数・名前の長さ・枚数の上限・断りの文は、サーバー（decks.rs）と同じ', () => {
  const rs = fs.readFileSync(path.join(ROOT, 'rust/server/src/decks.rs'), 'utf8');
  assert.equal(DECK_SLOT_COUNT, Number(/pub const DECK_SLOTS: usize = (\d+);/.exec(rs)[1]));
  assert.equal(DECK_NAME_MAX, Number(/pub const MAX_DECK_NAME: usize = (\d+);/.exec(rs)[1]));
  assert.ok(rs.includes(`(1..=${DECK_CARD_MAX}).contains(n)`));
  assert.ok(rs.includes(`(1..=${DECK_TOTAL_MAX}).contains(&total)`));
  for (const reason of ['カードの枚数が正しくありません', '知らないカードが入っています', 'デッキの枚数が正しくありません']) {
    assert.ok(rs.includes(`"${reason}"`), reason);
  }
  const deckScreen = fs.readFileSync(path.join(ROOT, 'web/src/screens/DeckScreen.tsx'), 'utf8');
  assert.ok(Number(/maxLength=\{(\d+)\}/.exec(deckScreen)[1]) <= DECK_NAME_MAX, '端末で付けられる名前は、サーバーの上限に収まる');
});

test('名前：制御文字→空白・前後の空白を取る・24文字まで（サーバーと同じ順）。空なら「デッキN」', () => {
  assert.equal(cleanDeckName('あ'.repeat(25), 0), 'あ'.repeat(24));
  assert.equal(cleanDeckName('あ'.repeat(24), 0), 'あ'.repeat(24));
  assert.equal(cleanDeckName('😀'.repeat(25), 0), '😀'.repeat(24), '文字はコードポイントで数える（Rust の chars と同じ）');
  assert.equal(cleanDeckName('\u0000\u0007\n\t', 2), 'デッキ3', '制御文字だけなら空 →「デッキN」');
  assert.equal(cleanDeckName('攻め\n守り', 0), '攻め 守り');
  assert.equal(cleanDeckName('　全角の空白　', 0), '全角の空白');
  assert.equal(cleanDeckName('﻿名前', 0), '﻿名前', 'BOM は Rust の trim では取れないので、そのまま');
  // 切ったあとの空白は残る（サーバーも切ったあとに取り直さない）
  assert.equal(cleanDeckName(`${'a'.repeat(23)} b`, 0), `${'a'.repeat(23)} `);
  assert.equal(cleanDeckName(undefined, 1), 'デッキ2');
});

test('端末 → サーバー：枚数の境界（1〜99枚・合計300枚）、負・小数・文字列・知らないカードは送らない', () => {
  const one = (cards, name = 'X') => toCloudDecks({ active: 0, slots: [{ name, cards }] }, { knownCards: null, presets: [] });
  assert.deepEqual(one({ a: 99 }).slots[0], { name: 'X', list: { a: 99 } });
  assert.equal(one({ a: 100 }).slots[0], null);
  assert.deepEqual(one({ a: 100 }).problems, [{ slot: 0, name: 'X', reason: 'カードの枚数が正しくありません' }]);
  assert.deepEqual(one({ a: 99, b: 99, c: 99, d: 3 }).slots[0].list, { a: 99, b: 99, c: 99, d: 3 }, '合計300枚まで');
  assert.equal(one({ a: 99, b: 99, c: 99, d: 4 }).problems[0].reason, 'デッキの枚数が正しくありません', '301枚');
  for (const bad of [-1, 1.5, '2', null, true]) {
    assert.equal(one({ a: 2, b: bad }).problems[0]?.reason, 'カードの枚数が正しくありません', JSON.stringify(bad));
  }
  assert.deepEqual(one({ a: 2, b: 0 }).slots[0].list, { a: 2 }, '0枚は入っていないのと同じ');
  assert.equal(one({}).slots[0], null, 'カードがない枠は送らない（問題でもない）');
  assert.deepEqual(one({}).problems, []);
  const unknown = toCloudDecks({ active: 0, slots: [{ name: 'X', cards: { nope: 1 } }] }, RULES);
  assert.equal(unknown.problems[0].reason, '知らないカードが入っています');
  // 壊れた枠（L8）
  const broken = toCloudDecks({ active: 0, slots: ['x', { name: 'Y', cards: [1, 2] }, { name: 'Z' }, null] }, RULES);
  assert.deepEqual(broken.slots, [null, null, null, null]);
  assert.equal(broken.problems.length, 3);
  assert.equal(toCloudDecks({ active: 0, slots: 'oops' }, RULES).slots.length, 4);
});

test('見本のまま（名前もカードも見本と同じ）の枠は送らない。名前かカードを変えたら送る', () => {
  const l = presetLocal();
  assert.deepEqual(toCloudDecks(l, RULES).slots, [null, null, null, null]);
  l.slots[1] = { name: 'デッキ2', cards: { knight: 2 } };
  l.slots[2] = { name: '城', cards: { wall: 2 } };
  l.slots[3] = { name: 'デッキ4', cards: { infantry: 4, shield: 2 } }; // 別の枠の見本は、その枠の見本ではない
  assert.deepEqual(toCloudDecks(l, RULES).slots, [
    null,
    { name: 'デッキ2', list: { knight: 2 } },
    { name: '城', list: { wall: 2 } },
    { name: 'デッキ4', list: { infantry: 4, shield: 2 } },
  ]);
});

test('active はサーバーと同じ：送らない枠を指していれば、最初に送る枠（なければ 0）', () => {
  const l = presetLocal();
  l.slots[2] = { name: '城', cards: { wall: 3 } };
  assert.equal(toCloudDecks({ ...l, active: 0 }, RULES).active, 2);
  assert.equal(toCloudDecks({ ...l, active: 2 }, RULES).active, 2);
  assert.equal(toCloudDecks({ ...presetLocal(), active: 3 }, RULES).active, 0);
  assert.equal(toCloudDecks({ ...l, active: 9 }, RULES).active, 2);
});

test('サーバー → 端末：null の枠は見本。行って戻っても同じ', () => {
  const set = parseCloudDeckSet({ ok: true, active: 1, revision: 7, slots: [null, { name: 'ドラゴン', list: { giant: 2 } }] });
  assert.deepEqual(fromCloudDecks(set, PRESETS), {
    active: 1,
    slots: [
      { name: 'デッキ1', cards: PRESETS[0] },
      { name: 'ドラゴン', cards: { giant: 2 } },
      { name: 'デッキ3', cards: PRESETS[2] },
      { name: 'デッキ4', cards: PRESETS[3] },
    ],
  });
  const local = {
    active: 3,
    slots: [
      { name: 'A', cards: { infantry: 2 } },
      { name: 'B', cards: { knight: 1 } },
      { name: 'C', cards: { shield: 4 } },
      { name: 'D', cards: { heal: 3 } },
    ],
  };
  assert.ok(sameLocalDecks(fromCloudDecks(toCloudDecks(local, RULES), PRESETS), local));
});

test('サーバーの返事の異常：形が違えば読まない・おかしな枠は null', () => {
  assert.equal(parseCloudDeckSet({ ok: false, reason: 'x' }), null);
  assert.equal(parseCloudDeckSet({ ok: true, slots: 'x', revision: 1 }), null);
  assert.equal(parseCloudDeckSet({ ok: true, slots: [], revision: '1' }), null);
  assert.equal(parseCloudDeckSet({ ok: true, slots: [], revision: -1 }), null);
  assert.equal(parseCloudDeckSet({ ok: true, slots: [], revision: 1.5 }), null);
  assert.equal(parseCloudDeckSet(null), null);
  assert.equal(parseCloudDeckSet([]), null);
  const s = parseCloudDeckSet({
    ok: true,
    active: 7,
    revision: 3,
    slots: [{ name: 1, list: {} }, { name: 'x', list: { a: -1 } }, { name: 'y', list: { a: 2, b: 'z' } }, 'q', { name: 'extra', list: { a: 1 } }],
  });
  assert.deepEqual(s, { active: 0, revision: 3, slots: [null, null, { name: 'y', list: { a: 2 } }, null] });
});

test('同期の記録の異常：壊れていれば null、足りない項目は既定値', () => {
  assert.equal(parseSyncMeta(null), null);
  assert.equal(parseSyncMeta(''), null);
  assert.equal(parseSyncMeta('{'), null);
  assert.equal(parseSyncMeta('null'), null);
  assert.equal(parseSyncMeta('[1]'), null);
  assert.equal(parseSyncMeta('"text"'), null);
  assert.deepEqual(parseSyncMeta('{"userId":"u1","revision":3,"dirty":true}'), { userId: 'u1', revision: 3, dirty: true });
  assert.deepEqual(parseSyncMeta('{"dirty":"yes"}'), { userId: '', revision: 0, dirty: false });
  assert.deepEqual(parseSyncMeta('{"userId":5,"revision":-2}'), { userId: '', revision: 0, dirty: false });
  assert.deepEqual(parseSyncMeta('{"userId":"u","revision":1.5}'), { userId: 'u', revision: 0, dirty: false });
});

test('import するか・put するか：baseRevision は「このタブが合わせた revision」。まだなければ get から（H2）', () => {
  const m = (userId, dirty) => ({ userId, revision: 5, dirty });
  assert.equal(planDeckSync(null, 'u1', 'start', null), 'import');
  assert.equal(planDeckSync(m('', true), 'u1', 'push', 5), 'import');
  assert.equal(planDeckSync(m('u0', false), 'u1', 'start', 5), 'import', '別のアカウントは初めて');
  assert.equal(planDeckSync(m('u1', false), 'u1', 'start', 5), 'get');
  assert.equal(planDeckSync(m('u1', true), 'u1', 'push', 5), 'put');
  assert.equal(planDeckSync(m('u1', true), 'u1', 'push', null), 'get', 'このタブはまだ合わせていない');
  assert.equal(planDeckSync(m('u1', false), 'u1', 'push', 5), 'get');
});

test('get のあと：新しければ入れる・未送信があれば競合・古ければ取り込み直し', () => {
  const m = (revision, dirty) => ({ userId: 'u1', revision, dirty });
  assert.equal(decideAfterGet(m(3, false), 4), 'apply');
  assert.equal(decideAfterGet(m(3, true), 4), 'conflict');
  assert.equal(decideAfterGet(m(3, true), 3), 'push');
  assert.equal(decideAfterGet(m(3, false), 3), 'none');
  assert.equal(decideAfterGet(m(3, false), 0), 'reimport');
});

test('競合の見分け（L2）：同じ内容なら競合と言わない・届かなかった自分の送信なら送り直す', () => {
  const a = { active: 0, slots: [{ name: 'A', list: { x: 1 } }, null, null, null] };
  const b = { active: 0, slots: [{ name: 'B', list: { x: 1 } }, null, null, null] };
  const c = { active: 0, slots: [{ name: 'C', list: { x: 1 } }, null, null, null] };
  assert.equal(resolveNewerCloud(a, a, null), 'adopt');
  assert.equal(resolveNewerCloud(a, b, b), 'retry');
  assert.equal(resolveNewerCloud(a, b, c), 'conflict');
  assert.equal(resolveNewerCloud(a, b, null), 'conflict');
});

test('取り込みの返事（H1）：変えていなければ入れる、変えていても送ったとおりなら残して送る、違えば控えて読み込む', () => {
  const sent = { slots: [{ name: 'A', list: { x: 1 } }, null, null, null] };
  assert.equal(decideAfterImport(sent, sent, false), 'apply');
  assert.equal(decideAfterImport(sent, { slots: [{ name: 'A', list: { x: 1 } }, null, null, null] }, true), 'keepAndPush');
  assert.equal(decideAfterImport(sent, { slots: [{ name: 'Z', list: { y: 1 } }, { name: 'A', list: { x: 1 } }, null, null] }, true), 'conflict');
});

test('put の返事：保存・競合（200 の conflict でも 409 でも）・断り', () => {
  const ok = classifyPutResult(200, { ok: true, active: 0, slots: [null, null, null, null], revision: 4 });
  assert.equal(ok.kind, 'saved');
  assert.equal(ok.set.revision, 4);
  assert.deepEqual(classifyPutResult(200, { ok: false, conflict: true, revision: 6 }), { kind: 'conflict', revision: 6 });
  assert.deepEqual(classifyPutResult(409, null), { kind: 'conflict', revision: null });
  assert.deepEqual(classifyPutResult(200, { ok: false, reason: '知らないカードが入っています' }), {
    kind: 'rejected',
    reason: '知らないカードが入っています',
  });
  assert.deepEqual(classifyPutResult(500, 'x'), { kind: 'rejected', reason: 'サーバーが受け付けませんでした' });
});

test('put のあと、サーバーが直した名前だけ写す。使用中の枠が変わったら一言（L7）', () => {
  const local = { active: 2, slots: [{ name: 'a\u0001b', cards: { x: 1 } }, { name: 'B', cards: { x: 1 } }, { name: 'デッキ3', cards: {} }, { name: 'D', cards: {} }] };
  const saved = { active: 0, slots: [{ name: 'a b', list: { x: 1 } }, { name: 'B', list: { x: 1 } }, null, null] };
  const r = reflectSavedNames(local, saved);
  assert.equal(r.slots[0].name, 'a b');
  assert.equal(r.active, 2, '送らなかった枠を使っていても、使用中の枠は動かさない');
  assert.equal(reflectSavedNames(r, saved), null);
  assert.equal(activeChangeNote({ active: 0, slots: [] }, { active: 1, slots: [{}, { name: '竜' }] }), '使用中のデッキは「竜」になりました');
  assert.equal(activeChangeNote({ active: 1, slots: [] }, { active: 1, slots: [] }), null);
});

test('控え（M1・L5）：種類ごとに最新3つ。同じミリ秒・時計の戻りでも上書きせず、いつも一番新しい', () => {
  assert.equal(DECK_BACKUP_KEEP, 3);
  const k = (t, p) => deckBackupKey(t, p);
  assert.equal(k(1234), `${DECK_BACKUP_PREFIX}0000000001234`);
  assert.ok(k(999) < k(1000));
  assert.deepEqual(planDeckBackup([], 100), { key: k(100), remove: [] });
  assert.deepEqual(planDeckBackup([k(100)], 100), { key: k(101), remove: [] }, '同じミリ秒');
  assert.deepEqual(planDeckBackup([k(500)], 100), { key: k(501), remove: [] }, '時計が戻った');
  assert.deepEqual(planDeckBackup([k(30), k(10), k(20), 'castlefield_v2_save_v1'], 100), { key: k(100), remove: [k(10)] });
  // 競合の控えは別に数える：ふつうの控えがいくつ増えても消えない
  const c = (t) => k(t, DECK_CONFLICT_BACKUP_PREFIX);
  const keys = [c(1), k(10), k(20), k(30)];
  assert.deepEqual(planDeckBackup(keys, 100).remove, [k(10)]);
  assert.deepEqual(planDeckBackup(keys, 100, DECK_CONFLICT_BACKUP_PREFIX), { key: c(100), remove: [] });
  assert.equal(latestBackupKey(keys, DECK_BACKUP_PREFIX), k(30));
  assert.equal(latestBackupKey(keys, 'none_'), null);
  assert.equal(hasAnyCards([{ name: 'A', cards: {} }, { name: 'B', cards: { x: 0 } }]), false);
  assert.equal(hasAnyCards([{ name: 'A', cards: { x: 1 } }]), true);
  assert.equal(hasAnyCards('x'), false);
});

// ---------------------------------------------------------------- 流れ（偽物のサーバー・localStorage）

/** decks.rs と同じ決まりの小さなサーバー（本人確認・put の競合・import の空き枠） */
function fakeServer() {
  const users = new Map();
  const s = { online: true, dropNextReply: false, calls: [], gates: [] };
  const deckOf = (uid) => {
    if (!users.has(uid)) users.set(uid, { active: 0, slots: [null, null, null, null], revision: 0 });
    return users.get(uid);
  };
  const clean = (body) => {
    const out = [];
    for (let i = 0; i < 4; i += 1) {
      const d = body.slots[i] ?? null;
      if (!d) {
        out.push(null);
        continue;
      }
      let total = 0;
      for (const [c, n] of Object.entries(d.list)) {
        if (!Number.isInteger(n) || n < 1 || n > 99) return { reason: 'カードの枚数が正しくありません' };
        if (!CARDS.has(c)) return { reason: '知らないカードが入っています' };
        total += n;
      }
      if (total < 1 || total > 300) return { reason: 'デッキの枚数が正しくありません' };
      out.push({ name: d.name, list: { ...d.list } });
    }
    const first = out.findIndex(Boolean);
    const active = out[body.active] ? body.active : Math.max(0, first);
    return { active, slots: out };
  };
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const reply = (json) => {
    if (s.dropNextReply) {
      s.dropNextReply = false;
      throw new Error('サーバーにつながりません');
    }
    return { status: 200, json: structuredClone(json) };
  };
  const step = async (name, id) => {
    s.calls.push(name);
    const gate = s.gates.shift();
    if (gate) await gate;
    if (!s.online) throw new Error('サーバーにつながりません');
    if (!id || !id.secret) return { status: 403, json: { ok: false, reason: '本人確認ができませんでした' } };
    return null;
  };
  s.api = {
    async get(id) {
      const e = await step('get', id);
      if (e) return e;
      return reply({ ok: true, ...deckOf(id.userId) });
    },
    async put(id, body) {
      const e = await step(`put@${body.baseRevision}`, id);
      if (e) return e;
      const cur = deckOf(id.userId);
      const c = clean(body);
      if (c.reason) return reply({ ok: false, reason: c.reason });
      if (body.baseRevision !== cur.revision) return reply({ ok: false, conflict: true, revision: cur.revision, reason: 'ほかの端末でデッキが変わっています' });
      const next = { active: c.active, slots: c.slots, revision: cur.revision + 1 };
      users.set(id.userId, next);
      return reply({ ok: true, ...next });
    },
    async import(id, body) {
      const e = await step('import', id);
      if (e) return e;
      const cur = deckOf(id.userId);
      const c = clean(body);
      if (c.reason) return reply({ ok: false, reason: c.reason });
      const hadAny = cur.slots.some(Boolean);
      const slots = cur.slots.slice();
      let imported = 0;
      let skipped = 0;
      let firstPlaced = null;
      c.slots.forEach((d, i) => {
        if (!d || slots.some((x) => x && same(x, d))) return;
        const free = slots.findIndex((x) => !x);
        if (free < 0) {
          skipped += 1;
          return;
        }
        slots[free] = d;
        imported += 1;
        if (i === c.active) firstPlaced = free;
      });
      let out = cur;
      if (imported > 0) {
        const act = hadAny ? cur.active : (firstPlaced ?? Math.max(0, slots.findIndex(Boolean)));
        out = { active: act, slots, revision: cur.revision + 1 };
        users.set(id.userId, out);
      }
      return reply({ ok: true, ...out, imported: imported > 0, skipped });
    },
  };
  s.deck = (uid) => deckOf(uid);
  s.setDeck = (uid, d) => users.set(uid, d);
  return s;
}

function fakeStorage() {
  const m = new Map();
  return {
    map: m,
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
    key: (i) => Array.from(m.keys())[i] ?? null,
    get length() {
      return m.size;
    },
  };
}

/** 1つのタブ（端末のデッキ・お財布の場所・同期） */
function fakeTab(server, storage, opts = {}) {
  const t = {
    local: opts.local ?? presetLocal(),
    mode: opts.mode ?? 'server',
    identity: opts.identity === undefined ? { userId: 'u1', secret: 's1' } : opts.identity,
    rules: opts.rules === undefined ? RULES : opts.rules,
    statuses: [],
    reloaded: 0,
    clock: 1_000_000,
  };
  t.sync = createDeckSync({
    storage,
    api: server.api,
    loadIdentity: () => t.identity,
    isServerMode: () => t.mode === 'server',
    rules: () => t.rules,
    getLocal: () => t.local,
    setLocal: (n) => {
      t.local = structuredClone(n);
    },
    reloadLocal: () => {
      t.reloaded += 1;
      if (opts.shared) t.local = structuredClone(opts.shared());
    },
    setStatus: (s) => t.statuses.push(s),
    now: () => (t.clock += 1),
    pushDelayMs: 1,
  });
  t.status = () => t.statuses[t.statuses.length - 1];
  /** 端末でデッキを変える（ストアの saveDecks と同じ） */
  t.edit = (fn) => {
    t.local = structuredClone(t.local);
    fn(t.local);
    t.sync.noteEdit();
  };
  return t;
}

const meta = (storage) => parseSyncMeta(storage.getItem(DECK_SYNC_KEY));
const backups = (storage, prefix = DECK_BACKUP_PREFIX) => Array.from(storage.map.keys()).filter((k) => k.startsWith(prefix)).sort();
async function settle(tab) {
  for (let i = 0; i < 50; i += 1) {
    await new Promise((r) => setTimeout(r, 3));
    const d = tab.sync.debugState();
    if (!d.pending && !d.running) return;
  }
  throw new Error('同期が終わらない');
}
function gate(server) {
  let open;
  server.gates.push(new Promise((r) => (open = r)));
  return () => open();
}

test('流れ：初めては import（見本は送らない）→ 変えたら put → 別の端末は同じデッキ', async () => {
  const server = fakeServer();
  const sa = fakeStorage();
  const A = fakeTab(server, sa);
  await A.sync.sync('start');
  assert.deepEqual(server.calls, ['import']);
  assert.deepEqual(server.deck('u1').slots, [null, null, null, null], '見本のままの枠は送らない');
  assert.deepEqual(meta(sa), { userId: 'u1', revision: 0, dirty: false });
  assert.equal(backups(sa).length, 0, '端末を置き換えていないので控えはとらない');
  assert.equal(A.status().status, 'saved');

  A.edit((l) => (l.slots[0] = { name: 'Aのデッキ', cards: { infantry: 5 } }));
  assert.equal(A.status().status, 'saving');
  assert.equal(meta(sa).dirty, true);
  await settle(A);
  assert.deepEqual(server.calls, ['import', 'put@0']);
  assert.deepEqual(server.deck('u1').slots[0], { name: 'Aのデッキ', list: { infantry: 5 } });
  assert.deepEqual(meta(sa), { userId: 'u1', revision: 1, dirty: false });
  assert.equal(A.status().message, 'クラウドに保存済み');

  const sb = fakeStorage();
  const B = fakeTab(server, sb);
  await B.sync.sync('start');
  assert.deepEqual(B.local.slots[0], { name: 'Aのデッキ', cards: { infantry: 5 } });
  assert.deepEqual(B.local.slots[1], { name: 'デッキ2', cards: PRESETS[1] });
  assert.equal(backups(sb).length, 1, '置き換える前の端末のデッキを控えにとる');
});

test('流れ：端末保存のとき・data がないとき・ゲストがいないときは通信しない（M3・L6）', async () => {
  const server = fakeServer();
  const s1 = fakeStorage();
  const L = fakeTab(server, s1, { mode: 'local' });
  L.edit((l) => (l.slots[0].name = '端末だけ'));
  await L.sync.sync('start');
  await settle(L);
  assert.deepEqual(server.calls, []);
  assert.equal(meta(s1).dirty, true, '未送信のしるしだけ残す');

  const N = fakeTab(server, fakeStorage(), { rules: null });
  await N.sync.sync('start');
  assert.deepEqual(server.calls, []);

  const G = fakeTab(server, fakeStorage(), { identity: null });
  await G.sync.sync('start');
  assert.deepEqual(server.calls, [], 'ゲストを作らない');
  assert.equal(G.status().status, 'error');
});

test('流れ：2つのタブ（H2）。古いタブの put は競合になり、控えをとってから読み込む。相手の変更を消さない', async () => {
  const server = fakeServer();
  const st = fakeStorage();
  const T1 = fakeTab(server, st);
  await T1.sync.sync('start');
  const T2 = fakeTab(server, st);
  await T2.sync.sync('start');
  T1.edit((l) => (l.slots[0] = { name: 'タブ1', cards: { infantry: 3 } }));
  await settle(T1);
  T2.edit((l) => (l.slots[1] = { name: 'タブ2', cards: { knight: 1 } }));
  await settle(T2);
  assert.ok(server.calls.includes('put@0'));
  assert.equal(server.calls.filter((c) => c === 'put@0').length, 2, 'タブ2 は自分が合わせた revision で送る');
  assert.deepEqual(server.deck('u1').slots[0], { name: 'タブ1', list: { infantry: 3 } }, 'タブ1 の変更は消えない');
  assert.equal(T2.status().status, 'conflict');
  assert.equal(T2.status().message, DECK_CONFLICT_MESSAGE);
  assert.equal(T2.local.slots[0].name, 'タブ1');
  const cb = backups(st, DECK_CONFLICT_BACKUP_PREFIX);
  assert.equal(cb.length, 1);
  assert.equal(JSON.parse(st.getItem(cb[0])).slots[1].name, 'タブ2', '競合の控えに、タブ2 の内容');
});

test('流れ：ほかのタブが書いたら読み直す（storage イベント）。そのあとの put は競合しない', async () => {
  const server = fakeServer();
  const st = fakeStorage();
  let shared = presetLocal();
  const T1 = fakeTab(server, st);
  const T2 = fakeTab(server, st, { shared: () => shared });
  await T1.sync.sync('start');
  await T2.sync.sync('start');
  T1.edit((l) => (l.slots[0] = { name: 'タブ1', cards: { infantry: 3 } }));
  await settle(T1);
  shared = T1.local;
  T2.sync.storageChanged('castlefield_v2_save_v1', 'castlefield_v2_save_v1');
  T2.sync.storageChanged(DECK_SYNC_KEY, 'castlefield_v2_save_v1');
  T2.sync.storageChanged('unrelated', 'castlefield_v2_save_v1');
  assert.equal(T2.reloaded, 2);
  assert.equal(T2.sync.debugState().tabRevision, 1);
  T2.edit((l) => (l.slots[1] = { name: 'タブ2', cards: { knight: 1 } }));
  await settle(T2);
  assert.equal(T2.status().status, 'saved');
  assert.equal(server.deck('u1').slots[0].name, 'タブ1');
  assert.equal(server.deck('u1').slots[1].name, 'タブ2');
});

test('流れ：取り込み中に変えた（H1）。送ったとおりなら端末を残して送る', async () => {
  const server = fakeServer();
  const st = fakeStorage();
  const A = fakeTab(server, st, { local: { ...presetLocal(), slots: [{ name: '最初', cards: { infantry: 2 } }, ...presetLocal().slots.slice(1)] } });
  const open = gate(server);
  const p = A.sync.sync('start');
  A.edit((l) => (l.slots[0] = { name: '取り込み中に変えた', cards: { infantry: 3 } }));
  open();
  await p;
  assert.equal(A.local.slots[0].name, '取り込み中に変えた', '編集は戻らない');
  assert.equal(meta(st).userId, 'u1', '取り込みが通ったら、合わせた記録は書く');
  await settle(A);
  assert.deepEqual(server.calls, ['import', 'put@1']);
  assert.equal(server.deck('u1').slots[0].name, '取り込み中に変えた');
  assert.deepEqual(meta(st), { userId: 'u1', revision: 2, dirty: false });
});

test('流れ：取り込み中に変えた（H1）。サーバーに別のデッキもあれば、今の端末を控えてから読み込む', async () => {
  const server = fakeServer();
  server.setDeck('u1', { active: 0, slots: [{ name: 'ほかの端末', list: { hero: 1 } }, null, null, null], revision: 4 });
  const st = fakeStorage();
  const A = fakeTab(server, st, { local: { ...presetLocal(), slots: [{ name: '最初', cards: { infantry: 2 } }, ...presetLocal().slots.slice(1)] } });
  const open = gate(server);
  const p = A.sync.sync('start');
  A.edit((l) => (l.slots[0] = { name: '取り込み中に変えた', cards: { infantry: 3 } }));
  open();
  await p;
  assert.equal(A.status().status, 'conflict');
  assert.equal(A.status().message, DECK_INFLIGHT_MESSAGE);
  assert.equal(A.local.slots[0].name, 'ほかの端末');
  assert.equal(A.local.slots[1].name, '最初');
  const cb = backups(st, DECK_CONFLICT_BACKUP_PREFIX);
  assert.equal(JSON.parse(st.getItem(cb[0])).slots[0].name, '取り込み中に変えた', '変えた内容は控えに');
  await settle(A);
});

test('流れ：同期の途中でアカウントが変わったら、何も書かずにやめる（H3）。reset は記録を消し、控えは残す', async () => {
  const server = fakeServer();
  const st = fakeStorage();
  const A = fakeTab(server, st);
  await A.sync.sync('start');
  st.setItem(`${DECK_BACKUP_PREFIX}0000000000001`, JSON.stringify({ active: 0, slots: [{ name: 'x', cards: { a: 1 } }] }));
  server.setDeck('u1', { active: 0, slots: [{ name: 'サーバー', list: { hero: 1 } }, null, null, null], revision: 9 });
  const before = structuredClone(A.local);
  const metaBefore = meta(st);
  const open = gate(server);
  const p = A.sync.sync('start');
  A.identity = { userId: 'u2', secret: 's2' }; // 引き継ぎで別のゲストになった
  open();
  await p;
  assert.deepEqual(A.local, before);
  assert.deepEqual(meta(st), metaBefore);
  A.sync.reset();
  assert.equal(st.getItem(DECK_SYNC_KEY), null);
  assert.equal(backups(st).length, 1, '控えは残す');
  assert.equal(A.status().status, 'idle');
});

test('流れ：端末保存に切りかえたら、動いている同期の結果を捨てる（M5）', async () => {
  const server = fakeServer();
  const st = fakeStorage();
  const A = fakeTab(server, st);
  await A.sync.sync('start');
  server.setDeck('u1', { active: 1, slots: [null, { name: 'サーバー', list: { hero: 1 } }, null, null], revision: 3 });
  const open = gate(server);
  const p = A.sync.sync('start');
  A.mode = 'local';
  A.sync.cancel();
  open();
  await p;
  assert.equal(A.local.slots[1].name, 'デッキ2');
  assert.equal(meta(st).revision, 0);
  assert.equal(A.status().status, 'idle');
  // 端末保存で変えても送らない
  A.edit((l) => (l.slots[0].name = 'ローカル'));
  await settle(A);
  assert.deepEqual(server.calls, ['import', 'get']);
});

test('流れ：控え（M1）は置き換える直前だけ・同じなら重ねない・競合の控えは押し出されない', async () => {
  const server = fakeServer();
  const st = fakeStorage();
  const A = fakeTab(server, st, { local: { ...presetLocal(), slots: [{ name: '端末', cards: { infantry: 2 } }, ...presetLocal().slots.slice(1)] } });
  await A.sync.sync('start'); // 取り込み：送ったとおりなので置き換えない
  assert.equal(backups(st).length, 0);
  // 競合の控えを1つ
  server.setDeck('u1', { ...server.deck('u1'), slots: [{ name: '他', list: { hero: 1 } }, null, null, null], revision: 5 });
  A.edit((l) => (l.slots[1] = { name: '自分', cards: { knight: 1 } }));
  await settle(A);
  assert.equal(backups(st, DECK_CONFLICT_BACKUP_PREFIX).length, 1);
  // ほかの端末の更新を何度も読み込む（ふつうの控え）
  for (let i = 0; i < 5; i += 1) {
    server.setDeck('u1', { active: 0, slots: [{ name: `他${i}`, list: { hero: 1 } }, null, null, null], revision: 10 + i });
    await A.sync.sync('start');
  }
  assert.equal(backups(st).length, 3, 'ふつうの控えは最新3つ');
  assert.equal(backups(st, DECK_CONFLICT_BACKUP_PREFIX).length, 1, '競合の控えは残る');
  // 同じ内容をもう一度読む：置き換えないので控えも増えない
  const keys = backups(st);
  await A.sync.sync('start');
  assert.deepEqual(backups(st), keys);
});

test('流れ：サーバーが断る・決まりに合わない枠は送らない（端末はそのまま、未送信も残す）', async () => {
  const server = fakeServer();
  const st = fakeStorage();
  const A = fakeTab(server, st);
  await A.sync.sync('start');
  A.edit((l) => (l.slots[0] = { name: 'へん', cards: { notACard: 1 } }));
  await settle(A);
  assert.deepEqual(server.calls, ['import'], '送る前に止める');
  assert.equal(A.status().message, '保存できませんでした：へん：知らないカードが入っています');
  assert.equal(A.local.slots[0].name, 'へん');
  assert.equal(meta(st).dirty, true);
});

test('流れ：つながらない → 端末で続け、次に変えたときに送る。読めないときの文は「読めませんでした」（L4）', async () => {
  const server = fakeServer();
  const st = fakeStorage();
  const A = fakeTab(server, st);
  await A.sync.sync('start');
  server.online = false;
  await A.sync.sync('start');
  assert.equal(A.status().message, 'クラウドのデッキを読めませんでした：サーバーにつながりません（この端末のデッキで続けます）');
  A.edit((l) => (l.slots[0].name = 'オフライン中'));
  await settle(A);
  assert.equal(A.status().message, '保存できませんでした：サーバーにつながりません（この端末には残っています）');
  assert.equal(meta(st).dirty, true);
  server.online = true;
  A.edit((l) => (l.slots[0].name = 'つながった'));
  await settle(A);
  assert.equal(A.status().status, 'saved');
  assert.equal(server.deck('u1').slots[0].name, 'つながった');
});

test('流れ：返事が届かなかった保存（L2）。自分の保存とみなし、競合と言わずに送り直す', async () => {
  const server = fakeServer();
  const st = fakeStorage();
  const A = fakeTab(server, st);
  await A.sync.sync('start');
  server.dropNextReply = true;
  A.edit((l) => (l.slots[0].name = '一回目'));
  await settle(A);
  assert.equal(server.deck('u1').slots[0].name, '一回目', 'サーバーには入っている');
  assert.equal(A.status().status, 'error');
  A.edit((l) => (l.slots[0].name = '二回目'));
  await settle(A);
  assert.equal(A.status().status, 'saved', '競合と言わない');
  assert.equal(server.deck('u1').slots[0].name, '二回目');
  assert.equal(backups(st, DECK_CONFLICT_BACKUP_PREFIX).length, 0);

  // 次の起動（メモリなし）：サーバーの内容が端末と同じなら、競合にしない
  server.dropNextReply = true;
  A.edit((l) => (l.slots[0].name = '三回目'));
  await settle(A);
  const A2 = fakeTab(server, st, { local: structuredClone(A.local) });
  await A2.sync.sync('start');
  assert.equal(A2.status().status, 'saved');
  assert.deepEqual(meta(st), { userId: 'u1', revision: server.deck('u1').revision, dirty: false });
});

test('流れ：ページを閉じるとき、待っている送信を keepalive で送る（L3）', async () => {
  const server = fakeServer();
  const st = fakeStorage();
  const A = fakeTab(server, st);
  await A.sync.sync('start');
  let keepalive = null;
  const put = server.api.put;
  server.api.put = (id, body, k) => {
    keepalive = k;
    return put(id, body);
  };
  A.sync.debugState();
  A.edit((l) => (l.slots[0].name = '閉じる前'));
  A.sync.flushOnHide();
  assert.equal(A.sync.debugState().pending, false);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(keepalive, true);
  assert.equal(server.deck('u1').slots[0].name, '閉じる前');
});

test('流れ：サーバーの方が新しく、使用中の枠が変わったら一言（L7）', async () => {
  const server = fakeServer();
  const st = fakeStorage();
  const A = fakeTab(server, st);
  await A.sync.sync('start');
  server.setDeck('u1', { active: 2, slots: [null, null, { name: '城', list: { wall: 3 } }, null], revision: 2 });
  await A.sync.sync('start');
  assert.equal(A.local.active, 2);
  assert.equal(A.status().message, 'クラウドに保存済み 使用中のデッキは「城」になりました');
});
