import type { CSSProperties } from 'react';
import type { AppTab, ModeId } from '../engine/types';
import styles from './HomeBackdrop.module.css';

const MOTES: Array<{ left: string; top: string; size: number; dur: string; delay: string }> = [
  { left: '14%', top: '62%', size: 7, dur: '7.5s', delay: '0s' },
  { left: '26%', top: '74%', size: 5, dur: '9.2s', delay: '1.4s' },
  { left: '38%', top: '56%', size: 8, dur: '8.4s', delay: '2.8s' },
  { left: '52%', top: '68%', size: 6, dur: '7.8s', delay: '0.7s' },
  { left: '66%', top: '58%', size: 9, dur: '10.1s', delay: '3.2s' },
  { left: '78%', top: '70%', size: 6, dur: '8.0s', delay: '1.9s' },
  { left: '86%', top: '54%', size: 7, dur: '9.6s', delay: '4.1s' },
  { left: '44%', top: '42%', size: 5, dur: '6.8s', delay: '2.2s' },
];

export function HomeBackdrop({ tab, mode }: { tab: AppTab; mode: ModeId; quality?: '3d' | '2d' }) {
  const modeClass =
    mode === 'factions'
      ? styles.modeFactions
      : mode === 'classic'
        ? styles.modeClassic
        : styles.modeKingdom;

  const isReadingTab = tab === 'deck' || tab === 'shop' || tab === 'menu';
  const visibleMotes = isReadingTab ? MOTES.slice(0, 4) : MOTES;
  const artFilter =
    tab === 'battle'
      ? 'none'
      : tab === 'gacha'
        ? 'brightness(0.92) saturate(1.08)'
        : 'brightness(0.84) saturate(0.94)';

  return (
    <div className={`${styles.backdropRoot} ${modeClass}`} data-tab={tab} aria-hidden="true">
      <picture
        className={styles.artLayer}
        style={{
          filter: artFilter,
          transition: 'filter 320ms ease',
        }}
      >
        <source media="(orientation: portrait)" srcSet="/assets/v2/renders/home-portrait.webp" />
        <img
          src="/assets/v2/renders/home-landscape.webp"
          alt=""
          decoding="async"
          draggable={false}
          fetchPriority="high"
          className={styles.artImg}
        />
      </picture>
      <div className={styles.sunbeam} />
      <div className={styles.modeTint} />
      {visibleMotes.map((m, i) => (
        <span
          key={i}
          className={styles.mote}
          style={
            {
              left: m.left,
              top: m.top,
              width: m.size,
              height: m.size,
              '--mote-dur': m.dur,
              '--mote-delay': m.delay,
            } as CSSProperties
          }
        />
      ))}
    </div>
  );
}
