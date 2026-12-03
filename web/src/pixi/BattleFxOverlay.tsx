import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react';
import { Application, Container, Graphics } from 'pixi.js';
import { FxSheetPlayer } from './fxSheetLoader';

export type FxKind =
  | 'fire'
  | 'thunder'
  | 'water'
  | 'wind'
  | 'earth'
  | 'shield'
  | 'fuse'
  | 'heal'
  | 'deploy'
  | 'clash'
  | 'victory';

export interface BattleFxHandle {
  burst: (kind: FxKind) => void;
}

interface BattleFxOverlayProps {
  stageId?: string;
  weatherId?: string | null;
  isNight?: boolean;
  quality: '3d' | '2d';
  reducedMotion?: boolean;
}

interface Particle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
  maxLife: number;
  size: number;
  color: number;
  kind: 'circle' | 'streak' | 'confetti' | 'star';
  drag?: number;
  gravity?: number;
  outlined?: boolean;
}

interface Ring {
  x: number;
  y: number;
  r: number;
  maxR: number;
  life: number;
  maxLife: number;
  color: number;
  flash?: boolean;
}

const CONFETTI_COLORS = [0xffd24c, 0x4da3e8, 0xf25b4b, 0x63d471, 0xc77dff];

export const BattleFxOverlay = forwardRef<BattleFxHandle, BattleFxOverlayProps>(
  function BattleFxOverlay({ stageId = 'meadow', weatherId = null, isNight = false, quality, reducedMotion = false }, ref) {
    const hostRef = useRef<HTMLDivElement>(null);
    const particlesRef = useRef<Particle[]>([]);
    const ringsRef = useRef<Ring[]>([]);
    const spriteLayerRef = useRef<Container | null>(null);
    const fxPlayerRef = useRef<FxSheetPlayer | null>(null);
    const propsRef = useRef({ stageId, weatherId, isNight, quality, reducedMotion });
    propsRef.current = { stageId, weatherId, isNight, quality, reducedMotion };

    useImperativeHandle(ref, () => ({
      burst(kind: FxKind) {
        const el = hostRef.current;
        const w = el?.clientWidth || 360;
        const h = el?.clientHeight || 360;
        const cx = w * 0.5;
        const cy = kind === 'deploy' ? h * 0.62 : kind === 'victory' ? h * 0.35 : h * 0.45;

        // fx-manifest.json に WebP スプライトシートが登録されていれば PixiJS AnimatedSprite で再生
        const keepParticles =
          fxPlayerRef.current?.trigger(kind, spriteLayerRef.current, {
            x: cx,
            y: cy,
            height: h,
            reducedMotion: propsRef.current.reducedMotion,
          }) ?? true;
        if (!keepParticles) return;

        const baseCount = propsRef.current.quality === '2d' ? 24 : 30;
        const count = propsRef.current.reducedMotion ? Math.max(6, Math.floor(baseCount * 0.4)) : baseCount;
        const list = particlesRef.current;

        if (kind === 'fire') {
          ringsRef.current.push({ x: cx, y: h * 0.25, r: 8, maxR: 88, life: 0.46, maxLife: 0.46, color: 0xff7b29, flash: true });
          ringsRef.current.push({ x: cx, y: h * 0.25, r: 4, maxR: 54, life: 0.34, maxLife: 0.34, color: 0xffe066 });
          for (let i = 0; i < count; i++) {
            const ang = (Math.PI * 2 * i) / count + Math.random() * 0.3;
            const spd = 85 + Math.random() * 155;
            list.push({
              x: cx,
              y: h * 0.25,
              vx: Math.cos(ang) * spd,
              vy: Math.sin(ang) * spd - 35,
              life: 0.55 + Math.random() * 0.28,
              maxLife: 0.83,
              size: 4.5 + Math.random() * 5,
              color: i % 3 === 0 ? 0xffe066 : i % 2 === 0 ? 0xff7b29 : 0xde3b32,
              kind: i % 4 === 0 ? 'star' : 'circle',
              drag: 0.93,
              gravity: -40,
              outlined: true,
            });
          }
        } else if (kind === 'thunder') {
          ringsRef.current.push({ x: cx, y: cy, r: 10, maxR: 102, life: 0.38, maxLife: 0.38, color: 0x70e4ff, flash: true });
          ringsRef.current.push({ x: cx, y: cy, r: 6, maxR: 58, life: 0.26, maxLife: 0.26, color: 0xfff07a });
          for (let i = 0; i < count; i++) {
            const ang = Math.random() * Math.PI * 2;
            const spd = 135 + Math.random() * 210;
            list.push({
              x: cx + (Math.random() - 0.5) * 80,
              y: cy + (Math.random() - 0.5) * 40,
              vx: Math.cos(ang) * spd,
              vy: Math.sin(ang) * spd,
              life: 0.34 + Math.random() * 0.2,
              maxLife: 0.54,
              size: 3 + Math.random() * 3,
              color: i % 2 === 0 ? 0x8ef3ff : 0xfff07a,
              kind: i % 3 === 0 ? 'star' : 'streak',
              drag: 0.91,
              outlined: i % 3 === 0,
            });
          }
        } else if (kind === 'water') {
          ringsRef.current.push({ x: cx, y: cy, r: 8, maxR: 84, life: 0.48, maxLife: 0.48, color: 0x44d1ff, flash: true });
          ringsRef.current.push({ x: cx, y: cy, r: 4, maxR: 50, life: 0.34, maxLife: 0.34, color: 0xffffff });
          for (let i = 0; i < count; i++) {
            const ang = (Math.PI * 2 * i) / count + Math.random() * 0.25;
            const spd = 75 + Math.random() * 125;
            list.push({
              x: cx,
              y: cy,
              vx: Math.cos(ang) * spd,
              vy: Math.sin(ang) * spd - 35,
              life: 0.52 + Math.random() * 0.26,
              maxLife: 0.78,
              size: 4 + Math.random() * 4.5,
              color: i % 3 === 0 ? 0xffffff : i % 2 === 0 ? 0x7ee8ff : 0x3ba8f5,
              kind: i % 4 === 0 ? 'star' : 'circle',
              drag: 0.94,
              gravity: 110,
              outlined: true,
            });
          }
        } else if (kind === 'wind') {
          ringsRef.current.push({ x: cx, y: cy, r: 10, maxR: 92, life: 0.42, maxLife: 0.42, color: 0x6ce8a0 });
          for (let i = 0; i < count; i++) {
            const ang = -Math.PI * 0.35 + (Math.random() - 0.5) * 0.9;
            const spd = 145 + Math.random() * 155;
            list.push({
              x: cx + (Math.random() - 0.5) * 100,
              y: cy + (Math.random() - 0.5) * 60,
              vx: Math.cos(ang) * spd,
              vy: Math.sin(ang) * spd,
              life: 0.38 + Math.random() * 0.22,
              maxLife: 0.6,
              size: 3 + Math.random() * 2.5,
              color: i % 2 === 0 ? 0x9ff5c4 : 0xe3fff0,
              kind: i % 4 === 0 ? 'star' : 'streak',
              drag: 0.94,
            });
          }
        } else if (kind === 'earth') {
          ringsRef.current.push({ x: cx, y: cy, r: 10, maxR: 82, life: 0.44, maxLife: 0.44, color: 0xd48b3b, flash: true });
          for (let i = 0; i < count; i++) {
            const ang = Math.random() * Math.PI * 2;
            const spd = 65 + Math.random() * 115;
            list.push({
              x: cx + (Math.random() - 0.5) * 50,
              y: cy + (Math.random() - 0.5) * 30,
              vx: Math.cos(ang) * spd,
              vy: Math.sin(ang) * spd - 40,
              life: 0.5 + Math.random() * 0.24,
              maxLife: 0.74,
              size: 4.5 + Math.random() * 4.5,
              color: i % 3 === 0 ? 0xf2c56b : i % 2 === 0 ? 0xc97a2e : 0x8c5628,
              kind: 'confetti',
              drag: 0.94,
              gravity: 160,
              outlined: true,
            });
          }
        } else if (kind === 'shield') {
          ringsRef.current.push({ x: cx, y: h * 0.68, r: 12, maxR: 84, life: 0.46, maxLife: 0.46, color: 0x5da4ff, flash: true });
          ringsRef.current.push({ x: cx, y: h * 0.68, r: 8, maxR: 58, life: 0.36, maxLife: 0.36, color: 0xffe37a });
          for (let i = 0; i < count; i++) {
            const ang = (Math.PI * 2 * i) / count;
            const spd = 85 + Math.random() * 95;
            list.push({
              x: cx,
              y: h * 0.68,
              vx: Math.cos(ang) * spd,
              vy: Math.sin(ang) * spd,
              life: 0.4 + Math.random() * 0.2,
              maxLife: 0.6,
              size: 3 + Math.random() * 3,
              color: i % 2 === 0 ? 0xffe885 : 0x8ac4ff,
              kind: i % 3 === 0 ? 'star' : 'streak',
              drag: 0.92,
              outlined: i % 3 === 0,
            });
          }
        } else if (kind === 'fuse') {
          ringsRef.current.push({ x: cx, y: h * 0.62, r: 8, maxR: 90, life: 0.54, maxLife: 0.54, color: 0xc77dff, flash: true });
          ringsRef.current.push({ x: cx, y: h * 0.62, r: 6, maxR: 56, life: 0.42, maxLife: 0.42, color: 0xffd24c });
          for (let i = 0; i < count; i++) {
            const ang = (Math.PI * 2 * i) / count + Math.random() * 0.2;
            const spd = 70 + Math.random() * 120;
            list.push({
              x: cx,
              y: h * 0.62,
              vx: Math.cos(ang) * spd,
              vy: Math.sin(ang) * spd - 24,
              life: 0.56 + Math.random() * 0.26,
              maxLife: 0.82,
              size: 4 + Math.random() * 4.5,
              color: i % 3 === 0 ? 0xffffff : i % 2 === 0 ? 0xffe37a : 0xd69eff,
              kind: 'star',
              drag: 0.93,
              outlined: true,
            });
          }
        } else if (kind === 'heal') {
          ringsRef.current.push({ x: cx, y: h * 0.72, r: 10, maxR: 72, life: 0.52, maxLife: 0.52, color: 0x6ce88a });
          for (let i = 0; i < count; i++) {
            list.push({
              x: cx + (Math.random() - 0.5) * 120,
              y: h * 0.75 + (Math.random() - 0.5) * 30,
              vx: (Math.random() - 0.5) * 30,
              vy: -60 - Math.random() * 75,
              life: 0.72 + Math.random() * 0.32,
              maxLife: 1.04,
              size: 4 + Math.random() * 4.5,
              color: i % 2 === 0 ? 0x6ce88a : 0xfff3a1,
              kind: i % 2 === 0 ? 'star' : 'circle',
              drag: 0.96,
              outlined: true,
            });
          }
        } else if (kind === 'deploy') {
          ringsRef.current.push({ x: cx, y: cy, r: 6, maxR: 60, life: 0.38, maxLife: 0.38, color: 0xffd25a });
          for (let i = 0; i < Math.floor(count * 0.75); i++) {
            const ang = Math.random() * Math.PI * 2;
            const spd = 48 + Math.random() * 82;
            list.push({
              x: cx,
              y: cy,
              vx: Math.cos(ang) * spd,
              vy: Math.sin(ang) * spd * 0.6,
              life: 0.42 + Math.random() * 0.22,
              maxLife: 0.64,
              size: 3.5 + Math.random() * 3.5,
              color: i % 2 === 0 ? 0xfff0b3 : 0xdab97a,
              kind: i % 3 === 0 ? 'star' : 'circle',
              drag: 0.92,
              outlined: true,
            });
          }
        } else if (kind === 'clash') {
          ringsRef.current.push({ x: cx, y: cy, r: 8, maxR: 72, life: 0.3, maxLife: 0.3, color: 0xffe066, flash: true });
          for (let i = 0; i < count; i++) {
            const ang = Math.random() * Math.PI * 2;
            const spd = 105 + Math.random() * 155;
            list.push({
              x: cx,
              y: cy,
              vx: Math.cos(ang) * spd,
              vy: Math.sin(ang) * spd,
              life: 0.36 + Math.random() * 0.2,
              maxLife: 0.56,
              size: 3 + Math.random() * 3.5,
              color: i % 2 === 0 ? 0xffffff : 0xffcc4d,
              kind: i % 3 === 0 ? 'star' : 'streak',
              drag: 0.9,
              outlined: i % 3 === 0,
            });
          }
        } else if (kind === 'victory') {
          ringsRef.current.push({ x: cx, y: cy, r: 12, maxR: 110, life: 0.55, maxLife: 0.55, color: 0xffe37a, flash: true });
          for (let i = 0; i < count * 1.4; i++) {
            list.push({
              x: Math.random() * w,
              y: -10 - Math.random() * 40,
              vx: (Math.random() - 0.5) * 65,
              vy: 75 + Math.random() * 115,
              life: 1.4 + Math.random() * 0.8,
              maxLife: 2.2,
              size: 5.5 + Math.random() * 4,
              color: CONFETTI_COLORS[i % CONFETTI_COLORS.length],
              kind: i % 4 === 0 ? 'star' : 'confetti',
              outlined: true,
            });
          }
        }
      },
    }));

    useEffect(() => {
      const el = hostRef.current;
      if (!el) return;
      let destroyed = false;
      const app = new Application();
      let ambientAcc = 0;

      const startPixi = async () => {
        try {
          await app.init({
            resizeTo: el,
            width: Math.max(300, el.clientWidth),
            height: Math.max(300, el.clientHeight),
            backgroundAlpha: 0,
            antialias: false,
            resolution: Math.min(window.devicePixelRatio || 1, 1.5),
            autoDensity: true,
          });
          if (destroyed) {
            app.destroy(true);
            return;
          }
          app.canvas.style.position = 'absolute';
          app.canvas.style.inset = '0';
          app.canvas.style.width = '100%';
          app.canvas.style.height = '100%';
          app.canvas.style.display = 'block';
          app.canvas.style.pointerEvents = 'none';
          el.appendChild(app.canvas);

          const gfx = new Graphics();
          const spriteLayer = new Container();
          app.stage.addChild(gfx);
          app.stage.addChild(spriteLayer);
          spriteLayerRef.current = spriteLayer;

          const player = new FxSheetPlayer();
          fxPlayerRef.current = player;
          void player.loadManifest();

          app.ticker.add((ticker) => {
            if (destroyed) return;
            const dt = Math.min(0.05, ticker.deltaMS / 1000);
            const w = el.clientWidth || 360;
            const h = el.clientHeight || 360;
            const { stageId: st, weatherId: wt, isNight: night, quality: q, reducedMotion: rm } = propsRef.current;

            // Ambient weather & biome particles (skipped in reducedMotion mode)
            if (!rm) {
              ambientAcc += dt * (q === '2d' ? 6 : 16);
              while (ambientAcc >= 1) {
                ambientAcc -= 1;
              if (wt === 'rain' || wt === 'storm') {
                particlesRef.current.push({
                  x: Math.random() * (w + 60),
                  y: -12,
                  vx: -55,
                  vy: 290 + Math.random() * 90,
                  life: 1.5,
                  maxLife: 1.5,
                  size: 2,
                  color: 0xaad8ff,
                  kind: 'streak',
                });
              } else if (wt === 'snow' || wt === 'blizzard' || st === 'ice') {
                particlesRef.current.push({
                  x: Math.random() * w,
                  y: -8,
                  vx: (Math.random() - 0.5) * 24,
                  vy: 36 + Math.random() * 34,
                  life: 3.2,
                  maxLife: 3.2,
                  size: 2.2 + Math.random() * 2,
                  color: 0xffffff,
                  kind: 'circle',
                });
              } else if (wt === 'sandstorm' || st === 'desert') {
                particlesRef.current.push({
                  x: -10,
                  y: Math.random() * h,
                  vx: 140 + Math.random() * 80,
                  vy: (Math.random() - 0.5) * 20,
                  life: 2.0,
                  maxLife: 2.0,
                  size: 2.2,
                  color: 0xf4cf84,
                  kind: 'circle',
                });
              } else if (st === 'lava') {
                particlesRef.current.push({
                  x: Math.random() * w,
                  y: h + 8,
                  vx: (Math.random() - 0.5) * 22,
                  vy: -45 - Math.random() * 40,
                  life: 2.4,
                  maxLife: 2.4,
                  size: 2 + Math.random() * 2.2,
                  color: Math.random() > 0.4 ? 0xff8c3b : 0xffdf78,
                  kind: 'circle',
                });
              } else if (st === 'darkForest' || night) {
                particlesRef.current.push({
                  x: Math.random() * w,
                  y: Math.random() * h,
                  vx: (Math.random() - 0.5) * 14,
                  vy: -10 - Math.random() * 14,
                  life: 2.2,
                  maxLife: 2.2,
                  size: 2.4,
                  color: 0xc8ff88,
                  kind: 'star',
                });
              } else if (st === 'meadow' || st === 'ruins') {
                particlesRef.current.push({
                  x: Math.random() * w,
                  y: Math.random() * h,
                  vx: 10 + Math.random() * 14,
                  vy: -6 - Math.random() * 10,
                  life: 2.6,
                  maxLife: 2.6,
                  size: 2.2 + Math.random() * 1.4,
                  color: st === 'ruins' ? 0xffe89e : 0xfff7c2,
                  kind: 'star',
                });
              }
            }
            }

            gfx.clear();

            // Update rings (ease-out expansion + optional storybook impact flash)
            const nextRings: Ring[] = [];
            for (const r of ringsRef.current) {
              r.life -= dt;
              if (r.life <= 0) continue;
              const p = 1 - r.life / r.maxLife;
              const eased = 1 - (1 - p) * (1 - p);
              const radius = r.r + (r.maxR - r.r) * eased;
              if (r.flash && p < 0.35) {
                const fa = (1 - p / 0.35) * 0.42;
                gfx.circle(r.x, r.y, radius * 0.65).fill({ color: 0xfffbe0, alpha: fa });
              }
              gfx
                .circle(r.x, r.y, radius)
                .stroke({ width: Math.max(1, 5 * (1 - p)), color: 0x4a2e1a, alpha: 0.32 * (1 - p) });
              gfx
                .circle(r.x, r.y, radius)
                .stroke({ width: Math.max(1, 3.2 * (1 - p)), color: r.color, alpha: 0.85 * (1 - p) });
              nextRings.push(r);
            }
            ringsRef.current = nextRings;

            // Update particles (cap 140 for mobile battery)
            const nextParticles: Particle[] = [];
            const src = particlesRef.current.slice(-140);
            for (const p of src) {
              p.life -= dt;
              if (p.life <= 0) continue;
              if (p.drag) {
                const damp = Math.pow(p.drag, dt * 60);
                p.vx *= damp;
                p.vy *= damp;
              }
              if (p.gravity) {
                p.vy += p.gravity * dt;
              }
              p.x += p.vx * dt;
              p.y += p.vy * dt;
              const alpha = Math.max(0, Math.min(1, p.life / p.maxLife));
              if (p.kind === 'streak') {
                gfx
                  .moveTo(p.x, p.y)
                  .lineTo(p.x - p.vx * 0.045, p.y - p.vy * 0.045)
                  .stroke({ width: p.size, color: p.color, alpha });
              } else if (p.kind === 'star') {
                const s = p.size * (0.7 + alpha * 0.55);
                const inner = s * 0.34;
                const pts = [
                  p.x, p.y - s,
                  p.x + inner, p.y - inner,
                  p.x + s, p.y,
                  p.x + inner, p.y + inner,
                  p.x, p.y + s,
                  p.x - inner, p.y + inner,
                  p.x - s, p.y,
                  p.x - inner, p.y - inner,
                ];
                gfx.poly(pts, true).fill({ color: p.color, alpha });
                if (p.outlined) {
                  gfx.poly(pts, true).stroke({ width: 1.2, color: 0x4a2e1a, alpha: alpha * 0.65 });
                }
              } else if (p.kind === 'confetti') {
                gfx.rect(p.x, p.y, p.size, p.size * 0.65).fill({ color: p.color, alpha });
                if (p.outlined) {
                  gfx.rect(p.x, p.y, p.size, p.size * 0.65).stroke({ width: 1, color: 0x4a2e1a, alpha: alpha * 0.55 });
                }
              } else {
                gfx.circle(p.x, p.y, p.size).fill({ color: p.color, alpha });
                if (p.outlined) {
                  gfx.circle(p.x, p.y, p.size).stroke({ width: 1.2, color: 0x4a2e1a, alpha: alpha * 0.55 });
                }
              }
              nextParticles.push(p);
            }
            particlesRef.current = nextParticles;
          });
        } catch {
          // Graceful no-op if WebGL context limit is reached on very constrained devices
        }
      };

      const onVisibilityChange = () => {
        if (destroyed || !app.ticker) return;
        if (document.hidden) {
          app.ticker.stop();
        } else {
          app.ticker.start();
        }
      };
      document.addEventListener('visibilitychange', onVisibilityChange);

      void startPixi();

      return () => {
        destroyed = true;
        document.removeEventListener('visibilitychange', onVisibilityChange);
        spriteLayerRef.current = null;
        fxPlayerRef.current?.dispose();
        fxPlayerRef.current = null;
        try {
          if (app.renderer) {
            app.destroy(true, { children: true });
          }
        } catch {
          // Ignore partial destroy
        }
      };
    }, []);

    return (
      <div
        ref={hostRef}
        aria-hidden="true"
        style={{
          position: 'absolute',
          inset: 0,
          pointerEvents: 'none',
          zIndex: 15,
        }}
      />
    );
  }
);
