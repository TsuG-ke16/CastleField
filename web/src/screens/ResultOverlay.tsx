import { useEffect, useState, type CSSProperties } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { GameButton } from '../components/ui/GameButton';
import { PaintedIcon } from '../components/ui/PaintedIcon';
import { ParchmentSheet, RibbonBanner } from '../components/ui/Surfaces';
import { levelLabel, xpFraction, xpLabel, type ProgressionView } from '../engine/progression';
import type { RankedChange } from '../engine/rankedClient';
import styles from './ResultOverlay.module.css';

function useCountUp(target: number | null, durationMs = 680, delayMs = 140): number | null {
  const [value, setValue] = useState<number | null>(() => (target === null ? null : 0));

  useEffect(() => {
    if (target === null) {
      setValue(null);
      return;
    }
    if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      setValue(target);
      return;
    }
    let rafId = 0;
    const startAt = performance.now() + delayMs;
    const tick = (now: number) => {
      if (now < startAt) {
        rafId = requestAnimationFrame(tick);
        return;
      }
      const progress = Math.min(1, (now - startAt) / durationMs);
      const eased = 1 - Math.pow(1 - progress, 3);
      setValue(Math.round(target * eased));
      if (progress < 1) {
        rafId = requestAnimationFrame(tick);
      }
    };
    setValue(0);
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [target, durationMs, delayMs]);

  return value;
}

const VICTORY_CONFETTI = Array.from({ length: 18 }, (_, i) => ({
  left: `${5 + ((i * 19) % 90)}%`,
  delay: `${((i * 170) % 1800)}ms`,
  duration: `${2600 + (i % 5) * 420}ms`,
  color: ['#ffe37a', '#5b8ef2', '#f26b5e', '#65d68a', '#ffd24d'][i % 5],
  drift: `${((i % 2 === 0 ? 1 : -1) * (14 + (i % 4) * 8))}px`,
}));

interface ResultOverlayProps {
  won: boolean;
  turns: number;
  damageDealt: number;
  cardsPlayed: number;
  monstersDefeated: number;
  onRematch: () => void;
  onHome: () => void;
  /** 「もう1回」の文字を変えるとき（ランクマッチは「次の相手を探す」） */
  rematchLabel?: string;
  /** 「もう1回」を押して、相手を待っているあいだ（押せなくする） */
  rematchPending?: boolean;
  /** 「もう1回」を押せなくする（相手が部屋を出たとき）。押して何も起きないボタンにしない */
  rematchDisabled?: boolean;
  /** デバッグで動かした試合のとき、記録されないことを伝える */
  debugNote?: string | null;
  /** 「もう1回」の段の上に出す一言（相手が押した、など） */
  rematchNote?: string | null;
  /** ランクマッチのとき：サーバーが決めたランクの変化（届くまでは null） */
  rankedChange?: RankedChange | null;
  /** 獲得コイン（null は計算中）。省略すると勝ち150・負け40 */
  coinReward?: number | null;
  progression?: ProgressionView;
  /** 今回の経験値（null は計算中。省略すると出さない） */
  xpGain?: number | null;
  /** 経験値の行の下に出す一言（オンライン対戦以外はサーバーに経験値が入らない、など） */
  xpNote?: string | null;
  /** 経験値が確認できなかった（「—」を出す） */
  xpUnknown?: boolean;
  /** レベルが上がったときの新しいレベル */
  leveledUpTo?: number | null;
  battleLog?: string[];
}

function RankedPanel({ change }: { change: RankedChange | null }) {
  if (!change) {
    return <div style={{ fontSize: 12, fontWeight: 800, color: 'var(--cf-ink-muted)' }}>ランクを計算中…</div>;
  }
  const after = change.rankAfter;
  let headline: string;
  if (change.placement) {
    headline = change.placedNow
      ? `認定戦が終わりました！ ランクは ${after?.divisionLabel ?? '―'}`
      : `認定戦 あと${change.placementLeft}試合`;
  } else {
    const d = change.rpDelta ?? 0;
    headline = `${d >= 0 ? '+' : ''}${d} RP`;
  }
  return (
    <motion.div
      initial={{ scale: 0.7, opacity: 0 }}
      animate={{ scale: change.promoted ? [0.7, 1.15, 1] : 1, opacity: 1 }}
      transition={{ delay: 0.25, duration: 0.5 }}
      style={{
        width: '100%',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        gap: 4,
        padding: '8px 12px',
        borderRadius: 12,
        border: `3px solid ${after?.color || '#8a562d'}`,
        background: '#fff6dc',
      }}
    >
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 18, fontWeight: 900 }}>
        <PaintedIcon name="rank" size={22} />
        {headline}
      </span>
      {after && !change.placedNow && (
        <span style={{ fontSize: 13, fontWeight: 800, color: after.color, textShadow: '0 1px 0 rgba(74,46,26,0.45)' }}>
          {after.divisionLabel}・{after.rp}RP
        </span>
      )}
      {change.promoted && <strong style={{ fontSize: 15, color: '#b8860b' }}>昇格！ おめでとう！</strong>}
      {change.demoted && <span style={{ fontSize: 12, fontWeight: 800 }}>降格…次でとり返そう</span>}
      {change.scaled && (
        <span style={{ fontSize: 11, fontWeight: 700, color: 'var(--cf-ink-muted)' }}>
          同じ相手と続けて戦ったので、もらえる RP が減りました
        </span>
      )}
    </motion.div>
  );
}

export function ResultOverlay({
  won,
  turns,
  damageDealt,
  cardsPlayed,
  monstersDefeated,
  onRematch,
  onHome,
  rematchLabel,
  rematchPending = false,
  rematchDisabled = false,
  debugNote = null,
  rematchNote = null,
  rankedChange,
  coinReward,
  progression,
  xpGain,
  xpNote,
  xpUnknown = false,
  leveledUpTo,
  battleLog,
}: ResultOverlayProps) {
  const [showLog, setShowLog] = useState(false);
  const resolvedCoin = coinReward === null ? null : (coinReward ?? (won ? 150 : 40));
  const shownCoin = useCountUp(resolvedCoin, 720, 160);
  const shownXp = useCountUp(xpGain ?? null, 640, 260);

  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 70,
        background: won ? 'radial-gradient(circle, rgba(255,227,122,0.85) 0%, rgba(74,46,26,0.72) 100%)' : 'rgba(24, 34, 62, 0.78)',
        backdropFilter: 'blur(5px)',
        WebkitBackdropFilter: 'blur(5px)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 16,
        overflow: 'hidden',
      }}
    >
      {won && (
        <div className={styles.confettiLayer} aria-hidden="true">
          {VICTORY_CONFETTI.map((c, idx) => (
            <span
              key={idx}
              className={styles.confettiPiece}
              style={
                {
                  left: c.left,
                  background: c.color,
                  animationDelay: c.delay,
                  animationDuration: c.duration,
                  '--cf-drift': c.drift,
                } as CSSProperties
              }
            />
          ))}
        </div>
      )}
      <motion.div
        initial={{ scale: 0.84, opacity: 0 }}
        animate={{ scale: 1, opacity: 1 }}
        transition={{ type: 'spring', stiffness: 320, damping: 24 }}
        style={{ position: 'relative', zIndex: 1, width: '100%', maxWidth: 400 }}
      >
        <ParchmentSheet style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10, maxHeight: '92dvh', overflowY: 'auto' }}>
          <RibbonBanner tone={won ? 'victory' : 'defeat'} label={won ? 'あなたの勝ち！' : '敗北…'} />

          <motion.div
            initial={{ scale: 0.78, opacity: 0 }}
            animate={{ scale: 1, opacity: 1 }}
            transition={{ delay: 0.08, type: 'spring', stiffness: 320, damping: 22 }}
            className={`${styles.mascotStage} ${won ? styles.mascotStageWin : styles.mascotStageLoss}`}
          >
            <img
              src={won ? '/assets/v2/renders/result-victory-v2.webp' : '/assets/v2/renders/result-defeat-v2.webp'}
              alt=""
              className={styles.mascotImg}
            />
          </motion.div>

          {rankedChange !== undefined && <RankedPanel change={rankedChange} />}

          <div className={styles.summaryCard}>
            <div className={styles.summaryRow}>
              <span>経過ターン数</span>
              <span className="tabular">{turns}</span>
            </div>
            <div className={styles.summaryRow}>
              <span>城に与えたダメージ</span>
              <span className="tabular">{damageDealt}</span>
            </div>
            <div className={styles.summaryRow}>
              <span>使ったカード</span>
              <span className="tabular">{cardsPlayed}</span>
            </div>
            <div className={styles.summaryRow}>
              <span>倒した魔物</span>
              <span className="tabular">{monstersDefeated}</span>
            </div>
            <div className={`${styles.summaryRow} ${styles.summaryRowDivider}`}>
              <span>獲得コイン</span>
              <span className={`tabular ${styles.rewardAccent}`} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                <PaintedIcon name="coin" size={14} />{shownCoin === null ? '…' : `+${shownCoin}`}
              </span>
            </div>
            {(xpGain !== undefined || xpUnknown) && (
              <div className={styles.summaryRow}>
                <span>獲得経験値</span>
                <span className={`tabular ${styles.xpAccent}`}>{xpUnknown ? '—' : shownXp === null ? '…' : `+${shownXp} XP`}</span>
              </div>
            )}
            {xpNote && (
              <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--cf-ink-muted)', textAlign: 'right' }}>{xpNote}</div>
            )}
          </div>

          {progression && (
            <div
              style={{
                width: '100%',
                background: '#fbf3dc',
                border: '1.5px solid #c9b075',
                borderRadius: 10,
                padding: '8px 12px',
                display: 'flex',
                flexDirection: 'column',
                gap: 4,
                fontSize: 12,
                fontWeight: 900,
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span>{levelLabel(progression)}</span>
                <span className="tabular" style={{ fontSize: 11, color: 'var(--cf-ink-muted)' }}>
                  {xpLabel(progression)}
                </span>
              </div>
              {leveledUpTo != null && (
                <strong style={{ fontSize: 13, color: '#b8860b' }}>レベルアップ！ Lv.{leveledUpTo} になりました</strong>
              )}
              <div style={{ height: 8, borderRadius: 999, background: '#dfca9f', border: '1.5px solid #4a2e1a', boxShadow: 'inset 0 1px 2px rgba(74, 46, 26, 0.22)', overflow: 'hidden' }}>
                <motion.div
                  initial={{ width: 0 }}
                  animate={{
                    width: `${Math.round(xpFraction(progression) * 100)}%`,
                  }}
                  transition={{ delay: 0.28, duration: 0.72, ease: [0.22, 1, 0.36, 1] }}
                  style={{
                    height: '100%',
                    background: 'linear-gradient(90deg, #5b8ef2 0%, #3465cc 100%)',
                    boxShadow: 'inset 0 1px 0 rgba(255, 255, 255, 0.55)',
                  }}
                />
              </div>
            </div>
          )}

          {battleLog && battleLog.length > 0 && (
            <div style={{ width: '100%', display: 'flex', flexDirection: 'column', gap: 4 }}>
              <button
                type="button"
                className={styles.logToggleBtn}
                onClick={() => setShowLog((v) => !v)}
              >
                {showLog ? '▲ バトルログを閉じる' : `▼ バトルログを見る (${battleLog.length}件)`}
              </button>
              <AnimatePresence initial={false}>
                {showLog && (
                  <motion.div
                    key="battle-log-drawer"
                    initial={{ height: 0, opacity: 0 }}
                    animate={{ height: 'auto', opacity: 1 }}
                    exit={{ height: 0, opacity: 0 }}
                    transition={{ duration: 0.2, ease: 'easeOut' }}
                    style={{ width: '100%', overflow: 'hidden' }}
                  >
                    <div
                      style={{
                        width: '100%',
                        maxHeight: 110,
                        overflowY: 'auto',
                        background: '#fbf3dc',
                        border: '1.5px solid #d4bc7d',
                        borderRadius: 8,
                        padding: '6px 8px',
                        fontSize: 11,
                        fontWeight: 700,
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 2,
                      }}
                    >
                      {battleLog.map((line, i) => (
                        <div key={i}>• {line}</div>
                      ))}
                    </div>
                  </motion.div>
                )}
              </AnimatePresence>
            </div>
          )}

          {/* 「もう1回」「ホームへ」は、シートがスクロールしても下に見えたままにする（小さな画面でもすぐ押せるように） */}
          <div className={styles.actions}>
            {debugNote && (
              <div role="status" style={{ fontSize: 12, fontWeight: 900, textAlign: 'center', color: '#a33' }}>
                {debugNote}
              </div>
            )}
            {rematchNote && (
              <div role="status" style={{ fontSize: 12, fontWeight: 900, textAlign: 'center' }}>
                {rematchNote}
              </div>
            )}
            <GameButton variant="primary-gold" size="lg" fullWidth crown disabled={rematchPending || rematchDisabled} onClick={onRematch}>
              {rematchPending ? '相手を待っています…' : rematchDisabled ? '相手が退出しました' : rematchLabel || 'もう1回'}
            </GameButton>
            <GameButton variant="normal-stone" size="sm" fullWidth onClick={onHome}>
              ホームへ
            </GameButton>
          </div>
        </ParchmentSheet>
      </motion.div>
    </div>
  );
}
