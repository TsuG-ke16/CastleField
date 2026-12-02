import { chromium } from "@playwright/test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
const out = "artifacts/review";
await fs.mkdir(out, { recursive: true });
const browser = await chromium.launch({
  executablePath: "/usr/bin/chromium",
  args: [
    "--no-sandbox",
    "--use-gl=angle",
    "--use-angle=swiftshader",
    "--enable-unsafe-swiftshader",
  ],
});
const results = [];
for (const viewport of [
  { width: 1440, height: 1000 },
  { width: 390, height: 844 },
]) {
  const context = await browser.newContext({
      viewport,
      recordVideo: { dir: `${out}/video`, size: viewport },
    }),
    page = await context.newPage(),
    errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto("http://localhost:3000");
  await page.waitForFunction(() => window.lab?.editor);
  assert.equal(await page.evaluate(() => lab.playing), true);
  await page.selectOption("#motion", "heavy");
  await page.evaluate(() => lab.seek(0.94));
  await page.locator("#editor").scrollIntoViewIfNeeded();
  assert.equal(+(await page.locator("#hitTime").inputValue()), 0.94);
  const baseline = await page.evaluate(() => lab.editor.snapshot());
  await page.fill("#keyTime", ".25");
  await page.fill("#keyValue", ".123");
  await page.click("#addKey");
  assert.ok(
    await page.evaluate(() =>
      lab.motions.heavy.tracks.body.some((k) => k[0] === 0.25),
    ),
  );
  await page.click("#deleteKey");
  assert.deepEqual(await page.evaluate(() => lab.editor.snapshot()), baseline);
  const saved = await page.evaluate(() => lab.editor.snapshot()),
    history = await page.evaluate(() => lab.editor.history.past.length);
  await page.fill("#keyTime", "99");
  await page.click("#addKey");
  assert.deepEqual(await page.evaluate(() => lab.editor.snapshot()), saved);
  assert.equal(
    await page.evaluate(() => lab.editor.history.past.length),
    history,
  );
  await page.locator('[data-fx="size"]').fill("1.5");
  await page.locator('[data-fx="size"]').dispatchEvent("change");
  assert.equal(await page.evaluate(() => lab.effectOptions.size), 1.5);
  await page.click("#undo");
  assert.equal(await page.locator('[data-fx="size"]').inputValue(), "1");
  await page.click("#redo");
  assert.equal(await page.locator('[data-fx="size"]').inputValue(), "1.5");
  const sounds = await page.evaluate(
    () => lab.motions.heavy.events.filter((e) => e.type === "sound").length,
  );
  await page.fill("#soundTime", ".65");
  await page.click("#editEvents");
  assert.equal(
    await page.evaluate(
      () => lab.motions.heavy.events.filter((e) => e.type === "sound").length,
    ),
    sounds,
  );
  await page.evaluate(() => {
    lab.state.effects = [];
    lab.seek(0.94);
  });
  assert.equal(
    await page.evaluate(
      () =>
        lab.effects.some((s) => s.visible) || lab.pool.some((p) => p.alpha > 0),
    ),
    false,
  );
  await page.evaluate(() => {
    lab.state.effects = [4];
    lab.seek(1.05);
  });
  assert.equal(
    await page.evaluate(() =>
      lab.effects.some(
        (s) => s.visible && s.texture === lab.fxAtlas.textures[4],
      ),
    ),
    true,
  );
  await page.evaluate(async () => {
    await lab.releaseOptional();
    await Promise.all([lab.loadFace(), lab.loadFace()]);
    lab.ensureActors(12);
  });
  assert.equal(
    await page.evaluate(() => lab.actors.every((a) => !!a.eye)),
    true,
  );
  await page.evaluate(async () => {
    await Promise.all([lab.loadElements(), lab.releaseOptional()]);
    lab.ensureActors(2);
  });
  assert.equal(await page.evaluate(() => !lab.elements && !lab.face), true);
  const preset = {
    version: 1,
    character: "knight",
    motion: "heavy",
    speed: 1,
    loop: false,
    effects: [8],
    target: 0.65,
    background: "night",
    quality: "low",
  };
  await page.locator("#file").setInputFiles({
    name: "preset.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(preset)),
  });
  await page.waitForFunction(
    () => lab.state.effects.includes(8) && !!lab.elements,
  );
  await page.evaluate(() => lab.seek(0.98));
  assert.equal(
    await page.evaluate(() =>
      lab.effects.some(
        (s) =>
          s.visible && Object.values(lab.elements.textures).includes(s.texture),
      ),
    ),
    true,
  );
  await page.locator("#stage").scrollIntoViewIfNeeded();
  await page.screenshot({
    path: `${out}/lab-${viewport.width}.png`,
    fullPage: true,
  });
  assert.equal(
    await page.evaluate(
      () => document.documentElement.scrollWidth > innerWidth,
    ),
    false,
  );
  const download = page.waitForEvent("download");
  await page.locator("#exportDoc").click();
  await (await download).saveAs(`${out}/production-${viewport.width}.json`);
  await page
    .locator("#docFile")
    .setInputFiles(`${out}/production-${viewport.width}.json`);
  await page.waitForFunction(() =>
    document.querySelector("#editorStatus").textContent.includes("復元"),
  );
  await page.goto("http://localhost:3001");
  await page.getByRole("button", { name: "デッキ", exact: true }).click();
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${out}/game-deck-${viewport.width}.png` });
  await page.getByRole("button", { name: "バトル", exact: true }).click();
  await page.getByRole("button", { name: "出陣する！" }).click();
  await page
    .getByRole("button", { name: "ターン終了", exact: true })
    .waitFor({ timeout: 20000 });
  await page.waitForTimeout(1500);
  await page.screenshot({ path: `${out}/game-battle-${viewport.width}.png` });
  if (
    await page
      .getByRole("button", { name: "ターン終了", exact: true })
      .isEnabled()
  )
    await page.getByRole("button", { name: "ターン終了", exact: true }).click();
  await page.waitForTimeout(700);
  assert.ok((await page.locator("body").innerText()).includes("/60"));
  results.push({
    viewport,
    errors,
    checks: [
      "startup playback",
      "invalid-edit rollback",
      "undo redo controls",
      "preserve secondary events",
      "VFX selection",
      "texture lifecycle",
      "preset element load",
      "production export import",
      "no horizontal overflow",
      "game deck/home/battle/turn end",
    ],
  });
  const videoPath = await page.video().path();
  await context.close();
  await fs.copyFile(videoPath, `${out}/operations-${viewport.width}.webm`);
  assert.deepEqual(errors, []);
}
await browser.close();
await fs.writeFile(`${out}/results.json`, JSON.stringify(results, null, 2));
console.log(JSON.stringify(results, null, 2));
