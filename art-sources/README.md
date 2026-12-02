# art-sources：作り直しに必要な原本

配信される画像（`assets/`）を**作り直すための入力**だけを置く。古い参考画像・レビュー用の画像ではない。
**新しい絵やデザインを作るときの見本にしない**（絵柄の決まりは `assets/STYLE.md`）。

`assets/` の外に置いているのは、`assets/` が丸ごと配信（`web/dist`）とオフライン用の一覧（`js/ui/precache.js`）に入るため。ここは配らない（`.dockerignore` でも除く）。

| 場所 | 中身 | 使う道具 |
|---|---|---|
| `kingdom-fantasy-v3/` | 配信用 WebP（`assets/ui/kingdom-v2/`）の原画 PNG 14枚。`optimization.json` は変換の記録 | `python3 js/ui/build-kingdom-images.py`（Pillow が要る）、`ui-tests/kingdom-card-comparison.js` |
| `field-backgrounds-v2/` | ステージ背景（`assets/bg/stage-*`）の制作原画 6枚 | 手作業（`assets/STYLE.md`） |
| `card-materials/` | カード枠の素材マップ（マスク・高さ・法線）を作るスクリプトと、結果の `materials.json` | `python3 art-sources/card-materials/build.py`（numpy と Pillow）。出力は同じ場所の枠ごとのフォルダ（コミットしない）。**このスクリプトは今のままでは動かない**（種類別の枠 `frame-soldier.png` などが、この整理より前に削除されている。#307 より前からの状態で、動かすには `NAMES` を今の枠に合わせる） |

## 削除したもの（履歴には残っている）
`assets/review/`（レビュー用の画面写真・比較画像・検証ログ）、`ui-tests/review/`、`assets/models/diorama/renders/`・`tripo_refs/`、`assets/v2/blender/previews/`、`docs/beta-factions/` の画像 6 枚。
`assets/review/modeling-kit/`（4陣営のモデリング用の参考画像 61枚と、それを内蔵した Blender ファイル）も削除した。参考画像の集まりで、配信用の絵は `assets/ui/factions/`・`assets/castles/`・`assets/props/` に残っている。
