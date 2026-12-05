# 08. v2 のお財布をサーバーで持つ（コイン・交換pt・所持品）

ランクマッチ（07）の上に積んだ変更。今までの v2 は、コイン・所持品を端末の localStorage だけで持っていて、書きかえればいくらでも増やせた。
メニューの「お財布」で **サーバーに保存する** を選んだ人だけ、Rust サーバーのお財布を使う（選ばなければ今までどおり）。

## 決めたこと（**要確認**：人間に聞いたが返事がなかったので、おすすめの案で作った）

1. **端末から移すのは見た目の品（スキン）だけ**。1回だけ。ショップにある品（と最初から持っている品）だけ受け取り、ランク報酬の品は受け取らない（シーズン報酬だけでもらえる）。**コイン・交換pt は移さない**（サーバーの初期値 2400・350 から始まる）。見た目の品なら、書きかえても勝ち負けに関係しないため
2. **CPU対戦・同じ端末・合言葉対戦の報酬は、1日（UTC）に10回まで**（端末の申告でしか分からないので、上限で不正の影響を小さくする）。上限を超えた試合は、試合数・勝利数だけ数える。**ランクマッチの報酬はサーバーが決着を確かめて渡す**（上限なし）

## 数値（`data/v2/economy.json`。サーバーと画面が読む）

- `matchReward`：勝ち150・負け40・1日10回（CPU対戦など）
- `rankedReward`：勝ち150・負け40（ランクマッチ）
- `missions`：v2 のミッション6つ（`kind`：`always` / `matches` / `wins` / `gachaRolls` / `skins` / `skills`）。前は画面のコードに直接書いてあった。サーバーは、試合数・勝利数（サーバーが数えた分）・ガチャ回数・所持品の数を確かめてから渡す。`always`・`skills`（スキルの取得はサーバーが知らない）は申告を信じる。どれも1アカウント1回

## サーバー（`rust/server/src/wallet.rs`）

どれも `{ userId, secret }`（ゲストの本人確認）が要る。返事はお財布 `{ coins, points, pityCount, ownedSkins, matches, wins, gachaRolls, claimedMissions, migrated, matchRewardsLeft }`。

| URL | 送るもの | すること |
|---|---|---|
| `POST /api/economy/wallet` | — | 読むだけ |
| `POST /api/economy/migrate` | `ownedSkins` | 端末の所持品を移す（1回だけ。`added` に移した品） |
| `POST /api/economy/matchReward` | `won` | 対戦の報酬（`granted` に渡したコイン。上限なら0） |
| `POST /api/economy/mission` | `missionId` | ミッションの報酬 |
| `POST /api/economy/gacha`・`buy` | （今までどおり） | 返事に `wallet` を足した。ガチャの回数を数える |

ランクマッチが決着すると、両方のお財布にコインが入り（`lastChange.coins`）、試合数・勝利数も増える。

## 画面

- メニューの「お財布」：「サーバーに保存する」／「この端末の保存に戻す」（戻しても、サーバーの記録は残る）
- サーバーに保存しているとき：ガチャ・ショップ・対戦の報酬・ミッションはサーバー経由。起動したときにサーバーの値を読み直す（端末の値を書きかえても戻る）。失敗の理由・上限は画面の下に少し出す
- 結果画面の獲得コインは、ランクマッチならサーバーが渡した量、ほかは `economy.json` の値
- サーバーの所持品にないアイコンフレームは外す

## 別の端末への引き継ぎ

- 今の端末でメニュー→お財布→「引き継ぎコードを出す」（10文字。読みまちがえやすい 0・O・1・I は使わない）。新しい端末で同じ欄にコードを入れて「引き継ぐ」。小文字・ハイフンでもよい
- コードは**24時間・1回だけ**。出し直すと前のコードは使えない。使うと**鍵（secret）を作り直す**ので、元の端末ではもう続きを遊べない（コードが漏れたときに、両方の端末で同じお財布を使い続けられないように）
- 引き継いだ端末は、お財布がサーバーになり、名前も引き継ぐ。この端末の前のゲストの鍵は捨てる（サーバーの記録は残る）
- サーバー：`POST /api/account/transferCode`（`{ userId, secret }` → `{ code, expiresAt }`）、`POST /api/account/redeem`（`{ code }` → `{ userId, secret, name }`）。ちがう・期限切れ・使用済みは同じ文で断る

## 一緒に直したこと

- 端末のガチャが、ランク報酬の品（`frame_*`・`back_rank_*`）も景品として引けていた → 外した（サーバー側は #219 で直してあった）
- `rust/server/tests/server_tests.rs` が、ガチャで先に引いた品を買おうとしてときどき落ちていた → 持っていない品を選ぶ

## 確かめたこと

- `cargo test`（`tests/wallet_tests.rs` 3件：移行はショップの品だけ・1回だけ・コインは移らない／1日10回まで・次の日に戻る／ミッションはサーバーの数で確かめて1回だけ。ランクマッチで勝ち150・負け40）、`node --test`（1073件）、型チェック・`npm run build`
- ブラウザ：端末のコイン 99999・偽のランク報酬を持った状態で「サーバーに保存する」→ コイン 2400、スキンだけ移り偽のフレームは移らない → ガチャ1回で 2300 → ミッションで 2450 → 端末の保存を 77777 に書きかえて読み直すと 2450

## 所持品と装備（`rust/server/src/collection.rs`。docs/accounts.md の `/api/collection`・`/api/collection/equip`）

- `POST /api/collection`：`owned`（持っている品）・`equipped`（枠 → 品。持っていない・なくなった品は外して返す）
- `POST /api/collection/equip`（`slot`・`itemId`。`itemId` が null なら外す）：枠は shop.json の `slots`。キャラ・魔法のスキンは対象ごとに1つ（`charSkin:<対象>`・`spellSkin:<対象>`）。品の `slot`・`target` が枠と同じで、`world` がショップの世界か `all` で、持っている品だけ（Node 版と同じ文：「そこには装備できません」「持っていないアイテムです」）
- `iconFrame` の枠は、アカウントのアイコンフレーム（フレンド・ランキング・プロフィールに出るもの）と同じにする
- **対戦中に相手の装備を見せる**（仕様の cosmeticsOf）：試合が始まったとき（合言葉の部屋で2人目が入ったとき・「開始」・「もう1回」・ランクマッチの部屋を作ったとき）、部屋の全員に `{ type: "seatCosmetics", seats: { p1: { castle: "castle_crimson", … }, p2: {} } }` を流す。入るのは本人確認つき（userId と鍵）の席の装備だけで、アイコン・アイコンフレーム・称号はプロフィールで見せるので入れない。ゲスト・合言葉だけの席は空。最新のものは `Room.cosmetics` に持ち、**WebSocket をつなぐたび（`lastSeq` に関係なく。つなぎ直し・Lagged の送り直しのあとも）、盤面（state）のあとに送る**（あとからつないだ席・ランクマッチの席・リングから溢れたあとでも届く。リングには入れず、`seq` は今の値）。「もう1回」で新しいものに置き換わる
- **画面で反映する**：`web/src/engine/seatCosmetics.ts` がイベントから相手の席の装備を取り出し、相手の城・兵士の見た目（shop.json の `filters`）にする（`BattleScreen`）。来ない（CPU 対戦・同じ端末・ゲスト）か、端末の shop.json に無い品なら既定の見た目
- 装備の持ち主：サーバー保存のときは**サーバーが正**。起動時・引き継ぎ直後は `/api/collection` の `equipped` を端末の装備に入れ、画面で装備を変えたら `/api/collection/equip` にも送る。端末からまとめて送るのは「サーバーに保存する」に切りかえた直後（移行）だけ
- テスト：`wallet_tests.rs` の `collection_equip_follows_slots_targets_and_ownership`、`integration_tests.rs` の `seat_cosmetics_reach_late_and_reconnecting_sockets`・`seat_cosmetics_reach_both_ranked_seats`（と `join_play_reconnect_finish_and_reward` の「もう1回」のあと）

## ホーム用のまとめ（`rust/server/src/home.rs`。docs/accounts.md の `GET /api/home`）

- `POST /api/home`：`user`（名前・アバター・フレーム）・`title`・`level`（`level`・`xp`・`xpIntoLevel`・`xpForNext`・`maxed`）・`coins`・`points`・`deck`（使用中のデッキの `{ slot, name }` か null）・`stats`（`matches`・`wins`）・`rewardsAvailable`（受け取れるレベル報酬の数）・`missionsClaimable`（今の期間で達成していて受け取っていないミッションの数。`/api/missions`）・`rank`（認定戦の前は null）・`season`（`season`・`startsAt`・`endsAt`）
- 画面がホームを開くたびに、レベル・お財布・デッキ・ランクを別々に読まなくてすむように
- テスト：`wallet_tests.rs` の `home_summary_collects_level_coins_deck_and_rank`

## お財布の出入り

- `/api/economy/wallet` の返事に `ledger: [{ currency, delta, reason, balanceAfter, at }]`（新しい順に30件）を足した（docs/accounts.md の `GET /api/wallet`「残高と、直近の出入りの記録」）
- `currency` は `coins` / `points`。`reason` は `gacha`（ガチャの支払い）・`duplicate`（重複のポイント）・`shop`（コインで買った）・`exchange`（ポイントで交換）・`match`（CPU 対戦などの報酬）・`ranked`（ランクマッチの報酬）・`mission`・`levelReward`
- コイン・ポイントを動かすところは、すべて `EconomyProfile::add_coins` / `add_points` を通す（直接 `coins +=` しない）。直近50件をお財布の記録に残し、書き出しに入る
- テスト：`wallet_tests.rs` の `wallet_ledger_records_every_coin_and_point_change`

## ガチャの履歴

- `POST /api/economy/gachaHistory`（`limit`：1〜100、省略すると30）：`history: [{ group, itemId, name, rarity, duplicate, pointsGained, at }]`（新しい順。旧 Node 版の `/api/gacha/history` と同じ中身）。`group` は同じ1回・10連で引いたものに同じ番号（その人の何回目のガチャから始まったか）
- お財布の記録（`EconomyProfile.gacha_history`）に直近100件だけ残す。アカウントの書き出しに入り（`wallet.gachaHistory`）、削除で消える
- テスト：`wallet_tests.rs` の `gacha_history_lists_pulls_newest_first`

## プレイヤーレベル（`rust/server/src/progress.rs`。docs/accounts.md「Phase 2：プレイヤーレベル」・`data/progression.json`。旧 Node 版の progress.js を移した）

| URL | 送るもの | 返すもの |
|---|---|---|
| `/api/progress` | — | `xp`・`level`・`xpIntoLevel`・`xpForNext`・`maxed`・`title`（称号）・`rewards: [{ level, coins }]`（受け取れるレベル報酬）・`coins` |
| `/api/progress/claim` | `level`（省略すると受け取れるものを全部） | 上と同じに `claimed`（受け取ったレベル）・`coinsGained` |

- 経験値は、**サーバーが勝敗を確定した試合だけ**：合言葉の部屋（`/api/join` に userId・secret を添えて入った席）とランクマッチ。ひとりで遊ぶ・同じ端末はサーバーを通らないので対象外（クライアントの申告を信じない）
- 1試合 20＋勝ち15。相手の席に本人確認つきの人がいなければ（CPU だけなら）0.5倍（四捨五入）。`turn` が `minTurns`（4）未満で終わった試合は0。同じアカウントが2つ以上の席にいる試合は数えない
- 試合が決着したとき、操作のあとに1回だけ記録し（`Room.progress_recorded`。「もう1回」で戻す）、その席に `{ type: "progressResult", changes: { 席: { won, xpGained, levelBefore, levelAfter, leveledUp } } }` を送る
- レベル：次まで 60, 80, 100, …（`base + growth × (レベル − 1)`）。最大100。称号は `titles`
- レベル報酬：レベル2以上で1レベルにつき1回。コイン（`levelReward.coins`、`milestones` のレベルはその値）はサーバーのお財布に入る。同じレベルは「もう受け取っています」、届いていないレベルは「まだ受け取れません」
- 経験値・受け取った報酬はお財布の記録（`EconomyProfile.xp`・`level_rewards`）に保存
- **まだ**：対戦のコイン（`progression.json` の `matchCoins`）は入れていない（v2 は `/api/economy/matchReward` でお財布に入れている）
- **v2 の画面のレベル**（`web/src/engine/progression.ts`・`web/src/stores/useAppStore.ts` の `resolveProgression`。独自の式はやめた）：
  - **お財布がサーバー保存の人**：レベル・経験値・称号はサーバーの `/api/progress` の値（起動時の `refreshWallet` の後・サーバー保存に切りかえた直後・試合の後に読み直す。読み直しは同時に1本で、古い返事は捨てる）。最後に受け取った値は userId つきで端末に保存し（`serverProgress`）、ちらつかないようにそれを出す。一度も受け取っていない間は「Lv.–」で、端末の値には落とさない。受け取れるレベル報酬があれば、プロフィール（トップバーのレベル表示を押した先）に「レベル報酬を受け取る」を出して `/api/progress/claim`（level 省略で全部）、返事の `coins` を反映。トップバーのレベル表示に受け取れる数のバッジ。オンライン対戦（合言葉・ランクマッチ）の結果画面は、`progressResult` の `xpGained`・`leveledUp` を出す。CPU対戦・同じ端末の試合はサーバーに経験値が入らないので、結果画面に「経験値はオンライン対戦で入ります」と出す
  - **端末保存の人**：同じ式（`progression.json`）で、端末の戦績から計算する。端末の戦績には、CPU対戦・同じ端末だけでなく、合言葉対戦・ランクマッチの試合も入り、すべて同じ倍率で数える。1試合 `round((match.base + 勝ちなら match.win) × match.cpuMultiplier)`（試合ごとに四捨五入）。つまり 経験値 ＝ 負け試合数 × round(base×m) ＋ 勝ち試合数 × round((base+win)×m)。`minTurns` は端末の戦績に無いので見ない。レベル報酬は端末保存では出さない。結果画面の今回の経験値は、戦績に記録した時点の値を出す。メニューのお財布の切りかえの説明に「サーバー保存に切りかえるとレベルはサーバーの値になる」と書いてある
  - `progression.json` が無い・おかしいとき：画面は既定の式（サーバーの `ProgressConfig::default` と同じ）に戻る（おかしい項目のまとまりだけ。サーバーは起動を止める）
- テスト：`progress.rs` の単体テスト（レベルの式・`progression.json` を読む・`web/tests/fixtures/progression_golden.json` の表を JS と共有）、`tests/online_tests.rs` の `server_decided_matches_give_xp_and_level_rewards`（人どうし・すぐ終わった試合・レベル2と報酬・二重受け取り・CPU 相手・同じアカウント2席）

## アカウントの書き出し・削除（`rust/server/src/account.rs`。docs/accounts.md「データの書き出し」「削除」）

| URL | 送るもの | 返すもの |
|---|---|---|
| `/api/account/export` | — | `account`（名前・作った日・アバター・フレーム・公開設定）・`wallet`（コイン・ポイント・所持品・戦績・ガチャ回数・ミッション）・`progress`（経験値・レベル・受け取ったレベル報酬）・`ranked`（シーズンごとの RP・試合数。MMR なし）・`social`（フレンドコード・設定・フレンド/申請/ブロックの相手の**名前だけ**） |
| `/api/account/delete` | `confirm: "delete"` | `ok`。元に戻せない |

- 書き出しには、**ログイン用の鍵（secret）・他人の userId・MMR を入れない**。1時間に3回まで（「書き出しは1時間に3回までです…」）
- 削除は1つの書き込みトランザクションで：アカウント・お財布・ランクの記録・自分の引き継ぎコード・フレンドの記録とフレンドコード。**ほかの人の記録（フレンド・申請・ブロック）からも外す**（自分をブロックしている人は自分の記録からたどれないので、フレンドの表を全部見る）。メモリの名前検索の索引・オンライン状態・招待・ランクの待ち行列からも外す
- この版のサーバーは対戦履歴を記録していないので、仕様の「相手の戦績に残る名前を（削除済み）にする」は対象がない。監査ログもない
- 画面（「アカウント」→「データを書き出す」「アカウントを消す」）は UI 担当
- テスト：`friends_tests.rs` の `export_has_no_secrets_and_is_rate_limited`・`delete_removes_the_account_everywhere`

## クラウドのデッキ（`rust/server/src/decks.rs`。docs/accounts.md「デッキ」。旧 Node 版の getDecks / putDecks / importDecks を移した）

| URL | 送るもの | 返すもの |
|---|---|---|
| `/api/decks/get` | `mode`（省略すると `kingdom`） | `active`・`slots`（4枠。`{ name, list }` か null）・`revision` |
| `/api/decks/put` | `mode`・`active`・`slots`・`baseRevision` | 保存したあとの同じ形。`baseRevision` が今と違えば `{ ok: false, conflict: true, revision }`（ほかの端末の変更を消さない） |
| `/api/decks/import` | `mode`・`active`・`slots` | 同じ形に `imported`・`skipped`。持っているデッキは消さず、ないものを空き枠へ（同じ名前・同じ中身は飛ばす。何度送っても同じ） |

- 使えるモードは `data/modes.json` の `available`（今は `kingdom` だけ）。ほかは「そのモードは使えません」
- カードは `data/cards.json` にあるものだけ・1種類1〜99枚・合計1〜300枚・名前は1〜24文字（制御文字は空白・前後の空白は取る）。決まりに合わない形は断る（Node 版と同じ文）
- 仕様の URL は `GET /api/decks`・`PUT /api/decks`（クッキーのログイン向け）。Rust 版はほかの API と同じく POST で本文に userId・secret を送るので、`/api/decks/get`・`/api/decks/put` にした
- アカウントの書き出しに入り（`decks: { モード: … }`）、削除で消える
- ランクマッチ：それぞれのクラウドの使用中のデッキ（王国）が**コスト制の決まりに合えば**それを使い、合わなければ見本のデッキ（p1＝バランス・p2＝突撃。前からの動き）。決まりは JS の `checkCostDeck` と同じ（`decks::check_cost_deck`。data の JSON をそのまま読む。単体テストで JS と同じ文になることを確かめた。いくつも問題があるとき、最初に出る文はカードの並びで JS と違うことがある）
- 画面：お財布を「サーバーに保存する」にしているときだけ、マイデッキ（4枠）を王国のデッキとして合わせる（`web/src/engine/deckSync.ts`＝判断と形の変換、`deckSyncRunner.ts`＝流れ、`deckSyncClient.ts`＝通信（15秒で打ち切り）、`stores/useAppStore.ts`＝つなぎ）。
  - 初めてのアカウントは `import`、起動時は `get`、変えたら 600ms まとめて `put`。同期の記録（localStorage・タブで共有）に「最後に合わせたクラウドの中身」（userId・revision・synced）と、端末のデッキがどの revision から作られたか（storedBase）、返事が届かなかった送信（unconfirmed）を置く。**未送信ありは、localStorage の端末のデッキがその中身と違うかで決める**（記録が「同じ」でも中身が違えば送る）
  - put の `baseRevision` は、そのタブのデッキが作られた `{ userId, revision }`（アカウントが違えば送らずに get から）。サーバーが先に進んでいたら：中身がこのタブと同じ→採用、端末の最新と同じ→読むだけ、このタブの元か届かなかった送信と同じ→送り直す、どれでもない→このタブを控えにとって読み込む（競合）
  - タブどうし：端末のデッキを書くたびに「系譜」（`castlefield_v2_deck_lineage`。タブごとに、そのタブが書いた最後の通し番号を持つ表＝ベクトル時計。新しい32タブまで）を進める。ほかのタブがデッキ本体を書いたら storage イベントで読み直す（系譜・記録だけの知らせでは読み直さない。送信待ち・同期中は、終わってから）。このタブの内容を含まないデッキが書かれていたら、このタブの内容を控えにとってから読み直す。系譜が進んでいないのに本体が変わっていたら（印なしの書き込み）、このタブの内容を書き戻す（書かれていた内容は控えに。書き戻すのはデッキの3つの欄だけで、コイン・戦績などはそのまま。見本の印だけが違うときは書き戻さず、印のない中身を受け入れる）。**前の版の画面と新しい版の画面を同時に開いているあいだ、前の版で変えたデッキは「ほかのタブのとき」の控えにだけ残る**（新しい版が書き戻すため）。同期は navigator.locks で1つずつ（失敗したらそのまま）
  - デッキ以外の保存（お財布・装備・レベル・設定など）は、マイデッキの欄を端末に今ある値のまま書く（このタブの古いデッキで、ほかのタブの新しいデッキを上書きしない）。デッキの欄をメモリから書くのは、デッキを変える操作・同期の入れかえ・起動時の見本の手入れだけ（どれも系譜を進めてから）
  - 送る形はサーバーの `clean_slots` と同じに直す（名前：対のないサロゲートは置き換え・制御文字→空白・前後の空白を取る・24文字。1〜99枚・合計300枚）。決まりに合わない枠は、最後に知っているクラウドのその枠を送る（ほかの枠は送る）。デッキ画面に、知らないカードの ID と「知らないカードを外す」ボタン
  - 見本：枠に「見本のまま」の印（`preset`）。手で変えたら外す（初期に戻すと付く）。印は、名前が「デッキN」でカードがその枠の見本と同じときだけ効く（起動時に、合わなくなった印は外し、前の保存で見本と同じ枠には付ける）。**data/decks.json の見本を変えると、前の見本のままだった枠は見本と合わなくなるので、ふつうのデッキとして送られる**。印のある枠は送らない（ただし put では使用中の枠は送る。import では送らない）。サーバーの null の枠は端末では印つきの見本
  - 本人確認は保存済みのゲストだけ。1回の同期は最初の鍵を最後まで使い、取り消し・アカウントの変更・端末保存への切りかえで結果を捨てる（ほかのタブの引き継ぎ・登録を外すで変わったときは、新しいアカウントで合わせ直すか、止める）。引き継ぎ・登録を外すときは同期の記録を消す（控えは残す）
  - ページを閉じるときは待っている送信を keepalive で送り（送れないときは待ちを残す）、bfcache から戻ったら確かめ直す
  - 控え：端末を置き換える直前だけ（同じ内容・直前の控えと同じならとらない）。`castlefield_v2_deck_backup_<13桁の時刻>`（取り込み・読み込み）、`castlefield_v2_deck_conflict_<13桁の時刻>`（競合）、`castlefield_v2_deck_tab_<13桁の時刻>`（ほかのタブ）に、それぞれ最新3つ。控えには中身の持ち主（そのときの同期の記録のアカウント）を書く。控えが書けない（端末の空きがない）ときは、入れかえ・読み直し・控えから戻すをやめてエラーを出す。同期の入れかえも、デッキの3つの欄だけを書く。控えから戻せないときは、理由（控えがもうない／空きが足りない）を分けて出す。デッキ画面の「控え」から、新しい順に日時・種類・4枠の名前を見て「この控えに戻す」（ふつうの編集として同期される。戻す前の内容も控えに）
  - テスト：`web/tests/deck_sync.test.mjs`（純粋な部品と、偽物のサーバー・タブごとに storage イベントが届く localStorage での流れ）
- テスト：`friends_tests.rs` の `cloud_decks_save_conflict_and_import`

## まだやっていないこと

- ~~別の端末へ引き継ぐ方法~~ → 作った（下の「別の端末への引き継ぎ」）
- ~~サーバーのガチャを `data/gacha.json` のとおりにする~~ → 作った（`rust/server/src/gacha.rs`）：価格は `costSingle` / `costTen`、1回ごとにレアリティを `rates` の重みで選んでからそのレアリティの景品を選ぶ（景品のないレアリティは除いて重みを取り直す）、`pity.epicAt` 回目で epic 以上を保証、10連の10回目は `tenGuaranteeRarity` 以上を保証、重複は `duplicatePoints[レアリティ]` のポイント。景品は `rankReward` 以外のショップの全品。`gacha.json` が読めない・値がおかしい（価格が1未満、レアリティ名が違う、確率の合計が0など）ときは起動を止める。10連の保証は、1〜9回目に保証のレアリティ以上が出ていなかったときだけ。景品が空なら、コインを減らさずに断る。景品は旧 Node 版の `pool` と同じく、ガチャ限定（`gacha: true`）の品か、`includePriced` なら値段のある品も、そのうち `world` がバナーの世界か `"all"` の品だけ（`gacha::gacha_pool`。起動時に作る。`world` を書かなければ絞らない）。今の data では景品は今までどおり全品（テスト `gacha_pool_with_real_data_is_every_shop_item`）。端末のガチャ（`web/src/engine/gachaRules.ts` の `gachaPool`）も `includePriced`・`world` を見るように直した（バナーは `banners.standard`。サーバーと同じで、バナーに `world` がなければ絞らず、`includePriced` がなければ false。景品の一覧の画面も同じ決まり。テスト：`web/tests/gacha_rules.test.mjs`）。テスト：`gacha.rs` 内と `tests/wallet_tests.rs`
- ~~端末のガチャ（`web/src/stores/useAppStore.ts`）はまだ簡易版~~ → 直した：`web/src/engine/gachaRules.ts` が `data/gacha.json` を読み、サーバーの `gacha.rs`（`roll_many` / `pick_item`）と同じ手順で引く（値段・レアリティの重み・天井・10連の保証・重複のポイントはレアリティごと）。前は、レアリティを見ずに景品から等確率で選び、重複は一律25ポイントだった。`gacha.json` の項目がおかしいときは、その項目だけサーバーと同じ既定値。景品が空なら引かない（コインも減らさない）。テスト：`web/tests/gacha_rules.test.mjs`（CI の web.yml にも足した）
- ~~ガチャ画面の提供割合が `gacha.json` と違っていた~~（「レジェンド3%・エピック12%・レア35%・コモン50%」と出ていたが、実際の設定は 0.5・3.5・11・25・60） → `gacha.json` から出すようにした。値段・天井の回数・10連の保証の札も `gacha.json` から
- ~~ショップの値段を画面と完全に同じにすること~~ → 直した：画面とサーバーが同じ決まりで値段を決める（`web/src/engine/gachaRules.ts` の `shopPrice` と `rust/server/src/lib.rs` の `api_economy_buy`）
  - コイン：`shop.json` の `price`（`null` は売り物でない。書いていなければ300）
  - **ポイント：`gacha.json` の `exchangeCost`（レアリティごと。コモン20〜レジェンド800）で、ガチャの景品（ランク報酬以外の全品）を交換**。`docs/accounts.md` の「交換」と、旧 Node 版（`server/accounts/economy.js` の `exchange`）と同じ。前は、画面が一律150pt、サーバーが「値段の半分（最低50）」で食い違っていて、値段のない品（ガチャ限定）はポイントでも交換できなかった
  - 端末のお財布でも、画面から渡された値段を使わず、同じ決まりで決め直す
  - `gacha.json` の `exchangeCost` が欠けている・1未満のときは、サーバーは起動を止める（ほかの項目と同じ）
  - テスト：`web/tests/gacha_rules.test.mjs`、`rust/server/src/lib.rs` の `points_exchange_uses_exchange_cost_by_rarity`

## 期間つきのミッション（`/api/missions`・`/api/missions/claim`。docs/accounts.md「Phase 6：ミッション」）

旧 Node 版の `server/accounts/missions.js` を `rust/server/src/missions.rs` に移した。数値は `data/missions.json`（読めない・id が重なる・`metric` が知らないもの・`target` が0のときは起動を止める）。

- **デイリー**（プールから日付で決まる `pickDaily` 個。全員同じ）・**ウィークリー**（月曜 0:00 で切り替わり）・**シーズン**（`seasons.json` のシーズン）。区切りは日本時間。期間の鍵はデイリー `2026-11-30`、ウィークリー `w2026-11-30`（その週の月曜）、シーズン `s1`
- **進み具合はサーバーが数える**：経験値（`progress::record_match`）を数える席と同じ（本人確認つき・別のアカウントが相手にいる・同じアカウントが2席でない）。すぐ終わった試合も数える（旧版と同じ）。数えるもの：`matches`・`wins`・`rankedMatches`・`rankedWins`、その試合でサーバーが見た `cardsFused`（`fuses`）・`monsterDefeated`（`monsters`）。画面が達成を申告する口はない。ひとりで遊ぶ・同じ端末はサーバーを通らないので数えない
- `POST /api/missions`（`{ userId, secret }`）→ `{ ok, daily, weekly, season }`。それぞれ `{ key, resetsAt, missions: [{ id, name, metric, target, coins, progress, completed, claimed }] }`
- `POST /api/missions/claim`（`{ userId, secret, missionId }`）：今の期間の、達成済みで未受け取りのものだけ。コインと「受け取った」は同じ保存で入る（お財布の出入りの理由は `mission`）。断る文：「そのミッションはありません」「そのミッションは、いまはありません」「まだ達成していません」「もう受け取っています」
- 試合が終わったときの `progressResult` の各席に `missionsCompleted`（その試合で新しく達成したミッションの ID）を足した
- 記録はお財布（`mission_progress`）。終わったデイリー・ウィークリーの記録は、次に書くときに消す（シーズンは残す）。データの書き出しにも入る
- デイリーの選び方は旧版（sha256 の並び）と違い FNV-1a の並び（どちらも日付と ID だけで決まる）
- v2 の画面の「1回きりのミッション」（`data/v2/economy.json`・`/api/economy/mission`）とは別。画面に出すのは UI 担当
- テスト：`missions.rs` の中（日付・読み込み・検証・イベントの数え方）、`tests/online_tests.rs` の `server_counts_period_missions_and_pays_once`
