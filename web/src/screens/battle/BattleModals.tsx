import { useEffect, useState } from 'react';
import { motion } from 'motion/react';
import type { DebugControls } from '../../engine/adapter';
import type { CardDef, GameState } from '../../engine/types';
import { GameButton, RoundButton } from '../../components/ui/GameButton';
import { PaintedIcon } from '../../components/ui/PaintedIcon';
import { ParchmentSheet } from '../../components/ui/Surfaces';
import { BattleDebugPanel } from '../BattleDebugPanel';
import styles from '../BattleScreen.module.css';
import { describeUpgrade } from './battleHelpers';

const modalCardMotion = {
  initial: { opacity: 0, scale: 0.94, y: 12 },
  animate: { opacity: 1, scale: 1, y: 0 },
  transition: { type: 'spring' as const, stiffness: 420, damping: 28 },
};

function useEscapeClose(onClose: () => void) {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);
}

interface UpgradeDef {
  name: string;
  cost: number;
  description?: string;
  effect?: string;
  amount?: number;
}

export function WaitingOpponentModal(props: {
  onlinePassphrase: string;
  selectedStageId: string;
  inviteCopied: boolean;
  onCopyResult: (copied: boolean) => void;
  onLeave: () => void;
}) {
  const { onlinePassphrase, selectedStageId, inviteCopied, onCopyResult, onLeave } = props;
  return (
    <div className={styles.handoffCurtain} role="dialog" aria-modal="true" aria-label="対戦相手待機">
      <motion.div {...modalCardMotion} style={{ width: '100%', maxWidth: 360 }}>
        <ParchmentSheet style={{ maxWidth: 360, width: '100%', display: 'flex', flexDirection: 'column', gap: 10, textAlign: 'center' }}>
          <strong style={{ fontSize: 18 }}>対戦相手を待っています…</strong>
          <div style={{ fontSize: 13, fontWeight: 900, background: '#fbf3dc', padding: '6px 10px', borderRadius: 10, border: '1.5px solid #c9b075' }}>
            合言葉：{onlinePassphrase}
          </div>
          <GameButton
            variant="primary-gold"
            fullWidth
            onClick={async () => {
              const url = `${window.location.origin}/?room=${encodeURIComponent(onlinePassphrase.trim())}&stage=${encodeURIComponent(selectedStageId)}`;
              try {
                await navigator.clipboard?.writeText(url);
                onCopyResult(true);
                setTimeout(() => onCopyResult(false), 2400);
              } catch {
                onCopyResult(false);
              }
            }}
          >
            {inviteCopied ? 'コピーしました！' : '招待URLをコピー'}
          </GameButton>
          <GameButton variant="normal-stone" size="sm" fullWidth onClick={onLeave}>
            ホームへ戻る
          </GameButton>
        </ParchmentSheet>
      </motion.div>
    </div>
  );
}

export function HandoffCurtainModal(props: {
  activeSide: 'p1' | 'p2';
  isDefensePrompt: boolean;
  onConfirm: () => void;
}) {
  const { activeSide, isDefensePrompt, onConfirm } = props;
  return (
    <div className={styles.handoffCurtain} role="dialog" aria-modal="true" aria-label="ターン交代">
      <motion.div {...modalCardMotion} style={{ width: '100%', maxWidth: 360 }}>
        <ParchmentSheet style={{ maxWidth: 360, width: '100%', display: 'flex', flexDirection: 'column', gap: 12, textAlign: 'center', alignItems: 'center' }}>
          <span
            style={{
              padding: '4px 14px',
              borderRadius: 999,
              border: '2px solid #ffd98a',
              background:
                activeSide === 'p1'
                  ? 'linear-gradient(180deg, #4b7ee6 0%, #24499e 100%)'
                  : 'linear-gradient(180deg, #e06d26 0%, #a84210 100%)',
              boxShadow: 'inset 0 1px 0 rgba(255, 255, 255, 0.35), 0 2px 0 rgba(74, 46, 26, 0.3)',
              color: '#fffaf0',
              fontSize: 15,
              fontWeight: 900,
            }}
          >
            {activeSide === 'p1' ? 'プレイヤー1（青）' : 'プレイヤー2（赤）'} の番です
          </span>
          <p style={{ margin: 0, fontSize: 13, fontWeight: 700, color: 'var(--cf-ink-muted)' }}>
            {isDefensePrompt ? '防御判定が飛んできました！端末を渡してください。' : '端末を受け取ったら下のボタンを押してください（相手の手札は隠されています）。'}
          </p>
          <GameButton variant="primary-gold" fullWidth onClick={onConfirm}>
            準備OK（手札を見る）
          </GameButton>
        </ParchmentSheet>
      </motion.div>
    </div>
  );
}

export function UpgradeShopModal(props: {
  coins: number;
  upgrades: Record<string, UpgradeDef>;
  canBuy: (uid: string) => boolean;
  onBuy: (uid: string) => void;
  onClose: () => void;
}) {
  const { coins, upgrades, canBuy, onBuy, onClose } = props;
  useEscapeClose(onClose);
  const upgradeEntries = Object.entries(upgrades);
  const affordableCount = upgradeEntries.filter(([uid]) => canBuy(uid)).length;

  return (
    <div className={styles.modalBackdrop} role="dialog" aria-modal="true" aria-label="コインで強化" onClick={onClose}>
      <motion.div {...modalCardMotion} style={{ width: '100%', maxWidth: 400 }} onClick={(e) => e.stopPropagation()}>
        <ParchmentSheet style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              paddingBottom: 8,
              borderBottom: '1.5px dashed #c9a25e',
            }}
          >
            <strong style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 16, flexWrap: 'wrap' }}>
              <PaintedIcon name="coin" size={18} />
              <span>コインで強化（所持 {coins}）</span>
              {affordableCount > 0 && (
                <span
                  style={{
                    fontSize: 11,
                    fontWeight: 900,
                    padding: '2px 7px',
                    borderRadius: 999,
                    background: 'linear-gradient(180deg, #ffe799 0%, #e4b54a 100%)',
                    border: '1.5px solid #8a5e18',
                    color: '#4a2e1a',
                  }}
                >
                  購入可 {affordableCount}
                </span>
              )}
            </strong>
            <RoundButton onClick={onClose} aria-label="閉じる">
              <PaintedIcon name="close" size={16} />
            </RoundButton>
          </div>
          <div style={{ maxHeight: '62dvh', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 8 }}>
            {upgradeEntries.map(([uid, u]) => {
              const canAfford = canBuy(uid);
              return (
                <div
                  key={uid}
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 4,
                    background: 'linear-gradient(180deg, #fffef8 0%, #f7e9c8 100%)',
                    border: '1.5px solid #c9a25e',
                    boxShadow: 'inset 0 1.5px 0 #ffffff, 0 2px 0 rgba(74, 46, 26, 0.16)',
                    borderRadius: 10,
                    padding: 6,
                    opacity: canAfford ? 1 : 0.72,
                  }}
                >
                  <GameButton
                    size="sm"
                    fullWidth
                    variant={canAfford ? 'primary-gold' : 'normal-stone'}
                    disabled={!canAfford}
                    onClick={() => onBuy(uid)}
                  >
                    <span>{u.name}（</span>
                    <PaintedIcon name="coin" size={14} />
                    <span className="tabular">{u.cost}）</span>
                  </GameButton>
                  <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--cf-ink-muted)', padding: '0 4px', lineHeight: 1.4 }}>
                    {describeUpgrade(u)}
                  </div>
                </div>
              );
            })}
          </div>
        </ParchmentSheet>
      </motion.div>
    </div>
  );
}

export function BattleMenuModal(props: {
  muted: boolean;
  bgmMuted: boolean;
  showLog: boolean;
  battleLog: string[];
  debugEnabled: boolean;
  debugControls?: DebugControls;
  debugSeed: number | null;
  gameState: GameState;
  activeSide: 'p1' | 'p2';
  cards: Record<string, CardDef>;
  isOnlineRankedActive: boolean;
  onToggleMute: () => void;
  onToggleBgmMute: () => void;
  onToggleLog: () => void;
  onDebugChanged: () => void;
  onSurrender: () => void;
  onLeave: () => void;
  onClose: () => void;
}) {
  const {
    muted,
    bgmMuted,
    showLog,
    battleLog,
    debugEnabled,
    debugControls,
    debugSeed,
    gameState,
    activeSide,
    cards,
    isOnlineRankedActive,
    onToggleMute,
    onToggleBgmMute,
    onToggleLog,
    onDebugChanged,
    onSurrender,
    onLeave,
    onClose,
  } = props;

  useEscapeClose(onClose);
  const [confirmSurrender, setConfirmSurrender] = useState(false);

  useEffect(() => {
    if (!confirmSurrender) return;
    const t = window.setTimeout(() => setConfirmSurrender(false), 4000);
    return () => window.clearTimeout(t);
  }, [confirmSurrender]);

  return (
    <div className={styles.modalBackdrop} role="dialog" aria-modal="true" aria-label="対戦メニュー" onClick={onClose}>
      <motion.div {...modalCardMotion} style={{ width: '100%', maxWidth: 360 }} onClick={(e) => e.stopPropagation()}>
        <ParchmentSheet style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              paddingBottom: 8,
              borderBottom: '1.5px dashed #c9a25e',
            }}
          >
            <strong style={{ fontSize: 17 }}>対戦メニュー</strong>
            <RoundButton onClick={onClose} aria-label="閉じる">
              <PaintedIcon name="close" size={16} />
            </RoundButton>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 6 }}>
            <GameButton size="sm" variant={muted ? 'normal-stone' : 'selected-royal'} onClick={onToggleMute}>
              効果音 {muted ? 'OFF' : 'ON'}
            </GameButton>
            <GameButton size="sm" variant={bgmMuted ? 'normal-stone' : 'selected-royal'} onClick={onToggleBgmMute}>
              BGM {bgmMuted ? 'OFF' : 'ON'}
            </GameButton>
          </div>
          <GameButton size="sm" variant="normal-stone" fullWidth onClick={onToggleLog}>
            {showLog ? '対戦ログを閉じる' : `対戦ログを見る (${battleLog.length})`}
          </GameButton>
          {showLog && (
            <div className={styles.logBox}>
              {battleLog.length === 0 ? 'まだ行動がありません' : battleLog.map((line, i) => <div key={i}>• {line}</div>)}
            </div>
          )}
          {debugEnabled && debugControls && (
            <BattleDebugPanel
              debug={debugControls}
              state={gameState}
              me={activeSide}
              cards={cards}
              seed={debugSeed}
              onChanged={onDebugChanged}
            />
          )}
          <div
            style={{
              paddingTop: 8,
              borderTop: '1.5px dashed #c9a25e',
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
            }}
          >
            <GameButton
              variant="danger-ruby"
              fullWidth
              onClick={() => {
                if (!confirmSurrender) {
                  setConfirmSurrender(true);
                  return;
                }
                setConfirmSurrender(false);
                onSurrender();
              }}
            >
              {confirmSurrender ? '本当に降参する？（もう一度タップ）' : '降参する'}
            </GameButton>
            <GameButton variant="normal-stone" fullWidth onClick={onLeave}>
              {isOnlineRankedActive ? '部屋を出る（負けになります）' : 'ホームに戻る'}
            </GameButton>
            <GameButton variant="primary-gold" fullWidth onClick={onClose}>
              試合を続ける
            </GameButton>
          </div>
        </ParchmentSheet>
      </motion.div>
    </div>
  );
}
