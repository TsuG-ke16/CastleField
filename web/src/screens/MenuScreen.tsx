import { useEffect, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { countAllClaimable, useAppStore } from '../stores/useAppStore';
import { runRustWasmBenchmark, type RustBenchmarkResult } from '../engine/wasmAdapter';
import { getShopItemMap, getSkinFilter, getSkinPreviewImage } from '../engine/skinUtils';
import { GameButton } from '../components/ui/GameButton';
import { PaintedIcon, type PaintedIconName } from '../components/ui/PaintedIcon';
import { ParchmentSheet } from '../components/ui/Surfaces';
import { iconFrameImage } from '../components/ui/FramedAvatar';
import { transferApi } from '../engine/rankedClient';
import { FriendsPanel } from './FriendsPanel';
import { AccountPanel } from './menu/AccountPanel';
import { PeriodMissions, usePeriodMissionsOnOpen } from './menu/PeriodMissions';
import { WalletLedger } from './menu/WalletLedger';
import { CardGuideScreen } from './CardGuideScreen';
import { Card3DModal } from '../scene3d/Card3DModal';
import styles from './MenuScreen.module.css';

const SKIN_FILTER_TABS: Array<{ id: 'all' | 'castle' | 'soldier' | 'back' | 'frame'; label: string }> = [
  { id: 'all', label: 'すべて' },
  { id: 'castle', label: '城' },
  { id: 'soldier', label: '兵士' },
  { id: 'back', label: 'カード裏面' },
  { id: 'frame', label: 'フレーム' },
];

const SKIN_SLOT_LABEL: Record<'castle' | 'soldier' | 'back' | 'frame', string> = {
  castle: '城',
  soldier: '兵士',
  back: '裏面',
  frame: 'フレーム',
};

export function MenuScreen({ onOpenSkillTree }: { onOpenSkillTree: () => void }) {
  const {
    muted,
    toggleMute,
    bgmMuted,
    toggleBgmMute,
    volume,
    setVolume,
    mulliganEnabled,
    toggleMulliganEnabled,
    reducedMotion,
    toggleReducedMotion,
    resetTutorial,
    matchHistory,
    engineMode,
    setEngineMode,
    data,
    stats,
    claimedMissions,
    claimMissionReward,
    ownedSkins,
    selectedCastleSkin,
    selectedSoldierSkin,
    selectedBackSkin,
    selectedIconFrame,
    unlockedSkills,
    equipSkin,
    setTab,
    walletMode,
    enableServerWallet,
    disableServerWallet,
    redeemTransferCode,
    onlineServerUrl,
    friendRequestCount,
  } = useAppStore();
  const [walletBusy, setWalletBusy] = useState(false);
  const [missionToast, setMissionToast] = useState<string | null>(null);

  useEffect(() => {
    if (!missionToast) return;
    const timer = window.setTimeout(() => setMissionToast(null), 2800);
    return () => window.clearTimeout(timer);
  }, [missionToast]);
  const [walletNote, setWalletNote] = useState<string | null>(null);
  const [previewBackSkin, setPreviewBackSkin] = useState<{ id: string; name: string } | null>(null);
  const [transferCode, setTransferCode] = useState<{ code: string; expiresAt: number } | null>(null);
  const [codeInput, setCodeInput] = useState('');
  const [transferNote, setTransferNote] = useState<string | null>(null);
  const [subPage, setSubPage] = useState<'main' | 'skins' | 'missions' | 'history' | 'guide' | 'friends' | 'account' | 'catalog'>('main');
  const [skinFilter, setSkinFilter] = useState<'all' | 'castle' | 'soldier' | 'back' | 'frame'>('all');
  const [expandedMatchId, setExpandedMatchId] = useState<string | null>(null);
  const [tutorialResetNote, setTutorialResetNote] = useState(false);
  const [benchBusy, setBenchBusy] = useState(false);
  const [benchResult, setBenchResult] = useState<RustBenchmarkResult | null>(null);
  const [benchError, setBenchError] = useState<string | null>(null);

  const shopMap = getShopItemMap(data);
  usePeriodMissionsOnOpen();
  const claimableMissions = useAppStore(countAllClaimable);

  const skinDisplayName = (sid: string): string => {
    if (sid === 'castle-blue' || sid === 'castle_default') return '標準の城';
    if (sid === 'infantry-blue' || sid === 'soldier_default') return '標準の兵士';
    if (sid === 'card-back' || sid === 'back_default') return '標準裏面';
    return shopMap[sid]?.name || sid;
  };

  const classifySkin = (sid: string): 'castle' | 'soldier' | 'back' | 'frame' => {
    const slot = shopMap[sid]?.slot;
    if (iconFrameImage(sid) !== null || slot === 'iconFrame' || sid.startsWith('frame_')) return 'frame';
    if (slot === 'castle' || sid.includes('castle')) return 'castle';
    if (slot === 'cardBack' || sid.includes('back') || sid.includes('Back')) return 'back';
    return 'soldier';
  };

  const handleRunBench = async () => {
    if (!data || benchBusy) return;
    setBenchBusy(true);
    setBenchError(null);
    try {
      const res = await runRustWasmBenchmark(data, 200, 20261127);
      setBenchResult(res);
    } catch (e) {
      setBenchError(e instanceof Error ? e.message : String(e));
    } finally {
      setBenchBusy(false);
    }
  };

  if (subPage === 'friends') {
    return <FriendsPanel onBack={() => setSubPage('main')} />;
  }

  if (subPage === 'account') {
    return <AccountPanel onBack={() => setSubPage('main')} onDeleted={() => setTransferCode(null)} />;
  }

  if (subPage === 'skins') {
    const filteredSkins = ownedSkins.filter((sid) => skinFilter === 'all' || classifySkin(sid) === skinFilter);

    return (
      <section className={styles.page}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexShrink: 0 }}>
          <GameButton size="sm" variant="normal-stone" onClick={() => setSubPage('main')}>
            ← メニュー
          </GameButton>
          <h1
            style={{
              margin: 0,
              fontSize: 20,
              fontWeight: 900,
              color: '#fffaf0',
              WebkitTextStroke: '3px #4a2e1a',
              paintOrder: 'stroke fill',
              textShadow: '0 2px 0 #4a2e1a',
            }}
          >
            スキン装備
          </h1>
        </div>

        <ParchmentSheet style={{ display: 'flex', flexDirection: 'column', gap: 10, flexShrink: 0 }}>
          <strong style={{ fontSize: 15 }}>現在の装備</strong>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 8, textAlign: 'center', fontSize: 12, fontWeight: 800 }}>
            <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4 }}>
              <div
                style={{
                  width: 76,
                  height: 76,
                  borderRadius: '50%',
                  background: 'radial-gradient(circle at 50% 38%, #ffffff 0%, #f6e7c7 70%, #e2c58a 100%)',
                  border: '1.5px solid rgba(74, 46, 26, 0.4)',
                  boxShadow: 'inset 0 2px 5px rgba(74, 46, 26, 0.16), 0 1px 0 rgba(255, 255, 255, 0.72)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                <img
                  src="/assets/v2/renders/castle-blue-v2.webp"
                  alt="城"
                  style={{
                    width: 60,
                    height: 60,
                    objectFit: 'contain',
                    filter: getSkinFilter(data, selectedCastleSkin, 'blue'),
                  }}
                />
              </div>
              <span>{skinDisplayName(selectedCastleSkin)}</span>
              {selectedCastleSkin !== 'castle-blue' && selectedCastleSkin !== 'castle_default' && (
                <button
                  type="button"
                  onClick={() => equipSkin('castle', 'castle-blue')}
                  style={{ fontSize: 10, fontWeight: 800, padding: '2px 8px', borderRadius: 999, border: '1.5px solid #8a562d', background: '#fffaf0', cursor: 'pointer' }}
                >
                  標準に戻す
                </button>
              )}
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4 }}>
              <div
                style={{
                  width: 76,
                  height: 76,
                  borderRadius: '50%',
                  background: 'radial-gradient(circle at 50% 38%, #ffffff 0%, #f6e7c7 70%, #e2c58a 100%)',
                  border: '1.5px solid rgba(74, 46, 26, 0.4)',
                  boxShadow: 'inset 0 2px 5px rgba(74, 46, 26, 0.16), 0 1px 0 rgba(255, 255, 255, 0.72)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                <img
                  src="/assets/cards/card-infantry.png"
                  alt="兵士"
                  style={{
                    width: 60,
                    height: 60,
                    objectFit: 'contain',
                    filter: getSkinFilter(data, selectedSoldierSkin, 'blue'),
                  }}
                />
              </div>
              <span>{skinDisplayName(selectedSoldierSkin)}</span>
              {selectedSoldierSkin !== 'infantry-blue' && selectedSoldierSkin !== 'soldier_default' && (
                <button
                  type="button"
                  onClick={() => equipSkin('soldier', 'infantry-blue')}
                  style={{ fontSize: 10, fontWeight: 800, padding: '2px 8px', borderRadius: 999, border: '1.5px solid #8a562d', background: '#fffaf0', cursor: 'pointer' }}
                >
                  標準に戻す
                </button>
              )}
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4 }}>
              <div
                style={{
                  width: 76,
                  height: 76,
                  borderRadius: '50%',
                  background: 'radial-gradient(circle at 50% 38%, #ffffff 0%, #f6e7c7 70%, #e2c58a 100%)',
                  border: '1.5px solid rgba(74, 46, 26, 0.4)',
                  boxShadow: 'inset 0 2px 5px rgba(74, 46, 26, 0.16), 0 1px 0 rgba(255, 255, 255, 0.72)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                <img
                  src="/assets/v2/ui/frames/card-back-v2.webp"
                  alt="カード裏面"
                  style={{
                    width: 44,
                    height: 60,
                    objectFit: 'contain',
                    filter: getSkinFilter(data, selectedBackSkin, 'blue'),
                  }}
                />
              </div>
              <span>{skinDisplayName(selectedBackSkin)}</span>
              <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', justifyContent: 'center' }}>
                <button
                  type="button"
                  onClick={() => setPreviewBackSkin({ id: selectedBackSkin, name: skinDisplayName(selectedBackSkin) })}
                  style={{ fontSize: 10, fontWeight: 900, padding: '2px 8px', borderRadius: 999, border: '1.5px solid #2f65d8', background: '#eef5ff', color: '#1d4088', cursor: 'pointer' }}
                >
                  3Dで見る
                </button>
                {selectedBackSkin !== 'card-back' && selectedBackSkin !== 'back_default' && (
                  <button
                    type="button"
                    onClick={() => equipSkin('back', 'card-back')}
                    style={{ fontSize: 10, fontWeight: 800, padding: '2px 8px', borderRadius: 999, border: '1.5px solid #8a562d', background: '#fffaf0', cursor: 'pointer' }}
                  >
                    標準に戻す
                  </button>
                )}
              </div>
            </div>
          </div>
          {selectedIconFrame && (
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', paddingTop: 6, borderTop: '1px dashed #c9b075', fontSize: 12, fontWeight: 800 }}>
              <span>フレーム: {skinDisplayName(selectedIconFrame)}</span>
              <button
                type="button"
                onClick={() => equipSkin('frame', null)}
                style={{ fontSize: 11, fontWeight: 900, padding: '3px 10px', borderRadius: 999, border: '1.5px solid #8a562d', background: '#fffaf0', cursor: 'pointer' }}
              >
                外す
              </button>
            </div>
          )}
        </ParchmentSheet>

        <div role="tablist" aria-label="スキンカテゴリ" style={{ display: 'flex', flexWrap: 'wrap', gap: 6, flexShrink: 0 }}>
          {SKIN_FILTER_TABS.map((f) => (
            <GameButton
              key={f.id}
              size="sm"
              aria-pressed={skinFilter === f.id}
              variant={skinFilter === f.id ? 'selected-royal' : 'normal-stone'}
              onClick={() => setSkinFilter(f.id)}
            >
              {f.label}
            </GameButton>
          ))}
        </div>

        {filteredSkins.length === 0 ? (
          <ParchmentSheet style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10, textAlign: 'center' }}>
            <strong style={{ fontSize: 13 }}>このカテゴリの所持スキンがありません</strong>
            <GameButton size="sm" variant="primary-gold" onClick={() => setTab('shop')}>
              ショップを見る
            </GameButton>
          </ParchmentSheet>
        ) : (
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 8 }}>
            {filteredSkins.map((sid) => {
              const equipKind = classifySkin(sid);
              const equipped =
                (equipKind === 'castle' && selectedCastleSkin === sid) ||
                (equipKind === 'soldier' && selectedSoldierSkin === sid) ||
                (equipKind === 'back' && selectedBackSkin === sid) ||
                (equipKind === 'frame' && selectedIconFrame === sid);
              const previewSrc = iconFrameImage(sid) ?? getSkinPreviewImage(shopMap[sid]?.slot || sid);
              return (
                <ParchmentSheet key={sid} style={{ display: 'flex', flexDirection: 'column', gap: 6, alignItems: 'center' }}>
                  <span style={{ fontSize: 10, fontWeight: 900, padding: '2px 8px', borderRadius: 999, border: '1px solid #8a562d', background: 'linear-gradient(180deg, #f5e5c2 0%, #dfc084 100%)', color: '#4a2e1a' }}>
                    {SKIN_SLOT_LABEL[equipKind]}
                  </span>
                  <div
                    style={{
                      width: 62,
                      height: 62,
                      borderRadius: '50%',
                      background: 'radial-gradient(circle at 50% 38%, #ffffff 0%, #f6e7c7 70%, #e2c58a 100%)',
                      border: '1.5px solid rgba(74, 46, 26, 0.4)',
                      boxShadow: 'inset 0 2px 5px rgba(74, 46, 26, 0.16), 0 1px 0 rgba(255, 255, 255, 0.72)',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                    }}
                  >
                    <img
                      src={previewSrc}
                      alt={skinDisplayName(sid)}
                      style={{
                        width: 46,
                        height: 46,
                        objectFit: 'contain',
                        filter: getSkinFilter(data, sid, 'blue'),
                      }}
                    />
                  </div>
                  <strong style={{ fontSize: 12, textAlign: 'center' }}>{skinDisplayName(sid)}</strong>
                  {equipKind === 'back' && (
                    <GameButton
                      size="sm"
                      fullWidth
                      variant="normal-stone"
                      onClick={() => setPreviewBackSkin({ id: sid, name: skinDisplayName(sid) })}
                    >
                      3Dで見る
                    </GameButton>
                  )}
                  <GameButton
                    size="sm"
                    fullWidth
                    variant={equipped ? 'selected-royal' : 'normal-stone'}
                    onClick={() =>
                      equipKind === 'frame' && equipped ? equipSkin('frame', null) : equipSkin(equipKind, sid)
                    }
                  >
                    {equipped ? '装備中' : '装備する'}
                  </GameButton>
                </ParchmentSheet>
              );
            })}
          </div>
        )}
        {previewBackSkin && (() => {
          const cards = data?.cards || {};
          const entry = cards.knight
            ? { key: 'knight', card: cards.knight }
            : cards.infantry
              ? { key: 'infantry', card: cards.infantry }
              : Object.entries(cards)[0]
                ? { key: Object.entries(cards)[0][0], card: Object.entries(cards)[0][1] }
                : null;
          if (!entry) return null;
          return (
            <Card3DModal
              typeKey={entry.key}
              card={entry.card}
              initialFlipped
              backSkinIdOverride={previewBackSkin.id}
              titleOverride={`${previewBackSkin.name}（3Dプレビュー）`}
              onClose={() => setPreviewBackSkin(null)}
            />
          );
        })()}
      </section>
    );
  }

  if (subPage === 'missions') {
    // ミッションの中身は data/v2/economy.json（サーバーも同じものを読んで確かめる）
    const progressOf: Record<string, number> = {
      always: 1,
      matches: stats.matchesPlayed,
      wins: stats.wins,
      gachaRolls: stats.gachaRolls,
      skins: ownedSkins.length,
      skills: unlockedSkills.length,
    };
    const priorityOf = (done: boolean, claimed: boolean) => (done && !claimed ? 0 : !claimed ? 1 : 2);
    const missions = (data?.economy?.missions || [])
      .map((m) => ({ ...m, cur: progressOf[m.kind] ?? 0 }))
      .sort((a, b) => {
        const pa = priorityOf(a.cur >= a.goal, claimedMissions.includes(a.id));
        const pb = priorityOf(b.cur >= b.goal, claimedMissions.includes(b.id));
        return pa - pb;
      });
    const claimableList = missions.filter((m) => m.cur >= m.goal && !claimedMissions.includes(m.id));
    const claimableCoins = claimableList.reduce((sum, m) => sum + m.reward, 0);
    const completedCount = missions.filter((m) => m.cur >= m.goal).length;
    const winRate = stats.matchesPlayed > 0 ? Math.round((stats.wins / stats.matchesPlayed) * 100) : null;

    return (
      <section className={styles.page}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0, flexWrap: 'wrap' }}>
          <GameButton size="sm" variant="normal-stone" onClick={() => setSubPage('main')}>
            ← メニュー
          </GameButton>
          <h1
            style={{
              margin: 0,
              fontSize: 20,
              fontWeight: 900,
              color: '#fffaf0',
              WebkitTextStroke: '3px #4a2e1a',
              paintOrder: 'stroke fill',
              textShadow: '0 2px 0 #4a2e1a',
            }}
          >
            ランキング・実績ミッション
          </h1>
          {missions.length > 0 && (
            <span className={`${styles.headerPill} tabular`} style={{ marginLeft: 'auto' }}>
              達成 {completedCount}/{missions.length}
            </span>
          )}
        </div>

        <AnimatePresence initial={false}>
          {missionToast && (
            <motion.div
              key={missionToast}
              role="status"
              initial={{ opacity: 0, y: -6, scale: 0.98 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: -4, scale: 0.98 }}
              transition={{ type: 'spring', stiffness: 420, damping: 30 }}
              style={{
                flexShrink: 0,
                padding: '7px 12px',
                borderRadius: 12,
                background: 'linear-gradient(180deg, #fffef5 0%, #fae5a8 100%)',
                border: '1.5px solid #c99a3e',
                boxShadow: 'inset 0 1px 0 #ffffff, 0 2px 6px rgba(74, 46, 26, 0.16)',
                fontSize: 12,
                fontWeight: 900,
                color: '#4a2e1a',
                textAlign: 'center',
              }}
            >
              {missionToast}
            </motion.div>
          )}
        </AnimatePresence>

        <ParchmentSheet style={{ display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: 8, textAlign: 'center', flexShrink: 0 }}>
          <div className={styles.statCell}>
            <div style={{ fontSize: 11, fontWeight: 800, color: 'var(--cf-ink-muted)' }}>総試合</div>
            <div style={{ fontSize: 18, fontWeight: 900 }} className="tabular">{stats.matchesPlayed}</div>
          </div>
          <div className={styles.statCell}>
            <div style={{ fontSize: 11, fontWeight: 800, color: 'var(--cf-ink-muted)' }}>勝利</div>
            <div style={{ fontSize: 18, fontWeight: 900 }} className="tabular">
              {stats.wins}
              {winRate !== null && (
                <span style={{ fontSize: 10, fontWeight: 800, color: 'var(--cf-ink-muted)', marginLeft: 3 }}>
                  ({winRate}%)
                </span>
              )}
            </div>
          </div>
          <div className={styles.statCell}>
            <div style={{ fontSize: 11, fontWeight: 800, color: 'var(--cf-ink-muted)' }}>ガチャ</div>
            <div style={{ fontSize: 18, fontWeight: 900 }} className="tabular">{stats.gachaRolls}</div>
          </div>
          <div className={styles.statCell}>
            <div style={{ fontSize: 11, fontWeight: 800, color: 'var(--cf-ink-muted)' }}>プレイ札</div>
            <div style={{ fontSize: 18, fontWeight: 900 }} className="tabular">{stats.cardsPlayed}</div>
          </div>
        </ParchmentSheet>

        {claimableList.length >= 2 && (
          <div style={{ flexShrink: 0 }}>
            <GameButton
              variant="primary-gold"
              size="md"
              fullWidth
              crown
              onClick={() => {
                for (const m of claimableList) claimMissionReward(m.id, m.reward);
                setMissionToast(`+${claimableCoins.toLocaleString()} コインをまとめて受け取りました！（${claimableList.length}件）`);
              }}
            >
              まとめて受け取る（+{claimableCoins} コイン / {claimableList.length}件）
            </GameButton>
          </div>
        )}

        {walletMode === 'server' && <PeriodMissions onClaimed={setMissionToast} />}
        {walletMode === 'server' && <div className={styles.sectionPill}>1回きりのミッション</div>}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, flexShrink: 0 }}>
          {missions.map((m) => {
            const done = m.cur >= m.goal;
            const claimed = claimedMissions.includes(m.id);
            const claimable = done && !claimed;
            const pct = Math.min(100, Math.round((m.cur / m.goal) * 100));
            return (
              <ParchmentSheet
                key={m.id}
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 6,
                  opacity: claimed ? 0.72 : 1,
                  boxShadow: claimable ? '0 0 0 2px #f2b728, 0 4px 12px rgba(242, 183, 40, 0.28)' : undefined,
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                  <strong style={{ fontSize: 13 }}>{m.title}</strong>
                  <span style={{ fontSize: 12, fontWeight: 900 }} className="tabular">
                    {Math.min(m.cur, m.goal)}/{m.goal}
                  </span>
                </div>
                <div style={{ height: 8, borderRadius: 999, background: '#e2cfa4', border: '1.5px solid #4a2e1a', boxShadow: 'inset 0 1px 2px rgba(74, 46, 26, 0.22)', overflow: 'hidden' }}>
                  <div
                    style={{
                      width: `${pct}%`,
                      height: '100%',
                      background: done
                        ? 'linear-gradient(90deg, #62cc75 0%, #3a944b 100%)'
                        : 'linear-gradient(90deg, #5b8ef2 0%, #3465cc 100%)',
                      boxShadow: 'inset 0 1px 0 rgba(255, 255, 255, 0.5)',
                    }}
                  />
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12, fontWeight: 800 }} className="tabular">
                    <span>報酬:</span>
                    <PaintedIcon name="coin" size={14} />
                    <span>{m.reward.toLocaleString()}</span>
                  </span>
                  <GameButton
                    size="sm"
                    variant={claimed ? 'normal-stone' : done ? 'primary-gold' : 'normal-stone'}
                    disabled={!done || claimed}
                    onClick={() => {
                      claimMissionReward(m.id, m.reward);
                      setMissionToast(`「${m.title}」の報酬 +${m.reward.toLocaleString()} コインを受け取りました！`);
                    }}
                  >
                    {claimed ? '受取済み' : done ? '報酬を受け取る' : '未達成'}
                  </GameButton>
                </div>
              </ParchmentSheet>
            );
          })}
        </div>
      </section>
    );
  }

  if (subPage === 'catalog') {
    return <CardGuideScreen onBack={() => setSubPage('main')} />;
  }

  if (subPage === 'guide') {
    return (
      <section className={styles.page}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexShrink: 0 }}>
          <GameButton size="sm" variant="normal-stone" onClick={() => setSubPage('main')}>
            ← メニュー
          </GameButton>
          <h1
            style={{
              margin: 0,
              fontSize: 20,
              fontWeight: 900,
              color: '#fffaf0',
              WebkitTextStroke: '3px #4a2e1a',
              paintOrder: 'stroke fill',
              textShadow: '0 2px 0 #4a2e1a',
            }}
          >
            遊び方ガイド
          </h1>
        </div>

        <ParchmentSheet style={{ display: 'flex', flexDirection: 'column', gap: 8, flexShrink: 0 }}>
          <div className={styles.guideHead}>
            <span className={styles.guideBadge}>1</span>
            <span>勝利条件と基本ターン</span>
          </div>
          <p style={{ margin: 0, fontSize: 13, fontWeight: 700, lineHeight: 1.65 }}>
            左・中央・右の3本の道に兵士を送り込み、相手の城HP（初期60）を0にした方の勝ちです。カードはタップまたは上方向スワイプで発動できます。
          </p>
        </ParchmentSheet>

        <ParchmentSheet style={{ display: 'flex', flexDirection: 'column', gap: 8, flexShrink: 0 }}>
          <div className={styles.guideHead}>
            <span className={styles.guideBadge}>2</span>
            <span>属性4すくみ相性</span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-around', padding: '6px 0' }}>
            <div style={{ textAlign: 'center', fontSize: 12, fontWeight: 900 }}>
              <div className={`${styles.elemWell} ${styles.elemFire}`}>
                <PaintedIcon name="fire" size={28} />
              </div>
              <div>火</div>
            </div>
            <span style={{ fontWeight: 900 }}>→</span>
            <div style={{ textAlign: 'center', fontSize: 12, fontWeight: 900 }}>
              <div className={`${styles.elemWell} ${styles.elemWind}`}>
                <PaintedIcon name="wind" size={28} />
              </div>
              <div>風</div>
            </div>
            <span style={{ fontWeight: 900 }}>→</span>
            <div style={{ textAlign: 'center', fontSize: 12, fontWeight: 900 }}>
              <div className={`${styles.elemWell} ${styles.elemEarth}`}>
                <PaintedIcon name="earth" size={28} />
              </div>
              <div>土</div>
            </div>
            <span style={{ fontWeight: 900 }}>→</span>
            <div style={{ textAlign: 'center', fontSize: 12, fontWeight: 900 }}>
              <div className={`${styles.elemWell} ${styles.elemWater}`}>
                <PaintedIcon name="water" size={28} />
              </div>
              <div>水</div>
            </div>
            <span style={{ fontWeight: 900 }}>→ 火</span>
          </div>
          <p style={{ margin: 0, fontSize: 12, fontWeight: 700 }}>
            有利属性の相手に対して攻撃力にボーナスが乗ります。ステージごとの属性強化も活用しましょう。
          </p>
        </ParchmentSheet>

        <ParchmentSheet style={{ display: 'flex', flexDirection: 'column', gap: 8, flexShrink: 0 }}>
          <div className={styles.guideHead}>
            <span className={styles.guideBadge}>3</span>
            <span>合成進化と防御カード</span>
          </div>
          <p style={{ margin: 0, fontSize: 13, fontWeight: 700, lineHeight: 1.65 }}>
            同じカードを2枚選ぶと「合成」で上位レアカードに進化できます（「適応」はどのカードとも合成可能）。「反射」「身代わり」などの防御カードは相手の直接攻撃時に割り込んで発動します。
          </p>
        </ParchmentSheet>

        <ParchmentSheet style={{ display: 'flex', flexDirection: 'column', gap: 8, flexShrink: 0 }}>
          <div className={styles.guideHead}>
            <span className={styles.guideBadge}>4</span>
            <span>友達と対戦（合言葉 / 同じ端末）</span>
          </div>
          <p style={{ margin: 0, fontSize: 13, fontWeight: 700, lineHeight: 1.65 }}>
            「同じ端末」なら1台のスマホを交互に受け渡して対戦でき、「合言葉対戦」では Rust サーバー経由で離れた友達とリアルタイム同期対戦が可能です。
          </p>
        </ParchmentSheet>

        <ParchmentSheet style={{ display: 'flex', flexDirection: 'column', gap: 8, flexShrink: 0 }}>
          <div className={styles.guideHead}>
            <span className={styles.guideBadge}>5</span>
            <span>マイデッキ編成と共有コード（CF2-）</span>
          </div>
          <p style={{ margin: 0, fontSize: 13, fontWeight: 700, lineHeight: 1.65 }}>
            デッキ画面では4つのマイデッキ枠に名前を付けてコスト上限100以内で編成できます。「採用中のみ」やレア度で絞り込みでき、「共有コード」から現在のデッキを `CF2-` コードとしてコピー・友達の枠へ読み込みできます。
          </p>
        </ParchmentSheet>

        <ParchmentSheet style={{ display: 'flex', flexDirection: 'column', gap: 8, flexShrink: 0 }}>
          <div className={styles.guideHead}>
            <span className={styles.guideBadge}>6</span>
            <span>省エネ描画とキーボード操作</span>
          </div>
          <p style={{ margin: 0, fontSize: 13, fontWeight: 700, lineHeight: 1.65 }}>
            バトル中の「対戦メニュー」やメインメニューから「3D / 2D省エネ」や効果音・BGM、さらに「動きを減らす」を切り替えられます。PCでは数字キー `1`〜`9` で手札選択、`Space` / `Enter` でターン終了、`Esc` でメニュー開閉ができます。
          </p>
        </ParchmentSheet>
      </section>
    );
  }

  if (subPage === 'history') {
    return (
      <section className={styles.page} aria-label="戦績・対戦履歴">
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexShrink: 0 }}>
          <GameButton size="sm" variant="normal-stone" onClick={() => setSubPage('main')}>
            ← メニュー
          </GameButton>
          <h1 className={styles.title}>対戦履歴（直近12戦）</h1>
        </div>

        {matchHistory.length === 0 ? (
          <ParchmentSheet style={{ textAlign: 'center', fontWeight: 800, fontSize: 13 }}>
            まだ対戦履歴がありません。バトルを終えると自動で記録されます。
          </ParchmentSheet>
        ) : (
          matchHistory.map((m) => {
            const expanded = expandedMatchId === m.id;
            const stageName = (data?.stages?.[m.stage]?.name || m.stage || '草原').split('（')[0];
            return (
              <ParchmentSheet key={m.id} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <span className={m.won ? styles.outcomeWin : styles.outcomeLoss}>
                      {m.won ? '勝利' : '敗北'}
                    </span>
                    <strong style={{ fontSize: 13 }}>
                      {stageName} / {m.deckLabel}
                    </strong>
                  </div>
                  <span style={{ fontSize: 11, fontWeight: 700, color: 'var(--cf-ink-muted)' }}>
                    {new Date(m.at).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })}
                  </span>
                </div>
                <div style={{ fontSize: 12, fontWeight: 800, display: 'flex', gap: 10, flexWrap: 'wrap' }} className="tabular">
                  <span>{m.turns}周</span>
                  <span>与ダメ {m.damageDealt}</span>
                  <span>札 {m.cardsPlayed}枚</span>
                  <span>魔物撃破 {m.monstersDefeated}</span>
                </div>
                {m.log.length > 0 && (
                  <button
                    type="button"
                    className={styles.logToggleBtn}
                    onClick={() => setExpandedMatchId(expanded ? null : m.id)}
                  >
                    {expanded ? '▲ バトルログを閉じる' : `▼ バトルログを見る (${m.log.length}件)`}
                  </button>
                )}
                {expanded && (
                  <div
                    style={{
                      maxHeight: 150,
                      overflowY: 'auto',
                      background: '#fbf3dc',
                      border: '1.5px solid #d4bc7d',
                      borderRadius: 8,
                      padding: 6,
                      fontSize: 11,
                      fontWeight: 700,
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 3,
                    }}
                  >
                    {m.log.map((line, i) => (
                      <div key={i}>{line}</div>
                    ))}
                  </div>
                )}
              </ParchmentSheet>
            );
          })
        )}
      </section>
    );
  }

  const menuRows: Array<{ label: string; desc: string; icon: PaintedIconName; badge?: string; action: () => void }> = [
    { label: 'スキン装備', desc: '持っている見た目を城や兵士に装備する', icon: 'skin', action: () => setSubPage('skins') },
    { label: 'スキル作戦図（200種）', desc: 'クラシックモードのスキルツリーを編集', icon: 'crown', action: onOpenSkillTree },
    {
      label: 'ランキング・実績ミッション',
      desc: '戦績確認とミッション報酬（コイン獲得）',
      icon: 'ranking',
      badge: claimableMissions > 0 ? `受取可 ${claimableMissions}件` : undefined,
      action: () => setSubPage('missions'),
    },
    { label: 'フレンド', desc: 'フレンドコードで申請・承認・ブロック（サーバーが必要）', icon: 'friend', badge: friendRequestCount > 0 ? `申請 ${friendRequestCount}件` : undefined, action: () => setSubPage('friends') },
    { label: 'アカウント', desc: 'プロフィール・公開設定・データの書き出し・アカウントの削除', icon: 'friend', action: () => setSubPage('account') },
    { label: '戦績・対戦履歴', desc: `直近のバトル結果とログを確認（${matchHistory.length}件）`, icon: 'mission', action: () => setSubPage('history') },
    { label: '図鑑', desc: 'カード・魔物のくわしい説明、ストーリー、排出率', icon: 'catalog', action: () => setSubPage('catalog') },
    { label: '遊び方ガイド', desc: '属性相性と城攻め・合成の基本ルール', icon: 'help', action: () => setSubPage('guide') },
  ];

  return (
    <section className={styles.page} aria-label="王国メニュー">
      <div className={styles.headerRow}>
        <h1 className={styles.title}>王国メニュー</h1>
        <span className={`${styles.headerPill} tabular`}>
          {stats.wins}勝 ・ スキン {ownedSkins.length}種
        </span>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <div className={styles.sectionPill}>自分の王国</div>
        <ParchmentSheet style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {menuRows.map((row) => (
            <button key={row.label} type="button" className={styles.menuRow} onClick={row.action}>
              <span className={styles.iconWell}>
                <PaintedIcon name={row.icon} size={30} />
              </span>
              <div style={{ flex: 1 }}>
                <div style={{ fontSize: 14, fontWeight: 900 }}>{row.label}</div>
                <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--cf-ink-muted)' }}>{row.desc}</div>
              </div>
              {row.badge && (
                <span
                  style={{
                    padding: '2px 8px',
                    borderRadius: 999,
                    background: '#de4f46',
                    border: '1.5px solid #ffd98a',
                    color: '#fffaf0',
                    fontSize: 11,
                    fontWeight: 900,
                    flexShrink: 0,
                  }}
                >
                  {row.badge}
                </span>
              )}
              <PaintedIcon name="arrow" size={16} />
            </button>
          ))}
        </ParchmentSheet>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <div className={styles.sectionPill}>お財布（コイン・所持品）</div>
        <ParchmentSheet style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ fontSize: 13, fontWeight: 800, lineHeight: 1.6 }}>
            {walletMode === 'server'
              ? 'サーバーに保存しています（この端末のゲスト登録にひもづきます）。'
              : 'この端末に保存しています。サーバーに保存すると、コインと所持品を書きかえられなくなります。'}
          </div>
          {walletMode !== 'server' && (
            <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--cf-ink-muted)', lineHeight: 1.5 }}>
              切りかえると、この端末のスキンはサーバーに移ります（1回だけ。ランク報酬は除く）。コインはサーバーの初期値から始まります。マイデッキもサーバーに保存されます（この端末にも残ります）。CPU対戦の報酬は1日{data?.economy?.matchReward.dailyLimit ?? 10}回までです。レベルはサーバーの値になります（オンライン対戦の経験値だけで上がります）。別の端末へは、下の引き継ぎコードで移せます。
            </div>
          )}
          <GameButton
            size="sm"
            fullWidth
            variant={walletMode === 'server' ? 'normal-stone' : 'primary-gold'}
            disabled={walletBusy}
            onClick={async () => {
              if (walletMode === 'server') {
                disableServerWallet();
                setWalletNote('この端末の保存に戻しました（サーバーの記録は残ります）');
                return;
              }
              setWalletBusy(true);
              const r = await enableServerWallet();
              setWalletBusy(false);
              setWalletNote(r.ok ? 'サーバーに保存するようにしました' : r.reason || '切りかえられませんでした');
            }}
          >
            {walletBusy ? '切りかえ中…' : walletMode === 'server' ? 'この端末の保存に戻す' : 'サーバーに保存する'}
          </GameButton>
          {walletNote && <div style={{ fontSize: 12, fontWeight: 800 }}>{walletNote}</div>}
          {walletMode === 'server' && <WalletLedger />}

          <div style={{ borderTop: '1.5px dashed #c9b075', paddingTop: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
            <strong style={{ fontSize: 13 }}>別の端末へ引き継ぐ</strong>
            <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--cf-ink-muted)', lineHeight: 1.5 }}>
              今の端末でコードを出し、新しい端末で入れると、サーバーのお財布とランクの続きから遊べます。コードは24時間・1回だけ。使うと、元の端末では続きを遊べなくなります。
            </div>
            {transferCode ? (
              <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 2 }}>
                <span
                  className="tabular"
                  style={{ fontSize: 24, fontWeight: 900, letterSpacing: 3, userSelect: 'all' }}
                  aria-label="引き継ぎコード"
                >
                  {transferCode.code.slice(0, 5)}-{transferCode.code.slice(5)}
                </span>
                <span style={{ fontSize: 11, fontWeight: 700 }}>
                  {new Date(transferCode.expiresAt).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })} まで有効
                </span>
              </div>
            ) : (
              <GameButton
                size="sm"
                fullWidth
                onClick={async () => {
                  setTransferNote(null);
                  try {
                    const r = await transferApi.issue(onlineServerUrl);
                    if (r.ok && r.code && r.expiresAt) setTransferCode({ code: r.code, expiresAt: r.expiresAt });
                    else setTransferNote(r.reason || 'コードを出せませんでした');
                  } catch (e) {
                    setTransferNote(e instanceof Error ? e.message : String(e));
                  }
                }}
              >
                引き継ぎコードを出す
              </GameButton>
            )}
            <div style={{ display: 'flex', gap: 6 }}>
              <input
                type="text"
                inputMode="text"
                autoCapitalize="characters"
                placeholder="コードを入れる（例 ABCDE-FGH23）"
                aria-label="引き継ぎコードを入れる"
                value={codeInput}
                maxLength={16}
                onChange={(e) => setCodeInput(e.target.value)}
                className={styles.codeInput}
              />
              <GameButton
                size="sm"
                variant="primary-gold"
                disabled={codeInput.replace(/[^a-zA-Z0-9]/g, '').length < 10}
                onClick={async () => {
                  const r = await redeemTransferCode(codeInput);
                  setTransferNote(r.ok ? '引き継ぎました。サーバーのお財布で続きから遊べます' : r.reason || '引き継げませんでした');
                  if (r.ok) setCodeInput('');
                }}
              >
                引き継ぐ
              </GameButton>
            </div>
            {transferNote && <div style={{ fontSize: 12, fontWeight: 800 }}>{transferNote}</div>}
          </div>
        </ParchmentSheet>

        <div className={styles.sectionPill}>環境・外遊び設定</div>
        <ParchmentSheet style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div className={styles.settingRow}>
            <div style={{ fontSize: 14, fontWeight: 900 }}>サウンド効果音</div>
            <GameButton
              size="sm"
              variant={muted ? 'danger-ruby' : 'selected-royal'}
              onClick={toggleMute}
            >
              {muted ? 'ミュート中' : 'ON'}
            </GameButton>
          </div>

          <div className={styles.settingRow}>
            <div style={{ fontSize: 14, fontWeight: 900 }}>BGM（音楽）</div>
            <GameButton
              size="sm"
              variant={bgmMuted || muted ? 'danger-ruby' : 'selected-royal'}
              disabled={muted}
              onClick={toggleBgmMute}
            >
              {muted ? '全体ミュート中' : bgmMuted ? 'OFF' : 'ON'}
            </GameButton>
          </div>

          <div className={styles.settingRow} style={{ gap: 10 }}>
            <div style={{ fontSize: 14, fontWeight: 900 }}>マスター音量 ({Math.round(volume * 100)}%)</div>
            <input
              type="range"
              min={0}
              max={100}
              value={Math.round(volume * 100)}
              aria-label="マスター音量"
              onChange={(e) => setVolume(Number(e.target.value) / 100)}
              style={{ width: 130, height: 44, accentColor: '#3465cc' }}
            />
          </div>

          <div className={styles.settingRow}>
            <div>
              <div style={{ fontSize: 14, fontWeight: 900 }}>初期手札マリガン</div>
              <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--cf-ink-muted)' }}>
                開始時に1回だけ手札を引き直せます
              </div>
            </div>
            <GameButton
              size="sm"
              variant={mulliganEnabled ? 'selected-royal' : 'normal-stone'}
              onClick={toggleMulliganEnabled}
            >
              {mulliganEnabled ? 'ON' : 'OFF'}
            </GameButton>
          </div>

          <div className={styles.settingRow}>
            <div>
              <div style={{ fontSize: 14, fontWeight: 900 }}>動きを減らす（酔い・省エネ）</div>
              <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--cf-ink-muted)' }}>
                画面揺れや強い点滅演出を抑えます
              </div>
            </div>
            <GameButton
              size="sm"
              variant={reducedMotion ? 'selected-royal' : 'normal-stone'}
              onClick={toggleReducedMotion}
            >
              {reducedMotion ? 'ON' : 'OFF'}
            </GameButton>
          </div>

          <div className={styles.settingRow}>
            <div>
              <div style={{ fontSize: 14, fontWeight: 900 }}>初回バトルヒント</div>
              <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--cf-ink-muted)' }}>
                {tutorialResetNote ? '次回のバトルでヒントを再表示します' : 'カード出し方・ターン終了ヒントをもう一度見る'}
              </div>
            </div>
            <GameButton
              size="sm"
              variant="normal-stone"
              onClick={() => {
                resetTutorial();
                setTutorialResetNote(true);
              }}
            >
              再表示
            </GameButton>
          </div>

          <div className={styles.settingRow}>
            <div>
              <div style={{ fontSize: 14, fontWeight: 900 }}>ゲームエンジン（計算コア）</div>
              <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--cf-ink-muted)' }}>
                Rust WebAssembly（標準）／ JS互換フォールバック
              </div>
            </div>
            <div style={{ display: 'flex', gap: 6 }}>
              <GameButton
                size="sm"
                variant={engineMode === 'rust-wasm' ? 'selected-royal' : 'normal-stone'}
                onClick={() => setEngineMode('rust-wasm')}
              >
                🦀 Rust WASM
              </GameButton>
              <GameButton
                size="sm"
                variant={engineMode === 'js-legacy' ? 'selected-royal' : 'normal-stone'}
                onClick={() => setEngineMode('js-legacy')}
              >
                JS
              </GameButton>
            </div>
          </div>

          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
              paddingTop: 6,
              borderTop: '1px dashed #d3be86',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
              <div>
                <div style={{ fontSize: 14, fontWeight: 900 }}>Rust WASM 200試合ベンチマーク</div>
                <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--cf-ink-muted)' }}>
                  AI同士の200試合フル対戦をブラウザ内WASMで計測
                </div>
              </div>
              <GameButton
                size="sm"
                variant="primary-gold"
                disabled={benchBusy || !data}
                onClick={handleRunBench}
              >
                {benchBusy ? '計測中…' : 'Rust 200試合ベンチマーク実行'}
              </GameButton>
            </div>

            {benchResult && (
              <div
                style={{
                  fontSize: 12,
                  fontWeight: 800,
                  padding: '8px 10px',
                  borderRadius: 10,
                  background: '#fbf3dc',
                  border: '1px solid #d4bc7d',
                }}
                className="tabular"
              >
                完了 {benchResult.elapsedMs.toFixed(1)} ms ・ P1勝 {benchResult.p1Wins} / P2勝{' '}
                {benchResult.p2Wins}（引分 {benchResult.draws}）・ 平均 {benchResult.avgTurns.toFixed(1)} ターン
              </div>
            )}
            {benchError && (
              <div style={{ fontSize: 12, fontWeight: 800, color: '#a52a2a' }}>
                計測エラー: {benchError}
              </div>
            )}
          </div>
        </ParchmentSheet>
      </div>
    </section>
  );
}
