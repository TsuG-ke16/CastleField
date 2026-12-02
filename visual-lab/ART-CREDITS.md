# 試作画像の出どころ

PR #312で2026-12-02にChatGPTの画像生成機能を用いて制作した試作です。

- `public/art/directions.png` / `.webp`: A/B/Cの画風比較。各方向の騎士・弓兵・魔法使い。
- `public/art/{knight,costume,fx}-source.png`: Phase 1の分割素材とVFX。
- `public/art/phase2/{reference,parts-source,sequence-source,elements-source,face-source}.png`: Phase 2の騎士参照、分割素材、連番VFX、顔パッチ。
- `*-parts/*.png`, `*-atlas.json`, `*-atlas.webp`: 上記の生成原本を `scripts/pack.mjs` / `scripts/pack-phase2.mjs` で切り出し・透過処理・アトラス化したもの。

既存商用ゲームの画像は素材として取り込んでいません。これらは完成品としての採用や権利確認を済ませたものではなく、人間による画風・品質の判断を待つ試作です。既存のゲーム本体アセットへの適用は行っていません。
