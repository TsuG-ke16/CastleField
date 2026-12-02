# キャッスルフィールド（城攻めカードゲーム）

手札から兵士・武器・魔法のカードを出して相手の城に送り込み、先に城を落とした人が勝つ対戦カードゲーム。
**実装の判断は、コードとテストを正とする。** ルールの細部は旧仕様書 `docs/archive/game-spec-v1.md`（古い。参考）。

## 構成
| 場所 | 内容 |
|---|---|
| `rust/` | **v2 のゲームエンジンとサーバー**。`crates/castlefield-core`（ルール）、`crates/castlefield-wasm`（ブラウザ用 WASM）、`server/`（axum + redb。ワークスペースの外で、独自の `Cargo.lock`） |
| `web/` | **v2 の画面**（Vite + React 19 + Pixi + three.js + zustand）。`src/screens`・`src/scene3d`・`src/pixi`・`src/engine` |
| `data/` | カード・ルール・魔物などの**数値（JSON）**。v1・v2 の両方が読む |
| `assets/` | 画像・モデル。絵柄の決まりは `assets/STYLE.md`・`assets/DESIGN.md`、出どころは `assets/CREDITS.md` |
| `js/game/` | v1 のゲームロジック（JS）。v2 でも `@game` の別名と、Rust との一致テストで使う |
| `index.html` `css/` `js/ui/` `server/` | **v1**（Node 版の画面とサーバー）。まだ残っている |
| `scripts/` `*.bat` | Windows + WSL2 の更新・ビルド・起動の自動化（`README.md`） |
| `tests/` `ui-tests/` `rust/tests/` `web/tests/` | テスト（下） |

## よく使うコマンド
```sh
cargo test --manifest-path rust/Cargo.toml --workspace      # エンジン
cargo test --manifest-path rust/server/Cargo.toml           # サーバー
(cd web && npm ci && npm run build)                         # 画面（tsc + vite）
node --test web/tests/v2_integrity.test.mjs                 # v2 の素材・規約のテスト（先に build）
node --test                                                 # v1 のロジック（Node.js 22.7 以上）
bash scripts/wsl/selftest.sh                                # 運用スクリプトの自己テスト
```
CI は `.github/workflows/`（rust・web）。PR を出す前に、触った範囲のテストを通す。

## 守ること
- **`main` に直接コミットしない。** ブランチ（`feature/…` `fix/…` `chore/…`）で作業し、PR にまとめる。自分の PR を自分でマージしない
- **数値は `data/` の JSON に置く**（コードに直接書かない）。ゲームロジックは DOM に触らない
- **データベース（`data-store/`・`*.db`・`*.redb`）は絶対にコミットしない・消さない**
- `web/src` に SVG・`!important` を入れない（CI のチェックがある）。素材のサイズ上限は `web/tests/v2_integrity.test.mjs`
- 配るファイルの出どころ・ライセンスは `assets/CREDITS.md` に書く。再配布できない素材は入れない
- 仕様に書かれていないことを決めるとき、迷うときは、実装する前に人間に確認する
- 見た目（絵・3D・演出）の良し悪しは、人間が決める。AI が「良くなった」と断定しない（スクリーンショットで見せて確認をもらう）
- コミットメッセージは日本語でよい。何を変えたかが一行で分かるように書く
