// フレンドの純粋な部品（通信しない）。ほかのファイルを import しない（node --test から直接読むため）。

/** フレンドの上限と招待の有効時間。サーバー（rust/server/src/friends.rs の MAX_FRIENDS・MAX_OUTGOING・INVITE_TTL_MS）と同じ値。
 *  サーバーの返事にはこれらの数が入っていない（招待の返事は期限の時刻だけで、サーバーの今の時刻がない）ため、画面の表示用にここ1か所にまとめる。
 *  サーバー側を変えたら、ここも直す（食い違っても、断るのはサーバー。表示がずれるだけ） */
export const FRIEND_LIMITS = {
  maxFriends: 50,
  maxOutgoing: 20,
  inviteTtlMs: 2 * 60_000,
} as const;

/** フレンドコードの入力を、サーバーの形（大文字・英数字だけ）にそろえる（全角英数字も自動正規化） */
export function normalizeFriendCode(input: string): string {
  return input.normalize('NFKC').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/** 10文字のコードを「ABCDE-FGH23」の形で見せる */
export function formatFriendCode(code: string): string {
  return code.length === 10 ? `${code.slice(0, 5)}-${code.slice(5)}` : code;
}

