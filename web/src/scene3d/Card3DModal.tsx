import { Suspense, lazy, useEffect, useState } from 'react';
import { motion } from 'motion/react';
import type { CardDef } from '../engine/types';
import { getShopItemMap, getSkinFilter } from '../engine/skinUtils';
import { useAppStore } from '../stores/useAppStore';
import { SceneErrorBoundary } from '../components/ui/ErrorBoundary';
import { GameButton, RoundButton } from '../components/ui/GameButton';
import { GameCard } from '../components/ui/GameCard';
import { PaintedIcon } from '../components/ui/PaintedIcon';
import { ParchmentSheet } from '../components/ui/Surfaces';

const LazyCard3DScene = lazy(() =>
  import('./Card3DScene').then((m) => ({ default: m.Card3DScene }))
);

const STAGE_THEME: Record<string, { bg: string; border: string; label: string; pillBg: string; pillColor: string }> = {
  legendary: {
    bg: 'radial-gradient(circle at 50% 42%, #7a581c 0%, #3a2610 58%, #17100a 100%)',
    border: '#f2b728',
    label: 'UR',
    pillBg: 'linear-gradient(180deg, #ffe780 0%, #f0ad1c 100%)',
    pillColor: '#4a2e1a',
  },
  epic: {
    bg: 'radial-gradient(circle at 50% 42%, #5c3380 0%, #2c1745 58%, #130b1f 100%)',
    border: '#b06be8',
    label: 'SR',
    pillBg: 'linear-gradient(180deg, #a864e8 0%, #6d2ca8 100%)',
    pillColor: '#fffaf0',
  },
  rare: {
    bg: 'radial-gradient(circle at 50% 42%, #2c5594 0%, #192d54 58%, #0e1629 100%)',
    border: '#5c93eb',
    label: 'R',
    pillBg: 'linear-gradient(180deg, #5b8ef2 0%, #2753b5 100%)',
    pillColor: '#fffaf0',
  },
  uncommon: {
    bg: 'radial-gradient(circle at 50% 42%, #276944 0%, #163a28 58%, #0d1d16 100%)',
    border: '#58b878',
    label: 'UC',
    pillBg: 'linear-gradient(180deg, #43b06f 0%, #267847 100%)',
    pillColor: '#fffaf0',
  },
  special: {
    bg: 'radial-gradient(circle at 50% 42%, #783a66 0%, #2b244d 58%, #141226 100%)',
    border: '#ff9ec7',
    label: 'SP',
    pillBg: 'linear-gradient(180deg, #ff99c2 0%, #d44d8a 100%)',
    pillColor: '#fffaf0',
  },
  common: {
    bg: 'radial-gradient(circle at 50% 42%, #3a4f7c 0%, #1c243b 65%, #111421 100%)',
    border: '#c9a25e',
    label: 'C',
    pillBg: 'linear-gradient(180deg, #fffdf4 0%, #e5cfa0 100%)',
    pillColor: '#4a2e1a',
  },
};

export interface Card3DModalProps {
  typeKey: string;
  card: CardDef;
  initialFlipped?: boolean;
  backSkinIdOverride?: string;
  titleOverride?: string;
  onClose: () => void;
}

export function Card3DModal({
  typeKey,
  card,
  initialFlipped = false,
  backSkinIdOverride,
  titleOverride,
  onClose,
}: Card3DModalProps) {
  const { data, selectedBackSkin } = useAppStore();
  const [flipped, setFlipped] = useState(initialFlipped);
  const [autoRotate, setAutoRotate] = useState(initialFlipped);
  const [resetSignal, setResetSignal] = useState(0);

  const effectiveBackSkinId = backSkinIdOverride ?? selectedBackSkin;
  const backSkinFilter = getSkinFilter(data, effectiveBackSkinId, 'blue');
  const backSkinName = getShopItemMap(data)[effectiveBackSkinId]?.name || '王国スタンダード';
  const stageTheme = STAGE_THEME[card.rarity || 'common'] || STAGE_THEME.common;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      } else if (e.key === ' ' || e.key === 'f' || e.key === 'F') {
        e.preventDefault();
        setFlipped((v) => !v);
      } else if (e.key === 'r' || e.key === 'R') {
        setAutoRotate(false);
        setResetSignal((n) => n + 1);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const fallbackCard = (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: 320 }}>
      <GameCard typeKey={typeKey} card={card} width={160} />
    </div>
  );

  return (
    <motion.div
      role="dialog"
      aria-modal="true"
      aria-label={`${card.name} 3D鑑賞`}
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={{ duration: 0.16 }}
      onClick={onClose}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 80,
        background: 'rgba(22, 14, 8, 0.78)',
        backdropFilter: 'blur(4px)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 14,
      }}
    >
      <motion.div
        initial={{ scale: 0.92, y: 16, opacity: 0 }}
        animate={{ scale: 1, y: 0, opacity: 1 }}
        transition={{ type: 'spring', stiffness: 420, damping: 30 }}
        style={{ width: '100%', maxWidth: 420 }}
        onClick={(e) => e.stopPropagation()}
      >
        <ParchmentSheet style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              paddingBottom: 6,
              borderBottom: '1.5px dashed #c9a25e',
            }}
          >
            <div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                <strong style={{ fontSize: 16 }}>{titleOverride || `${card.name}（3D鑑賞）`}</strong>
                {!titleOverride && (
                  <span
                    style={{
                      fontSize: 10,
                      fontWeight: 900,
                      padding: '1px 7px',
                      borderRadius: 999,
                      border: '1.5px solid #4a2e1a',
                      background: stageTheme.pillBg,
                      color: stageTheme.pillColor,
                      lineHeight: 1.35,
                    }}
                  >
                    {stageTheme.label}
                  </span>
                )}
              </div>
              <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--cf-ink-muted)' }}>
                ドラッグで 360° 回転・Spaceで反転・Rで正面・裏面：{backSkinName}
              </div>
            </div>
            <RoundButton onClick={onClose} aria-label="閉じる">
              <PaintedIcon name="close" size={16} />
            </RoundButton>
          </div>

          <div
            style={{
              width: '100%',
              height: 350,
              borderRadius: 14,
              background: stageTheme.bg,
              border: `2px solid ${stageTheme.border}`,
              boxShadow: 'inset 0 2px 14px rgba(0, 0, 0, 0.45)',
              overflow: 'hidden',
            }}
          >
            <SceneErrorBoundary fallback={fallbackCard}>
              <Suspense fallback={fallbackCard}>
                <LazyCard3DScene
                  typeKey={typeKey}
                  card={card}
                  backSkinFilter={backSkinFilter}
                  flipped={flipped}
                  autoRotate={autoRotate}
                  resetSignal={resetSignal}
                />
              </Suspense>
            </SceneErrorBoundary>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr auto', gap: 8 }}>
            <GameButton size="sm" variant="selected-royal" onClick={() => setFlipped((v) => !v)}>
              {flipped ? '表面を見る' : '裏面スキンを見る'}
            </GameButton>
            <GameButton
              size="sm"
              variant={autoRotate ? 'primary-gold' : 'normal-stone'}
              onClick={() => setAutoRotate((v) => !v)}
            >
              自動回転 {autoRotate ? 'ON' : 'OFF'}
            </GameButton>
            <GameButton
              size="sm"
              variant="normal-stone"
              onClick={() => {
                setAutoRotate(false);
                setResetSignal((n) => n + 1);
              }}
            >
              正面
            </GameButton>
          </div>
        </ParchmentSheet>
      </motion.div>
    </motion.div>
  );
}
