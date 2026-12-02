import { Point } from "pixi.js";
import { track, ease, segment, MIN_DURATION } from "./animation.js";
export function validateDocument(doc) {
  if (
    doc?.version !== 2 ||
    !doc.motions ||
    typeof doc.motions !== "object" ||
    !doc.overrides ||
    typeof doc.overrides !== "object"
  )
    throw Error("Phase 2の制作JSONが必要です");
  if (Array.isArray(doc.motions) || Array.isArray(doc.overrides))
    throw Error("制作データはオブジェクトで指定してください");
  const required = [
    "idle",
    "walk",
    "run",
    "summon",
    "attack",
    "heavy",
    "thrust",
    "cast",
    "defend",
    "hit",
    "death",
    "victory",
  ];
  for (const id of required)
    if (!Object.hasOwn(doc.motions, id))
      throw Error("必須モーションがありません: " + id);
  const entries = Object.entries(doc.motions);
  if (entries.length > 30 || !entries.length) throw Error("モーション数が不正");
  for (const [id, m] of entries) {
    if (
      !m ||
      typeof m !== "object" ||
      Array.isArray(m) ||
      ["constructor", "prototype", "__proto__"].includes(id) ||
      !/^[a-z]+$/.test(id) ||
      !Number.isFinite(m.duration) ||
      m.duration < MIN_DURATION ||
      m.duration > 30 ||
      !m.tracks ||
      typeof m.tracks !== "object" ||
      Array.isArray(m.tracks) ||
      !Array.isArray(m.events)
    )
      throw Error("モーション形式が不正");
    if (Object.keys(m.tracks).length > 100 || m.events.length > 100)
      throw Error("データが多すぎます");
    for (const [channel, keys] of Object.entries(m.tracks)) {
      if (!validChannel(channel) || !Array.isArray(keys) || keys.length > 500)
        throw Error("チャンネル形式が不正");
      let last = -1;
      for (const k of keys) {
        if (
          !Array.isArray(k) ||
          !Number.isFinite(k[0]) ||
          k[0] < 0 ||
          k[0] > m.duration ||
          k[0] <= last ||
          !Number.isFinite(k[1]) ||
          Math.abs(k[1]) > 10000 ||
          (k[2] !== undefined && !Object.hasOwn(ease, k[2]))
        )
          throw Error("キーフレームが不正");
        if (channel.endsWith(".scale") && (k[1] <= 0 || k[1] > 3))
          throw Error("スケールが範囲外");
        last = k[0];
      }
    }
    for (const e of m.events)
      if (
        !e ||
        typeof e !== "object" ||
        !["sound", "hit", "effect"].includes(e.type) ||
        !Number.isFinite(e.time) ||
        e.time < 0 ||
        e.time > m.duration ||
        (e.stop !== undefined &&
          (!Number.isFinite(e.stop) || e.stop < 0 || e.stop > 1))
      )
        throw Error("イベントが不正");
  }
  const bounded = (v, depth = 0) => {
    if (depth > 5) throw Error("設定の深さが不正");
    if (typeof v === "number" && (!Number.isFinite(v) || Math.abs(v) > 10000))
      throw Error("数値が不正");
    if (v && typeof v === "object") {
      if (Object.keys(v).length > 300) throw Error("設定が大きすぎます");
      for (const [k, x] of Object.entries(v)) {
        if (["__proto__", "constructor", "prototype"].includes(k))
          throw Error("設定キーが不正");
        bounded(x, depth + 1);
      }
    }
  };
  bounded(doc.overrides);
  bounded(doc.meshes || {});

  const bones = [
    "cape",
    "backThigh",
    "backShin",
    "frontThigh",
    "frontShin",
    "hip",
    "body",
    "head",
    "hair",
    "backArm",
    "backForearm",
    "shield",
    "frontArm",
    "frontForearm",
    "hand",
    "weapon",
    "glove",
  ];
  for (const [id, v] of Object.entries(doc.overrides)) {
    if (!bones.includes(id) || !v || Array.isArray(v) || typeof v !== "object")
      throw Error("骨格調整が不正");
    for (const [k, n] of Object.entries(v))
      if (
        !["x", "y", "rotation", "scale"].includes(k) ||
        typeof n !== "number" ||
        !Number.isFinite(n) ||
        (k === "scale" && (n <= 0 || n > 3))
      )
        throw Error("骨格の数値が不正");
  }
  if (
    doc.meshes &&
    (typeof doc.meshes !== "object" || Array.isArray(doc.meshes))
  )
    throw Error("メッシュ形式が不正");
  for (const [id, edits] of Object.entries(doc.meshes || {})) {
    if (
      !["cape", "hair", "hip", "body", "frontShin", "backShin"].includes(id) ||
      !edits ||
      typeof edits !== "object" ||
      Array.isArray(edits)
    )
      throw Error("メッシュ形式が不正");
    for (const [i, v] of Object.entries(edits))
      if (
        !/^\d+$/.test(i) ||
        +i > 62 ||
        !Array.isArray(v) ||
        v.length !== 2 ||
        !v.every((n) => typeof n === "number" && Number.isFinite(n))
      )
        throw Error("頂点編集が不正");
  }
  for (const [k, v] of Object.entries(doc.effectOptions || {})) {
    if (
      ![
        "size",
        "speed",
        "lifetime",
        "brightness",
        "color",
        "offsetX",
        "offsetY",
      ].includes(k) ||
      typeof v !== "number" ||
      !Number.isFinite(v)
    )
      throw Error("VFX値が不正");
    if (
      ["size", "speed", "lifetime", "brightness"].includes(k) &&
      (v < 0.05 || v > 4)
    )
      throw Error("VFX値が範囲外");
  }
  for (const id of ["offsetX", "offsetY"])
    if (
      doc.effectOptions?.[id] !== undefined &&
      Math.abs(doc.effectOptions[id]) > 300
    )
      throw Error("VFX位置が範囲外");
  if (
    doc.effectOptions?.color !== undefined &&
    (!Number.isInteger(doc.effectOptions.color) ||
      doc.effectOptions.color < 0 ||
      doc.effectOptions.color > 0xffffff)
  )
    throw Error("色が不正");
  if (
    doc.ikWeight !== undefined &&
    (!Number.isFinite(doc.ikWeight) || doc.ikWeight < 0 || doc.ikWeight > 1)
  )
    throw Error("IK値が不正");
  if (
    doc.ikTarget != null &&
    (!Number.isFinite(doc.ikTarget.x) ||
      !Number.isFinite(doc.ikTarget.y) ||
      Math.abs(doc.ikTarget.x) > 10000 ||
      Math.abs(doc.ikTarget.y) > 10000)
  )
    throw Error("IKターゲットが不正");
  return doc;
}
export function putKey(keys, t, value, easing = "smooth") {
  const kept = keys.filter((k) => Math.abs(k[0] - t) > 1 / 240);
  kept.push([t, value, easing]);
  return kept.sort((a, b) => a[0] - b[0]);
}
export class History {
  constructor() {
    this.past = [];
    this.future = [];
  }
  push(x) {
    this.past.push(structuredClone(x));
    if (this.past.length > 80) this.past.shift();
    this.future = [];
  }
  undo(current) {
    if (!this.past.length) return null;
    this.future.push(structuredClone(current));
    return this.past.pop();
  }
  redo(current) {
    if (!this.future.length) return null;
    this.past.push(structuredClone(current));
    return this.future.pop();
  }
}
export function installEditor(lab) {
  const host = document.createElement("section");
  host.className = "panel editor";
  host.innerHTML = `<h2>PRODUCTION EDITOR / 騎士</h2><p class="note">停止してから骨格を選択。関節はドラッグ、IKは手首ターゲットをドラッグ。編集内容は制作JSONに保存します。</p><div class="editor-grid"><div><label>骨格</label><select id="boneSelect"></select><label>ドラッグ操作</label><select id="dragMode"><option value="bone">関節位置</option><option value="ik">手首IK</option><option value="mesh">メッシュ頂点</option></select><label>IK / FK 補間 <span id="ikLabel">1.00</span></label><input id="ikBlend" type="range" min="0" max="1" step=".05" value="1"><div class="controls-row"><label>X<input id="boneX" type="number" step="1"></label><label>Y<input id="boneY" type="number" step="1"></label></div><div class="controls-row"><label>回転 rad<input id="boneR" type="number" step=".05"></label><label>等比スケール<input id="boneS" type="number" min=".1" max="3" step=".05" value="1"></label></div><button id="applyBone">姿勢へ適用</button><button id="keyBone">変形をキー化</button></div><div><label>チャンネル</label><select id="channel"></select><label>キーフレーム時刻（秒）<input id="keyTime" type="number" min="0" step=".016667" value="0"></label><label>値<input id="keyValue" type="number" step=".05" value="0"></label><label>次キーまでのイージング</label><select id="easing">${Object.keys(
    ease,
  )
    .map((n) => `<option>${n}</option>`)
    .join(
      "",
    )}</select><div class="controls-row"><button id="addKey">キー追加・更新</button><button id="deleteKey">キー削除</button></div><div id="keyList" class="key-list"></div></div><div><label><input id="meshDebug" type="checkbox"> メッシュ頂点を表示</label><label>メッシュ</label><select id="meshPart"><option>cape</option><option>hair</option><option>hip</option><option>body</option></select><label>頂点番号<input id="vertexIndex" type="number" min="0" max="62" value="56"></label><div class="controls-row"><label>ΔX<input id="vertexX" type="number" value="0"></label><label>ΔY<input id="vertexY" type="number" value="0"></label></div><button id="editVertex">頂点を編集</button><p class="note">各種類の先頭イベントを編集します。他のイベントは保持します。</p><label>命中時刻<input id="hitTime" type="number" min="0" step=".01"></label><label>VFX発生時刻<input id="effectTime" type="number" min="0" step=".01"></label><label>効果音発生時刻<input id="soundTime" type="number" min="0" step=".01"></label><button id="editEvents">イベント時刻を更新</button></div></div><h2>VFX PARAMETERS</h2><div class="vfx-grid">${[
    ["size", "大きさ", 1],
    ["speed", "速度", 1],
    ["lifetime", "寿命", 1],
    ["brightness", "輝度", 1],
    ["offsetX", "位置X", 0],
    ["offsetY", "位置Y", 0],
  ]
    .map(
      ([id, label, value]) =>
        `<label>${label}<input data-fx="${id}" type="number" step=".1" value="${value}"></label>`,
    )
    .join(
      "",
    )}<label>色<input id="effectColor" type="color" value="#ffffff"></label></div><div class="controls-row"><button id="undo">Undo</button><button id="redo">Redo</button><button id="exportDoc">制作JSON保存</button><button id="importDoc">制作JSON読込</button></div><input id="docFile" type="file" accept=".json" hidden><p id="editorStatus" class="status" role="status"></p>`;
  host.id = "editor";
  document.querySelector(".workspace").append(host);
  const number = (id) => {
    const value = document.getElementById(id).value;
    if (value.trim() === "" || !Number.isFinite(Number(value)))
      throw Error("数値を入力してください");
    return Number(value);
  };
  const $ = (id) => document.getElementById(id),
    history = new History();
  const snapshot = () => ({
    version: 2,
    motions: lab.motions,
    overrides: lab.overrides,
    ikWeight: lab.ikWeight,
    ikTarget: lab.ikTarget,
    effectOptions: lab.effectOptions || {},
    meshes: Object.fromEntries(
      Object.entries(lab.actor.meshes).map(([id, m]) => [id, m.edits]),
    ),
  });
  const restore = (doc) => {
    lab.motions = structuredClone(doc.motions);
    lab.overrides = structuredClone(doc.overrides);
    const legacy =
      Number.isFinite(doc.overrides.hand?.x) &&
      Number.isFinite(doc.overrides.hand?.y) &&
      doc.overrides.hand &&
      Object.keys(doc.overrides.hand).every((k) => ["x", "y"].includes(k));
    lab.ikTarget = structuredClone(
      doc.ikTarget ?? (legacy ? doc.overrides.hand : null),
    );
    if (legacy) delete lab.overrides.hand;
    lab.ikWeight = doc.ikWeight ?? 1;
    lab.effectOptions = structuredClone(doc.effectOptions || {});
    for (const [id, m] of Object.entries(lab.actor.meshes))
      m.edits = structuredClone(doc.meshes?.[id] || {});
    lab.demo = false;
    if (!lab.motions[lab.state.motion]) lab.state.motion = "idle";
    lab.seek(Math.min(lab.time, lab.duration));
    refresh();
  };
  const change = (fn) => {
    const before = structuredClone(snapshot());
    try {
      const nextTime = fn();
      validateDocument(snapshot());
      if (JSON.stringify(before) !== JSON.stringify(snapshot()))
        history.push(before);
      lab.seek(typeof nextTime === "number" ? nextTime : lab.time);
      refresh();
      $("editorStatus").textContent = "変更しました";
    } catch (e) {
      restore(before);
      $("editorStatus").textContent = e.message;
    }
  };
  const active = () =>
    segment(lab.motions, lab.state.motion, lab.time, lab.demo);
  const motion = () => active().motion;
  const seekLocal = (t) => lab.seek(active().start + t);
  function refresh() {
    $("ikBlend").value = lab.ikWeight;
    $("ikLabel").textContent = lab.ikWeight.toFixed(2);
    document
      .querySelectorAll("[data-fx]")
      .forEach(
        (el) =>
          (el.value =
            lab.effectOptions?.[el.dataset.fx] ??
            (el.dataset.fx.startsWith("offset") ? 0 : 1)),
      );
    $("effectColor").value =
      "#" +
      (lab.effectOptions?.color ?? 0xffffff).toString(16).padStart(6, "0");
    const m = motion(),
      old = $("channel").value;
    $("channel").innerHTML = Object.keys(m.tracks)
      .map((k) => `<option>${k}</option>`)
      .join("");
    if (m.tracks[old]) $("channel").value = old;
    const keys = m.tracks[$("channel").value] || [];
    $("keyList").innerHTML = keys
      .map(
        ([t, v, e]) =>
          `<button class="chip" data-key="${t}">${t.toFixed(3)}s · ${v.toFixed(2)} · ${e || "smooth"}</button>`,
      )
      .join("");
    document.querySelectorAll("[data-key]").forEach(
      (b) =>
        (b.onclick = () => {
          seekLocal(+b.dataset.key);
          $("keyTime").value = b.dataset.key;
          $("keyValue").value = track(keys, +b.dataset.key);
        }),
    );
    for (const [id, type] of [
      ["hitTime", "hit"],
      ["effectTime", "effect"],
      ["soundTime", "sound"],
    ])
      $(id).value = m.events.find((e) => e.type === type)?.time ?? "";
    const n = lab.actor.nodes[lab.selected];
    if (n) {
      $("boneX").value = n.x.toFixed(2);
      $("boneY").value = n.y.toFixed(2);
      $("boneR").value = n.rotation.toFixed(3);
      $("boneS").value = n.scale.x.toFixed(2);
    }
  }
  $("boneSelect").innerHTML = Object.keys(lab.actor.nodes)
    .filter((n) => n !== "root")
    .map((n) => `<option ${n === lab.selected ? "selected" : ""}>${n}</option>`)
    .join("");
  $("boneSelect").onchange = (e) => {
    lab.selected = e.target.value;
    lab.bones = true;
    lab.seek(lab.time);
    refresh();
  };
  $("ikBlend").onchange = (e) =>
    change(() => {
      lab.ikWeight = +e.target.value;
      $("ikLabel").textContent = lab.ikWeight.toFixed(2);
    });
  $("applyBone").onclick = () =>
    change(() => {
      lab.playing = false;
      lab.overrides[lab.selected] = {
        x: number("boneX"),
        y: number("boneY"),
        rotation:
          number("boneR") -
          lab.actor.nodes[lab.selected].rotation +
          (lab.overrides[lab.selected]?.rotation || 0),
        scale: Math.max(0.1, Math.min(3, number("boneS"))),
      };
    });
  $("keyBone").onclick = () =>
    change(() => {
      const m = motion(),
        n = lab.actor.nodes[lab.selected],
        t = active().t;
      for (const [prop, value] of Object.entries({
        x: n.x,
        y: n.y,
        rotation: n.rotation,
        scale: n.scale.x,
      })) {
        const channel = `bone:${lab.selected}.${prop}`;
        m.tracks[channel] = putKey(
          m.tracks[channel] || [],
          t,
          value,
          $("easing").value,
        );
      }
      delete lab.overrides[lab.selected];
    });
  $("channel").onchange = refresh;
  $("addKey").onclick = () =>
    change(() => {
      const m = motion(),
        t = number("keyTime"),
        v = number("keyValue");
      if (!Number.isFinite(t) || t < 0 || t > m.duration || !Number.isFinite(v))
        throw Error("時刻または値が不正");
      const id = $("channel").value;
      m.tracks[id] = putKey(m.tracks[id] || [], t, v, $("easing").value);
      return active().start + t;
    });
  $("deleteKey").onclick = () =>
    change(() => {
      const m = motion(),
        id = $("channel").value,
        t = number("keyTime");
      m.tracks[id] = m.tracks[id].filter((k) => Math.abs(k[0] - t) > 1 / 240);
    });
  $("meshDebug").onchange = (e) => {
    lab.meshDebug = e.target.checked;
    lab.invalidate();
  };
  $("editVertex").onclick = () =>
    change(() => {
      const mesh = lab.actor.meshes[$("meshPart").value],
        i = Math.round(number("vertexIndex"));
      if (i < 0 || i >= mesh.weights.length) throw Error("頂点番号が不正");
      mesh.edits[i] = [number("vertexX"), number("vertexY")];
    });
  $("editEvents").onclick = () =>
    change(() => {
      const m = motion(),
        events = structuredClone(motion().events);
      for (const [id, type] of [
        ["hitTime", "hit"],
        ["effectTime", "effect"],
        ["soundTime", "sound"],
      ]) {
        const index = events.findIndex((e) => e.type === type);
        if ($(id).value === "") {
          if (index >= 0) events.splice(index, 1);
          continue;
        }
        const t = number(id);
        if (t < 0 || t > m.duration) throw Error("イベント時刻が範囲外");
        const event = {
          ...(index >= 0
            ? events[index]
            : type === "hit"
              ? { stop: 0.08 }
              : {}),
          type,
          time: t,
        };
        if (index >= 0) events[index] = event;
        else events.push(event);
      }
      m.events = events.sort((a, b) => a.time - b.time);
    });
  document.querySelectorAll("[data-fx]").forEach(
    (el) =>
      (el.onchange = () =>
        change(() => {
          lab.effectOptions ??= {
            size: 1,
            speed: 1,
            lifetime: 1,
            brightness: 1,
            color: 0xffffff,
            offsetX: 0,
            offsetY: 0,
          };
          const k = el.dataset.fx,
            v = +el.value;
          lab.effectOptions[k] = k.startsWith("offset")
            ? Math.max(-300, Math.min(300, v))
            : Math.max(0.05, Math.min(4, v));
        })),
  );
  $("effectColor").onchange = (e) =>
    change(() => {
      lab.effectOptions ??= {
        size: 1,
        speed: 1,
        lifetime: 1,
        brightness: 1,
        color: 0xffffff,
        offsetX: 0,
        offsetY: 0,
      };
      lab.effectOptions.color = parseInt(e.target.value.slice(1), 16);
    });
  $("undo").onclick = () => {
    const d = history.undo(snapshot());
    if (d) restore(d);
  };
  $("redo").onclick = () => {
    const d = history.redo(snapshot());
    if (d) restore(d);
  };
  $("exportDoc").onclick = () => {
    const url = URL.createObjectURL(
        new Blob([JSON.stringify(snapshot(), null, 2)], {
          type: "application/json",
        }),
      ),
      a = document.createElement("a");
    a.href = url;
    a.download = "castlefield-production-v2.json";
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  $("importDoc").onclick = () => $("docFile").click();
  $("docFile").onchange = async (e) => {
    try {
      const f = e.target.files[0];
      if (!f) return;
      if (f.size > 1048576) throw Error("制作JSONは1MB以下");
      const doc = validateDocument(JSON.parse(await f.text()));
      history.push(snapshot());
      restore(doc);
      $("editorStatus").textContent = "制作データを復元しました";
    } catch (e) {
      $("editorStatus").textContent = e.message;
    } finally {
      e.target.value = "";
    }
  };
  const canvas = lab.app.canvas;
  canvas.style.touchAction = "none";
  let drag = null;
  const local = (e) => {
    const r = canvas.getBoundingClientRect();
    return lab.actor.root.toLocal(
      new Point(
        ((e.clientX - r.left) * lab.app.screen.width) / r.width,
        ((e.clientY - r.top) * lab.app.screen.height) / r.height,
      ),
    );
  };
  canvas.addEventListener("pointerdown", (e) => {
    if (lab.playing || drag || !e.isPrimary) return;
    const before = structuredClone(snapshot());
    canvas.setPointerCapture(e.pointerId);
    const pos = local(e);
    if ($("dragMode").value === "ik") {
      drag = { mode: "ik" };
      lab.ikTarget = { x: pos.x, y: pos.y };
    } else if ($("dragMode").value === "mesh") {
      const mesh = lab.actor.meshes[$("meshPart").value],
        mp = mesh.toLocal(lab.actor.root.toGlobal(pos));
      let best = 0,
        dist = Infinity;
      for (let i = 0; i < mesh.vertices.length; i += 2) {
        const d = Math.hypot(
          mp.x - mesh.vertices[i],
          mp.y - mesh.vertices[i + 1],
        );
        if (d < dist) {
          best = i / 2;
          dist = d;
        }
      }
      drag = { mode: "mesh", mesh, index: best };
      $("vertexIndex").value = best;
    } else {
      let selected = lab.selected,
        min = 22;
      for (const [id, n] of Object.entries(lab.actor.nodes)) {
        const p = lab.actor.root.toLocal(n.getGlobalPosition()),
          d = Math.hypot(pos.x - p.x, pos.y - p.y);
        if (id !== "root" && d < min) {
          selected = id;
          min = d;
        }
      }
      lab.selected = selected;
      $("boneSelect").value = selected;
      drag = { mode: "bone", id: selected };
    }
    drag.before = before;
    lab.bones = true;
    lab.invalidate();
  });
  canvas.addEventListener("pointermove", (e) => {
    if (!drag) return;
    const pos = local(e);
    if (drag.mode === "ik") {
      lab.ikTarget = { x: pos.x, y: pos.y };
    } else if (drag.mode === "mesh") {
      const p = drag.mesh.toLocal(lab.actor.root.toGlobal(pos)),
        i = drag.index;
      drag.mesh.edits[i] = [
        p.x - drag.mesh.base[i * 2],
        p.y - drag.mesh.base[i * 2 + 1],
      ];
    } else {
      const n = lab.actor.nodes[drag.id],
        p = n.parent.toLocal(lab.actor.root.toGlobal(pos));
      lab.overrides[drag.id] = {
        ...(lab.overrides[drag.id] || {}),
        x: p.x,
        y: p.y,
      };
    }
    lab.seek(lab.time);
    refresh();
  });
  canvas.addEventListener("pointerup", () => {
    if (drag && JSON.stringify(drag.before) !== JSON.stringify(snapshot()))
      history.push(drag.before);
    drag = null;
  });
  canvas.addEventListener("pointercancel", () => {
    if (drag) restore(drag.before);
    drag = null;
  });
  lab.editor = {
    snapshot: () => structuredClone(snapshot()),
    restore: (doc) => restore(validateDocument(doc)),
    history,
    refresh,
  };
  refresh();
}

const BONE_IDS = new Set([
  "cape",
  "backThigh",
  "backShin",
  "frontThigh",
  "frontShin",
  "hip",
  "body",
  "head",
  "hair",
  "backArm",
  "backForearm",
  "shield",
  "frontArm",
  "frontForearm",
  "hand",
  "weapon",
  "glove",
]);
function validChannel(id) {
  if (id.startsWith("bone:")) {
    const [bone, prop, ...rest] = id.slice(5).split(".");
    return (
      rest.length === 0 &&
      BONE_IDS.has(bone) &&
      ["x", "y", "rotation", "scale"].includes(prop)
    );
  }
  return (
    BONE_IDS.has(id) ||
    [
      "blade",
      "root.x",
      "root.y",
      "hand.x",
      "hand.y",
      "foot.front.x",
      "foot.front.y",
      "foot.back.x",
      "foot.back.y",
    ].includes(id)
  );
}
