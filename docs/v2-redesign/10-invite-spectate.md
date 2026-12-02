# フレンドの招待と観戦（サーバー側）

実装：`rust/server/src/social.rs`。テスト：`rust/server/tests/social_tests.rs`。画面（web）はまだ。
本人確認はフレンドと同じ（`userId`＋`secret`）。相手は `targetId` で指す。

## 招待

| API | 送る | 返る |
|---|---|---|
| `POST /api/invite/send` | `targetId` | `inviteId`・`token`・`playerId: "p1"`・`started: false`・`expiresAt`・`state` |
| `POST /api/invite/list` | なし | `invites: [{ inviteId, fromId, fromName, expiresAt }]`（自分宛て） |
| `POST /api/invite/accept` | `inviteId` | `token`・`playerId: "p2"`・`started: true`・`state`（受けると試合が始まる） |
| `POST /api/invite/decline` | `inviteId` | 受けた人が断る |
| `POST /api/invite/cancel` | `inviteId` | 送った人が取り消す |

- 送ると、招いた人が先に座る部屋（合言葉 `friend:…`。`/api/join` では入れない）ができる。送った人は、返った `token` で `/api/stream` をつないで待つ
- **フレンドで、どちらもブロックしていない相手だけ**。自分・フレンドでない・存在しない・ブロック中は、すべて同じ文「招待を送れませんでした」（ブロックされたと分からないように）。受けるときにも確かめ直す（招いたあとにブロックされたら受けられない）
- 有効は5分（`INVITE_TTL_MS`）。**招けるのは同時に1件**（送り直すと前の招待と部屋は閉じる）。閉じた部屋の鍵は使えなくなる
- 招待は再起動で消える（部屋と同じ。DB には入れない）

## 観戦

| API | 送る | 返る |
|---|---|---|
| `POST /api/spectate/list` | なし | `matches: [{ targetId, players, round, spectators, ranked }]`（フレンドが遊んでいる、始まっていて終わっていない試合） |
| `POST /api/spectate/join` | `targetId`（遊んでいるフレンド） | `token`・`playerId: "spectator"`・`state` |
| `POST /api/spectate/leave` | `token` | 自分の鍵だけ閉じられる |

- 見られるのは、招待の部屋と**ランクマッチ**（フレンドが遊んでいるもの）。ふつうの合言葉の部屋は、席と userId が結びついていないので出ない
- 観戦の鍵で `/api/stream`・`/api/ws` をつなぐ。**手札はどちらも見えない**（`get_state` の viewer が席でないとき）。`cardDrawn` なども枚数だけ
- **見るだけ**：`/api/action` は観戦の鍵を `観戦中は操作できません` で断る（`start`・`surrender`・`leave` も）
- 1部屋に8人まで（`MAX_SPECTATORS`）。同じ人が入り直すと前の鍵を閉じて1席だけ使う。部屋の合言葉は返さない
- 見られない理由（フレンドでない・ブロック中・試合がない）は同じ文「観戦できる試合がありません」

## まだやっていないこと

- 画面（招待を送る・届いた招待・観戦の一覧）。PR #308（フレンド画面）が入ってから、その画面につなぐ
- 招待・観戦への回数制限（フレンドと同じく、IP ごとの制限は PR #297 を待つ）
- 観戦の鍵が使われなくなったときの片づけ（つなぎっぱなしで放置されると、席が残る。`leave` を送ってもらう前提）
- 観戦者への遅延・実況用のチャット
- 招待中の部屋の「相手が来たら通知」（今は送った人が `/api/stream` の `state` で試合の開始に気づく）
