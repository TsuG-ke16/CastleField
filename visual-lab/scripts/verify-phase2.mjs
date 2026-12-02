import { chromium } from "@playwright/test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
await fs.mkdir("artifacts/phase2", { recursive: true });
const browser = await chromium.launch({
  executablePath: "/usr/bin/chromium",
  args: [
    "--no-sandbox",
    "--use-gl=angle",
    "--use-angle=swiftshader",
    "--enable-unsafe-swiftshader",
  ],
});
const page = await browser.newPage({ viewport: { width: 1440, height: 1050 } });
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
page.on("console", (m) => {
  if (m.type() === "error") errors.push(m.text());
});
await page.goto("http://127.0.0.1:3000");
await page.waitForFunction(() => window.lab?.editor);
await page.evaluate(() => {
  lab.sound = true;
  lab.setMotion("heavy");
  lab.seek(0.94);
  lab.render();
  lab.seek(0.2);
  lab.seek(0.94);
});
assert.equal(await page.evaluate(() => lab.eventLog.length), 0);
assert.equal(await page.evaluate(() => lab.transport.freeze), 0);
await page.waitForTimeout(200);
const count = await page.evaluate(() => lab.updateCount);
await page.waitForTimeout(400);
assert.equal(
  await page.evaluate(() => lab.updateCount),
  count,
  "paused render loop must stop",
);
const signature = () =>
  page.evaluate(() =>
    JSON.stringify({
      nodes: Object.fromEntries(
        Object.entries(lab.actor.nodes).map(([id, n]) => [
          id,
          [n.x, n.y, n.rotation, n.scale.x, n.scale.y],
        ]),
      ),
      meshes: Object.fromEntries(
        Object.entries(lab.actor.meshes).map(([id, m]) => [
          id,
          Array.from(m.vertices),
        ]),
      ),
      effects: lab.effects.map((s) => [
        s.visible,
        s.x,
        s.y,
        s.rotation,
        s.alpha,
        s.texture.uid,
      ]),
      particles: lab.pool.map((p) => [p.x, p.y, p.alpha]),
    }),
  );
const before = await signature();
await page.evaluate(() => {
  lab.seek(1.6);
  lab.seek(0.1);
  lab.seek(0.94);
});
assert.equal(
  await signature(),
  before,
  "seek must reconstruct identical pose, meshes and FX",
);
await page.evaluate(() => {
  lab.state.motion = "heavy";
  lab.demo = true;
  lab.seek(0.94);
});
assert.equal(await page.evaluate(() => lab.current.absoluteHit), undefined);
assert.equal(await page.evaluate(() => lab.damage.visible), false);
await page.evaluate(() => lab.seek(5.2));
assert.equal(await page.evaluate(() => lab.damage.visible), false);
await page.evaluate(() => {
  lab.demo = false;
  lab.setMotion("attack");
  lab.seek(0.3);
  lab.editor.refresh();
});
await page.fill("#keyTime", ".3");
await page.fill("#keyValue", "0.123");
await page.click("#addKey");
const changed = await page.evaluate(() => lab.editor.snapshot());
await page.click("#undo");
assert.notDeepEqual(await page.evaluate(() => lab.editor.snapshot()), changed);
await page.click("#redo");
assert.deepEqual(await page.evaluate(() => lab.editor.snapshot()), changed);
await page.evaluate(() => {
  const d = lab.editor.snapshot();
  lab.editor.restore(JSON.parse(JSON.stringify(d)));
});
assert.deepEqual(await page.evaluate(() => lab.editor.snapshot()), changed);
await page.click("#meshDebug");
await page.fill("#vertexX", "8");
await page.click("#editVertex");
assert.equal(await page.evaluate(() => lab.actor.meshes.cape.edits[56][0]), 8);
await page.click("#undo");
await page.selectOption("#dragMode", "ik");
await page.locator("#stage").scrollIntoViewIfNeeded();
const box = await page.locator("#stage canvas").boundingBox();
await page.mouse.move(box.x + box.width * 0.35, box.y + box.height * 0.5);
await page.mouse.down();
await page.mouse.move(box.x + box.width * 0.4, box.y + box.height * 0.45, {
  steps: 4,
});
await page.mouse.up();
assert.ok(await page.evaluate(() => Number.isFinite(lab.ikTarget.x)));
await page.click("#undo");
await page.evaluate(async () => {
  await lab.loadElements();
  lab.state.effects = [9];
  lab.setMotion("heavy");
  lab.seek(1.35);
});
await page.screenshot({ path: "artifacts/phase2/editor.png", fullPage: true });
const contextSupported = await page.evaluate(() => {
  const e = lab.gl.getExtension("WEBGL_lose_context");
  if (!e) return false;
  window.restoreGL = () => e.restoreContext();
  e.loseContext();
  return true;
});
if (contextSupported) {
  await page.waitForFunction(() => lab.restoring);
  await page.waitForTimeout(150);
  await page.evaluate(() => restoreGL());
  await page.waitForFunction(() => !lab.restoring);
  await page.evaluate(() => lab.seek(0.94));
}
const metrics = [];
for (const units of [1, 2, 6, 12]) {
  await page.evaluate((n) => {
    lab.sound = false;
    lab.state.loop = true;
    lab.ensureActors(n);
    lab.state.effects = [];
    lab.setMotion("idle");
    window.samples = [];
    const old = lab.baseUpdate || lab.onUpdate;
    lab.baseUpdate = old;
    lab.onUpdate = (x) => {
      old(x);
      samples.push({ ...lab.metrics, at: performance.now() });
    };
  }, units);
  await page.waitForTimeout(700);
  await page.evaluate(() => (window.samples = []));
  await page.waitForTimeout(3000);
  const samples = await page.evaluate(() => samples);
  const avg = (k) =>
    samples.reduce((a, v) => a + (v[k] ?? 0), 0) / Math.max(1, samples.length);
  metrics.push({
    units,
    samples: samples.length,
    fps:
      samples.length > 1
        ? ((samples.length - 1) * 1000) / (samples.at(-1).at - samples[0].at)
        : 0,
    frameMs: avg("frameMs"),
    cpuMs: avg("cpuMs"),
    gpuMs: samples.some((x) => x.gpuMs !== null) ? avg("gpuMs") : null,
    textureMiB: samples.at(-1)?.textureMiB,
    gpuStatus: samples.at(-1)?.gpuStatus,
  });
  await page.evaluate(() => (lab.playing = false));
  await page
    .locator("#stage")
    .screenshot({ path: `artifacts/phase2/load-${units}.png` });
}
await page.setViewportSize({ width: 390, height: 844 });
await page.evaluate(() => {
  lab.ensureActors(2);
  lab.setMotion("idle");
  lab.seek(0);
});
await page.waitForTimeout(150);
assert.equal(
  await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),
  false,
);
await page.screenshot({ path: "artifacts/phase2/mobile.png", fullPage: true });
const result = {
  errors,
  checks: [
    "silent seek/rewind",
    "paused RAF stops",
    "deterministic pose/mesh/FX",
    "demo isolation",
    "key add undo redo",
    "JSON roundtrip",
    "vertex editing",
    "pointer IK",
    "context restore",
    "1/2/6/12 units",
    "390px no overflow",
  ],
  contextSupported,
  metrics,
  environment:
    "Chromium WebGL ANGLE/SwiftShader on Cloud; not physical mobile GPU",
};
await fs.writeFile(
  "artifacts/phase2/results.json",
  JSON.stringify(result, null, 2),
);
console.log(JSON.stringify(result, null, 2));
await browser.close();
assert.deepEqual(errors, []);
