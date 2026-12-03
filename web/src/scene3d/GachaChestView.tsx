import { useEffect, useState, type CSSProperties } from 'react';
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

const BURST_SPARKS = Array.from({ length: 12 }, (_, i) => ({
  angle: `${i * 30}deg`,
  dist: `${-92 - (i % 3) * 24}px`,
  delay: `${(i % 4) * 25}ms`,
}));

export interface GachaChestViewProps {
  opening: boolean;
  quality?: '3d' | '2d';
  highlightRarity?: string;
}

export function GachaChestView({ opening, highlightRarity }: GachaChestViewProps) {
  const [phase, setPhase] = useState<'idle' | 'charge' | 'reveal'>('idle');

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
    const timer = window.setTimeout(() => {
      setPhase('reveal');
    }, 390);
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
      <div className={`${styles.pedestalGlow} ${opening ? styles.pedestalGlowActive : ''}`} />

      {phase === 'idle' &&
        IDLE_SPARKS.map((s, idx) => (
          <span
            key={idx}
            className={styles.idleSpark}
            style={{ left: s.left, top: s.top, animationDelay: s.delay }}
          />
        ))}

      <img
        src={chestSrc}
        alt={phase === 'reveal' ? '開いた王国の宝箱' : '王国の宝箱'}
        className={`${styles.chestImg} ${imgCls}`}
      />

      {phase === 'reveal' && (
        <>
          <div className={styles.burstFlash} />
          <div className={styles.burstRing} />
          {BURST_SPARKS.map((s, idx) => (
            <span
              key={idx}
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
