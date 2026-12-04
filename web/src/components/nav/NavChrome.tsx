import { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { countAllClaimable, resolveProgression, useAppStore } from '../../stores/useAppStore';
import { xpFraction } from '../../engine/progression';
import { FramedAvatar } from '../ui/FramedAvatar';
import type { AppTab } from '../../engine/types';
import { PaintedIcon, type PaintedIconName } from '../ui/PaintedIcon';
import { RoundButton } from '../ui/GameButton';
import styles from './NavChrome.module.css';

const NAV_ITEMS: Array<{ id: AppTab; label: string; icon: PaintedIconName }> = [
  { id: 'deck', label: 'デッキ', icon: 'deck' },
  { id: 'gacha', label: 'ガチャ', icon: 'gacha' },
  { id: 'battle', label: 'バトル', icon: 'battle' },
  { id: 'shop', label: 'ショップ', icon: 'shop' },
  { id: 'menu', label: 'メニュー', icon: 'settings' },
];

export function TopBar({
  onOpenNotice,
  onOpenProfile,
}: {
  onOpenNotice?: () => void;
  onOpenProfile?: () => void;
}) {
  const store = useAppStore();
  const { coins, setTab, playerName, avatarCardType, selectedIconFrame, walletMode, serverProgress } = store;
  const prog = resolveProgression(store);
  const xpPct = Math.round(xpFraction(prog) * 100);
  const rewardCount = walletMode === 'server' ? (serverProgress?.rewards.length ?? 0) : 0;

  const prevCoinsRef = useRef(coins);
  const [coinDelta, setCoinDelta] = useState<{ id: number; diff: number } | null>(null);
  const deltaSeqRef = useRef(0);

  useEffect(() => {
    const diff = coins - prevCoinsRef.current;
    prevCoinsRef.current = coins;
    if (diff === 0) return;
    const id = ++deltaSeqRef.current;
    setCoinDelta({ id, diff });
    const timer = window.setTimeout(() => {
      setCoinDelta((cur) => (cur?.id === id ? null : cur));
    }, 1500);
    return () => window.clearTimeout(timer);
  }, [coins]);

  return (
    <header className={styles.topBar}>
      <button
        type="button"
        className={styles.profilePill}
        onClick={onOpenProfile}
        aria-label={rewardCount > 0 ? `プレイヤープロフィール（受け取れるレベル報酬 ${rewardCount}件）` : 'プレイヤープロフィール'}
      >
        {rewardCount > 0 && <span className={styles.levelBadge} aria-hidden="true">{rewardCount}</span>}
        {/* 枠はアイコンより大きいので、付けているときは名前とのあいだを空ける */}
        <span style={{ display: 'inline-flex', margin: selectedIconFrame ? '0 10px 0 6px' : 0 }}>
          <FramedAvatar cardType={avatarCardType} frameId={selectedIconFrame} size={38} className={styles.avatar} />
        </span>
        <div className={styles.playerMeta}>
          <span className={styles.playerName}>{playerName}</span>
          <span className={styles.playerRank}>Lv.{prog.level} {prog.title}</span>
          <span className={styles.xpMiniTrack} aria-hidden="true">
            <span className={styles.xpMiniFill} style={{ width: `${xpPct}%` }} />
          </span>
        </div>
      </button>

      <div className={styles.rightGroup}>
        <div className={styles.coinWrap}>
          <motion.button
            key={coinDelta?.id ?? 0}
            type="button"
            className={`${styles.coinChip} tabular`}
            initial={coinDelta ? { scale: 1.12 } : false}
            animate={{ scale: 1 }}
            transition={{ type: 'spring', stiffness: 420, damping: 24 }}
            onClick={() => setTab('shop')}
            aria-label="所持コイン・ショップへ"
          >
            <PaintedIcon name="coin" size={18} />
            <span>{coins.toLocaleString()}</span>
          </motion.button>
          <AnimatePresence>
            {coinDelta && (
              <motion.span
                key={coinDelta.id}
                aria-hidden="true"
                className={`${styles.coinDelta} ${coinDelta.diff > 0 ? styles.coinDeltaPos : styles.coinDeltaNeg} tabular`}
                initial={{ opacity: 0, y: -4, scale: 0.85 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: 6, scale: 0.9 }}
                transition={{ duration: 0.22, ease: 'easeOut' }}
              >
                {coinDelta.diff > 0 ? `+${coinDelta.diff.toLocaleString()}` : coinDelta.diff.toLocaleString()}
              </motion.span>
            )}
          </AnimatePresence>
        </div>
        <RoundButton tone="stone" onClick={onOpenNotice} aria-label="お知らせ">
          <PaintedIcon name="bell" size={22} />
        </RoundButton>
      </div>
    </header>
  );
}

export function BottomNav() {
  const { tab, setTab, friendRequestCount } = useAppStore();
  const claimableMissions = useAppStore(countAllClaimable);

  return (
    <nav className={styles.bottomDock} aria-label="メインナビゲーション">
      {NAV_ITEMS.map((item) => {
        const active = tab === item.id;
        const badgeCount = item.id === 'menu' ? claimableMissions + friendRequestCount : 0;
        return (
          <button
            key={item.id}
            type="button"
            aria-current={active ? 'page' : undefined}
            className={`${styles.navTab} ${active ? styles.navTabActive : ''}`}
            onClick={() => setTab(item.id)}
          >
            <PaintedIcon name={item.icon} size={24} />
            <span>{item.label}</span>
            {badgeCount > 0 && (
              <span className={styles.badge} aria-label={`受取可能な報酬・フレンド申請 ${badgeCount}件`}>
                {badgeCount}
              </span>
            )}
          </button>
        );
      })}
    </nav>
  );
}
