// フレンドの純粋な部品（src/engine/friendCode.ts）。Node 22.18 以上（.ts をそのまま読む）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FRIEND_LIMITS, formatFriendCode, normalizeFriendCode } from '../src/engine/friendCode.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

test('フレンドコード：大文字・英数字だけにそろえ、10文字なら 5-5 で見せる', () => {
  assert.equal(normalizeFriendCode(' abcde-fgh23 '), 'ABCDEFGH23');
  assert.equal(normalizeFriendCode('あ!?'), '');
  assert.equal(formatFriendCode('ABCDEFGH23'), 'ABCDE-FGH23');
  assert.equal(formatFriendCode('ABC'), 'ABC');
});

test('画面に出す上限・招待の有効時間は、サーバー（friends.rs）の値と同じ', () => {
  const rs = fs.readFileSync(path.join(ROOT, 'rust/server/src/friends.rs'), 'utf8');
  const num = (name) => {
    const m = new RegExp(`pub const ${name}: [a-z0-9]+ = ([^;]+);`).exec(rs);
    assert.ok(m, `${name} が friends.rs にない`);
    return Function(`return (${m[1].replace(/_/g, '')})`)();
  };
  assert.equal(FRIEND_LIMITS.maxFriends, num('MAX_FRIENDS'));
  assert.equal(FRIEND_LIMITS.maxOutgoing, num('MAX_OUTGOING'));
  assert.equal(FRIEND_LIMITS.inviteTtlMs, num('INVITE_TTL_MS'));
});
