import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(WEB_DIR, '..');

test('assets/v2/fx/fx-manifest.json is valid and every listed spritesheet obeys format & size budgets', () => {
  const manifestPath = path.join(REPO_ROOT, 'assets/v2/fx/fx-manifest.json');
  assert.ok(fs.existsSync(manifestPath), 'assets/v2/fx/fx-manifest.json must exist');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(typeof manifest.version, 'number');
  assert.equal(manifest.basePath, '/assets/v2/fx/');
  assert.equal(typeof manifest.effects, 'object');

  for (const [kind, entry] of Object.entries(manifest.effects || {})) {
    assert.equal(typeof entry.file, 'string', `${kind}.file must be string`);
    assert.match(entry.file, /\.(webp|png)$/i, `${kind}.file must be .webp or .png`);
    assert.ok(Number.isInteger(entry.cols) && entry.cols > 0, `${kind}.cols invalid`);
    assert.ok(Number.isInteger(entry.rows) && entry.rows > 0, `${kind}.rows invalid`);
    assert.ok(
      Number.isInteger(entry.frames) && entry.frames > 0 && entry.frames <= entry.cols * entry.rows,
      `${kind}.frames invalid`
    );
    const fullPath = path.join(REPO_ROOT, 'assets/v2/fx', entry.file);
    assert.ok(fs.existsSync(fullPath), `Missing FX spritesheet: ${entry.file}`);
    const bytes = fs.statSync(fullPath).size;
    assert.ok(bytes <= 512 * 1024, `${entry.file} exceeds 512KB FX spritesheet budget (${bytes} bytes)`);
  }
});

test('fxSheetLoader frame slicing and manifest parsing work cleanly', async () => {
  const ts = (await import('../node_modules/typescript/lib/typescript.js')).default;
  const srcPath = path.join(WEB_DIR, 'src/pixi/fxSheetLoader.ts');
  const rawSrc = fs.readFileSync(srcPath, 'utf8');
  // Strip pixi.js import so pure functions can be tested in Node without WebGL
  const stripped = rawSrc.replace(/^import\s+\{[^}]*\}\s+from\s+'pixi\.js';\r?\n?/m, '');
  const { outputText } = ts.transpileModule(stripped, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2020 },
  });
  const mod = await import(`data:text/javascript;base64,${Buffer.from(outputText, 'utf8').toString('base64')}`);

  const rects = mod.computeSheetFrames(512, 128, 4, 2, 6);
  assert.equal(rects.length, 6);
  assert.deepEqual(rects[0], { x: 0, y: 0, w: 128, h: 64 });
  assert.deepEqual(rects[4], { x: 0, y: 64, w: 128, h: 64 });
  assert.deepEqual(rects[5], { x: 128, y: 64, w: 128, h: 64 });
  assert.deepEqual(mod.computeSheetFrames(0, 128, 4, 2, 6), []);

  const parsed = mod.parseFxManifest({
    version: 1,
    basePath: '/assets/v2/fx',
    effects: {
      fire: { file: 'fire.webp', cols: 8, rows: 1, frames: 8, fps: 30, blendMode: 'add' },
      badExt: { file: 'bad.gif', cols: 4, rows: 1, frames: 4 },
      badTraversal: { file: '../secret.webp', cols: 4, rows: 1, frames: 4 },
      badFrames: { file: 'x.webp', cols: 2, rows: 2, frames: 9 },
    },
  });
  assert.equal(parsed.basePath, '/assets/v2/fx/');
  assert.deepEqual(Object.keys(parsed.effects), ['fire']);
  assert.equal(parsed.effects.fire.fps, 30);
  assert.equal(parsed.effects.fire.keepParticles, true);
});
