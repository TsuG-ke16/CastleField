# キャッスルフィールド

手札から兵士・武器・魔法のカードを出して相手の城に送り込み、先に城を落とした人が勝つ、城攻めの対戦カードゲームです（ゴッドフィールドを参考にしています）。途中で中央に魔物が現れ、とどめを刺した人はごほうびのカードをもらえます。

## 遊ぶ

```sh
python3 -m http.server          # → http://localhost:8000（ひとりで遊ぶ・同じ端末で遊ぶ）
node server/server.js           # → http://localhost:8787（オンライン対戦。画面も同じサーバーが配る）
```

- タイトルの「ひとりで遊ぶ」で CPU と対戦（`?local=1&cpu=hard` ですぐ始まる）
- オンラインは同じ合言葉を入れた人が同じ部屋に入る（最大8人。CPU も追加できる）
- デバッグ：URL に `?debug=1`（城HP・手札・山札を変えられる）
- 外部パッケージなし。Node.js 22.7 以上が必要（アカウント・保存機能は `node:sqlite` を使うため 22.13 以上。設定は `docs/accounts.md`）

## v2（Rust サーバー）を Windows + WSL2 で運用する

GitHub から ZIP を落として上書きする代わりに、**ダブルクリックだけ**で「最新版の取得 → 必要な分だけ再ビルド → 起動」ができます。中身は WSL 上のシェルスクリプト（`scripts/wsl/`）で、Windows 側の `.bat` はそれを呼ぶだけです。

| ファイル（ダブルクリック） | 何をするか |
|---|---|
| `setup.bat` | 初回だけ。WSL に必要なツール（git・Rust・WASM ターゲット・Node 22）を入れ、設定ファイルを作り、初回ビルドまで行う |
| `update.bat` | 最新版を取得して、**変わった分だけ**再ビルドする。サーバーは止めも起動もしない |
| `start.bat` | サーバーを起動（ポート 8787）し、`/healthz` で正常起動を確認する。ログを表示したまま開いておく |
| `stop.bat` | サーバーを止める |
| `update-and-start.bat` | 更新 → **成功したときだけ**サーバーを入れ替えて起動。ビルドが失敗したら、動いているサーバーには触らない。ビルドは成功したのに新しい版が起動しなかったときは、**更新前のサーバーと画面に自動で戻して**起動し直す（終了コードは失敗のまま） |
| `status.bat` | いまの状態を一覧する（起動中か・`/healthz`・ブランチとコミット・上流との差・未コミット・DB の大きさ・バックアップ・Cloudflare の確認）。読むだけで何も変更しない |
| `restore.bat` | 自動バックアップからデータベースを戻す。バックアップを番号で選ぶ。サーバーが止まっているときだけ使え、**戻す前にいまのデータを `pre-restore-*.redb` として必ず控える**（自動では消えない） |

### はじめて使う（ZIP から移行する）

1. WSL2（Ubuntu）を用意する：`wsl --install -d Ubuntu`
2. **WSL の中（ホームの下）に clone する**（`/mnt/c/...` の上は、ビルドが非常に遅くファイルのロックも不安定なのでおすすめしません）
   ```sh
   cd ~ && git clone https://github.com/TsuG-ke16/CastleField.git
   ```
   Windows のエクスプローラーでは `\\wsl.localhost\Ubuntu\home\<ユーザー名>\CastleField` で開けます。この中の `setup.bat` をダブルクリックします。
3. （ZIP 版のデータを引き継ぐ場合）旧フォルダの `data-store/castlefield.redb` が clone 先の `data-store/` にあれば、`setup.bat` が WSL 側へ**コピー**します（元は消しません）。

### 更新するブランチを指定する

- いつも追いかけるブランチ：設定ファイル `~/.config/castlefield/config.env` の `CF_BRANCH`（`setup.bat` が今のブランチで作ります）
- 1回だけ変える：コマンドで `bash scripts/wsl/update.sh --branch feature/xxx`（`update.bat -b feature/xxx` のようにコマンドプロンプトから引数を渡すこともできます）
- 手元とリモートの履歴が分かれているときは、勝手にマージせず止まります（`git merge --ff-only` だけ使います）

### 何が自動で判断されるか

- **未コミットの変更があると、何も変えずに止まります**（ビルドのたびに変わる `web/public/wasm/castlefield_wasm.wasm` と `web/tsconfig.tsbuildinfo` だけは生成物なので判定から外し、自動で元に戻します）
- **npm ci**：`web/package.json` / `web/package-lock.json` / Node のバージョンが変わったとき（または `node_modules` がないとき）だけ
- **フロントエンドの再ビルド**：`web/`・`data/`・`assets/`・WASM・依存関係のどれかが変わったときだけ。ビルドはリポジトリ内の作業用コピー（`.cf-stage/`）で行い、成功したときだけ `web/dist` を rename で入れ替えるので、**サーバーが動いている最中に `update.bat` を実行しても画面は途切れません**（失敗・中断しても以前の画面がそのまま残ります。新しい画面を反映するにはサーバーの再起動は不要ですが、WASM・サーバー本体の更新は `update-and-start.bat` で入れ替えます）
- **Rust / WASM**：`cargo build --release --locked` を毎回呼びますが、cargo 自身のキャッシュ（`rust/target`・`rust/server/target`）を消さないので、変更がなければ一瞬で終わります。WASM は `web/public/wasm/` へコピーし、中身が変わったときはフロントも作り直します
- ビルドに失敗したら、エラーの最後の40行を表示して**起動処理を中断**します（全文は `~/.local/state/castlefield/logs/`）

### データ（アカウント・ゲームデータ）を守る仕組み

- redb は**リポジトリの外**（既定 `~/castlefield-data/castlefield.redb`、WSL の ext4 上）に置き、環境変数 `CF_REDB_PATH` でサーバーに渡します。更新・フォルダの入れ替え・ZIP の上書きで消えません。スクリプトにデータベースを消す処理はありません
- `/mnt/c/...` など Windows のドライブ上のデータベースは**拒否**します（redb が壊れる恐れ）
- サーバーを起動する直前（止まっているとき）に、`~/castlefield-data/backups/` へ自動でコピーを取ります（既定で直近7つ。`CF_BACKUP_KEEP=0` で無効）。バックアップに失敗したら起動しません
- 旧 Node 版の `data-store/castlefield.db` は、いまの main では git に追跡されたままです（`.gitignore` に入っているのに）。そのため `update` は、**git を動かす前に `data-store/` を `~/.local/state/castlefield/backup-data-store/` へコピー**し、取り込み先がデータベースのファイル（`data-store/`・`*.db`・`*.redb`）を変更・削除するときは**止まります**。このファイルが「変更あり」と出ても、`git checkout` / `git stash` で戻さないでください（消えます）。追跡を外すPR（`fix/untrack-data-store`）が入ったあとは、`update` が「データベースの追跡解除」で止まります。**そのときは `bash scripts/wsl/update.sh --accept-data-store-removal`**（`update.bat --accept-data-store-removal`）を1回だけ実行してください。削除だけの変更に限って取り込み、`data-store/` のファイルは取ってあるコピーから元に戻します（内容が変更されるコミットや、`data-store/` の外の DB には使えません）

### Cloudflare Tunnel

既存のトンネルはそのまま使えます。サーバーは `0.0.0.0:8787` で待ち受けるので、トンネルの向き先を `http://localhost:8787` にしておいてください（ポートを変えたら向き先も合わせます）。スクリプトはトンネルを起動・変更しません。設定ファイルで次を指定すると、起動後に確認だけ行います。

```sh
CF_TUNNEL=auto                              # cloudflared が WSL で動いているかを表示
CF_PUBLIC_URL=https://castlefield.example.com  # 公開URL側の /healthz も確認（届かないときは注意を表示）
```

### 設定ファイル（`~/.config/castlefield/config.env`）

`CF_BRANCH`・`CF_REMOTE`・`PORT`（8787）・`CF_REDB_PATH`・`CF_BACKUP_KEEP`・`CF_TUNNEL`・`CF_PUBLIC_URL`・`CF_HEALTH_TIMEOUT`。呼び出し時に同名の環境変数を付ければそちらが優先されます。複数の WSL ディストリビューションがあるときは、Windows 側で環境変数 `CF_WSL_DISTRO`（例 `Ubuntu`）を設定すると、その配布版を使います。

### うまくいかないとき

- 起動ログ：`~/.local/state/castlefield/server.log`（`start.bat` のウィンドウに流れます）
- `.bat` ウィンドウを閉じても、WSL が起動したままならサーバーは動き続けます。WSL が自動で眠る設定だと止まることがあります。止まるときは `/etc/wsl.conf` に `[boot]` `systemd=true` を足して WSL を再起動する、または `start.bat` のウィンドウを開いたままにしてください
- 改行コード：`.sh` は LF、`.bat` は CRLF で固定してあります（`.gitattributes`）。エディタで保存し直して変わらないようにしてください

### スクリプトのテスト

```sh
bash scripts/wsl/selftest.sh   # 偽の cargo / npm / サーバーと一時フォルダの偽リポジトリで、更新・停止・起動・データ保護の73項目を確かめる（実データには触れない）
```

## 確かめる

```sh
node --test                     # ロジックの自動テスト（アカウント・認証のテストを含む）
node ui-tests/account.js        # アカウント画面のテスト（Playwright が必要）
node ui-tests/smoke.js          # 画面のスモークテスト（Playwright が必要）
node tests/sim/run.js           # バランスのシミュレーション
node js/ui/build-precache.js    # 配るファイルを変えたとき（オフライン用の一覧を作り直す）
```

## 読む順番

| ファイル | 内容 |
|---|---|
| `CLAUDE.md` | 構成・コマンド・守ること（短い）。旧仕様書は `docs/archive/game-spec-v1.md`（古い。参考） |
| `assets/STYLE.md` | 絵柄の決まりと、画像生成AIに使う共通の指示文 |
| `assets/CREDITS.md` | 素材の出どころとライセンス |
| `docs/accounts.md` | アカウント・データベース・認証の仕様と設定（環境変数・API・バックアップ） |
| `docs/` | 設計メモ（`archive/` は終わった依頼） |

## 作り方

2人で開発しています。ロジック（`js/game/`・`data/`・`tests/`・`server/`）と画面（`index.html`・`css/`・`js/ui/`・`js/main.js`・`assets/`）で担当を分け、`main` へはPRと相手の承認で入れます。詳しくは `CLAUDE.md` の「チーム開発のルール」。
