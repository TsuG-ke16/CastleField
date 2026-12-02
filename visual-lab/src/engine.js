import {
  Application,
  Assets,
  Container,
  Sprite,
  Graphics,
  Text,
  ParticleContainer,
  Particle,
  Point,
  Filter,
  GlProgram,
  UniformGroup,
} from "pixi.js";
import {
  Transport,
  evaluate,
  eventsFor,
  ik2,
  blendAngle,
  clamp,
  track,
} from "./animation.js";
import { cloth, deform } from "./deform.js";
function fit(sprite, height) {
  const s = height / sprite.texture.height;
  sprite.scale.set(s);
}
export class Lab {
  async init(host, onUpdate) {
    this.host = host;
    this.onUpdate = onUpdate;
    this.transport = new Transport();
    this.demo = false;
    this.sound = false;
    this.bones = false;
    this.ikWeight = 1;
    this.unitCount = 2;
    this.updateCount = 0;
    this.eventLog = [];
    this.overrides = {};
    this.ikTarget = null;
    this.selected = "frontArm";
    this.meshDebug = false;
    this.dirty = true;
    this.restoring = false;
    this.state = {
      version: 1,
      character: "knight",
      motion: "idle",
      speed: 1,
      loop: true,
      effects: [0, 3],
      target: 0.65,
      background: "ruins",
      quality: "high",
    };
    this.app = new Application();
    await this.app.init({
      backgroundAlpha: 0,
      antialias: true,
      preference: "webgl",
      autoStart: false,
      sharedTicker: false,
      resizeTo: host,
      resolution: Math.min(devicePixelRatio, 2),
      autoDensity: true,
    });
    if (this.app.renderer.name !== "webgl") {
      this.app.destroy();
      throw Error("WebGLを利用できません。WebGL対応環境で開いてください。");
    }
    host.prepend(this.app.canvas);
    this.motions = await fetch("/data/motions-v2.json").then((r) => r.json());
    this.atlas = await Assets.load({
      src: "/art/phase2/parts-atlas.json",
      data: { cachePrefix: "knight-v2:" },
    });
    this.sequence = await Assets.load({
      src: "/art/phase2/sequence-atlas.json",
      data: { cachePrefix: "sequence-v2:" },
    });
    this.fxAtlas = await Assets.load({
      src: "/art/fx-atlas.json",
      data: { cachePrefix: "fx-v1:" },
    });
    this.world = new Container();
    this.app.stage.addChild(this.world);
    this.floor = new Graphics();
    this.world.addChild(this.floor);
    this.actors = [];
    this.ensureActors(2);
    this.actor = this.actors[0];
    this.enemy = this.actors[1];
    this.fxLayer = new Container();
    this.world.addChild(this.fxLayer);
    this.effects = Array.from({ length: 12 }, () => {
      const s = new Sprite();
      s.anchor.set(0.5);
      s.blendMode = "add";
      this.fxLayer.addChild(s);
      return s;
    });
    this.heat = makeHeat();
    this.ribbon = new Graphics();
    this.fxLayer.addChild(this.ribbon);
    this.particles = new ParticleContainer({
      dynamicProperties: {
        position: true,
        rotation: true,
        color: true,
        vertex: true,
      },
    });
    this.particles.blendMode = "add";
    this.world.addChild(this.particles);
    this.pool = Array.from({ length: 160 }, () => {
      const p = new Particle({
        texture: this.fxAtlas.textures["3"],
        anchorX: 0.5,
        anchorY: 0.5,
      });
      this.particles.addParticle(p);
      return p;
    });
    this.debug = new Graphics();
    this.world.addChild(this.debug);
    this.damage = new Text({
      text: "1,248",
      style: {
        fontFamily: "Georgia",
        fontWeight: "bold",
        fontSize: 34,
        fill: "#fff1ba",
        stroke: { color: "#50351a", width: 3 },
      },
    });
    this.damage.anchor.set(0.5);
    this.world.addChild(this.damage);
    this.metrics = {
      fps: 0,
      frameMs: 0,
      cpuMs: 0,
      gpuMs: null,
      gpuStatus: "未対応",
      textureMiB: 0,
    };
    this.initGPU();
    this.app.canvas.addEventListener("webglcontextlost", (e) => {
      e.preventDefault();
      this.restoring = true;
      this.transport.playing = false;
      this.onStatus?.("WebGLコンテキスト喪失。復旧を待っています");
    });
    this.app.canvas.addEventListener("webglcontextrestored", () => {
      this.restoring = false;
      this.initGPU();
      this.dirty = true;
      this.schedule();
      this.onStatus?.("WebGL復旧。停止状態で素材を再描画しました");
    });
    this.resizeObserver = new ResizeObserver(() => {
      if (host.clientWidth && host.clientHeight)
        this.app.renderer.resize(host.clientWidth, host.clientHeight);
      this.floorKey = null;
      this.invalidate();
    });
    this.resizeObserver.observe(host);
    this.onVisibility = () => {
      this.lastWall = null;
      if (document.hidden) {
        this.audio?.suspend();
        cancelAnimationFrame(this.raf);
      } else this.schedule();
    };
    document.addEventListener("visibilitychange", this.onVisibility);
    this.render();
    this.lastWall = null;
    this.schedule();
  }
  destroy() {
    this.destroyed = true;
    cancelAnimationFrame(this.raf);
    this.resizeObserver?.disconnect();
    if (this.onVisibility)
      document.removeEventListener("visibilitychange", this.onVisibility);
    this.audio?.close();
    if (this.app?.renderer) this.app.destroy(true, { children: true });
  }
  get time() {
    return this.transport.time;
  }
  set time(t) {
    this.transport.seek(t, this.duration);
    this.invalidate();
  }
  get playing() {
    return this.transport.playing;
  }
  set playing(v) {
    this.transport.playing = v;
    this.lastWall = null;
    this.invalidate();
  }
  get duration() {
    return this.demo
      ? this.motions.summon.duration +
          this.motions.heavy.duration +
          this.motions.victory.duration
      : this.motions[this.state.motion].duration;
  }
  schedule() {
    cancelAnimationFrame(this.raf);
    if (!this.destroyed && !document.hidden)
      this.raf = requestAnimationFrame((w) => this.tick(w));
  }
  tick(wall) {
    if (document.hidden || this.restoring) return;
    const interval = this.state.quality === "low" ? 1000 / 30 : 1000 / 60;
    if (this.lastDraw !== undefined && wall - this.lastDraw < interval - 1) {
      this.schedule();
      return;
    }
    const elapsed = this.lastWall == null ? 0 : (wall - this.lastWall) / 1000,
      dt = elapsed;
    this.lastWall = wall;
    this.lastDraw = wall;
    if (this.playing) {
      const events = this.transport.advance(
        dt,
        this.duration,
        this.state.speed,
        this.state.loop,
        eventsFor(this.motions, this.state.motion, this.demo),
      );
      for (const e of events) this.dispatch(e);
      this.dirty = true;
    }
    if (this.dirty) {
      this.metrics.frameMs = elapsed * 1000;
      this.metrics.fps = elapsed ? 1 / elapsed : 0;
      this.render();
      this.dirty = false;
    }
    // Stop RAF completely while paused. Edits, resize, play, and seeks explicitly invalidate.
    if (this.playing) this.schedule();
  }
  invalidate() {
    this.dirty = true;
    if (this.app && !document.hidden) this.schedule();
  }
  seek(t) {
    this.transport.seek(t, this.duration);
    this.invalidate();
    this.render();
    this.dirty = false;
  }
  reset() {
    this.transport.time = 0;
    this.transport.atStart = true;
    this.transport.freeze = 0;
    this.transport.playing = true;
    this.lastWall = null;
    this.render();
    this.invalidate();
  }
  setMotion(m) {
    if (!this.motions[m]) return;
    this.demo = false;
    this.state.motion = m;
    this.reset();
  }
  async character(id) {
    if (id !== "knight") this.onStatus?.("Phase 2は騎士のみを調整します");
    this.state.character = "knight";
    this.invalidate();
  }
  applyCostume() {
    this.state.character = "knight";
  }
  dispatch(e) {
    this.eventLog.push({ ...e, wall: performance.now() });
    if (this.eventLog.length > 200) this.eventLog.shift();
    if (e.type === "sound") this.beep();
  }
  beep() {
    if (!this.sound) return;
    this.audio ??= new AudioContext();
    this.audio.resume();
    const o = this.audio.createOscillator(),
      g = this.audio.createGain(),
      now = this.audio.currentTime;
    o.type = "triangle";
    o.frequency.setValueAtTime(420, now);
    o.frequency.exponentialRampToValueAtTime(60, now + 0.14);
    g.gain.setValueAtTime(0.1, now);
    g.gain.exponentialRampToValueAtTime(0.001, now + 0.17);
    o.connect(g).connect(this.audio.destination);
    o.start();
    o.stop(now + 0.18);
  }
  makeActor(enemy = false) {
    const root = new Container(),
      nodes = { root },
      visuals = {},
      meshes = {};
    const add = (
      id,
      parent,
      x,
      y,
      cell,
      height,
      ax = 0.5,
      ay = 0.08,
      mesh = false,
    ) => {
      const c = new Container();
      c.position.set(x, y);
      nodes[parent].addChild(c);
      nodes[id] = c;
      let s;
      if (mesh) {
        s = cloth(this.atlas.textures[cell], height, ax, ay);
        meshes[id] = s;
      } else {
        s = new Sprite(this.atlas.textures[cell]);
        s.anchor.set(ax, ay);
        fit(s, height);
      }
      c.addChild(s);
      if (enemy) s.tint = 0x9d91ad;
      visuals[id] = s;
    };
    add("cape", "root", -16, -232, 2, 196, 0.9, 0.08, true);
    add("backThigh", "root", 19, -140, 10, 73, 0.48, 0.08);
    add("backShin", "backThigh", 0, 62, 11, 84, 0.4, 0.08, true);
    add("frontThigh", "root", -16, -140, 8, 73, 0.48, 0.08);
    add("frontShin", "frontThigh", 0, 62, 9, 84, 0.4, 0.08, true);
    add("hip", "root", 0, -140, 3, 76, 0.5, 0.16, true);
    add("body", "root", 0, -143, 1, 110, 0.5, 0.93, true);
    add("head", "body", 5, -106, 0, 65, 0.47, 0.9);
    add("hair", "head", -10, -40, 15, 40, 0.75, 0.1, true);
    add("backArm", "body", 26, -85, 6, 59, 0.5, 0.08);
    add("backForearm", "backArm", 0, 48, 7, 55, 0.5, 0.08);
    add("shield", "backForearm", 0, 44, 13, 98, 0.48, 0.26);
    add("frontArm", "body", -28, -85, 4, 59, 0.5, 0.08);
    add("frontForearm", "frontArm", 0, 48, 5, 55, 0.5, 0.08);
    const hand = new Container();
    hand.position.set(0, 48);
    nodes.frontForearm.addChild(hand);
    nodes.hand = hand;
    add("weapon", "hand", 0, 0, 12, 164, 0.5, 0.12);
    add("glove", "hand", 0, 0, 14, 21, 0.5, 0.45);
    return {
      root,
      nodes,
      visuals,
      meshes,
      base: Object.fromEntries(
        Object.entries(nodes)
          .filter(([id]) => id !== "root")
          .map(([id, c]) => [id, { x: c.x, y: c.y }]),
      ),
      pose: null,
    };
  }
  ensureActors(n) {
    while (this.actors.length < n) {
      const a = this.makeActor(this.actors.length % 2 === 1);
      if (this.face) this.attachFace(a);
      this.actors.push(a);
      this.world.addChild(a.root);
    }
    this.unitCount = n;
    for (let i = 0; i < this.actors.length; i++)
      this.actors[i].root.visible = i < n;
    this.invalidate();
  }
  // IK is solved in the parent's local coordinate system. Endpoints and grip remain attached.
  solve(a, upper, lower, target, l1, l2, bend, weight) {
    const top = a.nodes[upper],
      low = a.nodes[lower],
      global = a.root.toGlobal(new Point(target.x, target.y)),
      local = top.parent.toLocal(global),
      x = local.x - top.x,
      y = local.y - top.y;
    const result = ik2(x, y, l1, l2, bend, {
      shoulder: [-3.1, 3.1],
      elbow: bend > 0 ? [0.02, 2.65] : [-2.65, -0.02],
    });
    top.rotation = blendAngle(top.rotation, result.shoulder, weight);
    low.rotation = blendAngle(low.rotation, result.elbow, weight);
    return result;
  }
  poseActor(a, p, editable = false) {
    a.pose = p;
    for (const [id, c] of Object.entries(a.nodes)) {
      if (id !== "root") {
        c.position.set(a.base[id].x, a.base[id].y);
        c.scale.set(1);
        c.rotation = p.joints[id] || 0;
      }
    }
    a.nodes.body.position.set(0, -143 + p.rootY + p.breath);
    a.nodes.body.rotation = p.body;
    a.nodes.head.rotation = p.head;
    a.nodes.hip.position.y = -140 + p.rootY;
    a.nodes.cape.position.set(-16, -232 + p.rootY + p.breath);
    a.nodes.frontThigh.position.set(-16, -140 + p.rootY);
    a.nodes.backThigh.position.set(19, -140 + p.rootY);
    this.solve(
      a,
      "frontThigh",
      "frontShin",
      { x: p.frontFoot.x, y: p.frontFoot.y - 7 },
      62,
      72,
      -1,
      p.ikWeight,
    );
    this.solve(
      a,
      "backThigh",
      "backShin",
      { x: p.backFoot.x, y: p.backFoot.y - 7 },
      62,
      72,
      -1,
      p.ikWeight,
    );
    // Preserve foot orientation without rotating the entire leg texture by nonuniform scaling.
    const handOverride = editable ? this.ikTarget : null;
    this.solve(
      a,
      "frontArm",
      "frontForearm",
      handOverride || p.hand,
      48,
      48,
      1,
      p.ikWeight,
    );
    a.nodes.hand.rotation =
      p.blade -
      a.nodes.frontArm.rotation -
      a.nodes.frontForearm.rotation -
      a.nodes.body.rotation;
    a.nodes.weapon.rotation = 0;
    a.nodes.glove.rotation = 0;
    if (p.name === "defend") {
      a.nodes.backArm.rotation = -1.1;
      a.nodes.backForearm.rotation = -0.7;
    }
    if (p.name === "death") {
      a.nodes.body.rotation = p.body;
      a.root.rotation = track(
        [
          [0, 0],
          [0.7, 0.1],
          [1.8, 1.3],
        ],
        p.t,
      );
    } else a.root.rotation = 0;
    a.root.alpha = p.alpha;
    for (const [id, mesh] of Object.entries(a.meshes)) {
      deform(
        mesh,
        p.t,
        p.secondary,
        id === "cape"
          ? 1
          : id === "hair"
            ? 0.35
            : id.endsWith("Shin")
              ? 0
              : 0.09,
      );
    }
    for (const id of ["frontShin", "backShin"]) {
      const mesh = a.meshes[id],
        angle =
          a.nodes[id].rotation +
          a.nodes[id === "frontShin" ? "frontThigh" : "backThigh"].rotation;
      for (let i = 0; i < mesh.weights.length; i++) {
        const weight = clamp((Math.floor(i / 7) / 8 - 0.68) / 0.32, 0, 1),
          r = -angle * weight,
          x = mesh.vertices[i * 2],
          y = mesh.vertices[i * 2 + 1] - 72;
        mesh.vertices[i * 2] = x * Math.cos(r) - y * Math.sin(r);
        mesh.vertices[i * 2 + 1] = 72 + x * Math.sin(r) + y * Math.cos(r);
      }
      mesh.geometry.getBuffer("aPosition").update();
    }
    if (editable) {
      for (const [id, v] of Object.entries(this.overrides)) {
        if (!a.nodes[id]) continue;
        const c = a.nodes[id];
        if (v.x !== undefined) c.x = v.x;
        if (v.y !== undefined) c.y = v.y;
        if (v.rotation !== undefined) c.rotation += v.rotation;
        if (v.scale) c.scale.set(v.scale);
      }
      for (const [channel, keys] of Object.entries(
        this.motions[p.name].tracks,
      )) {
        if (!channel.startsWith("bone:")) continue;
        const [id, prop] = channel.slice(5).split(".");
        if (a.nodes[id]) {
          const value = track(keys, p.t);
          if (prop === "rotation") a.nodes[id].rotation = value;
          else if (prop === "scale") a.nodes[id].scale.set(value);
          else a.nodes[id][prop] = value;
        }
      }
    }
    return p;
  }
  weaponPoint(a, tip = true) {
    return this.world.toLocal(
      a.nodes.hand.toGlobal(new Point(0, tip ? 144.32 : 92)),
    );
  }
  optional(action) {
    this.optionalQueue = (this.optionalQueue || Promise.resolve())
      .catch(() => {})
      .then(action);
    return this.optionalQueue;
  }
  loadElements() {
    return this.optional(() => this.loadElementsNow());
  }
  async loadElementsNow() {
    if (!this.elements) {
      this.elements = await Assets.load({
        src: "/art/phase2/elements-atlas.json",
        data: { cachePrefix: "elements-v2:" },
      });
      this.invalidate();
    }
  }
  loadFace() {
    return this.optional(() => this.loadFaceNow());
  }
  async loadFaceNow() {
    if (!this.face) {
      this.face = await Assets.load({
        src: "/art/phase2/face-atlas.json",
        data: { cachePrefix: "face-v2:" },
      });
      for (const a of this.actors) this.attachFace(a);
      this.invalidate();
    }
  }
  attachFace(a) {
    if (a.eye) return;
    const eye = new Sprite(this.face.textures["1"]);
    eye.anchor.set(0.5);
    fit(eye, 10);
    eye.position.set(16, -31);
    a.nodes.head.addChild(eye);
    a.eye = eye;
    const mouth = new Sprite(this.face.textures["2"]);
    mouth.anchor.set(0.5);
    fit(mouth, 7);
    mouth.position.set(21, -17);
    a.nodes.head.addChild(mouth);
    a.mouth = mouth;
  }
  render() {
    if (!this.pool || this.restoring || document.hidden) return;
    const start = performance.now();
    this.updateCount++;
    const w = this.host.clientWidth,
      h = this.host.clientHeight,
      unit = Math.min(w / 760, h / 470);
    this.world.scale.set(unit);
    const W = w / unit,
      H = h / unit,
      ground = H * 0.86;
    const p = evaluate(
      this.motions,
      this.state.motion,
      this.time,
      this.demo,
      this.ikWeight,
    );
    this.current = p;
    const single = this.unitCount <= 2,
      baseX = single ? W * 0.29 : W * 0.14;
    const shift = p.rootX;
    this.actor.root.position.set(baseX + shift, ground);
    this.actor.root.scale.set(1);
    this.poseActor(this.actor, p, true);
    let enemyPose = evaluate(
      this.motions,
      "idle",
      this.time % 3,
      false,
      this.ikWeight,
    );
    if (p.hitAge >= 0 && p.hitAge < 0.7)
      enemyPose = evaluate(this.motions, "hit", p.hitAge, false, this.ikWeight);
    if (
      this.demo &&
      this.time >= this.motions.summon.duration + this.motions.heavy.duration
    )
      enemyPose = evaluate(
        this.motions,
        "death",
        this.time - 1.6 - this.motions.heavy.duration,
        false,
        this.ikWeight,
      );
    for (let i = 1; i < this.unitCount; i++) {
      const a = this.actors[i];
      if (single) {
        a.root.scale.set(-1, 1);
        a.root.position.set(W * this.state.target - enemyPose.rootX, ground);
        this.poseActor(a, enemyPose);
      } else {
        const cols = this.unitCount > 6 ? 6 : 3,
          rows = Math.ceil(this.unitCount / cols),
          s = 0.65;
        for (let j = 0; j < this.unitCount; j++) {
          const b = this.actors[j];
          b.root.scale.set(j % 2 ? -s : s, s);
          b.root.position.set(
            W * (0.13 + (j % cols) * 0.15),
            ground - (rows - 1 - Math.floor(j / cols)) * 170,
          );
          this.poseActor(
            b,
            evaluate(
              this.motions,
              this.state.motion,
              this.time,
              false,
              this.ikWeight,
            ),
            j === 0,
          );
        }
        break;
      }
    }
    if (this.unitCount === 1) this.actor.root.position.x = W * 0.46 + shift;
    if (this.face) {
      for (const a of this.actors) {
        if (a.eye) a.eye.visible = a.pose?.blink || false;
        if (a.mouth) {
          a.mouth.texture =
            this.face.textures[p.hitAge > -0.2 && p.hitAge < 0.2 ? "3" : "2"];
        }
      }
    }
    const age = p.hitAge,
      impact = age >= 0 && age < 0.7;
    this.world.position.set(
      impact
        ? Math.sin(age * 84) *
            Math.exp(-age * 17) *
            (p.name === "heavy" ? 7 : 3)
        : 0,
      impact ? Math.cos(age * 96) * Math.exp(-age * 19) * 2 : 0,
    );
    const layoutKey = `${w}:${h}:${this.state.background}:${this.unitCount}`;
    if (layoutKey !== this.floorKey) {
      this.floorKey = layoutKey;
      this.floor.clear();
      for (let i = 0; i < 9; i++) {
        const y = ground + 8 + i * i * 2;
        this.floor
          .moveTo(0, y)
          .lineTo(W, y)
          .stroke({ color: 0x8ea5a4, alpha: 0.07, width: 1 });
      }
      for (let i = 0; i < 12; i++)
        this.floor
          .moveTo(W * 0.5, ground - 22)
          .lineTo((i * W) / 11, H)
          .stroke({ color: 0x8ea5a4, alpha: 0.05, width: 1 });
    }
    this.updateEffects(p, W, ground, baseX);
    this.drawDebug();
    this.metrics.cpuMs = performance.now() - start;
    this.metrics.textureMiB =
      [this.atlas, this.sequence, this.fxAtlas, this.elements, this.face]
        .filter(Boolean)
        .reduce(
          (sum, a) => sum + a.textureSource.width * a.textureSource.height * 4,
          0,
        ) / 1048576;
    this.beginGPU();
    this.app.renderer.render(this.app.stage);
    this.endGPU();
    this.pollGPU();
    this.onUpdate?.({
      time: this.time,
      duration: this.duration,
      fps: this.metrics.fps,
      particles: this.state.quality === "low" ? 40 : 160,
      renderer: "WebGL",
      ...this.metrics,
    });
  }
  updateEffects(p, W, ground, baseX) {
    const age = p.hitAge,
      fxEvents = this.motions[p.name].events.filter((e) => e.type === "effect");
    const customAge = fxEvents.length ? p.t - fxEvents[0].time : age,
      hitX = this.enemy?.root.x || W * 0.75;
    const options = {
      size: 1,
      lifetime: 1,
      speed: 1,
      brightness: 1,
      color: 0xffffff,
      offsetX: 0,
      offsetY: 0,
      ...this.effectOptions,
    };
    const ageFx = customAge * options.speed;
    this.effects.forEach((s) => (s.visible = false));
    const seq = (
      slot,
      row,
      t,
      duration,
      x,
      y,
      height,
      atlas = this.sequence,
      frames = 8,
    ) => {
      if (t < 0 || t >= duration) return;
      const s = this.effects[slot];
      s.texture =
        atlas.textures[
          row * frames +
            Math.min(frames - 1, Math.floor((t / duration) * frames))
        ];
      s.visible = true;
      s.position.set(x + options.offsetX, y + options.offsetY);
      fit(s, height * options.size);
      s.alpha = options.brightness;
      s.rotation = 0;
      s.tint = options.color;
    };
    if (p.name === "summon") {
      seq(0, 3, p.t, this.motions.summon.duration, baseX, ground - 50, 250);
    }
    if (this.state.effects.includes(0) && age >= -0.09 && age < 0.3) {
      seq(0, 0, age + 0.09, 0.39, hitX - 40, ground - 155, 210);
    }
    if (this.state.effects.includes(3))
      seq(1, 1, age, 0.5, hitX, ground - 170, 160);
    if (p.name === "heavy" && this.state.effects.includes(3))
      seq(2, 2, age, 0.85, hitX, ground - 5, 100);
    const map = { 8: 0, 9: 1, 10: 2, 11: 3, 12: 4, 13: 5 };
    const elementIds = this.state.effects.filter((v) => map[v] !== undefined);
    if (this.elements)
      elementIds.forEach((idx, j) =>
        seq(
          3 + j,
          map[idx],
          ageFx,
          1.3 * options.lifetime,
          hitX,
          idx === 11 ? ground - 30 : ground - 115,
          idx === 12 ? 300 : 200,
          this.elements,
          6,
        ),
      );
    this.state.effects
      .filter((i) => i !== 0 && i !== 3 && !Object.hasOwn(map, i))
      .forEach((idx, j) => {
        if (ageFx < 0 || ageFx >= 1.3 * options.lifetime) return;
        const sprite = this.effects[3 + elementIds.length + j];
        sprite.texture = this.fxAtlas.textures[idx];
        sprite.visible = true;
        sprite.position.set(
          hitX + options.offsetX,
          ground - 115 + options.offsetY,
        );
        fit(sprite, 190 * options.size);
        sprite.alpha = Math.min(
          1,
          options.brightness * (1 - ageFx / (1.3 * options.lifetime)),
        );
        sprite.tint = options.color;
        sprite.rotation = 0;
      });
    // The blade trail is sampled from the exact same evaluated wrist and sword-tip trajectory.
    this.ribbon.clear();
    if (
      this.state.quality === "high" &&
      this.state.effects.includes(0) &&
      ["attack", "heavy", "thrust"].includes(p.name) &&
      age > -0.2 &&
      age < 0.3
    ) {
      const saved = { x: this.actor.root.x, y: this.actor.root.y };
      const samples = [];
      const absolute = this.time;
      for (let i = 0; i < 9; i++) {
        const tm = Math.max(0, absolute - i * 0.012),
          past = evaluate(
            this.motions,
            this.state.motion,
            tm,
            this.demo,
            this.ikWeight,
          );
        this.actor.root.position.x = saved.x + (past.rootX - p.rootX);
        this.poseActor(this.actor, past, true);
        samples.push([
          this.weaponPoint(this.actor, true),
          this.weaponPoint(this.actor, false),
        ]);
      }
      for (let i = 0; i < samples.length - 1; i++) {
        const [a, b] = samples[i],
          [c, d] = samples[i + 1];
        this.ribbon
          .poly([a.x, a.y, b.x, b.y, d.x, d.y, c.x, c.y])
          .fill({ color: 0xffe4a0, alpha: (1 - i / 9) * 0.18 });
      }
      this.actor.root.position.set(saved.x, saved.y);
      this.poseActor(this.actor, p, true);
    }
    const count = this.state.quality === "low" ? 40 : 160;
    for (let i = 0; i < this.pool.length; i++) {
      const idx = elementIds[i % elementIds.length];
      const pt = this.pool[i],
        delay = (i % 7) * 0.008,
        a = ageFx - delay,
        theta = i * 2.399963,
        vel = 40 + ((i * 37) % 190);
      pt.alpha =
        (elementIds.length > 0 || this.state.effects.includes(3)) &&
        i < count &&
        a >= 0 &&
        a < 1
          ? Math.max(0, 1 - a)
          : 0;
      let x = Math.cos(theta) * a * vel,
        y = Math.sin(theta) * a * vel + a * a * 130;
      if (idx === 8) {
        x = Math.sin(i * 2 + a * 7) * (12 + a * 22);
        y = -a * (70 + (i % 80));
      }
      if (idx === 9) {
        x = Math.cos(theta) * Math.max(0, a - 0.45) * vel;
        y = Math.sin(theta) * Math.max(0, a - 0.45) * vel + a * a * 180;
      }
      if (idx === 10) {
        x = Math.round((Math.cos(theta) * a * vel) / 18) * 18;
        y = Math.sin(i * 4 + Math.floor(a * 18)) * 55;
        pt.alpha *= Math.max(0, Math.sin(a * 38));
      }
      if (idx === 11) {
        y = -a * vel * 0.7 + a * a * 250;
      }
      if (idx === 12) {
        x = Math.cos(theta) * 20;
        y = -a * 200;
      }
      if (idx === 13) {
        x = Math.cos(theta + a * 4) * (70 - a * 60);
        y = Math.sin(theta + a * 4) * (70 - a * 60);
      }
      pt.x = hitX + x + options.offsetX;
      pt.y = ground - 150 + y + options.offsetY;
      pt.scaleX = pt.scaleY =
        (0.01 + (i % 4) * 0.005) * Math.max(0, 1 - a) * options.size;
      pt.rotation = theta + a;
      pt.tint =
        idx === 9
          ? 0xaddfff
          : idx === 13
            ? 0x9966ff
            : idx === 11
              ? 0x77ccff
              : 0xffdf9b;
    }
    this.heat.uniforms.uniforms.uTime = this.time;
    this.heat.uniforms.uniforms.uPower =
      ageFx >= 0 && (elementIds.includes(8) || elementIds.includes(13))
        ? Math.max(0, 1.2 - ageFx)
        : 0;
    this.fxLayer.filters =
      this.state.quality === "high" && this.heat.uniforms.uniforms.uPower > 0
        ? [this.heat.filter]
        : [];
    this.damage.visible = age >= 0 && age < 0.75;
    this.damage.position.set(hitX, ground - 280 - Math.max(0, age) * 50);
    this.damage.alpha = clamp(1 - age / 0.75, 0, 1);
    this.damage.scale.set(1 + Math.max(0, 0.15 - age));
  }
  drawDebug() {
    this.debug.clear();
    if (!this.bones && !this.meshDebug) return;
    for (const a of this.actors.slice(0, this.unitCount)) {
      if (this.bones)
        for (const [id, c] of Object.entries(a.nodes)) {
          if (id === "root") continue;
          const p = this.world.toLocal(c.getGlobalPosition()),
            q = this.world.toLocal(c.parent.getGlobalPosition());
          this.debug
            .moveTo(q.x, q.y)
            .lineTo(p.x, p.y)
            .stroke({ color: 0x69eed7, width: 1 });
          this.debug
            .circle(p.x, p.y, id === this.selected ? 5 : 2.5)
            .fill(id === this.selected ? 0xffffff : 0xffcf7e);
        }
      if (this.meshDebug)
        for (const mesh of Object.values(a.meshes))
          for (let i = 0; i < mesh.vertices.length; i += 2) {
            const p = this.world.toLocal(
              mesh.toGlobal(new Point(mesh.vertices[i], mesh.vertices[i + 1])),
            );
            this.debug.circle(p.x, p.y, 1.7).fill(0xff8bba);
          }
    }
  }
  initGPU() {
    const gl = this.app.renderer.gl;
    this.gl = gl;
    this.gpuExt = gl?.getExtension("EXT_disjoint_timer_query_webgl2");
    this.gpuQueries = [];
    this.metrics.gpuStatus = this.gpuExt
      ? "計測待ち（実測）"
      : "取得不可（拡張なし）";
  }
  beginGPU() {
    const gl = this.gl;
    if (!this.gpuExt || this.gpuQueries.length > 4) return;
    this.activeQuery = gl.createQuery();
    gl.beginQuery(this.gpuExt.TIME_ELAPSED_EXT, this.activeQuery);
  }
  endGPU() {
    if (this.activeQuery) {
      this.gl.endQuery(this.gpuExt.TIME_ELAPSED_EXT);
      this.gpuQueries.push(this.activeQuery);
      this.activeQuery = null;
    }
  }
  pollGPU() {
    if (!this.gpuExt) return;
    const gl = this.gl,
      q = this.gpuQueries[0];
    if (!q || !gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE)) return;
    const disjoint = gl.getParameter(this.gpuExt.GPU_DISJOINT_EXT);
    if (!disjoint) {
      this.metrics.gpuMs = gl.getQueryParameter(q, gl.QUERY_RESULT) / 1e6;
      this.metrics.gpuStatus = "実測";
    } else {
      this.metrics.gpuMs = null;
      this.metrics.gpuStatus = "無効（disjoint）";
    }
    gl.deleteQuery(q);
    this.gpuQueries.shift();
  }
  releaseOptional() {
    return this.optional(() => this.releaseOptionalNow());
  }
  async releaseOptionalNow() {
    for (const a of this.actors) {
      if (a.eye) {
        a.eye.destroy();
        a.eye = null;
      }
      if (a.mouth) {
        a.mouth.destroy();
        a.mouth = null;
      }
    }
    if (this.face) {
      await Assets.unload("/art/phase2/face-atlas.json");
      this.face = null;
    }
    if (this.elements) {
      await Assets.unload("/art/phase2/elements-atlas.json");
      this.elements = null;
    }
    this.invalidate();
  }
}

function makeHeat() {
  const uniforms = new UniformGroup({
    uTime: { value: 0, type: "f32" },
    uPower: { value: 0, type: "f32" },
  });
  const vertex = `in vec2 aPosition;out vec2 vTextureCoord;uniform vec4 uInputSize;uniform vec4 uOutputFrame;uniform vec4 uOutputTexture;void main(){vec2 p=aPosition*uOutputFrame.zw+uOutputFrame.xy;p.x=p.x*2.0/uOutputTexture.x-1.0;p.y=p.y*2.0*uOutputTexture.z/uOutputTexture.y-uOutputTexture.z;gl_Position=vec4(p,0.,1.);vTextureCoord=aPosition*uOutputFrame.zw*uInputSize.zw;}`;
  const fragment = `in vec2 vTextureCoord;out vec4 finalColor;uniform sampler2D uTexture;uniform float uTime;uniform float uPower;void main(){vec2 uv=vTextureCoord;uv.x+=sin(uv.y*48.-uTime*10.)*.004*uPower;finalColor=texture(uTexture,uv);}`;
  return {
    uniforms,
    filter: new Filter({
      glProgram: GlProgram.from({ vertex, fragment, name: "knight-heat-v2" }),
      resources: { heat: uniforms },
    }),
  };
}
