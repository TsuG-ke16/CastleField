
---

# Tripo の GLB を取り込む（`import_tripo.mjs`）

Tripo で作った生の GLB を、ゲーム用の大きさ・向き・容量に整える。Blender は不要。

```sh
# パッケージを入れたフォルダ（上の /tmp/gt）にスクリプトをコピーして実行する
# （ES モジュールは、スクリプトのあるフォルダの node_modules を読むため）
cp <リポジトリ>/assets/v2/blender/import_tripo.mjs /tmp/gt/ && cd /tmp/gt
npm i meshoptimizer   # 上の手順で入れていなければ
node import_tripo.mjs 生のモデル.glb 出力.glb --tris 30000 --tex 1024 --height 6
```

| 引数 | 意味 | 既定 |
|---|---|---|
| `--tris` | 三角形の数の目安（多ければ UV を保って減らす） | 30000 |
| `--tex` | テクスチャの最大の辺（px。小さければそのまま） | 1024 |
| `--height` | 高さ（m）に合わせて拡大縮小 | 変えない |
| `--quality` | WebP の画質 | 85 |
| `--keep-pivot` | 原点を変えない（既定は「底の中央」） | — |

- カメラ・ライトは外す。重複の統合・頂点の溶接・不要データの削除・Draco 圧縮もする
- 目安：ホームの城は 2〜3 万三角形・1024px。画面に大きく映らない小物は 5 千〜1 万・512px で十分
- 「縮めすぎるとにじむ」ことが分かっている（`--tex` を 512 にするのは、小さく映る物だけ）。サイズの上限は `web/tests/v2_integrity.test.mjs`
