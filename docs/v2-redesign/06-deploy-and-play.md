# 06. CastleField v2 実行・デプロイ＆外遊び接続ガイド

CastleField v2（React + Three.js 遅延読込 + 省電力2Dプリレンダ + PixiJS + Rust WASM + `axum` サーバー）をローカルPC・スマホ実機・本番環境で動かす手順です。

---

## 1. ローカルで遊ぶ（CPU対戦 / 同じ端末2P / ガチャ / デッキ編成）

Node.js (v20+) と npm があれば、ビルド不要ですぐ動きます。

### Windows (PowerShell) / macOS / Linux
```bash
cd web
npm install      # 初回のみ
npm run dev      # http://localhost:5173 で起動
```

スマホと同じ Wi-Fi（LAN）で開きたい場合は `--host 0.0.0.0` を付けて起動します：
```bash
cd web
npx vite --host 0.0.0.0 --port 5173
# 表示された Network の URL（例: http://192.168.x.x:5173）をスマホのブラウザで開く
```

### 外遊び省電力モード（「省電力2D」）
- メニュー画面の **「描画品質（外遊び省電力）」→「省電力2D」** を選ぶと、`three.js` や大型 3D GLB を読み込まず、Blender で事前レンダリングした軽量 WebP スプライト（`assets/v2/renders/`）で動作します。
- 電池消費・4G/5G 通信量を大幅に抑えつつ、草原・溶岩・氷・遺跡・闇森・砂漠の各ステージや宝箱開封アニメを楽しめます。

---

## 2. 友達と「合言葉対戦」＆「ランクマッチ」（Rust サーバー起動）

オンライン対戦・ランクマッチ・サーバーお財布・端末引き継ぎコードを使う場合は Rust サーバーを起動します（静的フロントと `data/`・`assets/` も同じポート `8787` で配信されます）。

1. **フロントをビルド**（初回または `web/` 変更時）:
   ```bash
   cd web
   npm ci
   npm run build
   ```
2. **Rust サーバーを起動**（Linux / macOS / CI）:
   ```bash
   cargo run --manifest-path rust/server/Cargo.toml --release
   # http://0.0.0.0:8787 で待機（ブラウザで http://localhost:8787 を開く）
   ```
   > **補足（Windows）**: Windows Smart App Control が有効な環境ではローカル `.exe` 実行がブロックされる場合があります。その場合は下記の Docker、または WSL2 (Ubuntu) 上で実行してください。WSL2 の `/mnt/c/...` 配下では `redb` のロックや I/O を Linux 側へ逃がすと高速＆安定します：
   > ```bash
   > CF_ROOT=. CF_REDB_PATH=$HOME/castlefield.redb cargo run --manifest-path rust/server/Cargo.toml --release
   > ```
3. **URL 招待で1タップ参加**:
   - ホストがホーム画面の `対戦形式` → `合言葉対戦` → **`招待URLをコピー`** を押すと `https://<ホスト>/?room=castle-XXXX&stage=...` が生成されます。
   - LINE / Discord 等で共有すると、友達はリンクを開くだけで同じルームへ入室できます。

---

## 3. Rust WASM・省電力2D素材の再生成（開発者向け）

- **Rust WASM の再コンパイル＆一致テスト**:
  ```bash
  cd rust
  cargo build -p castlefield-wasm --target wasm32-unknown-unknown --release
  cp target/wasm32-unknown-unknown/release/castlefield_wasm.wasm ../web/public/wasm/castlefield_wasm.wasm
  cd ..
  node --test rust/tests/wasm_parity.test.mjs
  node --test rust/tests/js_vs_rust_parity.test.mjs
  ```
- **省電力 2D スプライトの再レンダリング**:
  ```bash
  blender --background --python assets/v2/blender/render_power_saver_sprites.py
  cd web && node scripts/finalize-lite-renders.mjs
  ```

---

## 4. Docker 1コンテナ本番デプロイ（Fly.io / Render / Railway 等）

ルート直下の [Dockerfile](../../Dockerfile) は、Rust WASM + `castlefield-server` (`axum` + `redb`) + Vite `web/dist` を 1つのコンテナイメージにまとめます。

```bash
docker build -t castlefield-v2 .
docker run -d -p 8787:8787 -v castlefield_data:/app/data-store castlefield-v2
```

- ヘルスチェックエンドポイント: `GET /healthz`, `GET /readyz`
- Prometheus メトリクス: `GET /metrics`
- WebSocket 差分再送: `GET /api/ws?token=...&lastSeq=...`

### 再起動・デプロイと試合中の部屋
`castlefield-server` は、試合中の部屋（合言葉・CPU 対戦・ランクマッチ）を redb（`CF_REDB_PATH`）に保存している（`rust/server/src/live.rs`）。
再起動・デプロイのあとも、画面は今までの席の鍵（token）で WebSocket をつなぎ直すだけで、**同じ盤面から続けられる**。

- **しくみ**：エンジンは「同じデータ＋同じシード＋同じ操作の順 → 同じ結果」なので、部屋ごとに「試合の作り方（シード・先攻・デッキ）」と「Game に呼んだ操作の記録（人も CPU も）」を置き、起動のときに当て直す（AI は動かさない）。
  ほかに、席・席の鍵・seq・CPU の強さと乱数・もう1回の票・部屋を出た席・席の装備・**経験値やランクを反映したかの印**も置く（表は `live_rooms` と `live_room_ops`。操作は試合ごとの ID で分けて置く）
- **書くとき**：操作のあとと、WebSocket がつながった・切れたとき。ただし**何も変わっていなければ書かない**。seq と「最後に人がいた時刻」だけが変わったときは、1分（`SOFT_SAVE_MS`）に1回だけ書く。
  断られた操作（ok: false）は、盤面が変わらなければ記録しない（手札が多すぎるときの「ターン終了」のように、断られても捨てる場面へ進むものは記録する）
- **上限**：1試合の操作は `MAX_OPS_PER_GAME`（10,000。ふつうの試合は数百）まで。超えた部屋・操作の途中でエンジンが止まって（panic）記録が切れた部屋は、保存をやめて記録を消し、ログに `live rooms: … の保存をやめました` と出す（試合はメモリのまま続くが、再起動すると消える）
- **二重に渡さない**：経験値・ミッション・ランクの反映は、**反映する前に「反映した」印を保存**してから行う。決着したあとに再起動しても、もう一度は入らない（反映の途中でサーバーが落ちたときは、入らないほうになる）。
  印を保存できなかったとき（ディスクがいっぱいなど）は反映しない（次の操作のときに、もう一度試す）
- **消すとき**：部屋の後片付け（30分だれもいない部屋など）と、全員が部屋を出たとき。起動のときも、30分より前から人のいない部屋は作り直さずに消す。
  **止まっていた時間も「人がいない時間」に数える**ので、**サーバーを止めている時間が30分を超えると、試合中の部屋はすべて捨てる**（デプロイは30分以内に終える）
- **作り直せない部屋は捨てる**：記録が壊れている（操作の数が合わない・読めない・作り直しの途中で panic した）・**data/ の JSON やエンジンを変えて、当て直した盤面が保存したときと変わった**部屋は、ログに `live rooms: … を捨てました` と出して消す（サーバーは止まらない。合言葉はログに出さない）。
  そのため、**カードの数値・ルール・エンジンの動き・盤面の形（get_state の JSON）を変えるデプロイでは、試合中の部屋は続けられない**（その席の鍵はもう使えないので、画面はつなぎ直せず、入り直しになる）。画面・サーバーの API だけを変えるデプロイなら続けられる
- **席の鍵**：DB には、部屋のあいだだけ使う席の鍵（token）が平文で入る（引き継ぎコードと同じ扱い。DB のファイル・バックアップは外に出さない）。部屋の記録を消すと、鍵も一緒に消える
- **保存しないもの**：送り直し用の知らせ（つなぎ直した人には今の盤面を送る）・WebSocket の数・チャットの間隔・ランクマッチの待ち行列・招待・オンライン状態（今までどおり、再起動で消える）
- **seq**：作り直した部屋の seq は、保存した値から 10,000 進める（`RESTORE_SEQ_GAP`。seq だけの変化は1分に1回しか書かないので、戻らないように）。送り直し用の知らせは空なので、画面は盤面から同期し直す
- **反映の残り**：決着していて反映の印がない部屋（印を保存できなかったなど）は、作り直したときと WebSocket がつながったときにも反映を試す
- **ランクマッチ**：止まっていたあいだは放置に数えない（再起動のあと、相手の「勝ちの申し出」の時計は最初から）。待合室の「対戦が決まった」も作り直すので、ページを読み直した人も同じ試合に戻れる
- 止めるときは `SIGTERM`（stop.bat / systemd / `docker stop`）で。処理中の操作は保存してから止まる。強制終了（`kill -9`・電源断）でも、最後に保存した操作までは残る

### クラウド 1-Click デプロイ設定
- **Render**: リポジトリ直下の [render.yaml](../../render.yaml) を Blueprint として読み込むだけで Docker ビルド＋`/app/data-store` 永続ディスク付きでデプロイ可能
- **Fly.io**: リポジトリ直下の [fly.toml](../../fly.toml) を使い、`fly volumes create castlefield_data --size 1 && fly deploy` でそのまま公開可能
