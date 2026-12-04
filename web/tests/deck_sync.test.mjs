// マイデッキとクラウドのデッキを合わせる純粋な部品（src/engine/deckSync.ts）。Node 22.18 以上（.ts をそのまま読む）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DECK_BACKUP_KEEP,
  DECK_BACKUP_PREFIX,
  DECK_SLOT_COUNT,
  classifyPutResult,
  decideAfterGet,
  deckBackupKey,
  fromCloudDecks,
  hasAnyCards,
  parseCloudDeckSet,
  parseSyncMeta,
  planDeckBackup,
  planDeckSync,
  toCloudDecks,
} from '../src/engine/deckSync.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

test('枠の数・名前の長さは、サーバー（decks.rs）と合っている', () => {
  const rs = fs.readFileSync(path.join(ROOT, 'rust/server/src/decks.rs'), 'utf8');
  const m = /pub const DECK_SLOTS: usize = (\d+);/.exec(rs);
  assert.ok(m, 'DECK_SLOTS が decks.rs にない');
  assert.equal(DECK_SLOT_COUNT, Number(m[1]));
  const n = /pub const MAX_DECK_NAME: usize = (\d+);/.exec(rs);
  const deckScreen = fs.readFileSync(path.join(ROOT, 'web/src/screens/DeckScreen.tsx'), 'utf8');
  const local = /maxLength=\{(\d+)\}/.exec(deckScreen);
  assert.ok(n && local);
  assert.ok(Number(local[1]) <= Number(n[1]), '端末で付けられる名前は、サーバーの上限に収まる');
});

test('端末 → サーバー：cards を list に。空の枠は null、名前の空白は取り、空なら「デッキN」', () => {
  const out = toCloudDecks(
    [
      { name: '  攻め  ', cards: { infantry: 3, knight: 0, fireball: 2 } },
      { name: 'からっぽ', cards: {} },
      { name: '', cards: { shield: 1 } },
      { name: 'へんな数', cards: { heal: 1.5, wall: -1 } },
    ],
    2
  );
  assert.deepEqual(out, {
    active: 2,
    slots: [{ name: '攻め', list: { infantry: 3, fireball: 2 } }, null, { name: 'デッキ3', list: { shield: 1 } }, null],
  });
  // 枠が足りなければ null で埋め、使用中の枠がおかしければ 0
  const short = toCloudDecks([{ name: 'A', cards: { infantry: 1 } }], 9);
  assert.equal(short.slots.length, 4);
  assert.deepEqual(short.slots.slice(1), [null, null, null]);
  assert.equal(short.active, 0);
});

test('サーバー → 端末：list を cards に。null の枠は「デッキN」の空のデッキ', () => {
  const set = parseCloudDeckSet({
    ok: true,
    active: 1,
    revision: 7,
    slots: [null, { name: 'ドラゴン', list: { giant: 2, hero: 1 } }, null, null],
  });
  assert.deepEqual(set, { active: 1, revision: 7, slots: [null, { name: 'ドラゴン', list: { giant: 2, hero: 1 } }, null, null] });
  assert.deepEqual(fromCloudDecks(set), {
    active: 1,
    slots: [
      { name: 'デッキ1', cards: {} },
      { name: 'ドラゴン', cards: { giant: 2, hero: 1 } },
      { name: 'デッキ3', cards: {} },
      { name: 'デッキ4', cards: {} },
    ],
  });
  // 行って戻っても同じ
  const local = [
    { name: 'A', cards: { infantry: 2 } },
    { name: 'B', cards: { knight: 1 } },
    { name: 'C', cards: { shield: 4 } },
    { name: 'D', cards: { heal: 3 } },
  ];
  assert.deepEqual(fromCloudDecks(toCloudDecks(local, 3)), { active: 3, slots: local });
});

test('サーバーの返事の形が違えば読まない（断りの返事・壊れた返事）', () => {
  assert.equal(parseCloudDeckSet({ ok: false, reason: 'デッキの形が正しくありません' }), null);
  assert.equal(parseCloudDeckSet({ ok: true, slots: 'x', revision: 1 }), null);
  assert.equal(parseCloudDeckSet({ ok: true, slots: [], revision: 'a' }), null);
  assert.equal(parseCloudDeckSet(null), null);
  // 枠が足りない返事は null で埋める
  assert.deepEqual(parseCloudDeckSet({ ok: true, active: 0, slots: [], revision: 0 })?.slots, [null, null, null, null]);
});

test('同期の記録：壊れていれば null、足りない項目は既定値', () => {
  assert.equal(parseSyncMeta(null), null);
  assert.equal(parseSyncMeta('{'), null);
  assert.deepEqual(parseSyncMeta('{"userId":"u1","revision":3,"dirty":true}'), { userId: 'u1', revision: 3, dirty: true });
  assert.deepEqual(parseSyncMeta('{"dirty":true}'), { userId: '', revision: 0, dirty: true });
  assert.deepEqual(parseSyncMeta('{"userId":"u1","revision":-2}'), { userId: 'u1', revision: 0, dirty: false });
});

test('import するか：この端末で、このアカウントとまだ合わせていなければ import', () => {
  assert.equal(planDeckSync(null, 'u1', 'start'), 'import');
  assert.equal(planDeckSync({ userId: '', revision: 0, dirty: true }, 'u1', 'push'), 'import');
  // 別のアカウント（引き継ぎで変わった）も初めて
  assert.equal(planDeckSync({ userId: 'u0', revision: 5, dirty: false }, 'u1', 'start'), 'import');
  // 合わせたことがある：起動は get、変えたら put
  assert.equal(planDeckSync({ userId: 'u1', revision: 5, dirty: false }, 'u1', 'start'), 'get');
  assert.equal(planDeckSync({ userId: 'u1', revision: 5, dirty: true }, 'u1', 'start'), 'get');
  assert.equal(planDeckSync({ userId: 'u1', revision: 5, dirty: true }, 'u1', 'push'), 'put');
  // 送るものがなければ読むだけ
  assert.equal(planDeckSync({ userId: 'u1', revision: 5, dirty: false }, 'u1', 'push'), 'get');
});

test('get のあと：サーバーが新しければ入れる。端末にも未送信の変更があれば競合', () => {
  const m = (revision, dirty) => ({ userId: 'u1', revision, dirty });
  assert.equal(decideAfterGet(m(3, false), 4), 'apply');
  assert.equal(decideAfterGet(m(3, true), 4), 'conflict');
  assert.equal(decideAfterGet(m(3, true), 3), 'push');
  assert.equal(decideAfterGet(m(3, false), 3), 'none');
  // サーバーの記録が消えた（覚えているより古い）：何も消さない取り込みからやり直す
  assert.equal(decideAfterGet(m(3, false), 0), 'reimport');
  assert.equal(decideAfterGet(m(3, true), 1), 'reimport');
});

test('put の返事：保存・競合（200 の conflict でも 409 でも）・断り（理由を出す）', () => {
  const saved = classifyPutResult(200, { ok: true, active: 0, slots: [null, null, null, null], revision: 4 });
  assert.equal(saved.kind, 'saved');
  assert.equal(saved.set.revision, 4);
  assert.deepEqual(classifyPutResult(200, { ok: false, conflict: true, revision: 6, reason: 'ほかの端末でデッキが変わっています' }), {
    kind: 'conflict',
    revision: 6,
  });
  assert.deepEqual(classifyPutResult(409, null), { kind: 'conflict', revision: null });
  assert.deepEqual(classifyPutResult(200, { ok: false, reason: '知らないカードが入っています' }), {
    kind: 'rejected',
    reason: '知らないカードが入っています',
  });
  assert.equal(classifyPutResult(403, { ok: false, reason: '本人確認ができませんでした（もう一度ゲスト登録してください）' }).kind, 'rejected');
  assert.deepEqual(classifyPutResult(500, {}), { kind: 'rejected', reason: 'サーバーが受け付けませんでした' });
});

test('控え：最新3つまで残す（古いものから消す。ほかのキーには触らない）', () => {
  assert.equal(DECK_BACKUP_KEEP, 3);
  const k = (t) => deckBackupKey(t);
  assert.equal(k(1234), `${DECK_BACKUP_PREFIX}0000000001234`);
  // 文字の並び＝時刻の並び（桁が違っても）
  assert.ok(k(999) < k(1000));

  assert.deepEqual(planDeckBackup([], 100), { key: k(100), remove: [] });
  assert.deepEqual(planDeckBackup([k(10), k(20)], 100), { key: k(100), remove: [] });
  assert.deepEqual(planDeckBackup([k(30), k(10), k(20), 'castlefield_v2_save_v1'], 100), { key: k(100), remove: [k(10)] });
  assert.deepEqual(planDeckBackup([k(10), k(20), k(30), k(40), k(50)], 100), { key: k(100), remove: [k(10), k(20), k(30)] });
});

test('カードが1枚もない端末のデッキは、控えにとらない', () => {
  assert.equal(hasAnyCards([{ name: 'A', cards: {} }, { name: 'B', cards: { x: 0 } }]), false);
  assert.equal(hasAnyCards([{ name: 'A', cards: {} }, { name: 'B', cards: { x: 1 } }]), true);
});
