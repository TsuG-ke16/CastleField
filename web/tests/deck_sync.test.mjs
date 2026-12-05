// マイデッキとクラウドのデッキを合わせる部品。Node 22.18 以上（.ts をそのまま読む）
// - 純粋な判断と形の変換（src/engine/deckSync.ts）
// - 流れ（src/engine/deckSyncRunner.ts）：fetch と localStorage の代わりに偽物（decks.rs と同じ決まりの小さなサーバー、
//   タブごとに storage イベントが届く localStorage）を渡して確かめる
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
  DECK_TAB_BACKUP_PREFIX,
  DECK_CONFLICT_MESSAGE,
  DECK_INFLIGHT_MESSAGE,
  DECK_NO_BACKUP_MESSAGE,
  DECK_NAME_MAX,
  DECK_SLOT_COUNT,
  DECK_SLOT_PRESETS,
  DECK_SYNC_KEY,
  DECK_TAB_MESSAGE,
  DECK_TOTAL_MAX,
  activeChangeNote,
  classifyPutResult,
  cleanDeckName,
  decideAfterGet,
  decideAfterImport,
  deckBackupKey,
  fromCloudDecks,
  hasAnyCards,
  hasUnsentChanges,
  isPresetSlot,
  latestBackupKey,
  markPresetSlots,
  parseCloudDeckSet,
  parseDeckBackup,
  parseSyncMeta,
  planDeckBackup,
  planDeckSync,
  reflectSavedNames,
  resolveNewerCloud,
  sameLocalDecks,
  sortDeckBackups,
  toCloudDecks,
  unknownCardIds,
} from '../src/engine/deckSync.ts';
import { createDeckSync, DECK_LINEAGE_KEY, lineageIncludes } from '../src/engine/deckSyncRunner.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CARDS = new Set(['infantry', 'knight', 'fireball', 'shield', 'heal', 'giant', 'hero', 'wall']);
const PRESETS = [{ infantry: 4, shield: 2 }, { knight: 3 }, { wall: 2 }, { heal: 2 }];
const RULES = { knownCards: CARDS, presets: PRESETS };
/** 起動直後の端末：4枠とも見本のまま（印つき） */
const presetLocal = () => ({
  active: 0,
  slots: PRESETS.map((p, i) => ({ name: `デッキ${i + 1}`, cards: { ...p }, preset: DECK_SLOT_PRESETS[i] })),
});
const deck = (name, cards) => ({ name, cards });
const meta0 = (over = {}) => ({ userId: 'u1', revision: 5, synced: null, storedBase: null, unconfirmed: null, legacyDirty: false, ...over });

// ================================================================ 純粋な部品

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

test('名前：制御文字→空白・前後の空白を取る・24文字まで（サーバーと同じ順）。空なら「デッキN」。対のないサロゲートは置き換え', () => {
  assert.equal(cleanDeckName('あ'.repeat(25), 0), 'あ'.repeat(24));
  assert.equal(cleanDeckName('あ'.repeat(24), 0), 'あ'.repeat(24));
  assert.equal(cleanDeckName('😀'.repeat(25), 0), '😀'.repeat(24), '文字はコードポイントで数える（Rust の chars と同じ）');
  assert.equal(cleanDeckName('\u0000\u0007\n\t', 2), 'デッキ3', '制御文字だけなら空 →「デッキN」');
  assert.equal(cleanDeckName('攻め\n守り', 0), '攻め 守り');
  assert.equal(cleanDeckName('　全角の空白　', 0), '全角の空白');
  assert.equal(cleanDeckName('﻿名前', 0), '﻿名前', 'BOM は Rust の trim では取れないので、そのまま');
  assert.equal(cleanDeckName(`${'a'.repeat(23)} b`, 0), `${'a'.repeat(23)} `, '切ったあとの空白は残る（サーバーと同じ）');
  assert.equal(cleanDeckName('a\uD800b', 0), 'a�b');
  assert.equal(cleanDeckName('\uDC00', 0), '�');
  assert.doesNotThrow(() => encodeURIComponent(cleanDeckName('x\uD83D', 0)), '送れる文字だけになる');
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
  assert.deepEqual(one({ a: 1 }, 'a'.repeat(30)).slots[0].name, 'a'.repeat(24));
  assert.equal(toCloudDecks({ active: 0, slots: [deck('X', { nope: 1 })] }, RULES).problems[0].reason, '知らないカードが入っています');
  // 壊れた枠（L8）
  const broken = toCloudDecks({ active: 0, slots: ['x', { name: 'Y', cards: [1, 2] }, { name: 'Z' }, null] }, RULES);
  assert.deepEqual(broken.slots, [null, null, null, null]);
  assert.equal(broken.problems.length, 3);
  assert.equal(toCloudDecks({ active: 0, slots: 'oops' }, RULES).slots.length, 4);
});

test('合わない枠だけは、最後に知っているクラウドの枠を送る（ほかの枠は送る。中3）', () => {
  const fallback = { active: 0, slots: [{ name: '前の内容', list: { hero: 1 } }, null, null, null] };
  const out = toCloudDecks({ active: 1, slots: [deck('へん', { nope: 1 }), deck('新しい', { knight: 2 }), deck('へん2', { nope: 2 })] }, RULES, fallback);
  assert.deepEqual(out.slots, [{ name: '前の内容', list: { hero: 1 } }, { name: '新しい', list: { knight: 2 } }, null, null]);
  assert.deepEqual(out.problems.map((p) => p.slot), [0, 2]);
  assert.deepEqual(unknownCardIds({ nope: 1, hero: 2 }, CARDS), ['nope']);
  assert.deepEqual(unknownCardIds(null, CARDS), []);
});

test('見本の印（中4・中5）：印のある枠は送らない。ただし使用中の枠は送る。印は名前とカードで移行する', () => {
  const l = presetLocal();
  assert.deepEqual(toCloudDecks({ ...l, active: 0 }, RULES).slots, [{ name: 'デッキ1', list: PRESETS[0] }, null, null, null], '使用中の見本は送る');
  assert.equal(toCloudDecks({ ...l, active: 0 }, RULES).active, 0);
  assert.deepEqual(toCloudDecks({ ...l, active: 2 }, RULES).slots, [null, null, { name: 'デッキ3', list: PRESETS[2] }, null]);
  // 印がなければ、見本と同じ中身でも送る（ユーザーが選んだもの）
  const plain = { active: 0, slots: PRESETS.map((p, i) => deck(`デッキ${i + 1}`, { ...p })) };
  assert.equal(toCloudDecks(plain, RULES).slots.filter(Boolean).length, 4);
  // 移行：名前もカードも見本と同じ枠だけに印
  const migrated = markPresetSlots(
    [deck('デッキ1', { ...PRESETS[0] }), deck('デッキ2', { knight: 2 }), deck('城', { ...PRESETS[2] }), deck('デッキ4', { ...PRESETS[3] })],
    PRESETS
  );
  assert.deepEqual(migrated.map((s) => s.preset ?? null), [DECK_SLOT_PRESETS[0], null, null, DECK_SLOT_PRESETS[3]]);
});

test('active はサーバーと同じ：送らない枠を指していれば、最初に送る枠（なければ 0）', () => {
  const l = { active: 0, slots: [deck('A', {}), deck('B', {}), deck('城', { wall: 3 }), deck('D', {})] };
  assert.equal(toCloudDecks(l, RULES).active, 2);
  assert.equal(toCloudDecks({ ...l, active: 2 }, RULES).active, 2);
  assert.equal(toCloudDecks({ ...l, active: 9 }, RULES).active, 2);
  assert.equal(toCloudDecks({ active: 3, slots: [] }, RULES).active, 0);
});

test('サーバー → 端末：null の枠は見本（印つき）。行って戻っても同じ', () => {
  const set = parseCloudDeckSet({ ok: true, active: 1, revision: 7, slots: [null, { name: 'ドラゴン', list: { giant: 2 } }] });
  assert.deepEqual(fromCloudDecks(set, PRESETS), {
    active: 1,
    slots: [
      { name: 'デッキ1', cards: PRESETS[0], preset: DECK_SLOT_PRESETS[0] },
      { name: 'ドラゴン', cards: { giant: 2 } },
      { name: 'デッキ3', cards: PRESETS[2], preset: DECK_SLOT_PRESETS[2] },
      { name: 'デッキ4', cards: PRESETS[3], preset: DECK_SLOT_PRESETS[3] },
    ],
  });
  const local = { active: 3, slots: [deck('A', { infantry: 2 }), deck('B', { knight: 1 }), deck('C', { shield: 4 }), deck('D', { heal: 3 })] };
  assert.ok(sameLocalDecks(fromCloudDecks(toCloudDecks(local, RULES), PRESETS), local));
  assert.equal(sameLocalDecks(presetLocal(), { ...presetLocal(), slots: presetLocal().slots.map(({ preset, ...r }) => r) }), false, '印も比べる');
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

test('同期の記録の異常：壊れていれば null、足りない項目は既定値。前の形（dirty）も読む', () => {
  for (const bad of [null, '', '{', 'null', '[1]', '"text"']) assert.equal(parseSyncMeta(bad), null, String(bad));
  assert.deepEqual(parseSyncMeta('{"userId":"u1","revision":3,"dirty":true}'), meta0({ revision: 3, legacyDirty: true }));
  assert.deepEqual(parseSyncMeta('{"dirty":"yes"}'), meta0({ userId: '', revision: 0 }));
  assert.deepEqual(parseSyncMeta('{"userId":5,"revision":-2,"storedBase":1.5}'), meta0({ userId: '', revision: 0 }));
  const m = parseSyncMeta(JSON.stringify({ userId: 'u', revision: 2, storedBase: 1, synced: { active: 0, slots: [{ name: 'a', list: { x: 1 } }] }, unconfirmed: 'x' }));
  assert.deepEqual(m.synced, { active: 0, slots: [{ name: 'a', list: { x: 1 } }, null, null, null] });
  assert.equal(m.storedBase, 1);
  assert.equal(m.unconfirmed, null);
});

test('import・put・get の選び方：base はアカウントも見る（低2）', () => {
  assert.equal(planDeckSync(null, 'u1', 'start', null), 'import');
  assert.equal(planDeckSync(meta0({ userId: '' }), 'u1', 'push', { userId: 'u1', revision: 5 }), 'import');
  assert.equal(planDeckSync(meta0({ userId: 'u0' }), 'u1', 'start', null), 'import', '別のアカウントは初めて');
  assert.equal(planDeckSync(meta0(), 'u1', 'start', { userId: 'u1', revision: 5 }), 'get');
  assert.equal(planDeckSync(meta0(), 'u1', 'push', { userId: 'u1', revision: 5 }), 'put');
  assert.equal(planDeckSync(meta0(), 'u1', 'push', null), 'get', 'このタブはまだ合わせていない');
  assert.equal(planDeckSync(meta0(), 'u1', 'push', { userId: 'u0', revision: 5 }), 'get', '前のアカウントの revision では送らない');
});

test('未送信あり（高1）：しるしではなく中身で決める。サーバーが同じ revision ならサーバーと、進んでいれば覚えている中身と比べる', () => {
  const A = { active: 0, slots: [{ name: 'A', list: { x: 1 } }, null, null, null] };
  const B = { active: 0, slots: [{ name: 'B', list: { x: 1 } }, null, null, null] };
  assert.equal(hasUnsentChanges(A, { ...A, revision: 5 }, meta0()), false);
  assert.equal(hasUnsentChanges(B, { ...A, revision: 5 }, meta0()), true, '記録は none でも中身が違えば送る');
  assert.equal(hasUnsentChanges(A, { ...B, revision: 6 }, meta0({ synced: A })), false);
  assert.equal(hasUnsentChanges(B, { ...A, revision: 6 }, meta0({ synced: A })), true);
  assert.equal(hasUnsentChanges(B, { ...A, revision: 6 }, meta0({ legacyDirty: true })), true, '前の形の記録');
  assert.equal(decideAfterGet(3, 4, false), 'apply');
  assert.equal(decideAfterGet(3, 4, true), 'conflict');
  assert.equal(decideAfterGet(3, 3, true), 'push');
  assert.equal(decideAfterGet(3, 3, false), 'none');
  assert.equal(decideAfterGet(3, 0, false), 'reimport');
});

test('競合の見分け（L2・中2）：同じなら採用・端末の最新なら読むだけ・元や届かなかった送信なら送り直す', () => {
  const c = (n) => ({ active: 0, slots: [{ name: n, list: { x: 1 } }, null, null, null] });
  assert.equal(resolveNewerCloud(c('A'), c('A'), {}), 'adopt');
  assert.equal(resolveNewerCloud(c('A'), c('B'), { stored: c('B') }), 'loadStored');
  assert.equal(resolveNewerCloud(c('A'), c('B'), { seen: c('B') }), 'retry');
  assert.equal(resolveNewerCloud(c('A'), c('B'), { unconfirmed: c('B') }), 'retry');
  assert.equal(resolveNewerCloud(c('A'), c('B'), { stored: c('A'), seen: c('C'), unconfirmed: c('D') }), 'conflict');
});

test('取り込みの返事（H1・低5）：並びは見ず中身で比べる', () => {
  const sent = { slots: [{ name: 'A', list: { x: 1 } }, null, { name: 'B', list: { y: 1 } }, null] };
  assert.equal(decideAfterImport(sent, sent, false), 'apply');
  assert.equal(decideAfterImport(sent, { slots: [{ name: 'A', list: { x: 1 } }, { name: 'B', list: { y: 1 } }, null, null] }, true), 'keepAndPush', '空き枠に詰めて入る');
  assert.equal(decideAfterImport(sent, { slots: [{ name: 'Z', list: { y: 1 } }, { name: 'A', list: { x: 1 } }, { name: 'B', list: { y: 1 } }, null] }, true), 'conflict');
});

test('put の返事：保存・競合（200 の conflict でも 409 でも）・断り', () => {
  const ok = classifyPutResult(200, { ok: true, active: 0, slots: [null, null, null, null], revision: 4 });
  assert.equal(ok.kind, 'saved');
  assert.equal(ok.set.revision, 4);
  assert.deepEqual(classifyPutResult(200, { ok: false, conflict: true, revision: 6 }), { kind: 'conflict', revision: 6 });
  assert.deepEqual(classifyPutResult(409, null), { kind: 'conflict', revision: null });
  assert.deepEqual(classifyPutResult(200, { ok: false, reason: '知らないカードが入っています' }), { kind: 'rejected', reason: '知らないカードが入っています' });
  assert.deepEqual(classifyPutResult(500, 'x'), { kind: 'rejected', reason: 'サーバーが受け付けませんでした' });
});

test('put のあと、サーバーが直した名前だけ写す（合わずに前の内容を送った枠は写さない）。使用中の枠が変わったら一言（L7）', () => {
  const local = { active: 2, slots: [deck('a\u0001b', { x: 1 }), deck('へん', { nope: 1 }), deck('デッキ3', {}), deck('D', {})] };
  const saved = { active: 0, slots: [{ name: 'a b', list: { x: 1 } }, { name: '前の内容', list: { hero: 1 } }, null, null] };
  const r = reflectSavedNames(local, saved, [1]);
  assert.equal(r.slots[0].name, 'a b');
  assert.equal(r.slots[1].name, 'へん');
  assert.equal(r.active, 2);
  assert.equal(reflectSavedNames(r, saved, [1]), null);
  assert.equal(activeChangeNote({ active: 0, slots: [] }, { active: 1, slots: [{}, { name: '竜' }] }), '使用中のデッキは「竜」になりました');
  assert.equal(activeChangeNote({ active: 1, slots: [] }, { active: 1, slots: [] }), null);
});

test('控え（M1・L5）：種類ごとに最新3つ。同じミリ秒・時計の戻りでも上書きせず、いつも一番新しい。一覧は新しい順', () => {
  assert.equal(DECK_BACKUP_KEEP, 3);
  const k = (t, p) => deckBackupKey(t, p);
  assert.equal(k(1234), `${DECK_BACKUP_PREFIX}0000000001234`);
  assert.ok(k(999) < k(1000));
  assert.deepEqual(planDeckBackup([], 100), { key: k(100), remove: [] });
  assert.deepEqual(planDeckBackup([k(100)], 100), { key: k(101), remove: [] }, '同じミリ秒');
  assert.deepEqual(planDeckBackup([k(500)], 100), { key: k(501), remove: [] }, '時計が戻った');
  assert.deepEqual(planDeckBackup([k(30), k(10), k(20), 'castlefield_v2_save_v1'], 100), { key: k(100), remove: [k(10)] });
  const c = (t) => k(t, DECK_CONFLICT_BACKUP_PREFIX);
  const keys = [c(1), k(10), k(20), k(30)];
  assert.deepEqual(planDeckBackup(keys, 100).remove, [k(10)], '競合の控えは別に数える');
  assert.deepEqual(planDeckBackup(keys, 100, DECK_CONFLICT_BACKUP_PREFIX), { key: c(100), remove: [] });
  assert.equal(latestBackupKey(keys, DECK_BACKUP_PREFIX), k(30));
  assert.equal(latestBackupKey(keys, 'none_'), null);
  assert.equal(hasAnyCards([deck('A', {}), deck('B', { x: 0 })]), false);
  assert.equal(hasAnyCards([deck('A', { x: 1 })]), true);
  assert.equal(hasAnyCards('x'), false);
  // 読む・並べる
  const b1 = parseDeckBackup(k(10), JSON.stringify({ at: 10, active: 1, slots: [deck('A', { x: 1 }), deck('B', { y: 2 })] }));
  assert.deepEqual(b1.decks.slots.map((s) => s.name), ['A', 'B', 'デッキ3', 'デッキ4']);
  assert.equal(b1.kind, 'backup');
  const b2 = parseDeckBackup(c(20), JSON.stringify({ at: 20, active: 0, slots: [] }));
  assert.equal(b2.kind, 'conflict');
  assert.equal(parseDeckBackup('other', '{}'), null);
  assert.equal(parseDeckBackup(k(1), '{'), null);
  assert.deepEqual(sortDeckBackups([b1, null, b2]).map((b) => b.at), [20, 10]);
});

// ================================================================ 流れ（偽物のサーバー・localStorage）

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
    async put(id, body, keepalive) {
      const e = await step(`put@${body.baseRevision}${keepalive ? '(keepalive)' : ''}${id.userId === 'u1' ? '' : `:${id.userId}`}`, id);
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
      const e = await step(`import${id.userId === 'u1' ? '' : `:${id.userId}`}`, id);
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

const SAVE_KEY = 'save';

/** 1つの端末の localStorage。タブごとの窓口を作り、書いたタブ以外に storage イベントを（あとで）届ける */
function fakeDevice() {
  const map = new Map();
  const tabs = new Set();
  const view = (owner) => ({
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => {
      map.set(k, String(v));
      for (const t of tabs) if (t !== owner) queueMicrotask(() => t.onStorage(k));
    },
    removeItem: (k) => {
      map.delete(k);
      for (const t of tabs) if (t !== owner) queueMicrotask(() => t.onStorage(k));
    },
    key: (i) => Array.from(map.keys())[i] ?? null,
    get length() {
      return map.size;
    },
  });
  return { map, tabs, view };
}

/** 1つのタブ（ストアと同じく、デッキを変えたら系譜の印 → 保存の順で localStorage に書く） */
function fakeTab(server, device, opts = {}) {
  const t = {
    mode: opts.mode ?? 'server',
    identity: opts.identity === undefined ? { userId: 'u1', secret: 's1' } : opts.identity,
    rules: opts.rules === undefined ? RULES : opts.rules,
    statuses: [],
    reloaded: 0,
    clock: opts.clock ?? 1_000_000,
    lock: opts.lock,
    delay: opts.pushDelayMs ?? 1,
  };
  t.onStorage = (k) => t.sync.storageChanged(k, SAVE_KEY);
  device.tabs.add(t);
  const st = device.view(t);
  t.storage = st;
  const stored = () => {
    const raw = st.getItem(SAVE_KEY);
    return raw ? JSON.parse(raw) : null;
  };
  t.local = stored() ?? opts.local ?? presetLocal();
  const persist = () => st.setItem(SAVE_KEY, JSON.stringify(t.local));
  if (!stored()) persist();
  t.sync = createDeckSync({
    storage: st,
    api: server.api,
    loadIdentity: () => t.identity,
    isServerMode: () => t.mode === 'server',
    rules: () => t.rules,
    getLocal: () => t.local,
    readStoredLocal: () => stored(),
    // ストアと同じく、デッキの欄だけを書く（端末に今あるほかの値はそのまま）
    setLocal: (n) => {
      t.local = structuredClone(n);
      st.setItem(SAVE_KEY, JSON.stringify({ ...(stored() ?? {}), active: n.active, slots: n.slots }));
    },
    reloadLocal: () => {
      t.reloaded += 1;
      t.local = stored();
    },
    setStatus: (s) => t.statuses.push(s),
    now: () => (t.clock += 1),
    lock: t.lock,
    get pushDelayMs() {
      return t.delay;
    },
  });
  t.status = () => t.statuses[t.statuses.length - 1];
  /** 端末でデッキを変える（ストアの saveDecks と同じ：印 → 保存） */
  t.edit = (fn) => {
    const next = structuredClone(t.local);
    fn(next);
    t.sync.noteEdit();
    t.local = next;
    persist();
  };
  t.close = () => device.tabs.delete(t);
  return t;
}

const meta = (st) => parseSyncMeta(st.getItem(DECK_SYNC_KEY));
const backups = (device, prefix = DECK_BACKUP_PREFIX) => Array.from(device.map.keys()).filter((k) => k.startsWith(prefix)).sort();
const tick = (ms = 3) => new Promise((r) => setTimeout(r, ms));
async function settle(...tabs) {
  for (let i = 0; i < 200; i += 1) {
    await tick();
    if (tabs.every((t) => !t.sync.debugState().pending && !t.sync.debugState().running)) {
      await tick();
      if (tabs.every((t) => !t.sync.debugState().pending && !t.sync.debugState().running)) return;
    }
  }
  throw new Error('同期が終わらない');
}
function gate(server) {
  let open;
  server.gates.push(new Promise((r) => (open = r)));
  return () => open();
}
/** 起動の同期と、その続き（使用中の見本の送信など）が終わるまで待つ */
async function start(tab) {
  await tab.sync.sync('start');
  await settle(tab);
}
const edit0 = (name, cards = { infantry: 3 }) => (l) => (l.slots[0] = deck(name, cards));

test('流れ：初めては import（見本は使用中だけ送る）→ 変えたら put → 別の端末は同じデッキ', async () => {
  const server = fakeServer();
  const da = fakeDevice();
  const A = fakeTab(server, da);
  await start(A);
  assert.deepEqual(server.calls, ['import', 'put@0']);
  assert.deepEqual(server.deck('u1').slots, [{ name: 'デッキ1', list: PRESETS[0] }, null, null, null], '取り込みでは見本を送らず、続けて使用中の見本だけ送る');
  assert.equal(meta(A.storage).revision, 1);
  assert.equal(backups(da).length, 0, '端末を置き換えていないので控えはとらない');
  assert.equal(A.status().status, 'saved');

  A.edit(edit0('Aのデッキ', { infantry: 5 }));
  assert.equal(A.status().status, 'saving');
  await settle(A);
  assert.deepEqual(server.calls, ['import', 'put@0', 'put@1']);
  assert.deepEqual(server.deck('u1').slots[0], { name: 'Aのデッキ', list: { infantry: 5 } });
  assert.equal(meta(A.storage).revision, 2);
  assert.equal(A.status().message, 'クラウドに保存済み');

  const db = fakeDevice();
  const B = fakeTab(server, db);
  await start(B);
  assert.deepEqual(B.local.slots[0], { name: 'Aのデッキ', cards: { infantry: 5 } });
  assert.deepEqual(B.local.slots[1], { name: 'デッキ2', cards: PRESETS[1], preset: DECK_SLOT_PRESETS[1] });
  assert.equal(backups(db).length, 1, '置き換える前の端末のデッキを控えにとる');
});

test('流れ：端末保存のとき・data がないとき・ゲストがいないときは通信しない（M3・L6）', async () => {
  const server = fakeServer();
  const L = fakeTab(server, fakeDevice(), { mode: 'local' });
  L.edit(edit0('端末だけ'));
  await start(L);
  await settle(L);
  assert.deepEqual(server.calls, []);
  const N = fakeTab(server, fakeDevice(), { rules: null });
  await start(N);
  assert.deepEqual(server.calls, []);
  const G = fakeTab(server, fakeDevice(), { identity: null });
  await start(G);
  assert.deepEqual(server.calls, [], 'ゲストを作らない');
  assert.equal(G.status().status, 'error');
});

test('流れ：記録が「同じ」でも中身が違えば送る（高1：閉じる前に送れなかった変更）', async () => {
  const server = fakeServer();
  const dev = fakeDevice();
  const A = fakeTab(server, dev);
  await start(A);
  A.delay = 60_000;
  A.edit(edit0('送る前に閉じた'));
  A.sync.cancel(); // 待っている送信は消えた（タブを閉じた）
  A.close();
  const A2 = fakeTab(server, dev);
  await start(A2);
  assert.deepEqual(server.calls, ['import', 'put@0', 'get', 'put@1']);
  assert.equal(server.deck('u1').slots[0].name, '送る前に閉じた');
});

test('PROBE A（高1）：タブ1 の put 中にタブ2 が変える → タブ2 の変更も送られ、競合と言わない', async () => {
  const server = fakeServer();
  const dev = fakeDevice();
  const T1 = fakeTab(server, dev);
  const T2 = fakeTab(server, dev);
  await start(T1);
  await start(T2);
  await settle(T1, T2);
  const open = gate(server);
  T1.edit(edit0('タブ1'));
  await tick(5); // タブ2 は読み直す。タブ1 の put は止まっている
  assert.equal(T2.local.slots[0].name, 'タブ1');
  T2.edit((l) => (l.slots[1] = deck('タブ2', { knight: 1 })));
  open();
  await settle(T1, T2);
  assert.equal(server.deck('u1').slots[0].name, 'タブ1');
  assert.equal(server.deck('u1').slots[1].name, 'タブ2');
  assert.equal(backups(dev, DECK_CONFLICT_BACKUP_PREFIX).length, 0);
  assert.notEqual(T1.status().status, 'conflict');
  assert.notEqual(T2.status().status, 'conflict');
  assert.equal(T1.local.slots[1].name, 'タブ2', 'タブ1 もあとで読み直す');
});

test('PROBE B（中2）：タブ1 が変えてすぐ閉じる（keepalive）→ タブ2 の次の変更は競合にならない', async () => {
  const server = fakeServer();
  const dev = fakeDevice();
  const T1 = fakeTab(server, dev);
  const T2 = fakeTab(server, dev);
  await start(T1);
  await start(T2);
  T1.delay = 60_000;
  T1.edit(edit0('タブ1'));
  T1.sync.flushOnHide();
  T1.close();
  await tick(10);
  assert.ok(server.calls.includes('put@1(keepalive)'));
  assert.equal(server.deck('u1').slots[0].name, 'タブ1');
  T2.edit((l) => (l.slots[1] = deck('タブ2', { knight: 1 })));
  await settle(T2);
  assert.equal(T2.status().status, 'saved');
  assert.equal(server.deck('u1').slots[0].name, 'タブ1');
  assert.equal(server.deck('u1').slots[1].name, 'タブ2');
});

test('PROBE C・C2（低2・中1）：引き継ぎのとき別のタブに送信待ち → 新しいアカウントを前の revision で上書きしない', async () => {
  const server = fakeServer();
  server.setDeck('u2', { active: 0, slots: [{ name: '新アカウントの大事なデッキ', list: { hero: 1 } }, null, null, null], revision: 1 });
  const dev = fakeDevice();
  const T1 = fakeTab(server, dev);
  const T2 = fakeTab(server, dev, { pushDelayMs: 30 });
  await start(T1);
  T1.edit(edit0('旧'));
  await settle(T1);
  await start(T2);
  T2.edit(edit0('旧アカウントの編集', { infantry: 1 }));
  // タブ1 が引き継ぐ（u2）。タブ2 には送信待ちがある
  T1.sync.reset();
  T1.identity = T2.identity = { userId: 'u2', secret: 's2' };
  await start(T1);
  await settle(T1, T2);
  assert.equal(server.deck('u2').slots[0].name, '新アカウントの大事なデッキ', '新しいアカウントのデッキは消えない');
  const cb = backups(dev, DECK_TAB_BACKUP_PREFIX);
  assert.ok(cb.some((k) => JSON.parse(dev.map.get(k)).slots[0].name === '旧アカウントの編集'), 'タブ2 の編集は控えに');
  assert.equal(T2.status().message, DECK_TAB_MESSAGE);
  assert.equal(T2.status().status, 'conflict');
  // そのあとタブ2 で変えても、新しいアカウントの最新の revision で送る
  T2.edit((l) => (l.slots[3] = deck('もう一度', { heal: 1 })));
  await settle(T2);
  assert.equal(T2.status().status, 'saved');
  assert.equal(server.deck('u2').slots[0].name, '新アカウントの大事なデッキ');
  assert.ok(server.deck('u2').slots.some((d) => d?.name === 'もう一度'));
});

test('流れ：2つのタブ（H2）。読み直していない古いタブの put は競合になり、控えをとってから読み込む', async () => {
  const server = fakeServer();
  const dev = fakeDevice();
  const T1 = fakeTab(server, dev);
  const T2 = fakeTab(server, dev, { pushDelayMs: 40 });
  await start(T1);
  await start(T2);
  await settle(T1, T2);
  // タブ1 にはタブ2 の書き込みがまだ届いていない（同じ端末でほぼ同時に変えた）
  dev.tabs.delete(T1);
  T2.edit((l) => (l.slots[1] = deck('タブ2', { knight: 1 }))); // 送信待ち（40ms）のあいだに…
  await tick(2);
  T1.edit(edit0('タブ1'));
  dev.tabs.add(T1);
  await settle(T1, T2);
  assert.equal(server.deck('u1').slots[0].name, 'タブ1', 'タブ1 の変更は消えない');
  assert.ok(
    backups(dev, DECK_TAB_BACKUP_PREFIX).some(
      (k) => JSON.parse(dev.map.get(k)).slots[1].name === 'タブ2'
    ),
    'タブ2 の内容は控えに'
  );
  assert.equal(T2.status().status, 'conflict');
});

test('流れ：取り込み中に変えた（H1）。送ったとおりなら端末を残して送る', async () => {
  const server = fakeServer();
  const dev = fakeDevice();
  const A = fakeTab(server, dev, { local: { active: 0, slots: [deck('最初', { infantry: 2 }), ...presetLocal().slots.slice(1)] } });
  const open = gate(server);
  const p = A.sync.sync('start');
  A.edit(edit0('取り込み中に変えた'));
  open();
  await p;
  assert.equal(A.local.slots[0].name, '取り込み中に変えた', '編集は戻らない');
  assert.equal(meta(A.storage).userId, 'u1', '取り込みが通ったら、合わせた記録は書く');
  await settle(A);
  assert.deepEqual(server.calls, ['import', 'put@1']);
  assert.equal(server.deck('u1').slots[0].name, '取り込み中に変えた');
});

test('流れ：取り込み中に変えた（H1）。サーバーに別のデッキもあれば、今の端末を控えてから読み込む', async () => {
  const server = fakeServer();
  server.setDeck('u1', { active: 0, slots: [{ name: 'ほかの端末', list: { hero: 1 } }, null, null, null], revision: 4 });
  const dev = fakeDevice();
  const A = fakeTab(server, dev, { local: { active: 0, slots: [deck('最初', { infantry: 2 }), ...presetLocal().slots.slice(1)] } });
  const open = gate(server);
  const p = A.sync.sync('start');
  A.edit(edit0('取り込み中に変えた'));
  open();
  await p;
  assert.equal(A.status().status, 'conflict');
  assert.equal(A.status().message, DECK_INFLIGHT_MESSAGE);
  assert.equal(A.local.slots[0].name, 'ほかの端末');
  assert.equal(A.local.slots[1].name, '最初');
  const cb = backups(dev, DECK_CONFLICT_BACKUP_PREFIX);
  assert.equal(JSON.parse(dev.map.get(cb[0])).slots[0].name, '取り込み中に変えた', '変えた内容は控えに');
  await settle(A);
});

test('流れ（中6）：put 中にまた変えたら、その変更も続けて送る', async () => {
  const server = fakeServer();
  const A = fakeTab(server, fakeDevice());
  await start(A);
  const open = gate(server);
  A.edit(edit0('一回目'));
  await tick(5);
  A.edit(edit0('二回目'));
  open();
  await settle(A);
  assert.equal(server.deck('u1').slots[0].name, '二回目');
  assert.deepEqual(server.calls, ['import', 'put@0', 'put@1', 'put@2']);
  assert.equal(A.status().status, 'saved');
});

test('流れ（中6）：get 中に変えたら、読んだ内容で黙って上書きしない（競合として控えてから読む）', async () => {
  const server = fakeServer();
  const dev = fakeDevice();
  const A = fakeTab(server, dev);
  await start(A);
  server.setDeck('u1', { active: 0, slots: [{ name: 'ほかの端末', list: { hero: 1 } }, null, null, null], revision: 7 });
  const open = gate(server);
  const p = A.sync.sync('start');
  A.edit(edit0('読んでいる間の変更'));
  open();
  await p;
  assert.equal(A.local.slots[0].name, '読んでいる間の変更', '読んだ結果をそのまま入れない');
  await settle(A);
  assert.equal(A.status().status, 'conflict');
  assert.equal(JSON.parse(dev.map.get(backups(dev, DECK_CONFLICT_BACKUP_PREFIX)[0])).slots[0].name, '読んでいる間の変更');
  assert.equal(server.deck('u1').slots[0].name, 'ほかの端末');
});

test('流れ（中6）：取り込み中にアカウントが変わったら、何も書かない', async () => {
  const server = fakeServer();
  server.setDeck('u1', { active: 0, slots: [{ name: 'サーバー', list: { hero: 1 } }, null, null, null], revision: 3 });
  const dev = fakeDevice();
  const A = fakeTab(server, dev);
  const before = structuredClone(A.local);
  const open = gate(server);
  const p = A.sync.sync('start');
  A.identity = null; // ほかのタブで「登録を外す」
  open();
  await p;
  await settle(A);
  assert.deepEqual(A.local, before);
  assert.equal(meta(A.storage), null);
  assert.equal(A.status().status, 'idle', '「保存中」のまま止めない（中1）');
});

test('流れ（中6・中1）：送信待ちのときにほかのタブが書いたら、すぐは読み直さず、あとで読み直す', async () => {
  const server = fakeServer();
  const dev = fakeDevice();
  const T1 = fakeTab(server, dev, { pushDelayMs: 30 });
  const T2 = fakeTab(server, dev);
  await start(T1);
  await start(T2);
  await settle(T1, T2);
  T1.edit((l) => (l.slots[2] = deck('タブ1', { wall: 1 })));
  await tick(2);
  assert.equal(T2.local.slots[2].name, 'タブ1', '何もしていないタブはすぐ読み直す');
  T2.edit((l) => (l.slots[3] = deck('タブ2', { heal: 1 })));
  await tick(2);
  assert.equal(T1.sync.debugState().missed, true);
  assert.equal(T1.local.slots[3].name, 'デッキ4', '送信待ちのあいだは読み直さない');
  await settle(T1, T2);
  assert.equal(T1.local.slots[3].name, 'タブ2', '終わったら読み直す');
  assert.equal(server.deck('u1').slots[2].name, 'タブ1');
  assert.equal(server.deck('u1').slots[3].name, 'タブ2');
  assert.equal(backups(dev, DECK_CONFLICT_BACKUP_PREFIX).length, 0, 'タブ2 はタブ1 の内容を含んでいるので控えはいらない');
});

test('流れ（中6・M5）：取り消したら、動いていた同期の結果を捨てる（gen）', async () => {
  const server = fakeServer();
  const A = fakeTab(server, fakeDevice());
  await start(A);
  server.setDeck('u1', { active: 1, slots: [null, { name: 'サーバー', list: { hero: 1 } }, null, null], revision: 3 });
  const open = gate(server);
  const p = A.sync.sync('start');
  A.sync.reset(); // サーバー保存のまま・同じアカウントのまま、取り消しだけ
  open();
  await p;
  assert.equal(meta(A.storage), null, '消した記録を書き戻さない');
  assert.equal(A.local.slots[1].name, 'デッキ2');
  assert.equal(A.status().status, 'idle');
  // 端末保存で変えても送らない
  A.mode = 'local';
  A.edit(edit0('ローカル'));
  await settle(A);
  assert.deepEqual(server.calls, ['import', 'put@0', 'get']);
});

test('流れ（M1・中6）：控えは置き換える直前だけ・同じなら重ねない・競合の控えは押し出されない', async () => {
  const server = fakeServer();
  const dev = fakeDevice();
  const A = fakeTab(server, dev, { local: { active: 0, slots: [deck('端末', { infantry: 2 }), ...presetLocal().slots.slice(1)] } });
  await start(A);
  assert.equal(backups(dev).length, 0);
  server.setDeck('u1', { ...server.deck('u1'), slots: [{ name: '他', list: { hero: 1 } }, null, null, null], revision: 5 });
  A.edit((l) => (l.slots[1] = deck('自分', { knight: 1 })));
  await settle(A);
  assert.equal(backups(dev, DECK_CONFLICT_BACKUP_PREFIX).length, 1);
  for (let i = 0; i < 5; i += 1) {
    server.setDeck('u1', { active: 0, slots: [{ name: `他${i}`, list: { hero: 1 } }, null, null, null], revision: 10 + i });
    await start(A);
  }
  assert.equal(backups(dev).length, 3, 'ふつうの控えは最新3つ');
  assert.equal(backups(dev, DECK_CONFLICT_BACKUP_PREFIX).length, 1, '競合の控えは残る');
  const keys = backups(dev);
  await start(A);
  assert.deepEqual(backups(dev), keys, '同じ内容を読む：置き換えないので控えも増えない');
  // 直前の控えと同じ中身なら重ねない
  const last = parseDeckBackup(keys[2], dev.map.get(keys[2]));
  A.local = structuredClone(last.decks);
  server.setDeck('u1', { active: 0, slots: [{ name: '他X', list: { hero: 1 } }, null, null, null], revision: 30 });
  await start(A);
  assert.deepEqual(backups(dev), keys);
});

test('流れ（中3）：知らないカードの枠は前の内容のまま、ほかの枠は送る', async () => {
  const server = fakeServer();
  const A = fakeTab(server, fakeDevice());
  await start(A);
  A.edit(edit0('前の内容', { hero: 1 }));
  await settle(A);
  A.edit((l) => {
    l.slots[0] = deck('へん', { notACard: 1 });
    l.slots[1] = deck('新しい', { knight: 2 });
  });
  await settle(A);
  assert.deepEqual(server.deck('u1').slots[0], { name: '前の内容', list: { hero: 1 } });
  assert.deepEqual(server.deck('u1').slots[1], { name: '新しい', list: { knight: 2 } });
  assert.equal(A.status().status, 'error');
  assert.match(A.status().message, /へん：知らないカードが入っています/);
  assert.equal(A.local.slots[0].name, 'へん', '端末はそのまま（名前も写さない）');
  // 起動し直しても（送るものはない）、合わない枠があることは言う
  const calls = server.calls.length;
  await start(A);
  assert.deepEqual(server.calls.slice(calls), ['get']);
  assert.equal(A.status().status, 'error');
  assert.match(A.status().message, /送れませんでした.*へん：知らないカードが入っています/);
});

test('流れ（中5）：使用中の見本の枠は送る。印のある別の枠に切りかえても、サーバーの使用中はずれない', async () => {
  const server = fakeServer();
  const A = fakeTab(server, fakeDevice());
  await start(A);
  A.edit((l) => (l.active = 2));
  await settle(A);
  assert.equal(server.deck('u1').active, 2);
  assert.deepEqual(server.deck('u1').slots[2], { name: 'デッキ3', list: PRESETS[2] });
});

test('流れ：つながらない → 端末で続け、次に変えたときに送る。読めないときの文は「読めませんでした」（L4）', async () => {
  const server = fakeServer();
  const A = fakeTab(server, fakeDevice());
  await start(A);
  server.online = false;
  await start(A);
  assert.equal(A.status().message, 'クラウドのデッキを読めませんでした：サーバーにつながりません（この端末のデッキで続けます）');
  A.edit(edit0('オフライン中'));
  await settle(A);
  assert.equal(A.status().message, '保存できませんでした：サーバーにつながりません（この端末には残っています）');
  server.online = true;
  A.edit(edit0('つながった'));
  await settle(A);
  assert.equal(A.status().status, 'saved');
  assert.equal(server.deck('u1').slots[0].name, 'つながった');
});

test('流れ：返事が届かなかった保存（L2・中2）。自分の保存とみなし、競合と言わずに送り直す。次の起動でも', async () => {
  const server = fakeServer();
  const dev = fakeDevice();
  const A = fakeTab(server, dev);
  await start(A);
  server.dropNextReply = true;
  A.edit(edit0('一回目'));
  await settle(A);
  assert.equal(server.deck('u1').slots[0].name, '一回目', 'サーバーには入っている');
  assert.equal(A.status().status, 'error');
  assert.ok(meta(A.storage).unconfirmed, '届かなかった送信を記録に');
  A.edit(edit0('二回目'));
  await settle(A);
  assert.equal(A.status().status, 'saved', '競合と言わない');
  assert.equal(server.deck('u1').slots[0].name, '二回目');
  assert.equal(backups(dev, DECK_CONFLICT_BACKUP_PREFIX).length, 0);
  assert.equal(meta(A.storage).unconfirmed, null);

  server.dropNextReply = true;
  A.edit(edit0('三回目'));
  await settle(A);
  A.close();
  const A2 = fakeTab(server, dev);
  await start(A2);
  assert.equal(A2.status().status, 'saved');
  assert.equal(meta(A2.storage).revision, server.deck('u1').revision);
});

test('流れ：ページを閉じるとき keepalive で送る。送れないときは待ちを残す。bfcache から戻ったら確かめ直す（低1）', async () => {
  const server = fakeServer();
  const A = fakeTab(server, fakeDevice());
  await start(A);
  A.delay = 60_000;
  A.identity = null;
  A.edit(edit0('閉じる前'));
  A.sync.flushOnHide();
  assert.equal(A.sync.debugState().pending, true, '送れないときは待ちを取り消さない');
  A.identity = { userId: 'u1', secret: 's1' };
  A.sync.flushOnHide();
  assert.equal(A.sync.debugState().pending, false);
  await tick(5);
  assert.ok(server.calls.includes('put@1(keepalive)'));
  assert.equal(server.deck('u1').slots[0].name, '閉じる前');
  A.sync.resumeAfterShow();
  assert.equal(A.sync.debugState().pending, true, 'pageshow で予約し直す');
  A.sync.cancel();
});

test('流れ：navigator.locks が失敗しても、同期は動く（低3）', async () => {
  const server = fakeServer();
  const A = fakeTab(server, fakeDevice(), { lock: () => Promise.reject(new Error('SecurityError')) });
  await start(A);
  assert.deepEqual(server.calls, ['import', 'put@0']);
  let held = 0;
  const B = fakeTab(server, fakeDevice(), {
    lock: async (fn) => {
      held += 1;
      return fn();
    },
  });
  await start(B);
  assert.equal(held, 1);
});

test('流れ：サーバーの方が新しく、使用中の枠が変わったら一言（L7）', async () => {
  const server = fakeServer();
  const A = fakeTab(server, fakeDevice());
  await start(A);
  server.setDeck('u1', { active: 2, slots: [null, null, { name: '城', list: { wall: 3 } }, null], revision: 2 });
  await start(A);
  assert.equal(A.local.active, 2);
  assert.equal(A.status().message, 'クラウドに保存済み 使用中のデッキは「城」になりました');
});

test('控えから戻す：一覧は新しい順、戻す前の今の内容も控えにとる', async () => {
  const server = fakeServer();
  const dev = fakeDevice();
  const A = fakeTab(server, dev, { local: { active: 0, slots: [deck('端末', { infantry: 2 }), ...presetLocal().slots.slice(1)] } });
  await start(A);
  server.setDeck('u1', { active: 0, slots: [{ name: 'サーバー', list: { hero: 1 } }, null, null, null], revision: 9 });
  await start(A);
  const list = A.sync.listBackups();
  assert.equal(list.length, 1);
  assert.equal(list[0].decks.slots[0].name, '端末');
  const taken = A.sync.takeBackup(list[0].key);
  assert.equal(taken.ok, true);
  const decks = taken.decks;
  assert.equal(decks.slots[0].name, '端末');
  assert.equal(A.sync.listBackups().length, 2, '戻す前の今の内容も控えに');
  assert.equal(A.sync.listBackups()[0].decks.slots[0].name, 'サーバー');
  assert.deepEqual(A.sync.takeBackup('nope'), { ok: false, reason: 'gone' }, '控えがもうない');
  // 戻すのはふつうの編集：同期される
  A.edit((l) => Object.assign(l, structuredClone(decks)));
  await settle(A);
  assert.equal(server.deck('u1').slots[0].name, '端末');
});

test('流れ：系譜・記録の知らせが、デッキ本体より先に届いても（実ブラウザの順）、本体の知らせで読み直す', async () => {
  const server = fakeServer();
  const dev = fakeDevice();
  const T1 = fakeTab(server, dev);
  await start(T1);
  const T2 = fakeTab(server, dev);
  await start(T2);
  await settle(T1, T2);
  // T2 には、自動では知らせが届かないようにして、ブラウザの順をまねる
  dev.tabs.delete(T2);
  const oldSave = dev.map.get(SAVE_KEY);
  T1.edit(edit0('タブ1で変えた', { infantry: 4 }));
  const newSave = dev.map.get(SAVE_KEY);
  // 系譜・記録の知らせの時点では、T2 からは本体がまだ前のままに見える
  dev.map.set(SAVE_KEY, oldSave);
  T2.onStorage(DECK_LINEAGE_KEY);
  T2.onStorage(DECK_SYNC_KEY);
  dev.map.set(SAVE_KEY, newSave);
  T2.onStorage(SAVE_KEY);
  dev.tabs.add(T2);
  assert.equal(T2.local.slots[0].name, 'タブ1で変えた', '本体の知らせで読み直す');
  await settle(T1, T2);
  T2.edit((l) => (l.slots[1] = deck('タブ2の枠', { knight: 2 })));
  await settle(T1, T2);
  assert.equal(backups(dev, DECK_CONFLICT_BACKUP_PREFIX).length, 0, '競合の控えはとらない');
  assert.equal(T2.status().status, 'saved');
  const slots = server.deck('u1').slots;
  assert.equal(slots[0].name, 'タブ1で変えた');
  assert.equal(slots[1].name, 'タブ2の枠');
});

// ================================================================ 4回目のレビュー（高1・中1〜中4・低）

test('見本の印（中2）：印は中身が今も見本のときだけ効く。起動の手入れで、合わなくなった印を外す', () => {
  const stale = { name: 'デッキ2', cards: { knight: 5 }, preset: DECK_SLOT_PRESETS[1] }; // 前の版の画面が印を残したまま変えた
  const renamed = { name: '騎士', cards: { ...PRESETS[1] }, preset: DECK_SLOT_PRESETS[1] };
  assert.equal(isPresetSlot(stale, 1, PRESETS), false);
  assert.equal(isPresetSlot(renamed, 1, PRESETS), false);
  assert.equal(isPresetSlot({ name: 'デッキ2', cards: { ...PRESETS[1] }, preset: DECK_SLOT_PRESETS[1] }, 1, PRESETS), true);
  assert.equal(isPresetSlot({ name: 'デッキ2', cards: { ...PRESETS[1] } }, 1, PRESETS), false, '印がなければ見本ではない');
  const l = { active: 0, slots: [deck('A', { hero: 1 }), stale, renamed, presetLocal().slots[3]] };
  assert.deepEqual(
    toCloudDecks(l, RULES).slots,
    [{ name: 'A', list: { hero: 1 } }, { name: 'デッキ2', list: { knight: 5 } }, { name: '騎士', list: PRESETS[1] }, null],
    '印だけ残った枠はデッキとして送る'
  );
  const fixed = markPresetSlots(l.slots, PRESETS);
  assert.deepEqual(fixed.map((x) => x.preset ?? null), [null, null, null, DECK_SLOT_PRESETS[3]]);
  assert.equal(fixed[1].cards.knight, 5, '中身はそのまま');
});

test('系譜（中3）：タブごとの通し番号で比べる。押し出されたタブは、残っている番号より古ければ含むとみなす', () => {
  assert.equal(lineageIncludes({ a: 3, b: 5 }, { a: 3 }), true);
  assert.equal(lineageIncludes({ a: 3, b: 5 }, { a: 4 }), false, 'このタブの新しい書き込みが入っていない');
  assert.equal(lineageIncludes({ b: 5 }, { a: 1 }), false, '表に空きがあるのにない＝含まない');
  const full = Object.fromEntries(Array.from({ length: 32 }, (_, i) => [`t${i}`, 100 + i]));
  assert.equal(lineageIncludes(full, { a: 50 }), true, '押し出された古い番号');
  assert.equal(lineageIncludes(full, { a: 200 }), false);
  assert.equal(lineageIncludes({}, {}), true);
});

test('流れ（高1）：ほかのタブが系譜の印なしで古いデッキを書いても（デッキ以外の保存）、新しい編集は消えない', async () => {
  const server = fakeServer();
  const dev = fakeDevice();
  const A = fakeTab(server, dev);
  const B = fakeTab(server, dev, { pushDelayMs: 30 });
  await start(A);
  await start(B);
  await settle(A, B);
  B.edit((l) => (l.slots[2] = deck('B', { wall: 1 }))); // B は送信待ち
  await tick(2);
  A.edit(edit0('A の編集')); // B は読み直しを後回し
  await tick(1);
  // B が古いメモリのデッキで本体を書く（系譜の印なし）
  B.storage.setItem(SAVE_KEY, JSON.stringify(B.local));
  await settle(A, B);
  const names = server.deck('u1').slots.map((d) => d?.name ?? null);
  assert.deepEqual(names, ['A の編集', null, 'B', null], 'どちらの編集も残る');
  assert.equal(A.local.slots[0].name, 'A の編集');
  assert.equal(B.local.slots[0].name, 'A の編集');
  assert.equal(JSON.parse(dev.map.get(SAVE_KEY)).slots[0].name, 'A の編集', '端末の本体も新しい内容');
});

test('流れ（高1）：2つ目のタブの起動中に、古いデッキが印なしで書かれても、1つ目のタブの新しい編集を戻さない', async () => {
  const server = fakeServer();
  const dev = fakeDevice();
  const A = fakeTab(server, dev);
  await start(A);
  A.edit(edit0('前からある編集'));
  await settle(A);
  const B = fakeTab(server, dev);
  const open = gate(server);
  const p = B.sync.sync('start'); // B の起動の get が止まっている
  await tick(2);
  A.edit(edit0('A の新しい編集', { infantry: 6 }));
  await settle(A);
  B.storage.setItem(SAVE_KEY, JSON.stringify(B.local)); // B のデッキ以外の保存（古いデッキ・印なし）
  open();
  await p;
  await settle(A, B);
  assert.equal(server.deck('u1').slots[0].name, 'A の新しい編集');
  assert.equal(A.local.slots[0].name, 'A の新しい編集');
  assert.equal(B.local.slots[0].name, 'A の新しい編集');
  // 書かれていた古い内容は、ほかのタブの控えに残る
  assert.ok(backups(dev, DECK_TAB_BACKUP_PREFIX).some((k) => JSON.parse(dev.map.get(k)).slots[0].name === '前からある編集'));
});

test('流れ（中1）：ほかのタブが引き継いだら、送っていたタブも「保存中」のまま止まらず、新しいアカウントで合わせ直す', async () => {
  const server = fakeServer();
  server.setDeck('u2', { active: 0, slots: [{ name: 'u2deck', list: { hero: 1 } }, null, null, null], revision: 1 });
  const dev = fakeDevice();
  const T1 = fakeTab(server, dev);
  const T2 = fakeTab(server, dev);
  await start(T1);
  await start(T2);
  await settle(T1, T2);
  const open = gate(server);
  T2.edit(edit0('T2'));
  await tick(10); // T2 の put が止まっている
  T1.sync.reset();
  T1.identity = T2.identity = { userId: 'u2', secret: 's2' };
  open();
  await start(T1);
  await settle(T1, T2);
  assert.equal(T2.status().status === 'saved' || T2.status().status === 'conflict', true, `止まらない（${T2.status().status}）`);
  assert.equal(T2.local.slots[0].name, T1.local.slots[0].name, '同じアカウントのデッキ');
  assert.equal(server.deck('u2').slots[0].name, 'u2deck', '新しいアカウントのデッキは消えない');
});

test('流れ（中3）：ほかのタブが33回以上変えても、偽の競合にならず、本物の競合の控えも押し出さない', async () => {
  const server = fakeServer();
  const dev = fakeDevice();
  const A = fakeTab(server, dev);
  const B = fakeTab(server, dev);
  await start(A);
  await start(B);
  await settle(A, B);
  const real = [0, 1, 2].map((i) => `${DECK_CONFLICT_BACKUP_PREFIX}000000000000${i}`);
  real.forEach((k, i) => dev.map.set(k, JSON.stringify({ at: i, slots: [deck('本物' + i, { hero: 1 })] })));
  server.online = false;
  const open = gate(server);
  B.edit((l) => (l.slots[1] = deck('B', { knight: 1 })));
  await tick(5);
  A.delay = 60_000;
  for (let i = 0; i < 40; i += 1) A.edit(edit0('A' + i, { infantry: (i % 5) + 1 }));
  open();
  await settle(B);
  A.sync.cancel();
  assert.deepEqual(backups(dev, DECK_CONFLICT_BACKUP_PREFIX), real, '本物の競合の控えはそのまま');
  assert.equal(backups(dev, DECK_TAB_BACKUP_PREFIX).length, 0, 'B の内容は A のデッキに入っている（控えにとらない）');
  assert.notEqual(B.status().message, DECK_TAB_MESSAGE);
  assert.deepEqual(B.local.slots.map((d) => d.name).slice(0, 2), ['A39', 'B']);
});

test('流れ（中4）：控えが書けない（容量）ときは、端末のデッキを入れかえずにエラーを出す', async () => {
  const server = fakeServer();
  const dev = fakeDevice();
  const A = fakeTab(server, dev);
  await start(A);
  A.mode = 'local';
  A.edit(edit0('端末だけの編集'));
  server.setDeck('u1', { ...server.deck('u1'), slots: [{ name: '別端末', list: { hero: 1 } }, null, null, null], revision: server.deck('u1').revision + 1 });
  A.mode = 'server';
  const orig = A.storage.setItem;
  A.storage.setItem = (k, v) => {
    if (k.startsWith('castlefield_v2_deck_backup_') || k.startsWith('castlefield_v2_deck_conflict_')) throw new Error('QuotaExceeded');
    return orig(k, v);
  };
  await start(A);
  assert.equal(A.status().status, 'error');
  assert.equal(A.status().message, DECK_NO_BACKUP_MESSAGE);
  assert.equal(A.local.slots[0].name, '端末だけの編集', '入れかえない');
  assert.equal(JSON.parse(dev.map.get(SAVE_KEY)).slots[0].name, '端末だけの編集');
  // 控えから戻すときも、今の内容を控えにとれなければ戻さない
  dev.map.set(`${DECK_BACKUP_PREFIX}0000000000001`, JSON.stringify({ at: 1, slots: [deck('古い控え', { hero: 1 })] }));
  assert.deepEqual(A.sync.takeBackup(`${DECK_BACKUP_PREFIX}0000000000001`), { ok: false, reason: 'full' });
  // 書けるようになれば、次の同期で読み込む
  A.storage.setItem = orig;
  await start(A);
  assert.equal(A.local.slots[0].name, '別端末');
  assert.equal(A.status().status, 'conflict');
});

test('低：控えには中身の持ち主（記録のアカウント）を書く。系譜が書けなければ覚えも進めない。端末保存ではタブの一言を出さない', async () => {
  const server = fakeServer();
  server.setDeck('u2', { active: 0, slots: [{ name: 'u2deck', list: { hero: 1 } }, null, null, null], revision: 1 });
  const dev = fakeDevice();
  const A = fakeTab(server, dev);
  await start(A);
  A.edit(edit0('u1 のデッキ'));
  await settle(A);
  // 別のアカウントの記録がある端末で、u2 として読み込む（引き継ぎ：記録は消さずに userId が変わった形）
  A.identity = { userId: 'u2', secret: 's2' };
  await start(A);
  const b = backups(dev).map((k) => JSON.parse(dev.map.get(k)));
  assert.ok(b.some((x) => x.userId === 'u1' && x.slots[0].name === 'u1 のデッキ'), '持ち主は u1');

  // 系譜が書けないタブ：覚えを進めないので、ほかのタブの書き込みを自分のものと取り違えない
  const dev2 = fakeDevice();
  const T1 = fakeTab(server, dev2, { mode: 'local' });
  const T2 = fakeTab(server, dev2, { mode: 'local' });
  const orig = T1.storage.setItem;
  T1.storage.setItem = (k, v) => {
    if (k === DECK_LINEAGE_KEY) throw new Error('QuotaExceeded');
    return orig(k, v);
  };
  T1.edit(edit0('T1'));
  await tick(2);
  assert.equal(T2.local.slots[0].name, 'T1', 'T2 は読み直す');
  T2.edit(edit0('T2'));
  await tick(2);
  assert.equal(T1.local.slots[0].name, 'T2', 'T1 も読み直す');
  assert.equal(backups(dev2, DECK_TAB_BACKUP_PREFIX).length, 0, '取り違えた控えをとらない');

  // 端末保存で、ほかのタブと同時に変えた：控えはとるが、クラウドの一言は出さない
  const dev3 = fakeDevice();
  const U1 = fakeTab(server, dev3, { mode: 'local' });
  const U2 = fakeTab(server, dev3, { mode: 'local' });
  U1.edit(edit0('U1 はじめ'));
  await tick(2);
  dev3.tabs.delete(U1); // U1 にはまだ届かない
  U2.edit(edit0('U2'));
  U1.edit((l) => (l.slots[1] = deck('U1 の枠', { knight: 1 })));
  dev3.tabs.add(U1);
  U2.edit(edit0('U2 もう一度'));
  await tick(2);
  assert.equal(U1.local.slots[0].name, 'U2 もう一度');
  assert.ok(backups(dev3, DECK_TAB_BACKUP_PREFIX).some((k) => JSON.parse(dev3.map.get(k)).slots[1].name === 'U1 の枠'));
  assert.equal(U1.statuses.filter((x) => x.status === 'conflict' || x.status === 'saved').length, 0, '端末保存では一言を出さない');
  U1.mode = 'server';
  U2.edit(edit0('U2 三度目'));
  await tick(2);
  assert.equal(U1.statuses.filter((x) => x.status === 'conflict').length, 0, '前の一言を、あとで出さない');
});

test('流れ（中1・5回目）：前の版のタブが何度保存しても、書き戻しはデッキだけ。コイン・戦績は巻き戻さず、印だけの違いでは書き戻さない', async () => {
  const server = fakeServer();
  const dev = fakeDevice();
  const A = fakeTab(server, dev);
  await start(A);
  A.edit(edit0('新しい版の編集'));
  await settle(A);
  // 前の版の画面：系譜を付けずに、全部の状態（デッキ・コイン・戦績）を書く。知らせで読み直さない
  const old = { coins: 100, stats: { wins: 0 }, active: 0, slots: structuredClone(A.local.slots).map(({ preset, ...x }) => x) };
  const O = { onStorage() {} };
  dev.tabs.add(O);
  const ost = dev.view(O);
  const osave = () => ost.setItem(SAVE_KEY, JSON.stringify(old));
  const tabB = () => backups(dev, DECK_TAB_BACKUP_PREFIX);
  // デッキは同じ（印だけない）：書き戻さない
  for (let i = 0; i < 5; i += 1) {
    old.coins += 10;
    old.stats.wins += 1;
    osave();
    await tick(3);
  }
  await settle(A);
  let saved = JSON.parse(dev.map.get(SAVE_KEY));
  assert.equal(saved.coins, 150);
  assert.equal(saved.stats.wins, 5);
  assert.equal(tabB().length, 0, '印だけの違いでは控えも書き戻しもしない');
  assert.equal(A.local.slots[1].preset, undefined, '印のない中身を受け入れる');
  // 前の版でデッキを変える：新しい版が書き戻す（前の版の編集は「ほかのタブ」の控えに）。コイン・戦績は前の版の値のまま
  for (let i = 0; i < 5; i += 1) {
    old.slots[1] = deck('古い版の編集' + i, { knight: i + 1 });
    old.coins += 1;
    old.stats.wins += 1;
    osave();
    await tick(3);
  }
  await settle(A);
  saved = JSON.parse(dev.map.get(SAVE_KEY));
  assert.equal(saved.coins, 155, 'コインは巻き戻らない');
  assert.equal(saved.stats.wins, 10, '戦績は巻き戻らない');
  assert.equal(saved.slots[0].name, '新しい版の編集');
  assert.equal(saved.slots[1].name, A.local.slots[1].name, 'デッキは新しい版の内容');
  assert.ok(tabB().some((k) => JSON.parse(dev.map.get(k)).slots[1].name === '古い版の編集4'), '前の版の編集は控えに');
  assert.equal(server.deck('u1').slots[0].name, '新しい版の編集');
});
