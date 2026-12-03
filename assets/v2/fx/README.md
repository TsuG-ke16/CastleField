# 2D バトルエフェクト（WebP スプライトシート）の差し替えガイド

`BattleFxOverlay.tsx` は起動時に `fx-manifest.json` を読み込み、登録された演出種類（`FxKind`）については **PixiJS 8 の `AnimatedSprite`** で連番スプライトシートを再生します。未登録の演出は従来のパーティクル演出に自動フォールバックします。

## PVFX Foundry などの素材を入れる手順

1. [PVFX Studio](https://nerijs.itch.io/pvfx-foundry) 等でエフェクトを **WebP スプライトシート** として書き出します（1ファイル 512 KB 以下を推奨）。
2. このフォルダ（`assets/v2/fx/`）へ配置します（例：`fire.webp`、`thunder.webp`）。
3. `fx-manifest.json` の `"effects"` に 1 項目足します：

```json
{
  "version": 1,
  "basePath": "/assets/v2/fx/",
  "effects": {
    "fire": {
      "file": "fire.webp",
      "cols": 8,
      "rows": 1,
      "frames": 8,
      "fps": 24,
      "scale": 1.6,
      "blendMode": "add",
      "anchorY": 0.25,
      "keepParticles": true
    }
  }
}
```

4. CC0 等のライセンス表記を `assets/CREDITS.md` に追記し、`node js/ui/build-precache.js` と `node --test web/tests/fx_manifest.test.mjs` を実行して確認します。

## 対応する `FxKind` 一覧
`fire` / `thunder` / `water` / `wind` / `earth` / `shield` / `fuse` / `heal` / `deploy` / `clash` / `victory`
