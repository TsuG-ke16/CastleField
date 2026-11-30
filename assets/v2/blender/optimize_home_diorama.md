# home-diorama-v2.glb の作り方（高画質版）

以前は `build_v2_models.py` が元データ（`assets/models/diorama/castle_field_diorama.glb`）のテクスチャを
**512px 以下に縮めて**、WebP 画質 68 で書き出していた（2.5MB の上限に収めるため）。
そのせいで、城の窓・橋の手すり・広場のコンパス模様がにじんで見えた（ポリゴン数は同じ 20 万）。

いまは、元データを**縮めずに**、WebP（画質 85）＋ Draco で圧縮する（約 3.5MB。上限は 4MB）。
Blender は不要。glTF-Transform だけで作れる。

```sh
# リポジトリの外の空フォルダで（リポジトリに入れない）
mkdir /tmp/gt && cd /tmp/gt && npm init -y
npm i @gltf-transform/cli @gltf-transform/core @gltf-transform/extensions @gltf-transform/functions sharp draco3dgltf

SRC=<リポジトリ>/assets/models/diorama/castle_field_diorama.glb
# 1) 元データに入っているカメラとライトを外す（three.js 側で光を決めるため）
node <リポジトリ>/assets/v2/blender/strip_gltf_lights.mjs $SRC s.glb
# 2) テクスチャを WebP（画質85）にして、メッシュを Draco 圧縮
npx gltf-transform webp  s.glb s2.glb --quality 85
npx gltf-transform draco s2.glb <リポジトリ>/assets/v2/models/home-diorama-v2.glb
```

- 元データのテクスチャは城・島とも 1024px。縮めないのが画質のいちばんの要
- v2 の旧版にあった「暗い色を少し明るくする」「雲のメッシュ」は入れていない（雲は `web/src/scene3d/HomeDioramaScene.tsx` が描く）
- サイズの上限は `web/tests/v2_integrity.test.mjs`（4MB）
