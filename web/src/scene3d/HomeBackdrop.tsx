import { useEffect, useRef, useState } from 'react';
import type { AppTab, ModeId } from '../engine/types';
import { useAppStore } from '../stores/useAppStore';

// ホーム（バトルタブ）の背景。リアルタイムの 3D はやめて、Blender で描いた（Cycles）ループ動画を流す。
// 作り方：assets/v2/blender/render_home_loop.md
const BASE = '/assets/v2/renders';
const SOURCES = {
  portrait: { video: `${BASE}/home-loop-portrait.mp4`, poster: `${BASE}/home-loop-portrait.webp` },
  landscape: { video: `${BASE}/home-loop-landscape.mp4`, poster: `${BASE}/home-loop-landscape.webp` },
};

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

const wrapStyle = {
  position: 'absolute',
  inset: 0,
  zIndex: 1,
  background: '#9dbbe0',
  overflow: 'hidden',
  pointerEvents: 'none',
} as const;

const mediaStyle = { width: '100%', height: '100%', objectFit: 'cover', objectPosition: '50% 42%', display: 'block' } as const;

export function HomeBackdrop({ quality }: { tab: AppTab; mode: ModeId; quality: '3d' | '2d' }) {
  const reduced = useAppStore((s) => s.reducedMotion);
  const portrait = usePortrait();
  const src = portrait ? SOURCES.portrait : SOURCES.landscape;
  const videoRef = useRef<HTMLVideoElement>(null);
  // 画質を「2d」にしているとき・動きを減らす設定のときは、止めた 1 枚の絵だけを出す（電池と通信量を使わない）
  const still = quality === '2d' || reduced;

  useEffect(() => {
    const v = videoRef.current;
    if (!v || still) return;
    const sync = () => {
      if (document.hidden) v.pause();
      else void v.play().catch(() => undefined); // 自動再生が止められても、poster の絵が残る
    };
    sync();
    document.addEventListener('visibilitychange', sync);
    return () => document.removeEventListener('visibilitychange', sync);
  }, [still, src.video]);

  return (
    <div style={wrapStyle}>
      {still ? (
        <img src={src.poster} alt="王国の城" style={mediaStyle} />
      ) : (
        <video
          key={src.video}
          ref={videoRef}
          src={src.video}
          poster={src.poster}
          autoPlay
          muted
          loop
          playsInline
          preload="auto"
          aria-label="王国の城"
          style={mediaStyle}
        />
      )}
    </div>
  );
}
