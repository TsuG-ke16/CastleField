import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { Transport, track, segment, eventsFor } from "../src/animation.js";
import { validateDocument } from "../src/editor.js";
const doc = () => ({
  version: 2,
  motions: JSON.parse(fs.readFileSync("public/data/motions-v2.json")),
  overrides: {},
  meshes: {},
  effectOptions: {
    size: 1,
    speed: 1,
    lifetime: 1,
    brightness: 1,
    color: 0xffffff,
    offsetX: 0,
    offsetY: 0,
  },
});
test("hitstop consumes wall time without discarding overshoot", () => {
  const t = new Transport();
  const fired = t.advance(0.5, 1, 1, false, [
    { type: "hit", time: 0.2, stop: 0.1 },
    { type: "sound", time: 0.3 },
  ]);
  assert.ok(Math.abs(t.time - 0.4) < 1e-8);
  assert.equal(fired.length, 2);
});
test("zero-time events fire once at start and again each loop, never on seek", () => {
  const t = new Transport(),
    e = [
      { type: "hit", time: 0, stop: 0 },
      { type: "sound", time: 0.1 },
    ];
  assert.equal(t.advance(2.25, 1, 1, true, e).length, 6);
  assert.equal(t.freeze, 0);
  assert.equal(t.fired, 6);
  assert.ok(Math.abs(t.time - 0.25) < 1e-8);
  t.seek(0, 1);
  t.playing = true;
  assert.equal(t.advance(0.05, 1, 1, true, e).length, 0);
});
test("unsorted event arrays have chronological dispatch and preserve explicit zero stop", () => {
  const t = new Transport();
  const r = t.advance(0.5, 1, 1, false, [
    { type: "sound", time: 0.4 },
    { type: "hit", time: 0.2, stop: 0 },
  ]);
  assert.deepEqual(
    r.map((x) => x.time),
    [0.2, 0.4],
  );
  assert.equal(t.time, 0.5);
});
test("required clip graph and valid white color survive JSON roundtrip", () => {
  assert.deepEqual(validateDocument(JSON.parse(JSON.stringify(doc()))), doc());
});
test("invalid imported clip graphs, inherited easing and bone properties are rejected", () => {
  for (const change of [
    (d) => delete d.motions.idle,
    (d) => (d.motions.idle = null),
    (d) => (d.motions.idle.tracks.body[0][2] = "constructor"),
    (d) => (d.motions.idle.tracks["bone:constructor.x"] = [[0, 1]]),
    (d) => (d.motions.idle.tracks["bone:body.parent"] = [[0, 1]]),
    (d) => (d.motions.idle.events = [null]),
    (d) => (d.meshes = []),
  ]) {
    const d = doc();
    change(d);
    assert.throws(() => validateDocument(d));
  }
});
test("unsupported easing cannot call inherited Object functions during evaluation", () => {
  assert.equal(
    track(
      [
        [0, 0, "constructor"],
        [1, 2],
      ],
      0.5,
    ),
    1,
  );
});
test("hold interpolation takes the new value at the exact key boundary", () => {
  assert.equal(
    track(
      [
        [0, 1, "hold"],
        [1, 3],
      ],
      0.99,
    ),
    1,
  );
  assert.equal(
    track(
      [
        [0, 1, "hold"],
        [1, 3],
      ],
      1,
    ),
    3,
  );
});

test("demo boundaries and hit events follow imported summon duration", () => {
  const m = doc().motions;
  m.summon.duration = 0.8;
  assert.equal(segment(m, "idle", 0.81, true).name, "heavy");
  assert.equal(
    eventsFor(m, "idle", true).find((e) => e.type === "hit").time,
    0.8 + 0.94,
  );
});

test("sub-frame clip durations cannot create a zero-progress playback loop", () => {
  const d = doc();
  d.motions.idle.duration = Number.MIN_VALUE;
  assert.throws(() => validateDocument(d));
  assert.throws(() =>
    new Transport().advance(0.1, Number.MIN_VALUE, 1, true, []),
  );
});
