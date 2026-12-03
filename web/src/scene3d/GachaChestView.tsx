import { useEffect, useMemo, useState, type CSSProperties } from 'react';
import styles from './GachaChestView.module.css';

const CLOSED_CHEST_SRC = '/assets/v2/renders/chest-open-00.webp';
const OPEN_CHEST_SRC = '/assets/v2/renders/chest-open-11.webp';

const IDLE_SPARKS = [
  { left: '24%', top: '34%', delay: '0s' },
  { left: '76%', top: '28%', delay: '0.7s' },
  { left: '20%', top: '62%', delay: '1.3s' },
  { left: '80%', top: '58%', delay: '1.9s' },
  { left: '50%', top: '18%', delay: '0.4s' },
];

const CHARGE_SPARKS = [
  { left: '30%', top: '36%', delay: '0s' },
  { left: '70%', top: '36%', delay: '0.08s' },
  { left: '26%', top: '56%', delay: '0.16s' },
  { left: '74%', top: '56%', delay: '0.24s' },
  { left: '50%', top: '24%', delay: '0.04s' },
  { left: '50%', top: '68%', delay: '0.12s' },
];

function buildBurstSparks(rarity?: string) {
  const count =
    rarity === 'epic' || rarity === 'special'
      ? 20
      : rarity === 'rare'
        ? 16
        : 12;
  const step = 360 / count;
  return Array.from({ length: count }, (_, i) => ({
    angle: `${Math.round(i * step)}deg`,
    dist: `${-92 - (i % 3) * 26}px`,
    delay: `${(i % 4) * 24}ms`,
  }));
}

export interface GachaChestViewProps {
  opening: boolean;
  quality?: '3d' | '2d';
  highlightRarity?: string;
}

export function GachaChestView({ opening, highlightRarity }: GachaChestViewProps) {
  const [phase, setPhase] = useState<'idle' | 'charge' | 'reveal'>('idle');
  const burstSparks = useMemo(() => buildBurstSparks(highlightRarity), [highlightRarity]);

  useEffect(() => {
    const imgClosed = new Image();
    imgClosed.src = CLOSED_CHEST_SRC;
    const imgOpen = new Image();
    imgOpen.src = OPEN_CHEST_SRC;
  }, []);

  useEffect(() => {
    if (!opening) {
      setPhase('idle');
      return;
    }
    setPhase('charge');
    const reduced =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const timer = window.setTimeout(() => {
      setPhase('reveal');
    }, reduced ? 80 : 390);
    return () => window.clearTimeout(timer);
  }, [opening]);

  const rarityCls =
    highlightRarity && styles[`rarity-${highlightRarity}`]
      ? styles[`rarity-${highlightRarity}`]
      : '';

  const chestSrc = phase === 'reveal' ? OPEN_CHEST_SRC : CLOSED_CHEST_SRC;
  const imgCls =
    phase === 'charge'
      ? styles.chestCharge
      : phase === 'reveal'
        ? styles.chestReveal
        : styles.chestIdle;

  return (
    <div className={`${styles.root} ${rarityCls}`}>
      <div
        className={`${styles.pedestalGlow} ${opening ? styles.pedestalGlowActive : ''}`}
        aria-hidden="true"
      />

      {phase === 'idle' &&
        IDLE_SPARKS.map((s, idx) => (
          <span
            key={idx}
            aria-hidden="true"
            className={styles.idleSpark}
            style={{ left: s.left, top: s.top, animationDelay: s.delay }}
          />
        ))}

      {phase === 'charge' &&
        CHARGE_SPARKS.map((s, idx) => (
          <span
            key={idx}
            aria-hidden="true"
            className={styles.idleSpark}
            style={{ left: s.left, top: s.top, animationDelay: s.delay, animationDuration: '0.45s' }}
          />
        ))}

      <img
        src={chestSrc}
        alt={phase === 'reveal' ? '開いた王国の宝箱' : '王国の宝箱'}
        decoding="async"
        draggable={false}
        className={`${styles.chestImg} ${imgCls}`}
      />

      {phase === 'reveal' && (
        <>
          <div className={styles.burstFlash} aria-hidden="true" />
          <div className={styles.burstRing} aria-hidden="true" />
          {burstSparks.map((s, idx) => (
            <span
              key={idx}
              aria-hidden="true"
              className={styles.spark}
              style={
                {
                  '--cf-ang': s.angle,
                  '--cf-dist': s.dist,
                  animationDelay: s.delay,
                } as CSSProperties
              }
            />
          ))}
        </>
      )}
    </div>
  );
}
