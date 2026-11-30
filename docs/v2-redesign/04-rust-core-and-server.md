# 04. Rustコア（WASM）＆Rustオンラインサーバー仕様書

対象：**Track D（Rustコア＆WASM担当AI）** / **Track E（Rustオンラインサーバー担当AI）**

---

## 1. 目的とアーキテクチャ方針

1. **Single Source of Truth（ロジック一本化）**:
   - 対戦ルール・カード効果・属性反応・200スキルツリー計算・CPU思考・バランス検証を **1つの純Rustクレート（`castlefield-core`）** に集約する。
   - 同じクレートを **ブラウザ（`castlefield-wasm`）** と **サーバー（`castlefield-server`）** の両方から利用し、クライアント／サーバー間のルールズレを構造上ゼロにする。
2. **完全決定論（Deterministic Simulation）**:
   - 乱数生成器（例：`StdRng` / `ChaCha8Rng`）をシード付きで外から注入する設計とし、同じデータ＋同じシード＋同じ操作列で **100%同一の結果** を再現可能にする（リプレイ・観戦・AI探索・自動検証の土台）。
3. **既存 `data/*.json` との100%互換**:
   - `data/cards.json`, `data/rules.json`, `data/monsters.json`, `data/stages.json`, `data/weather.json`, `data/upgrades.json`, `data/castles.json`, `data/decks.json`, `data/rarities.json`, `data/modes.json`, `data/factions/*`, `data/classic/*` をそのまま `serde` で読み込めるようにする。

---

## 2. Cargo ワークスペース構成（`rust/`）

```text
rust/
  Cargo.toml                      # workspace: castlefield-core, castlefield-wasm, castlefield-server
  crates/
    castlefield-core/             # 純Rust（no I/O, no DOM, WASM互換）
      Cargo.toml
      src/
        lib.rs
        data/                     # data/*.json の serde 型定義＆バリデーション
        model/                    # GameState, Player, Castle, Soldier, Monster, Road, Status
        events.rs                 # CLAUDE.md 全イベントの enum（serde tag="type"）
        rng.rs                    # 決定論 RNG トレイト（テスト用に固定シード/配列注入可）
        game/                     # Game 構造体・ターン進行・進軍・戦闘・防御・合成・強化
        skills/                   # クラシック200ノードスキルツリー判定＆効果フック
        factions/                 # 4陣営モード固有効果・属性付着・反応・常時精霊
        ai/                       # CPU戦略（random/aggro/smart/defensive/rush/guard/pass）
        sim/                      # 高速バランスシミュレーター（マルチスレッド対応）
        visibility.rs             # オンライン対戦のプレイヤー別秘匿フィルタ
    castlefield-wasm/             # wasm-bindgen ブリッジ（web/ から呼び出し）
      Cargo.toml
      src/lib.rs                  # WasmGame（GameEngineAdapter と完全一致するJS API）
    castlefield-server/           # オンライン対戦＋アカウント＋ショップ/ガチャサーバー
      Cargo.toml
      src/
        main.rs
        config.rs                 # 環境変数（既存 .env.example / CF_* 互換）
        routes/
          health.rs               # /healthz, /readyz, /metrics
          room.rs                 # /api/join, /api/action, /api/stream (SSE互換) + /api/ws (WebSocket)
          account.rs              # 認証・プロフィール・フレンド・ランキング・ミッション
          economy.rs              # ショップ購入・ガチャ抽選・天井・スキン装備
        lobby.rs                  # 部屋管理・席管理・CPU参加・切断タイムアウト・イベント履歴再送
        db.rs                     # SQLite（rusqlite / sqlx）既存スキーマ互換
  tests/
    golden_parity.rs              # 既存JS版（Node）との同一シード結果比較テスト
```

---

## 3. `castlefield-core` のAPI＆互換契約（Track D）

### 必須メソッド（`CLAUDE.md` の「ロジックとUIの約束」に完全準拠）
- `Game::new(config: GameConfig) -> Result<Self, DataError>`
- `start(&mut self) -> Vec<GameEvent>`
- `mulligan(&mut self, player_id: &str, card_ids: &[String]) -> ActionOutcome`
- `get_state(&self, viewer_id: Option<&str>) -> GameStateView`
- `can_play_card(&self, card_id: &str, target: Option<&PlayTarget>) -> ActionCheck`
- `get_targets(&self, card_id: &str) -> Vec<PlayTarget>`
- `play_card(&mut self, card_id: &str, target: Option<&PlayTarget>) -> ActionOutcome`
- `discard(&mut self, card_ids: &[String]) -> ActionOutcome`
- `can_buy_upgrade(&self, upgrade_id: &str) -> ActionCheck`
- `buy_upgrade(&mut self, upgrade_id: &str) -> ActionOutcome`
- `can_defend(&self, card_id: &str, target: Option<&PlayTarget>) -> ActionCheck`
- `get_defense_targets(&self, card_id: &str) -> Vec<PlayTarget>`
- `defend(&mut self, card_id: &str, target: Option<&PlayTarget>) -> ActionOutcome`
- `pass_defense(&mut self) -> ActionOutcome`
- `can_fuse(&self, card_id_a: &str, card_id_b: &str) -> ActionCheck`
- `fuse(&mut self, card_id_a: &str, card_id_b: &str) -> ActionOutcome`
- `end_turn(&mut self) -> ActionOutcome`
- `surrender(&mut self, player_id: &str) -> ActionOutcome`

### 実装の段階分け（Track D はいきなり全部書かず、テスト通過順に積む）
1. **Milestone D1（通常モード1vs1完全互換）**:
   - `data/cards.json` + `rules.json` + `monsters.json` + `upgrades.json` + `castles.json` + `decks.json` + `rarities.json` + `stages.json` + `weather.json` の全ルール・全イベント順・サイコロ・合成・防御・マリガン。
   - **受け入れ条件**: 既存 `js/game/Game.js` と同じシード・同じ操作列で100試合シミュレーションし、**全ターンの状態・イベント種別・勝敗が100%一致**すること。
2. **Milestone D2（WASMビルド＆CPU戦略）**:
   - `wasm-pack build --target web` で `castlefield-wasm` を生成し、`web/src/engine/wasmAdapter.ts` から呼び出せること。
   - 7種CPU戦略（`strategies.js` 互換）の移植＋高速化。
3. **Milestone D3（多人数・チーム戦・4陣営・クラシック200スキルツリー）**:
   - `data/factions/*` の4陣営ルール・属性反応・常時精霊。
   - `data/classic/*` の200ノードスキルツリー判定＆効果。
   - 既存 `tests/*.test.js` のシナリオをRustテストへ移植し全合格。

---

## 4. `castlefield-server` のAPI＆モバイル回線対策仕様（Track E）

### 技術選定
- **HTTP/WS**: `axum` + `tokio` + `tower-http`（CORS、圧縮、静的ファイル配信、トレース）
- **DB**: `rusqlite`（または `sqlx` SQLite）— 既存 `docs/accounts.md` のDB仕様に準拠
- **シリアライズ**: `serde` + `serde_json`

### エンドポイント仕様
1. **既存互換API（現行クライアント＆段階移行用）**
   - `GET /healthz`, `GET /readyz`, `GET /metrics`
   - `POST /api/join`（合言葉入室・モード指定・ログイン名自動反映）
   - `POST /api/action`（トークン認証＋ `method` / `args` 実行）
   - `GET /api/stream?token=...`（SSE互換）
   - アカウント・プロフィール・ランク・フレンド・ガチャ・ショップ・スキン装備API（`docs/accounts.md` および `server/accounts/http.js` の全ルートと互換）
2. **新世代WebSocketプロトコル（外遊びスマホ回線最適化）**
   - `GET /api/ws?token=<seatToken>&lastSeq=<n>`
   - **イベント連番（`seq: u64`）付与**: 部屋内の全イベントに単調増加の連番を振り、直近200件をリングバッファ保持。
   - **瞬断からの無痛復帰**: 電車・エレベーター等で回線が切れて再接続した際、`lastSeq` 以降の未受信イベントだけ即座に差分再送（抜けが大きい場合は最新 `state` スナップショットを再送）。
   - **ハートビート**: 15秒間隔の Ping/Pong でゾンビ接続を検知し、一定時間内に復帰すれば席と試合をそのまま維持。
3. **静的配信（SPA対応）**:
   - `web/dist/` および `/data/`, `/assets/` を配信。`.webp` / `.glb` / `.wasm` に適切な `Content-Type` と長期キャッシュヘッダ（ハッシュ付きファイルは `immutable`）を付与。

---

## 5. セキュリティ＆運用要件
- 試合の勝敗・ガチャ抽選・コイン消費・ショップ購入・装備変更は **すべてサーバー側権威（Server-Authoritative）** で検証し、クライアント申告値を信用しない。
- リクエストボディ上限（16KB）、レート制限、パス・トラバーサル防止を維持。
- `cargo clippy --all-targets -- -D warnings` および `cargo test --workspace` が警告ゼロで通ること。

## 相手の接続が切れたとき（WebSocket。2026-11-29）

CLAUDE.md の STEP 4「試合中に相手が抜けたとき」を v2 に入れた。
- サーバーは席ごとに、つないでいる WebSocket の数を数える（`Room.connections`）。0 → 1・1 → 0 になったら、部屋の全員にイベント `{ type: "seatConnection", playerId, connected }` を流す（ほかのイベントと同じく seq がつき、取りこぼしても再接続で届く）
- つないだ直後には、その接続だけに `{ type: "seatConnections", seats: { p1: true, p2: false } }`（今の接続の様子。CPU はいつも true）を送る
- 自動では決着しない（待つ時間の上限はない）。画面は相手が切れているあいだ「接続が切れています。戻るのを待っています…」と「やめる」（部屋を出てホームへ。勝ち負けはつかない）。ランクマッチは今までの「相手が動きません」の帯の文を「相手の接続が切れています」にする（放置の勝ちの申し出はそのまま）
- SSE（`/api/stream`）には送らない（v2 の画面は WebSocket だけを使う）
- テスト：`rust/server/tests/integration_tests.rs`

## ページを読み直したときのつなぎ直し（合言葉の部屋。2026-11-29）

CLAUDE.md の STEP 4「ページを読み直した・閉じて開き直した人は、同じタブなら元の部屋につなぎ直す」を v2 に入れた。
- 画面は、合言葉の部屋に入ったら席の鍵（`token`・`playerId`・合言葉・サーバー）を `sessionStorage`（`cf2_online_room`。タブごと）に覚える（`web/src/engine/onlineResume.ts`）
- 起動したとき、覚えた鍵で `/api/action` の `getState`（何も変えずに今の盤面と seq を返す。新しく足した）を呼び、試合が続いていれば、その席にそのままつなぐ（`OnlineEngineAdapter.attach`）。終わっていた・鍵が使えない（サーバーの起動し直しなど）ときは忘れる
- 自分から出た（「ホームに戻る」「やめる」）・試合が終わったら忘れる（読み直しても入り直さない）
- ランクマッチも同じタブならつなぎ直す：試合を始めたときに「ランクマッチの席」として覚え、起動時に `/api/ranked/status` で、同じ席の鍵の試合が続いているかを確かめてから戻る（覚えていなければ戻らない。自分から「ホームに戻る」を押したあとは、読み直しても試合に引き戻さない）

## 合言葉の部屋の「もう1回」（2026-11-29）

CLAUDE.md の STEP 4 の `rematch` を v2 に入れた（前は、v2 の画面が同じ合言葉で入り直そうとして、部屋が満員で入れなかった）。
- `/api/action` の `rematch`：試合が終わったあとだけ。人の席が全員押したら、同じ部屋・同じ席・同じ設定で新しい試合を始める（乱数の種は新しくする。CPU は押さない）。押した人がまだ足りないときは、部屋にイベント `{ type: "rematchVotes", votes: [席] }` を流す。試合中は「試合が終わってから押してください」、ランクマッチは「ランクマッチでは使えません」（待合室で次の相手を探す）
- 画面：リザルトの「もう1回」を押すと「相手を待っています…」（押せない）。相手が先に押していれば「相手が「もう1回」を押しました」。新しい試合の盤面が届いたら、同じ席の鍵でつなぎ直して画面を作り直す（読み直しのつなぎ直しと同じ仕組み）
- テスト：`rust/server/tests/integration_tests.rs`（2人：片方だけでは始まらない・票が届く・2人目で始まる・試合中は断る／CPU：1人で始まる）

## 文字のチャット（2026-11-29）

CLAUDE.md の「チャットとスタンプ」のうち、文字のチャットを v2 に入れた（スタンプは前からあった）。
- `/api/action` の `chat`（`args: [{ text }]`）：制御文字を空白にして前後を取り、1〜40文字（「1〜40文字で入れてください」）。同じ席からつづけて送れるのは 0.6 秒ごと（「少し待ってから送ってください」）。部屋に `{ type: "chatSent", playerId, text }` を流す（seq つき。つなぎ直しでも届く）
- 画面：スタンプの帯の下に「ひとこと」の入力欄と「送る」（オンライン・ひとりで遊ぶとき。同じ端末の2人では出さない）。吹き出しに `💬 文字` を3.5秒。文字は React の文字として出す（HTML にしない）。ひとりで遊ぶときは、文字に合うスタンプで CPU が返す（旧版 `js/main.js` の `CPU_TEXT_REPLY` と同じ表。`web/src/engine/chatRules.ts`）
- 旧版にあった「直近30通のログ」「部屋の画面のチャット」「アカウントのアイコン・ランクの表示」は、v2 に部屋の画面がないので入れていない
- テスト：`web/tests/chat_rules.test.mjs`、`rust/server/tests/integration_tests.rs`

## 断られた操作の理由（画面。2026-11-29）

- 画面の `OnlineEngineAdapter` は、操作をサーバーに送ったら返事を待たずに進める（先に画面の簡易な判定で出せるかを見る）。サーバーに断られたとき、前は理由を捨てていたので「押しても何も起きない」になっていた。今は `result.ok: false`（ふつう）か、一番上の `ok: false`（部屋・席の確かめで断られたとき）の理由を、画面のお知らせに出す（`setRejectHandler`）

## 今出せるか（`playable`。2026-11-29）

旧サーバー（STEP 4）と同じく、サーバーが「手札の各カードを今出せるか」を送るようにした。前は画面が盤面から推測していて（`OnlineEngineAdapter.canPlayCard` の簡易な判定）、出せる対象（魔物・兵士・レーン）や出せない理由がサーバーと食い違うことがあった。
- `playable_for(game, 席)`：`[{ cardId, ok, reason?, needsTarget?, targets: [{ playerId?, roadId?, soldierId?, monsterId? }] }]`。防御の場面は防御する人だけ `can_defend` / `get_defense_targets`、自分の番のメインは `can_play_card` / `get_targets`、ほかは ok:false（「あなたの番ではありません」「相手が防御を選んでいます」「試合は終わりました」）
- コアの `can_play_card` は対象を選ぶカードを `ok: false`（「対象を選んでください」）で返すので、約束どおり `{ ok: true, needsTarget: true }` にそろえて送る
- 入れる場所：WebSocket の state のメッセージ（`playable`）、`/api/action` と `/api/join` の返事（`playable`）。画面はあればこれを使い、なければ（古いサーバー）今までどおり推測する
- 強化も同じく `upgrades_for(game, 席)`（`{ upgradeId: { ok, reason? } }`。自分のメインの場面でなければ全部 ok:false）を `upgrades` として送る。前の画面の判定はコインしか見ていなかった（回数の上限・買うたびの値段・手番を見ていなかった）

## 攻撃を受けたときの防御を p2 にも聞く（Rust のコア。2026-11-29）

- Rust のコアは、城への攻撃の防御（`defenseRequested`）を**守るのが p1 のときだけ**聞いていた（`game.rs` の決め打ち）。オンラインの p2 の人は防御カードを出せず、JS の `Game.js`（仕様）とも違っていた。だれが守るときでも聞くようにした
- サーバーの `Room::run_cpus` は、防御を選ぶのが CPU の席なら、その CPU を動かす（防御しないで受ける）。これがないと、人が CPU の城を攻めたとき部屋が止まる
- `web/public/wasm/castlefield_wasm.wasm` も作り直した（ひとりで遊ぶの Rust エンジン。CPU が守るときは画面の CPU の動かし方が受ける）
- テスト：`rust/tests/js_vs_rust_parity.test.mjs`（p2 が反射で守る。直す前の wasm では落ちる）、`rust/server/src/lib.rs` の `cpu_defender_does_not_stall_the_room`
- 兵士への攻撃（`damageEnemySoldiers`：サンダー・雷光・大雷など）も、当たる兵士の持ち主が盾を持っていれば、当たる前に防御を聞く（`kind: "soldiers"`、`defenseRequested` に `soldierIds`）。前は Rust のコアだけ聞かずに当たっていた。テスト：`js_vs_rust_parity.test.mjs` の盾のテスト（直す前の wasm では落ちる）
- まだ Rust で聞かない攻撃：城への魔法が先頭の兵士に当たるとき（クラシック）など、JS の `requestDefense` を使う残りの場所。Rust のコアを使うのは通常モードだけなので、通常モードのカードでは今のところ差はない

## Rust のコアと JS の Game.js の食い違いを直す（2026-11-29）

同じカードだけの山札（シャッフルの違いが効かない）で、JS と Rust に同じ手を打って1手ごとに状態を比べ、食い違いを探した（探索の道具はリポジトリの外。見つけたものはテストに足す）。
- **兵士の枠**：Rust は兵士を「1ターン1枚のメイン」として数えていた（盤面の兵士の上限 3×枚数 という仕様にない決まりもあった）。JS（仕様）どおり、兵士は1ターン `soldiersPerTurn` 枚まで、メイン（攻撃の魔法など）とは別枠にした。精霊・コインのカード・コインのサイコロも、Rust では「メイン」になっていたが、JS どおり何枚でも出せる「補助」にした（`Game::slot_of`。state に `soldiersPlayedThisTurn`）
- **ターンの始めのコイン**：Rust は1ターン目に `coinPerTurn` を渡していなかった。JS どおり毎ターン渡し、`coinsChanged`（`reason: "turn"`）も出す
- **ドロー**：Rust は `drawPerPlayed`（前のターンに出した枚数ぶん引く）を見ていなかった
- **進軍**：Rust は1マス動いてから「同じマス」の相手とだけ戦い、1マスごとに soldierMoved を出していた。JS（仕様）どおり、進む前と1マスごとに「同じマスか1つ先」の相手の兵士（いちばん近い・先に出された方）・魔物を確かめて止まり、soldierMoved は止まったマスまでの1回にした（城に着いたら to は laneLength。城が落ちたら残りは動かさない）
- **射撃**：Rust の弓兵・魔法使いは射程を見ず、同じ道のどこにいる相手でも撃っていた。range マス先までの相手だけ（いちばん近い・先に出された方。属性のボーナスも）、魔物も射程の中だけ、魔法使いが城を撃つのは撃つ相手がいないときだけにした。凍っていても残りのターンは減る
- **毒**：Rust は毒の魔法（`poisonEnemy`）で城を毒にしていなかった・兵士の毒が治らなかった（盾も先に受けていた）。JS どおり、兵士と城の両方を毒にし（重ねがけは足し算、上限 `poisonMax`、残りは `poisonTurns` に戻る）、城は持ち主のターンの始めに城壁を通さずに受け（`castlePoisoned` / `castleCured`、state に `castlePoison` / `castlePoisonTurns`）、兵士は盾を通さずに受けて回数が来たら治る。忍者には当たらない
- **凍結**：Rust は重ねがけで回数を足していた。JS どおり長い方にそろえる
- **背水の陣**：Rust は兵士を出したときの攻撃に足していた（state の attack にも入り、回復しても残った）。JS どおり、戦う・撃つ・城を攻めるときに足す（`attack_of`）。線は「上限 × 割合」を四捨五入（60 なら 20）、城HPが変わるたび（回復・毒・魔物の攻撃も）確かめる
- **魔物の城への攻撃**：Rust は道の両はしの城を両方、城壁ごしに攻めていた（`castleDamaged` も出ていた）。JS どおり、どちらか1つの城を城壁を通さずに攻め、`monsterAttackedCastle` だけを出す
- **精霊**：Rust は水・風・土の精霊も相手に向けていて出せなかった・何体でも重ねられた・土の精霊が城壁を足していた。JS どおり、火は相手、水・風・土は自分に向け、1人1体（入れ替わる）、呼んだターンは効かず、残りは自分のターンの終わりに減る。土は自分の城と兵士が受けるダメージを軽く（最低1）、風は自分の兵士の速さの最低値
- **浄化**：Rust は自分に向けて出せず、相手の兵士にも当たらず、MP も使わなかった。JS どおりにした（ほかに MP を使う魔法の一覧も JS の MP_EFFECTS にそろえた）
- **ゴッドサイコロ**：相手に向けて出せるようにした（攻撃の相手を選ぶ）
- **チェーン・ブラスト**：Rust は狙った1体にしか当てていなかった。JS どおり、同じ道の前後1マスと、となりのレーンの同じマスの同じ陣地の兵士に半分（切り上げ）。盾の防御を聞くときも、兵士ごとの量で当てる
- **夜**：Rust は夜が終わらなかった。JS どおり `nightRounds` 周で昼に戻る（`nightChance` などのルールの数値も読む）
- **ドロー**：Rust は山札の末尾から引いていた。JS（`pile.deck.shift()`）どおり先頭から引く
- **乱数（Mulberry32）**：Rust の式が1か所違っていた（JS の `Math.imul(t ^ (t >>> 7), 61 | t)` を `t * ((t ^ (t >> 7)) | 61)` と書いていた）。最初の数回は同じ値が出ることが多く気づきにくかったが、2人目の山札から並びがずれていた。JS と同じ式に直し、JS で出した値と比べる単体テスト（`rng.rs`）を足した
- **捨て札の順**：Rust は手札の上限で捨てたカードを手札の順に捨て札に入れていた。JS どおり選んだ順に入れる（山札を混ぜ直すときの並びに効く）。倒した魔物のカードは、出しても捨てても使い切り置き場へ（JS の `throwAway`）
- **防御カードの置き場**：Rust は防御で出したカードを、1人1つの山札でも共通の置き場に入れていて、山札に戻らなかった。その人の置き場へ
- **城壁の上限**：Rust は城壁が上限（`armorMax`）まで積んであっても、城への攻撃で防御を聞いていた。JS の `armorFull` どおり、もう置けない城壁は数えない（`armor_full`）
- **魔物の出現**：Rust は確率が0でも乱数を1つ使っていて、そのあとの混ぜ方がずれた。0なら使わない（`>=` で比べるのも JS と同じに）。魔物の種類の選び方（重み・後半ほど強い）も、下の「魔物」で JS どおりにした
- **兵士が城に着いたときの防御**：Rust は聞かずに当てていた。JS どおり、城壁・身代わりを出せるなら進軍を止めて聞き、返事のあとで残りの兵士の進軍を続ける（`march_resume`）。身代わりなら兵士だけが消える
- **CPU が人の防御を終わらせていた**：`run_cpu_turn` は防御の場面なら守るのがだれでも「防御しない」にしていた。画面の CPU は手番の人（CPU）を動かすので、CPU の攻撃に人が防御を選ぶあいだ、0.5秒ほどで勝手に終わっていた。守る人が自分のときだけにした（`Game::acting_player_id` も足した）
- **周回の上限**：Rust は `maxRounds: 0`（上限なし）でも1周目で決着していた。また、決着するときにターン数と手番を進めていて、勝つ人も城HPの多さだけで決めていた。JS どおり、その周回を全員が終えたら手番を進めずに、城HPの割合 → 城HP → 後ろの席で決める
- **1手ずつ比べるテスト**：`rust/tests/js_vs_rust_stepwise.test.mjs`（83組＋見本デッキ12試合。`infantry+shield` のように混ぜた山札も。CI の rust.yml にも足した）。天候の呪文・サイコロも一致する。ステージのしかけ（属性の倍率・魔法の増加・溶岩・氷・砂漠）も入れて、ステージごとの組と、全カードから作った80組（6つのステージを順に使う）で比べる
- **CPU の戦い方を比べるテスト**：`rust/tests/js_vs_rust_cpu.test.mjs`。Rust の CPU（`ai.rs`）は `js/game/strategies.js` を移したもの（random・aggro・smart・defensive・rush・pass・guard と、防御の返事・手札を捨てる・マリガン・強化の購入・合成・MP の補給。4陣営・スキルにしかない分岐は入れていない）。JS は `tests/sim/sim.js` と同じ動かし方、Rust は wasm の `cf_sim_step` で、同じ CPU の乱数（`cf_set_cpu_seed`）で1歩ずつ比べる。並べ替えは V8 の二分挿入ソートを写した `js_sort`（速さのない兵士の NaN の比べ方まで同じ）
- **デバッグ用メソッド**：Rust のコアにも `debug_set_castle_hp`・`debug_set_hand`・`debug_set_deck`（CLAUDE.md「デバッグ用」と同じ。イベントは出さない・断る文も同じ）を足し、wasm から `cf_debug_set_castle_hp`・`cf_debug_set_hand`・`cf_debug_set_deck`（カード種類は JSON の配列）で呼べる。`rust/tests/js_vs_rust_debug.test.mjs` が、始める前に同じ手を入れて CPU 同士で決着まで JS と一致するかを確かめる。**画面（`web/src/engine/wasmAdapter.ts`）はまだ `?debug=1` で JS のエンジンに切り替えている**（Rust のまま使うのは UI 担当の変更）。カードID：JS は山札を作り直した時点で ID を振り、Rust は引いた時点で振るので、ID の数字は同じにならない（種類と並びは同じ）
- **オンラインの Rust サーバーの CPU の強さ**：`POST /api/join` に `cpuLevel`（`"easy"` / `"normal"` / `"hard"`。`cpu: true` のときだけ使う）を足した。よわい＝defensive・ふつう＝rush・つよい＝smart（CLAUDE.md「ひとりで遊ぶ」と同じ）。省略すると `"hard"`（前からの動き。今の画面は送っていないので変わらない）。ほかの値は「CPU の強さは easy / normal / hard のどれかにしてください」で断る。「もう1回」でも同じ強さのまま。**画面（`web/src/engine/onlineClient.ts` の join）で選んだ強さを送るのは UI 担当の変更**
- **JSON のキーの順**：Rust の JSON のオブジェクトは辞書順（BTreeMap）だったので、`data/decks.json` の見本デッキ（`{ 種類: 枚数 }` の書かれた順）から作る山札の並びが JS と違った。キーを書かれた順のまま持つ `JsonMap` にし、`DeckDef.cards` も書かれた順の配列にした（同じキーは元の位置で値だけ替わる・比べるときは順を見ない、は JSON.parse・BTreeMap と同じ）
- **data の順**：`GameConfig` のマップ（cards・monsters・decks など）も、書かれた順のまま持つ `OrderedMap`（`ordered.rs`。API は BTreeMap と同じ）にした。JS は `Object.keys(cardDefs)` の順で乱数を使う（ごほうびのカード・魔物の種類など）ので、辞書順だと同じ種でも選ばれるものが変わる
- **魔物**：JS どおり、魔物の種類は重み（後半ほど強い魔物）で選び、出る道は2人の間のレーンからランダム、倒したあとは2人の間ごとに間隔をあける。放置すると育ち（HP・攻撃・ごほうびのレアリティ）、城への攻撃は攻めるたびに重くなる（夜は上乗せ）。倒したら、ごほうび（ラッキーなら1つ上）のカードを cards.json の順・重みで選び、魔物のカード（`monster`）も手に入る。兵士との戦いは属性も効き、魔物を倒すのは兵士が受けたあと（`monsterClashed`・`monsterEvolved` も出す）
- **MP**：`mp_cost_of` を JS の `mpCostOf` と同じにした（魔物のカード・maxMp 0 は0、MP を使わないカードに書いた mpCost は mpAllCards のときだけ）
- **天の恵み・スライム**：天の恵みは先に引いてから元の手札を捨てる。スライムは城と MP の両方が回復できるときだけ乱数で選ぶ
- **護衛**（ゴーレムの `role: "guard"`）：PR #260 で Rust にも入れた（`guard_covers`）。暗殺者・護衛の組も1手ずつ比べている
- **シャッフル**：上の2つで、同じ種・同じデッキなら JS と Rust で山札の並びが一致する。見本デッキ3組×12の種（魔物・天候・夜なし、決まった手の打ち方）で、全部最後まで1手ずつ一致した（テストには3組×4の種）。魔物・天候・サイコロを入れた試合も、今は一致する（`WORLD` の組と全カードの80組）


## 部屋の後片付け（CLAUDE.md STEP 4「30分だれもつないでいない部屋は消す。部屋は全部で1000まで」）

前は Rust のサーバーが部屋を一度も消していなかった。決着した部屋に同じ合言葉で入ると、サーバーを再起動するまでずっと「部屋が満員です」になり、部屋もメモリに残り続けていた。

- 部屋は「最後に人の気配があった時刻」（`Room::last_seen_at`：入った・操作した・WebSocket がつながった／切れた）を持つ。だれかが WebSocket でつないでいる間は「だれもいない」にならない
- 合言葉で入るたびに（`api_join`）片付ける（`sweep_rooms`）：
  - だれもつないでいない時間が **30分**（`ROOM_EXPIRE_MS`）を超えた部屋は消す（ランクマッチの部屋も）
  - 入ろうとしている合言葉の部屋が、**始まる前か決着したあと**で、だれもつないでいない時間が **30秒**（`ROOM_RECREATE_MS`）を超えていれば、作り直す。**試合中の部屋は作り直さない**（つなぎ直しを待つ。CLAUDE.md「試合中に相手が抜けたとき」）。決着したあとの部屋も作り直すのは、この版のサーバーに「部屋を出る（leave）」がなく、決着した部屋の合言葉が使えなくなるため（判断）
  - 部屋は全部で **1000**（`MAX_ROOMS`）まで。いっぱいなら「部屋がいっぱいです。少し待ってから入ってください」
- 消した部屋の席の鍵（token）も消す。残すと、同じ合言葉で作り直した部屋の席を古い鍵で操作できてしまうため。古い鍵の操作は 403「部屋に入っていません」
- SSE（`/api/stream`）のつなぎは数えていない（今の画面は WebSocket だけを使う）
- テスト：`tests/online_tests.rs` の `idle_rooms_are_recreated_or_removed_and_old_tokens_stop_working`

## 合言葉と表示名の長さ（CLAUDE.md STEP 4「合言葉（1〜32文字）と表示名（1〜16文字）」）

前は Rust のサーバーが、合言葉が空でないことしか確かめていなかった（長い合言葉・長い表示名をそのまま受けていた）。

- 合言葉：前後を取って1〜32文字。33文字以上・改行などの制御文字は 400「合言葉は1〜32文字にしてください（改行などは使えません）」
- 表示名：**断らずに整える**（制御文字は空白、前後を取り、16文字で切る。空なら「プレイヤーN」）。ゲストを作るときの名前と同じ扱い（`ranked::trim_name`）。断らないのは、画面（`web/src/App.tsx`）の表示名の入力欄が18文字まで打てるため（判断。入力欄を16にするのは UI 担当）
- テスト：`tests/online_tests.rs` の `passphrase_and_name_lengths_follow_the_spec`

## スタンプは一覧にあるものだけ（CLAUDE.md「チャットとスタンプ」）

前は `/api/action` の `stamp` が、32文字までの任意の文字をそのまま `stampSent` で流していた。画面（`BattleScreen.tsx`）は知らない ID を文字として出すので、チャットの決まり（制御文字を空白・0.6秒ごと）を素通りして文字を連投できた。

- `data/stamps.json` にある ID だけを通す（ほかは「そのスタンプはありません」）。一覧はサーバーの起動時に読み、壊れている・ID のないもの・ID が重なるときは起動を止める
- 文字のチャットと同じ間隔（`CHAT_INTERVAL_MS`＝0.6秒。文字とスタンプで共通）
- テスト：`tests/integration_tests.rs`（知らない ID・届く・続けて送る）、`lib.rs` の `broken_gacha_json_stops_startup`（壊れた stamps.json も）

## 本文の大きさと、読めなかった本文への返事（CLAUDE.md STEP 4「壊れた JSON は 400、大きすぎる本文（16KB 超）は 413。どれも `{ ok: false, reason }`」）

前は上限が axum の既定（2MB）で、壊れた JSON・形の違う本文には axum の文字だけの返事（400・415・422）を返していた。

- API の本文は16KB（`BODY_LIMIT`）まで。デッキの保存・取り込み（`/api/decks/put`・`/api/decks/import`）だけ64KB（`DECK_BODY_LIMIT`。4枠ぶんのカードの一覧を送るため）
- 超えたら 413 `{ ok: false, reason: "送る内容が大きすぎます" }`。壊れた JSON・要る項目がない・Content-Type がないものは 400 `{ ok: false, reason: "送る内容の形が違います" }`（前は 422・415 もあった）
- API が自分で返した JSON の返事（「合言葉を入力してください」など）はそのまま（`json_rejections` は JSON でない返事だけを置きかえる）。画面・データの配信には効かない
- テスト：`tests/online_tests.rs` の `oversized_or_broken_bodies_get_json_errors`

## 相手の手札のカード ID を出そうとしたときの文（CLAUDE.md STEP 4「相手の手札にあるかどうかにかかわらず『そのカードは手札にありません』」）

前は、手番の人が相手の手札のカード ID を `playCard` で送ると、コアの答え「あなたの番ではありません」がそのまま返り、ない ID の「そのカードは手札にありません」と文が分かれていた。捨て札などで見えたカード ID が、いま相手の手札にあるかを探れた。

- サーバーで「そのカードは手札にありません」にそろえる（`hide_other_hands`）。コアの文は、ひとりで遊ぶ・同じ端末（JS の Game.js と同じ）のために変えない
- 合成・捨てる・防御は、もともと自分の手札だけを見て同じ文を返す
- テスト：`tests/online_tests.rs` の `playing_an_opponents_card_id_gives_the_same_reason_as_a_missing_card`（直す前は落ちることを確かめた）

## 1人だけの部屋では `start` を断る

前は、合言葉の部屋に1人だけのとき `/api/action` の `start` を送ると、相手のいないまま試合が始まり、2人目が入ったときの開始の処理（盤面を全員に送る・装備を知らせる）も飛ばされていた（今の画面は `start` を送らない）。2人そろっていなければ「対戦相手を待っています」で断る。テスト：`tests/online_tests.rs` の `start_waits_for_the_second_player`

## オンラインのマリガン（CLAUDE.md「コイントス・後攻の補正・マリガン」：オンラインは `method` に `mulligan`）

前は、Rust のサーバーが `rules.mulligan` を切っていて、`mulligan` の操作もなかった（画面の `onlineAdapter.ts` は送る作りになっていた）。Rust のコアのマリガンも、JS の Game.js（仕様）と違って `mulliganStarted` / `mulliganDone` を出さず、`getState().mulligan` もなかった。

- **コア**（`game.rs`）：JS と同じに
  - `start()` で `mulliganStarted`（`playerIds`・`firstPlayer`）、引き直したら `mulliganDone`（`playerId`・`count`・`returnedIds`・`cardIds`＝引いたカード）。引き直しで引いたカードは `cardDrawn` では知らせない
  - `getState().mulligan`：`{ pending: まだ選んでいない人 }`（`phase` が `"mulligan"` のときだけ。ほかは `null`）
  - 断る文：「今は手札を引き直す場面ではありません」「手札の引き直しはもう選びました」「同じカードを2回選んでいます」「そのカードは手札にありません」。マリガンのないルールで `"ready"` のときに呼ぶとターン1を始める動きは、画面の互換のため残した（JS にはない）
  - `web/public/wasm/castlefield_wasm.wasm` も作り直した（ひとりで遊ぶ。今までもマリガンはできていた。イベントが増えただけ）
- **サーバー**：`rules.json` の `mulligan`（今は `true`）をそのまま使う。`/api/action` の `mulligan`：自分の席だけ、自分の番でなくても送れる。`args` は `[cardIds]`（CLAUDE.md）か画面の `[playerId, cardIds]`（`playerId` は見ない）。`mulliganDone` は本人以外に `{ playerId, count }` だけ（前からの `filter_event_for`）
  - CPU の席は、マリガンの場面になったらすぐ選ぶ（兵士のない手札なら全部戻す。`ai::mulligan_choice`）
  - ランクマッチもマリガンから始まる。「勝ちを申し出る」（`claimIdle`）は、マリガンのあいだは「まだ選んでいない人」を待たせている側として扱い、自分がまだなら「先に最初の手札を選んでください」
- テスト：`rust/tests/js_vs_rust_parity.test.mjs`（イベント・`pending`・断る文が JS と同じ）、`tests/integration_tests.rs`（引き直し・相手には枚数だけ・2回目は断る・画面の形の引数・もう1回の試合もマリガンから）、`tests/ranked_tests.rs` の `idle_claim_during_mulligan_blames_the_player_who_has_not_chosen`。試合を進めるほかのテストは、最初に全員が引き直さない手順を足した

## 部屋を出る（`leave`。CLAUDE.md STEP 4「自分から部屋を出る」。旧 Node 版 `server/rooms.js` の leave を移した）

- `/api/action` の `leave`：自分の番でなくても送れる。**もう戻れない**（その席の鍵を消す。以後の操作は 403）
- 始まる前：席ごと消える（次に入った人がその席に座る）
- 始まったあと：席に「出た」印（`Room::left`）を付け、部屋に `{ type: "seatLeft", playerId }` を流す。出た人がいる部屋では「もう1回」ができず（「部屋を出た人がいるので、もう1回はできません（同じ合言葉で入ると新しい部屋になります）」）、**同じ合言葉で入るとすぐ新しい部屋になる**（30秒待たない）
- ランクマッチで試合中に出るのは**降参と同じ**（負け。切断・退出で負けを逃れられないように。旧版と同じ）
- 合言葉の部屋で試合中に出ても、自動では決着しない（旧版と同じ。残った人は「やめる」で出られる）
- 画面が「タイトルへ戻る」で `leave` を送るのは UI 担当（今は送っていない。送らなくても、部屋は後片付けで消える）
- テスト：`tests/online_tests.rs` の `leaving_a_room_is_final_and_the_passphrase_gives_a_new_room`、`tests/ranked_tests.rs` の `leaving_a_ranked_match_counts_as_surrender`

## IP ごとの回数の制限（docs/accounts.md「回数の制限：IP ごと。認証系 30回/分、そのほか 240回/分（`429` と `Retry-After`）」）

旧 Node 版にはあったが、Rust のサーバーにはなかった（引き継ぎコードの総当たり・ゲストの大量作成を遅くできなかった）。`rust/server/src/ratelimit.rs`。

- 効かせるのはアカウント系の API だけ（旧版と同じ）。対戦の操作（`/api/join`・`/api/action`・`/api/stream`・`/api/ws`）と、画面・データの配信には効かせない
- 認証系（ゲストを作る `/api/account/guest`・引き継ぎコードを作る／使う `/api/account/transferCode`・`/api/account/redeem`）は1分に30回、そのほかは240回。超えたら 429 `{ ok: false, reason: "操作が多すぎます。少し待ってください", retryAfterSec }` と `Retry-After`
- IP は、つないできた相手のアドレス（`main.rs` が `into_make_service_with_connect_info` で渡す）。`CF_TRUST_PROXY=1` のときだけ `X-Forwarded-For` の先頭を信じる。IP が分からないときは数えない。メモリだけで、IP は保存しない
- テスト：`ratelimit.rs` の中（数え方・数えない道・プロキシ）、`tests/online_tests.rs` の `account_apis_are_rate_limited_per_ip_but_games_are_not`

## `/metrics` を読める人（docs/accounts.md「運用」）

前は誰でも読めた。`CF_METRICS_TOKEN` があれば `Authorization: Bearer <token>` が要り、なければ同じ端末（localhost）からだけ読める（旧 Node 版と同じ）。`CF_TRUST_PROXY=1` で `X-Forwarded-For` が付いた要求は外から来たものとして断る（旧版はプロキシ経由だと誰でも読めた）。相手が分からないときも断る。出す数値に `castlefield_connections`・`castlefield_ranked_queue`・`castlefield_uptime_seconds` を足した。テスト：`tests/online_tests.rs` の `metrics_are_only_for_localhost_without_a_token`・`metrics_token_and_proxy_rules`
