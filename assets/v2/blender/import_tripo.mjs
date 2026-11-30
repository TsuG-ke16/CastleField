// Tripo などで作った生の GLB を、ゲーム用に整えて書き出す（Blender 不要）。
//   node import_tripo.mjs <入力.glb> <出力.glb> [--tris 30000] [--tex 1024] [--height 4] [--quality 85] [--keep-pivot]
//   --tris    三角形の数の目安（これより多ければ減らす。UV を保ったまま）。既定 30000
//   --tex     テクスチャの最大の辺（px）。既定 1024。これより大きければ縮める（小さければそのまま）
//   --height  モデルの高さ（メートル）に合わせて拡大縮小。既定は変えない
//   --quality WebP の画質。既定 85
//   原点は「底の中央」に合わせる（--keep-pivot で変えない）。Y 上向き。
// 使うパッケージ（リポジトリの外の空フォルダで入れる。optimize_home_diorama.md を参照）:
//   npm i @gltf-transform/core @gltf-transform/extensions @gltf-transform/functions sharp draco3dgltf meshoptimizer
import { NodeIO } from '@gltf-transform/core';
import { KHRONOS_EXTENSIONS } from '@gltf-transform/extensions';
import { dedup, prune, weld, simplify, textureCompress, draco, getBounds, flatten } from '@gltf-transform/functions';
import { MeshoptSimplifier } from 'meshoptimizer';
import draco3d from 'draco3dgltf';
import sharp from 'sharp';

const args = process.argv.slice(2);
const [input, output] = args;
if (!input || !output) { console.error('使い方: node import_tripo.mjs <入力.glb> <出力.glb> [--tris N] [--tex px] [--height m] [--quality Q] [--keep-pivot]'); process.exit(2); }
const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 ? Number(args[i + 1]) : def; };
const TRIS = opt('--tris', 30000), TEX = opt('--tex', 1024), HEIGHT = opt('--height', 0), Q = opt('--quality', 85);

const io = new NodeIO().registerExtensions(KHRONOS_EXTENSIONS).registerDependencies({
  'draco3d.encoder': await draco3d.createEncoderModule(), 'draco3d.decoder': await draco3d.createDecoderModule(),
});
const doc = await io.read(input);
const root = doc.getRoot();
const scene = root.listScenes()[0];

const countTris = () => root.listMeshes().reduce((n, m) => n + m.listPrimitives().reduce((k, p) => k + (p.getIndices()?.getCount() ?? p.getAttribute('POSITION').getCount()) / 3, 0), 0);
const before = countTris();

// カメラ・ライトは外す（three.js 側で光を決める）
for (const n of root.listNodes()) { n.setCamera(null); try { n.setExtension('KHR_lights_punctual', null); } catch {} }
root.listCameras().forEach((c) => c.dispose());

await doc.transform(flatten(), dedup(), weld());
if (before > TRIS) {
  await MeshoptSimplifier.ready;
  await doc.transform(simplify({ simplifier: MeshoptSimplifier, ratio: TRIS / before, error: 0.01, lockBorder: false }));
}

// 底の中央を原点に（床に置きやすいように）。高さの指定があれば拡大縮小
if (!args.includes('--keep-pivot') || HEIGHT) {
  const { min, max } = getBounds(scene);
  const h = max[1] - min[1];
  const k = HEIGHT ? HEIGHT / h : 1;
  const wrap = doc.createNode('Root').setScale([k, k, k]).setTranslation([-(min[0] + max[0]) / 2 * k, -min[1] * k, -(min[2] + max[2]) / 2 * k]);
  for (const n of scene.listChildren()) { scene.removeChild(n); wrap.addChild(n); }
  scene.addChild(wrap);
}

await doc.transform(
  textureCompress({ encoder: sharp, targetFormat: 'webp', resize: [TEX, TEX], quality: Q }),
  prune(),
  draco(),
);
await io.write(output, doc);

const { statSync } = await import('node:fs');
console.log(`三角形 ${Math.round(before)} → ${Math.round(countTris())} / テクスチャ ≤${TEX}px WebP${Q} / ${(statSync(output).size / 1024).toFixed(0)} KB → ${output}`);
