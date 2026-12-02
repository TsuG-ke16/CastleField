import "./style.css";
import { installEditor } from "./editor.js";
import { Lab } from "./engine.js";
import { validateConfig } from "./timeline.js";
const fxNames = [
  "斬撃",
  "刺突",
  "矢の飛翔",
  "火花・衝撃波",
  "爆発",
  "煙",
  "召喚魔法陣",
  "シールド",
  "炎",
  "氷",
  "雷",
  "水",
  "光",
  "闇",
  "回復・バフ",
  "無属性",
];
const motions = {
  idle: "待機",
  walk: "歩行",
  run: "走行",
  summon: "召喚",
  attack: "通常斬撃",
  thrust: "刺突",
  heavy: "強攻撃",
  cast: "魔法詠唱",
  defend: "防御",
  hit: "被弾",
  death: "死亡・消滅",
  victory: "勝利",
};
document.querySelector("#app").innerHTML =
  `<header><div><small>CASTLEFIELD · VISUAL DEVELOPMENT</small><h1>Atelier / アニメーション実験場</h1></div><span class="badge">● &nbsp; 独立プレビュー · PHASE 2 / KNIGHT STUDY</span></header><div class="layout"><aside class="left"><section class="characters">${[
    ["knight", "騎士", "DAWN ORDER · 01"],
    ["archer", "弓兵", "DAWN ORDER · 02"],
    ["mage", "魔法使い", "DAWN ORDER · 03"],
  ]
    .map(
      ([id, name, sub], i) =>
        `<button class="character ${i === 0 ? "active" : ""}" data-character="${id}"><span class="portrait" style="background-position:-${30 + i * 3}px -${i * 79}px"></span><span>${name}<small>${sub}</small></span></button>`,
    )
    .join(
      "",
    )}</section><section><h2>01 / MOTION</h2><label for="motion">アニメーション</label><select id="motion">${Object.entries(
    motions,
  )
    .map(([id, name]) => `<option value="${id}">${name}</option>`)
    .join(
      "",
    )}</select><label for="speed">再生速度 <span id="speedValue" class="slider-value">1.00×</span></label><input id="speed" type="range" min="0.1" max="2" step="0.05" value="1"><label><input id="loop" type="checkbox" checked> ループ再生</label><label><input id="bones" type="checkbox"> 骨格・関節・回転中心</label><label><input id="sound" type="checkbox"> 試作効果音（合成音）</label></section><section><h2>02 / SCENE</h2><label for="background">背景</label><select id="background"><option value="ruins">青灰の訓練場</option><option value="night">深夜</option><option value="paper">明色・透過確認</option></select><label for="target">攻撃対象の位置</label><input id="target" type="range" min="0.5" max="0.9" step="0.01" value="0.75"><p class="note">剣・弓・杖を共通骨格に装着。<br>本番ゲームへの接続はありません。</p></section><footer>ART DIRECTION PENDING<br>新画風の承認前・試作素材<br>PixiJS 8 / WebGL / JSON timeline</footer></aside><main class="workspace"><div class="stage-head"><div><span class="eyebrow">LIVE ANIMATION STAGE</span><h2 id="sceneTitle">暁光の騎士団</h2><p>関節の動き、重心移動、攻撃の余韻を検証</p></div><span class="badge" id="renderer">読み込み中</span></div><div id="stage"><span class="stage-label">DAWN ORDER / MOTION STUDY</span><div class="stage-bottom"><span>CHARACTER 01 &nbsp; / &nbsp; TRAINING TARGET</span><span>GENERATED ART · IK / MESH v2</span></div></div><div class="transport"><button id="play" class="primary">一時停止</button><button id="reset">先頭へ</button><button id="prev" aria-label="前のフレーム">−1f</button><button id="next" aria-label="次のフレーム">+1f</button><span id="frame" class="time">000 / 180 f</span></div><input id="scrub" aria-label="タイムライン" type="range" min="0" max="3" step="0.0166667" value="0"><div class="panel"><h2>COMPOSITE / 重ねるエフェクト <small class="note">最大8レイヤー</small></h2><div class="strip" id="selectedFx"></div></div><details class="compare"><summary><span>ART DIRECTIONS / 3方向を比較</span><span class="warning">承認待ち ▾</span></summary><p class="note">A 暁光の騎士団　/　B 鉱石と星図　/　C 森の誓約<br>候補比較用の9体です。現在の可動試作はA方向です。</p><img src="/art/directions.webp" alt="3方向それぞれの騎士・弓兵・魔法使い比較" loading="lazy"></details></main><aside class="right"><section><h2>03 / EFFECT LIBRARY</h2><label for="fx">生成エフェクト素材</label><select id="fx">${fxNames.map((n, i) => `<option value="${i}">${n}</option>`).join("")}</select><button id="addFx" style="margin-top:8px;width:100%">＋ レイヤーを追加</button><button id="trigger" class="primary">攻撃を再生</button><p class="note">生成テクスチャ × 加算合成<br>GPUパーティクル × 熱歪み<br>ヒットストップ・シェイク・数字</p><h2>BATTLE SEQUENCE</h2><button id="demo" class="primary">▶ 召喚 → 強攻撃 → 撃破</button><p class="note">6.75秒のデモ。被弾後に敵が消滅し、騎士が勝利モーションへ。</p></section><section><h2>04 / PERFORMANCE</h2><div class="stats"><div><b id="fps">—</b><small>FPS（この環境の計測）</small></div><div><b id="particles">—</b><small>粒子プール上限</small></div></div><label>画質・省電力</label><div class="quality"><button id="high">高品質</button><button id="low">省電力</button></div><p class="note">省電力: 40粒子・30fps・歪みなし<br>高品質: 160粒子・60fps<br>非表示タブでは再生を停止</p></section><section><h2>05 / PRESET</h2><div class="controls-row"><button id="save">JSON保存</button><button id="load">読み込み</button></div><input id="file" type="file" accept="application/json,.json" class="file" hidden><p id="status" class="status" role="status"></p><p class="note">設定はJSONとして持ち出せます。<br>画風の採用・量産は人間の確認後。</p></section></aside></div>`;
const $ = (id) => document.getElementById(id),
  lab = new Lab();
window.lab = lab;

function chips() {
  $("selectedFx").innerHTML =
    lab.state.effects
      .map(
        (i) =>
          `<button class="chip active" data-remove="${i}">${fxNames[i]} ×</button>`,
      )
      .join("") || '<span class="note">エフェクトなし</span>';
  document.querySelectorAll("[data-remove]").forEach(
    (b) =>
      (b.onclick = () => {
        lab.state.effects = lab.state.effects.filter(
          (i) => i !== +b.dataset.remove,
        );
        chips();
        lab.invalidate();
      }),
  );
}
function sync() {
  const s = lab.state;
  $("motion").value = s.motion;
  $("speed").value = s.speed;
  $("speedValue").textContent = s.speed.toFixed(2) + "×";
  $("loop").checked = s.loop;
  $("background").value = s.background;
  $("target").value = s.target;
  document
    .querySelectorAll("[data-character]")
    .forEach((b) =>
      b.classList.toggle("active", b.dataset.character === s.character),
    );
  $("stage").style.background =
    s.background === "night"
      ? "radial-gradient(ellipse at 50% 40%,#1b213b,#050b16)"
      : s.background === "paper"
        ? "#adb6b6"
        : "";
  chips();
  lab.invalidate();
}
try {
  await lab.init(
    $("stage"),
    ({
      time,
      duration,
      fps,
      particles,
      renderer,
      cpuMs,
      frameMs,
      gpuMs,
      gpuStatus,
      textureMiB,
    }) => {
      {
        $("scrub").max = duration;
        $("scrub").value = time;
      }
      $("frame").textContent =
        `${String(Math.round(time * 60)).padStart(3, "0")} / ${Math.round(duration * 60)} f`;
      $("fps").textContent = Math.round(fps);
      $("particles").textContent = particles;
      $("renderer").textContent =
        (renderer || "WebGL") + " · CPU " + cpuMs.toFixed(1) + " ms";
      $("play").textContent = lab.playing ? "一時停止" : "再生";
      if ($("perfDetail"))
        $("perfDetail").textContent =
          `フレーム ${frameMs.toFixed(1)}ms（実測） / CPU ${cpuMs.toFixed(2)}ms（実測） / GPU ${gpuMs == null ? gpuStatus : gpuMs.toFixed(2) + "ms 実測"} / テクスチャ ${textureMiB.toFixed(1)}MiB（RGBA推定・mipmap除外）`;
    },
  );
  sync();
  installEditor(lab);
  const nav = document.createElement("nav");
  nav.className = "strip";
  nav.setAttribute("aria-label", "実験場内の移動");
  nav.innerHTML =
    '<a href="#stage">プレビュー</a> · <a href="#motion">再生設定</a> · <a href="#editor">編集</a>';
  document.querySelector(".workspace").prepend(nav);
  document.querySelectorAll("label").forEach((label) => {
    const control = label.nextElementSibling;
    if (
      !label.htmlFor &&
      control?.id &&
      ["INPUT", "SELECT"].includes(control.tagName)
    )
      label.htmlFor = control.id;
  });
  lab.onStatus = (msg) => ($("status").textContent = msg);
  const performancePanel = document.createElement("div");
  performancePanel.className = "panel";
  performancePanel.innerHTML =
    '<label>負荷試験・同時表示数</label><select id="unitCount"><option>1</option><option selected>2</option><option>6</option><option>12</option></select><p id="perfDetail" class="note"></p><button id="releaseTextures">追加テクスチャ解放</button><button id="faceLoad">目・口の試作パッチ読込</button>';
  document.querySelector(".right").append(performancePanel);
  $("unitCount").onchange = (e) => lab.ensureActors(+e.target.value);
  $("releaseTextures").onclick = () => lab.releaseOptional();
  $("faceLoad").onclick = () =>
    lab.loadFace().catch((e) => ($("status").textContent = e.message));
  const compare = document.createElement("details");
  compare.className = "panel reference";
  compare.open = true;
  compare.innerHTML =
    '<summary>完成絵と組み立ての比較</summary><p class="note">左：新規生成の完成絵参照。右：現在時刻の組み立て。シルエット・比率・継ぎ目を比較します。完成絵と同等品質の承認を意味しません。</p><div class="reference-pair"><img src="/art/phase2/reference.webp" alt="新規生成した騎士の完成絵参照"><img id="rigCapture" hidden alt="組み立てた騎士の比較キャプチャ"></div><button id="captureRig">現在の騎士を比較画像に更新</button>';
  document.querySelector(".workspace").append(compare);
  $("captureRig").onclick = async () => {
    lab.seek(lab.time);
    $("rigCapture").src = await lab.app.renderer.extract.base64({
      target: lab.actor.root,
      resolution: 2,
    });
    $("rigCapture").hidden = false;
  };
  // Capture is explicit: startup must neither pause playback nor extract a texture.

  $("motion").onchange = (e) => {
    lab.setMotion(e.target.value);
    lab.editor?.refresh();
  };
  $("play").onclick = () => (lab.playing = !lab.playing);
  $("reset").onclick = () => {
    lab.reset();
    lab.editor.refresh();
  };
  for (const [id, delta] of [
    ["prev", -1],
    ["next", 1],
  ])
    $(id).onclick = () => {
      lab.playing = false;
      lab.seek(Math.min(lab.duration, Math.max(0, lab.time + delta / 60)));
    };
  $("scrub").oninput = (e) => {
    lab.playing = false;
    lab.seek(+e.target.value);
  };
  $("speed").oninput = (e) => {
    lab.state.speed = +e.target.value;
    $("speedValue").textContent = lab.state.speed.toFixed(2) + "×";
  };
  $("loop").onchange = (e) => (lab.state.loop = e.target.checked);
  $("bones").onchange = (e) => {
    lab.bones = e.target.checked;
    lab.invalidate();
  };
  $("sound").onchange = (e) => (lab.sound = e.target.checked);
  $("target").oninput = (e) => {
    lab.state.target = +e.target.value;
    lab.invalidate();
  };
  $("background").onchange = (e) => {
    lab.state.background = e.target.value;
    sync();
  };
  for (const q of ["low", "high"])
    $(q).onclick = () => {
      lab.state.quality = q;
      sync();
    };
  document.querySelectorAll("[data-character]").forEach(
    (b) =>
      (b.onclick = async () => {
        try {
          await lab.character(b.dataset.character);
          sync();
        } catch (e) {
          $("status").textContent = "衣装の読み込み失敗: " + e.message;
        }
      }),
  );
  $("addFx").onclick = () => {
    const i = +$("fx").value;
    if (lab.state.effects.length < 8 && !lab.state.effects.includes(i))
      lab.state.effects.push(i);
    if (i >= 8 && i <= 13)
      lab.loadElements().catch((e) => ($("status").textContent = e.message));
    chips();
    lab.invalidate();
  };
  $("trigger").onclick = () => {
    lab.setMotion(lab.state.character === "mage" ? "cast" : "attack");
    $("motion").value = lab.state.motion;
    lab.editor.refresh();
  };
  $("demo").onclick = () => {
    lab.state.character = "knight";
    lab.applyCostume();
    lab.demo = true;
    lab.reset();
    sync();
  };
  $("save").onclick = () => {
    const blob = new Blob([JSON.stringify(lab.state, null, 2)], {
        type: "application/json",
      }),
      url = URL.createObjectURL(blob),
      a = document.createElement("a");
    a.href = url;
    a.download = "castlefield-preset.json";
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    $("status").textContent = "設定を保存しました";
  };
  $("load").onclick = () => $("file").click();
  $("file").onchange = async (e) => {
    try {
      const f = e.target.files[0];
      if (!f) return;
      if (f.size > 65536) throw Error("ファイルは64KB以下にしてください");
      const s = validateConfig(JSON.parse(await f.text()));
      if (!lab.motions[s.motion]) throw Error("不明なモーション");
      if (s.effects.some((i) => i >= 8 && i <= 13)) await lab.loadElements();
      lab.state = { ...s, character: "knight" };
      lab.demo = false;
      lab.reset();
      sync();
      $("status").textContent = "設定を読み込みました";
    } catch (e) {
      $("status").textContent = e.message;
    } finally {
      e.target.value = "";
    }
  };
  window.addEventListener("pagehide", () => lab.audio?.suspend());
  document.querySelectorAll("[data-character]").forEach((b) => {
    if (b.dataset.character !== "knight") {
      b.disabled = true;
      b.title =
        "Phase 2の可動対象は騎士です。画風比較でイラストを確認できます。";
    }
  });
} catch (e) {
  lab.destroy();
  document
    .querySelectorAll("button,input,select")
    .forEach((el) => (el.disabled = true));
  $("stage").innerHTML =
    `<p class="error">初期化に失敗しました。WebGL対応ブラウザでお試しください。</p>`;
  const retry = document.createElement("button");
  retry.textContent = "再読み込み";
  retry.onclick = () => location.reload();
  $("stage").append(retry);
  console.error(e);
}
