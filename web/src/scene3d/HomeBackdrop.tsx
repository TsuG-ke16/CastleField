import { useEffect, useRef, useState } from 'react';
import type { AppTab, ModeId } from '../engine/types';
import { useAppStore } from '../stores/useAppStore';
import styles from './HomeBackdrop.module.css';

// ホーム（バトルタブ）の背景。3D はやめて、世界観に合った 2D のイラストを重ねて動かす。
//   空と道（bg/title.png）＋ 太陽の光 ＋ 陣営の城（透過 PNG）＋ 舞う光の粒
// 絵は差し替えやすいよう、下の表だけで決めている（層ごとに別の絵にすれば、もっと動かせる）。
const BG_PORTRAIT = '/assets/bg/title.png';
const BG_LANDSCAPE = '/assets/bg/home-castle.png';
const CASTLES: Record<string, string> = {
  kingdom: '/assets/castles/castle-faction-kingdom.png',
  forest: '/assets/castles/castle-faction-forest.png',
  dragon: '/assets/castles/castle-faction-dragon.png',
  demon: '/assets/castles/castle-faction-demon.png',
};
const FACTION_CYCLE = ['kingdom', 'forest', 'dragon', 'demon'];

function usePortrait(): boolean {
  const query = '(orientation: portrait)';
  const [portrait, setPortrait] = useState(() => (typeof window !== 'undefined' ? window.matchMedia(query).matches : true));
  useEffect(() => {
    const mq = window.matchMedia(query);
    const on = () => setPortrait(mq.matches);
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, []);
  return portrait;
}

/** 舞う光の粒（金色と白）。非表示の間は止める。 */
function useMotes(canvasRef: React.RefObject<HTMLCanvasElement | null>, enabled: boolean) {
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !enabled) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    let w = 0;
    let h = 0;
    const resize = () => {
      w = canvas.clientWidth;
      h = canvas.clientHeight;
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    };
    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(canvas);
    const N = 34;
    const ps = Array.from({ length: N }, (_, i) => ({
      x: Math.random(), y: Math.random(), r: 1.2 + Math.random() * 2.6, v: 0.012 + Math.random() * 0.03,
      sway: 0.01 + Math.random() * 0.025, ph: Math.random() * 6.28, gold: i % 3 !== 0,
    }));
    let raf = 0;
    let last = performance.now();
    const frame = (now: number) => {
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      for (const p of ps) {
        p.y -= p.v * dt * 4;
        p.ph += dt * 1.2;
        if (p.y < -0.05) { p.y = 1.05; p.x = Math.random(); }
        const x = (p.x + Math.sin(p.ph) * p.sway) * w;
        const y = p.y * h;
        const a = 0.35 + 0.45 * Math.abs(Math.sin(p.ph * 1.7));
        const g = ctx.createRadialGradient(x, y, 0, x, y, p.r * 3.2);
        g.addColorStop(0, p.gold ? `rgba(255,236,150,${a})` : `rgba(255,255,255,${a})`);
        g.addColorStop(1, 'rgba(255,255,255,0)');
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(x, y, p.r * 3.2, 0, 6.2832);
        ctx.fill();
      }
      raf = requestAnimationFrame(frame);
    };
    const onVis = () => {
      cancelAnimationFrame(raf);
      if (!document.hidden) { last = performance.now(); raf = requestAnimationFrame(frame); }
    };
    onVis();
    document.addEventListener('visibilitychange', onVis);
    return () => { cancelAnimationFrame(raf); ro.disconnect(); document.removeEventListener('visibilitychange', onVis); };
  }, [canvasRef, enabled]);
}

export function HomeBackdrop({ mode, quality }: { tab: AppTab; mode: ModeId; quality: '3d' | '2d' }) {
  const reduced = useAppStore((s) => s.reducedMotion);
  const portrait = usePortrait();
  // 画質「2d」・動きを減らす設定のときは、止めた絵だけ（電池を使わない）
  const still = quality === '2d' || reduced;
  const rootRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [cycle, setCycle] = useState(0);
  const [bounce, setBounce] = useState(0);

  // 4 陣営モードでは、4 つの城を順にゆっくり入れ替える
  useEffect(() => {
    if (mode !== 'factions' || still) return;
    const id = window.setInterval(() => setCycle((c) => (c + 1) % FACTION_CYCLE.length), 5200);
    return () => window.clearInterval(id);
  }, [mode, still]);

  // 指・マウスの位置に合わせて、層ごとにわずかにずらす（視差）
  useEffect(() => {
    if (still) return;
    const root = rootRef.current;
    if (!root) return;
    let tx = 0, ty = 0, cx = 0, cy = 0, raf = 0;
    const onMove = (e: PointerEvent) => {
      tx = (e.clientX / window.innerWidth) * 2 - 1;
      ty = (e.clientY / window.innerHeight) * 2 - 1;
    };
    const loop = () => {
      cx += (tx - cx) * 0.06;
      cy += (ty - cy) * 0.06;
      root.style.setProperty('--px', cx.toFixed(3));
      root.style.setProperty('--py', cy.toFixed(3));
      raf = requestAnimationFrame(loop);
    };
    window.addEventListener('pointermove', onMove, { passive: true });
    raf = requestAnimationFrame(loop);
    return () => { window.removeEventListener('pointermove', onMove); cancelAnimationFrame(raf); };
  }, [still]);

  useMotes(canvasRef, !still);

  const active = mode === 'factions' ? FACTION_CYCLE[cycle] : 'kingdom';
  return (
    <div ref={rootRef} className={styles.root}>
      <img src={portrait ? BG_PORTRAIT : BG_LANDSCAPE} alt="" className={`${styles.bg} ${still ? '' : styles.bgDrift}`} />
      {portrait && (
        <>
          <div className={styles.sunRays} />
          <div className={styles.sunGlow} />
        </>
      )}
      {portrait && (
        <div className={styles.castleWrap} onPointerDown={() => { if (!still) setBounce((b) => b + 1); }}>
          <div className={styles.castleShadow} />
          {Object.entries(CASTLES).map(([id, src]) => (
            <img
              key={`${id}-${id === active ? bounce : 0}`}
              src={src}
              alt={id === active ? '王国の城' : ''}
              aria-hidden={id !== active}
              className={`${styles.castle} ${id === active ? `${styles.castleOn} ${bounce ? styles.castleBounce : ''}` : ''}`}
            />
          ))}
        </div>
      )}
      {!still && <canvas ref={canvasRef} className={styles.motes} />}
      <div className={styles.vignette} />
    </div>
  );
}
