import { useEffect, useRef } from 'react';
import * as THREE from 'three';
import { cardTypeToImagePath } from '../engine/dataLoader';
import type { CardDef } from '../engine/types';

export interface Card3DSceneProps {
  typeKey: string;
  card: CardDef;
  backSkinFilter?: string;
  flipped: boolean;
  autoRotate: boolean;
  resetSignal?: number;
}

const RARITY_PALETTE: Record<
  string,
  { border: string; edge: number; metalness: number; roughness: number; label: string; foil: number; sheenHex: number }
> = {
  common: { border: '#bfa06a', edge: 0xb89c6a, metalness: 0.35, roughness: 0.46, label: 'コモン', foil: 0, sheenHex: 0xffe8b5 },
  uncommon: { border: '#48b068', edge: 0x58c47a, metalness: 0.48, roughness: 0.38, label: 'アンコモン', foil: 0.2, sheenHex: 0xb8ffd0 },
  rare: { border: '#4e8cf5', edge: 0x5c9bff, metalness: 0.62, roughness: 0.32, label: 'レア', foil: 0.45, sheenHex: 0xaad4ff },
  epic: { border: '#a855f7', edge: 0xc084fc, metalness: 0.78, roughness: 0.24, label: 'エピック', foil: 0.75, sheenHex: 0xe2b8ff },
  legend: { border: '#f5b82e', edge: 0xffd564, metalness: 0.88, roughness: 0.18, label: 'レジェンド', foil: 1.0, sheenHex: 0xffe680 },
  legendary: { border: '#f5b82e', edge: 0xffd564, metalness: 0.88, roughness: 0.18, label: 'レジェンド', foil: 1.0, sheenHex: 0xffe680 },
  special: { border: '#f5b82e', edge: 0xffe074, metalness: 0.92, roughness: 0.16, label: 'スペシャル', foil: 1.0, sheenHex: 0xffd86b },
  mythic: { border: '#f43f8e', edge: 0xff6eb4, metalness: 0.92, roughness: 0.16, label: 'ミシック', foil: 1.0, sheenHex: 0xffa6d8 },
};

function buildStudioEnvTexture(renderer: THREE.WebGLRenderer): THREE.Texture {
  // 軽量なスタジオ環境マップを生成し、金属エッジやホログラム光沢に自然な反射を与える
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 128;
  const ctx = c.getContext('2d');
  if (ctx) {
    const grad = ctx.createLinearGradient(0, 0, 0, 128);
    grad.addColorStop(0, '#fff7e6');
    grad.addColorStop(0.32, '#8fa8d8');
    grad.addColorStop(0.6, '#2a3352');
    grad.addColorStop(1, '#1a1410');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 256, 128);

    // スタジオソフトボックスのハイライト帯
    ctx.fillStyle = 'rgba(255, 248, 224, 0.92)';
    ctx.fillRect(26, 14, 58, 26);
    ctx.fillStyle = 'rgba(180, 218, 255, 0.82)';
    ctx.fillRect(154, 22, 66, 22);
    ctx.fillStyle = 'rgba(255, 216, 130, 0.7)';
    ctx.fillRect(90, 74, 72, 16);
  }
  const srcTex = new THREE.CanvasTexture(c);
  srcTex.mapping = THREE.EquirectangularReflectionMapping;
  srcTex.colorSpace = THREE.SRGBColorSpace;
  const pmrem = new THREE.PMREMGenerator(renderer);
  pmrem.compileEquirectangularShader();
  const envRT = pmrem.fromEquirectangular(srcTex);
  srcTex.dispose();
  pmrem.dispose();
  return envRT.texture;
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function buildFrontCanvas(
  card: CardDef,
  artImg: HTMLImageElement | null,
  palette: { border: string; label: string }
): HTMLCanvasElement {
  const W = 512;
  const H = 732;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');
  if (!ctx) return canvas;

  // 羊皮紙ベース
  const bg = ctx.createLinearGradient(0, 0, 0, H);
  bg.addColorStop(0, '#fffaf0');
  bg.addColorStop(0.55, '#f8e9c6');
  bg.addColorStop(1, '#ecd29b');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);

  // 外枠（こげ茶輪郭＋レア度カラー枠）
  drawRoundedRect(ctx, 14, 14, W - 28, H - 28, 28);
  ctx.lineWidth = 14;
  ctx.strokeStyle = palette.border;
  ctx.stroke();

  drawRoundedRect(ctx, 8, 8, W - 16, H - 16, 32);
  ctx.lineWidth = 8;
  ctx.strokeStyle = '#4A2E1A';
  ctx.stroke();

  // アート枠
  const artX = 36;
  const artY = 92;
  const artW = W - 72;
  const artH = 420;
  ctx.save();
  drawRoundedRect(ctx, artX, artY, artW, artH, 18);
  ctx.clip();
  const artBg = ctx.createRadialGradient(W / 2, artY + artH * 0.45, 30, W / 2, artY + artH * 0.5, artW * 0.72);
  artBg.addColorStop(0, '#fff7df');
  artBg.addColorStop(1, '#d8be89');
  ctx.fillStyle = artBg;
  ctx.fillRect(artX, artY, artW, artH);
  if (artImg && artImg.naturalWidth > 0) {
    const scale = Math.min((artW - 12) / artImg.naturalWidth, (artH - 12) / artImg.naturalHeight);
    const dw = artImg.naturalWidth * scale;
    const dh = artImg.naturalHeight * scale;
    ctx.drawImage(artImg, artX + (artW - dw) / 2, artY + (artH - dh) / 2, dw, dh);
  }
  ctx.restore();

  drawRoundedRect(ctx, artX, artY, artW, artH, 18);
  ctx.lineWidth = 6;
  ctx.strokeStyle = '#4A2E1A';
  ctx.stroke();

  // タイトル帯
  drawRoundedRect(ctx, 34, 28, W - 68, 52, 16);
  ctx.fillStyle = '#4A2E1A';
  ctx.fill();
  ctx.fillStyle = '#fff8e7';
  ctx.font = '900 28px "Hiragino Sans", "Yu Gothic", sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(card.name, W / 2, 55, W - 110);

  // MP コストバッジ（左上）
  if (typeof card.mpCost === 'number') {
    ctx.beginPath();
    ctx.arc(54, 54, 28, 0, Math.PI * 2);
    ctx.fillStyle = '#2f65d8';
    ctx.fill();
    ctx.lineWidth = 5;
    ctx.strokeStyle = '#ffd98a';
    ctx.stroke();
    ctx.fillStyle = '#ffffff';
    ctx.font = '900 26px sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(String(card.mpCost), 54, 55);
  }

  // 説明・ステータス枠
  drawRoundedRect(ctx, 36, 526, W - 72, 168, 16);
  ctx.fillStyle = 'rgba(255, 252, 244, 0.92)';
  ctx.fill();
  ctx.lineWidth = 4;
  ctx.strokeStyle = '#b99352';
  ctx.stroke();

  // レア度＆種類ラベル
  ctx.fillStyle = '#6f4c24';
  ctx.font = '800 20px "Hiragino Sans", "Yu Gothic", sans-serif';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.fillText(`${palette.label}`, 54, 540);

  if (card.kind === 'soldier') {
    ctx.textAlign = 'right';
    ctx.fillStyle = '#a63322';
    ctx.font = '900 22px sans-serif';
    ctx.fillText(`ATK ${card.attack ?? 0}   HP ${card.hp ?? 0}`, W - 54, 538);
  }

  // 説明文（簡易折り返し）
  const desc = (card.description || '').trim();
  if (desc) {
    ctx.textAlign = 'left';
    ctx.fillStyle = '#3b2412';
    ctx.font = '700 21px "Hiragino Sans", "Yu Gothic", sans-serif';
    const maxW = W - 108;
    let line = '';
    let y = 578;
    for (const ch of desc) {
      const test = line + ch;
      if (ctx.measureText(test).width > maxW && line.length > 0) {
        ctx.fillText(line, 54, y);
        line = ch;
        y += 28;
        if (y > 664) break;
      } else {
        line = test;
      }
    }
    if (line && y <= 664) ctx.fillText(line, 54, y);
  }

  return canvas;
}

function buildBackCanvas(backImg: HTMLImageElement | null, filter?: string): HTMLCanvasElement {
  const W = 512;
  const H = 732;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');
  if (!ctx) return canvas;

  const bg = ctx.createLinearGradient(0, 0, W, H);
  bg.addColorStop(0, '#2a4a8f');
  bg.addColorStop(1, '#192b56');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);

  if (backImg && backImg.naturalWidth > 0) {
    ctx.save();
    if (filter && filter.trim()) {
      ctx.filter = filter;
    }
    ctx.drawImage(backImg, 0, 0, W, H);
    ctx.restore();
  }

  drawRoundedRect(ctx, 10, 10, W - 20, H - 20, 28);
  ctx.lineWidth = 10;
  ctx.strokeStyle = '#ffd98a';
  ctx.stroke();

  return canvas;
}

function loadImage(src: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

export function Card3DScene({ typeKey, card, backSkinFilter, flipped, autoRotate, resetSignal = 0 }: Card3DSceneProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const stateRef = useRef({
    targetY: flipped ? Math.PI : 0,
    targetX: 0.08,
    currentY: flipped ? Math.PI : 0,
    currentX: 0.08,
    targetZ: 6.2,
    currentZ: 6.2,
    dragging: false,
    lastX: 0,
    lastY: 0,
    autoRotate,
    flipped,
  });

  useEffect(() => {
    stateRef.current.autoRotate = autoRotate;
  }, [autoRotate]);

  useEffect(() => {
    const s = stateRef.current;
    s.flipped = flipped;
    const baseTurns = Math.round(s.targetY / (Math.PI * 2)) * Math.PI * 2;
    s.targetY = flipped ? baseTurns + Math.PI : baseTurns;
  }, [flipped]);

  useEffect(() => {
    if (resetSignal <= 0) return;
    const s = stateRef.current;
    s.targetX = 0.08;
    s.targetY = s.flipped ? Math.PI : 0;
    s.targetZ = 6.2;
  }, [resetSignal]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    let disposed = false;
    let rafId = 0;

    const width = Math.max(240, host.clientWidth || 320);
    const height = Math.max(280, host.clientHeight || 380);

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(34, width / height, 0.1, 50);
    camera.position.set(0, 0, 6.2);

    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'high-performance' });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(width, height);
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.12;
    host.innerHTML = '';
    host.appendChild(renderer.domElement);

    const envMap = buildStudioEnvTexture(renderer);
    scene.environment = envMap;

    const palette = RARITY_PALETTE[String(card.rarity || 'common').toLowerCase()] || RARITY_PALETTE.common;

    // ライティング（レア度の金属光沢を引き出す3点照明＋ホログラム反射光）
    scene.add(new THREE.AmbientLight(0xfff5e4, 1.15));
    const keyLight = new THREE.DirectionalLight(0xfff1d0, 1.55);
    keyLight.position.set(3.2, 4.2, 5.0);
    scene.add(keyLight);

    const rimLight = new THREE.PointLight(0x88c0ff, 1.7, 16);
    rimLight.position.set(-3.5, -2.0, 3.2);
    scene.add(rimLight);

    const sheenLight = new THREE.PointLight(palette.sheenHex, 1.45 + palette.foil * 0.9, 15);
    sheenLight.position.set(1.5, 1.2, 4.0);
    scene.add(sheenLight);

    const frontTex = new THREE.CanvasTexture(buildFrontCanvas(card, null, palette));
    frontTex.colorSpace = THREE.SRGBColorSpace;
    frontTex.anisotropy = 4;

    const backTex = new THREE.CanvasTexture(buildBackCanvas(null, backSkinFilter));
    backTex.colorSpace = THREE.SRGBColorSpace;
    backTex.anisotropy = 4;

    const edgeMat = new THREE.MeshStandardMaterial({
      color: palette.edge,
      metalness: palette.metalness,
      roughness: palette.roughness,
      envMapIntensity: 1.45,
    });
    const frontMat = new THREE.MeshStandardMaterial({
      map: frontTex,
      metalness: palette.metalness * 0.38,
      roughness: Math.max(0.18, palette.roughness + 0.08),
      envMapIntensity: 0.75 + palette.foil * 0.55,
    });
    const backMat = new THREE.MeshStandardMaterial({
      map: backTex,
      metalness: 0.42,
      roughness: 0.34,
      envMapIntensity: 1.1,
    });

    const geo = new THREE.BoxGeometry(2.1, 3.0, 0.085);
    // BoxGeometry material order: +x, -x, +y, -y, +z (front), -z (back)
    const mesh = new THREE.Mesh(geo, [edgeMat, edgeMat, edgeMat, edgeMat, frontMat, backMat]);
    scene.add(mesh);

    // 高レア度カードの背後に漂う控えめな光の粒子
    let sparkleGeo: THREE.BufferGeometry | null = null;
    let sparkleMat: THREE.PointsMaterial | null = null;
    let sparkles: THREE.Points | null = null;
    if (palette.foil >= 0.45) {
      const count = 26;
      const positions = new Float32Array(count * 3);
      for (let i = 0; i < count; i++) {
        const angle = (i / count) * Math.PI * 2;
        const radius = 1.45 + (i % 5) * 0.24;
        positions[i * 3] = Math.cos(angle) * radius;
        positions[i * 3 + 1] = ((i * 7) % 11 - 5) * 0.34;
        positions[i * 3 + 2] = -0.65 + Math.sin(angle * 2) * 0.45;
      }
      sparkleGeo = new THREE.BufferGeometry();
      sparkleGeo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
      sparkleMat = new THREE.PointsMaterial({
        color: palette.sheenHex,
        size: 0.09,
        transparent: true,
        opacity: 0.65,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      });
      sparkles = new THREE.Points(sparkleGeo, sparkleMat);
      scene.add(sparkles);
    }

    // 非同期で実アート＆裏面スキン画像を読み込んでテクスチャ更新
    void Promise.all([
      loadImage(cardTypeToImagePath(typeKey)),
      loadImage('/assets/v2/ui/frames/card-back-v2.webp'),
    ]).then(([artImg, backImg]) => {
      if (disposed) return;
      frontTex.image = buildFrontCanvas(card, artImg, palette);
      frontTex.needsUpdate = true;
      backTex.image = buildBackCanvas(backImg, backSkinFilter);
      backTex.needsUpdate = true;
    });

    const dom = renderer.domElement;
    dom.style.touchAction = 'none';
    dom.style.cursor = 'grab';

    const onDown = (e: PointerEvent) => {
      stateRef.current.dragging = true;
      stateRef.current.lastX = e.clientX;
      stateRef.current.lastY = e.clientY;
      dom.style.cursor = 'grabbing';
      try {
        dom.setPointerCapture(e.pointerId);
      } catch {
        // ignore
      }
    };
    const onMove = (e: PointerEvent) => {
      const s = stateRef.current;
      if (!s.dragging) return;
      const dx = e.clientX - s.lastX;
      const dy = e.clientY - s.lastY;
      s.lastX = e.clientX;
      s.lastY = e.clientY;
      s.targetY += dx * 0.012;
      s.targetX = Math.max(-1.05, Math.min(1.05, s.targetX + dy * 0.009));
    };
    const onUp = (e: PointerEvent) => {
      stateRef.current.dragging = false;
      dom.style.cursor = 'grab';
      try {
        dom.releasePointerCapture(e.pointerId);
      } catch {
        // ignore
      }
    };
    const onDblClick = () => {
      const s = stateRef.current;
      s.targetX = 0.08;
      s.targetY = s.flipped ? Math.PI : 0;
      s.targetZ = 6.2;
    };
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const s = stateRef.current;
      s.targetZ = Math.max(4.2, Math.min(8.2, s.targetZ + e.deltaY * 0.004));
    };

    dom.addEventListener('pointerdown', onDown);
    dom.addEventListener('pointermove', onMove);
    dom.addEventListener('pointerup', onUp);
    dom.addEventListener('pointercancel', onUp);
    dom.addEventListener('dblclick', onDblClick);
    dom.addEventListener('wheel', onWheel, { passive: false });

    const onResize = () => {
      const nw = Math.max(240, host.clientWidth || 320);
      const nh = Math.max(280, host.clientHeight || 380);
      camera.aspect = nw / nh;
      camera.updateProjectionMatrix();
      renderer.setSize(nw, nh);
    };
    window.addEventListener('resize', onResize);

    const reducedMotion =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    let prevTime = performance.now();
    const tick = (now: number) => {
      if (disposed) return;
      const dt = Math.min(0.05, (now - prevTime) / 1000);
      prevTime = now;

      const s = stateRef.current;
      if (s.autoRotate && !s.dragging && !reducedMotion) {
        s.targetY += dt * 0.72;
      }
      const ease = 1 - Math.exp(-10 * dt);
      s.currentY += (s.targetY - s.currentY) * ease;
      s.currentX += (s.targetX - s.currentX) * ease;
      s.currentZ += (s.targetZ - s.currentZ) * ease;

      camera.position.z = s.currentZ;
      mesh.rotation.y = s.currentY;
      mesh.rotation.x = s.currentX;
      mesh.position.y = reducedMotion ? 0 : Math.sin(now * 0.0022) * 0.06;

      // 傾きに合わせてハイライト光源を揺らし、高レアではホログラム調の虹色シフトを加える
      sheenLight.position.x = Math.sin(s.currentY) * 2.8 + 1.0;
      sheenLight.position.y = -s.currentX * 2.4 + 1.0;
      if (palette.foil >= 0.75) {
        const hue = ((s.currentY * 0.22 + (reducedMotion ? 0 : now * 0.00018)) % 1 + 1) % 1;
        sheenLight.color.setHSL(hue, 0.58, 0.76);
      }

      if (sparkles && !reducedMotion) {
        sparkles.rotation.y = now * 0.00025;
        sparkles.position.y = Math.sin(now * 0.0014) * 0.08;
      }

      renderer.render(scene, camera);
      rafId = window.requestAnimationFrame(tick);
    };
    rafId = window.requestAnimationFrame(tick);

    return () => {
      disposed = true;
      window.cancelAnimationFrame(rafId);
      window.removeEventListener('resize', onResize);
      dom.removeEventListener('pointerdown', onDown);
      dom.removeEventListener('pointermove', onMove);
      dom.removeEventListener('pointerup', onUp);
      dom.removeEventListener('pointercancel', onUp);
      dom.removeEventListener('dblclick', onDblClick);
      dom.removeEventListener('wheel', onWheel);
      geo.dispose();
      edgeMat.dispose();
      frontMat.dispose();
      backMat.dispose();
      frontTex.dispose();
      backTex.dispose();
      sparkleGeo?.dispose();
      sparkleMat?.dispose();
      envMap.dispose();
      renderer.dispose();
      host.innerHTML = '';
    };
  }, [typeKey, card, backSkinFilter]);

  return <div ref={hostRef} style={{ width: '100%', height: '100%', minHeight: 320 }} aria-label={`${card.name} の3Dカード`} />;
}
