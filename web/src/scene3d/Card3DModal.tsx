import { Suspense, lazy, useEffect, useState } from 'react';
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

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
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
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`${card.name} 3D鑑賞`}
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
      <div style={{ width: '100%', maxWidth: 420 }} onClick={(e) => e.stopPropagation()}>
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
              <strong style={{ fontSize: 16 }}>{titleOverride || `${card.name}（3D鑑賞）`}</strong>
              <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--cf-ink-muted)' }}>
                ドラッグで 360° 回転・ダブルクリックで正面・裏面：{backSkinName}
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
              background: 'radial-gradient(circle at 50% 42%, #3a4f7c 0%, #1c243b 65%, #111421 100%)',
              border: '2px solid #c9a25e',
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
      </div>
    </div>
  );
}
