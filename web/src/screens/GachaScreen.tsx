import { useMemo, useRef, useState } from 'react';
import { motion } from 'motion/react';
import { useAppStore } from '../stores/useAppStore';
import { getShopItemMap, getSkinFilter, getSkinPreviewImage } from '../engine/skinUtils';
import { GachaChestView } from '../scene3d/GachaChestView';
import { Card3DModal } from '../scene3d/Card3DModal';
import { GameButton, RoundButton } from '../components/ui/GameButton';
import { PaintedIcon } from '../components/ui/PaintedIcon';
import { ParchmentSheet, RibbonBanner } from '../components/ui/Surfaces';
import { iconFrameImage } from '../components/ui/FramedAvatar';
import { displayRates, gachaPool as poolFromShop, parseGachaRules, RARITY_LABEL } from '../engine/gachaRules';
import { ServerGachaHistory } from './menu/ServerGachaHistory';
import styles from './GachaScreen.module.css';

type GachaRewardItem = { id: string; name: string; rarity: string; isNew: boolean };

const SHOWCASE_FILTERS: Array<{ id: 'all' | 'legendary' | 'epic' | 'rare' | 'uncommon'; label: string }> = [
  { id: 'all', label: 'すべて' },
  { id: 'legendary', label: 'UR' },
  { id: 'epic', label: 'SR' },
  { id: 'rare', label: 'R' },
  { id: 'uncommon', label: 'UC' },
];

export function GachaScreen() {
  const {
    data,
    coins,
    points,
    pityCount,
    quality,
    gachaHistory,
    ownedSkins,
    selectedCastleSkin,
    selectedSoldierSkin,
    selectedBackSkin,
    selectedIconFrame,
    equipSkin,
    rollGacha,
    walletMode,
  } = useAppStore();
  const [busy, setBusy] = useState(false);
  const [opening, setOpening] = useState(false);
  const [openingRarity, setOpeningRarity] = useState<string>('common');
  const [rewards, setRewards] = useState<GachaRewardItem[] | null>(null);
  const [subModal, setSubModal] = useState<'none' | 'showcase' | 'rates' | 'history'>('none');
  const [showcaseRarity, setShowcaseRarity] = useState<'all' | 'legendary' | 'epic' | 'rare' | 'uncommon'>('all');
  const [previewBackSkin, setPreviewBackSkin] = useState<{ id: string; name: string } | null>(null);

  const sampleCardEntry = useMemo(() => {
    const cards = data?.cards || {};
    if (cards.knight) return { key: 'knight', card: cards.knight };
    if (cards.infantry) return { key: 'infantry', card: cards.infantry };
    const first = Object.entries(cards)[0];
    return first ? { key: first[0], card: first[1] } : null;
  }, [data]);
  const openTimerRef = useRef<number | null>(null);
  const pendingRewardsRef = useRef<GachaRewardItem[] | null>(null);

  const shopMap = useMemo(() => getShopItemMap(data), [data]);

  const gachaPool = useMemo(() => {
    // 景品は引くときと同じ決まり（バナーの includePriced・world）で決める
    const ids = new Set(poolFromShop(data?.shop, parseGachaRules(data?.gacha)).map((x) => x.id));
    return Object.entries(shopMap).filter(([id]) => ids.has(id));
  }, [shopMap, data]);

  const ownedInPool = useMemo(
    () => gachaPool.filter(([id]) => ownedSkins.includes(id)).length,
    [gachaPool, ownedSkins]
  );

  const filteredShowcase = useMemo(
    () => gachaPool.filter(([, it]) => showcaseRarity === 'all' || (it.rarity || 'common') === showcaseRarity),
    [gachaPool, showcaseRarity]
  );

  const getEquipKind = (id: string): 'castle' | 'soldier' | 'back' | 'frame' | null => {
    const slot = String(shopMap[id]?.slot || shopMap[id]?.category || '');
    if (iconFrameImage(id) !== null || slot === 'iconFrame' || id.startsWith('frame_')) return 'frame';
    if (slot === 'castle' || id.startsWith('castle')) return 'castle';
    if (slot === 'cardBack' || id.includes('back')) return 'back';
    if (slot === 'unit' || id.startsWith('unit')) return 'soldier';
    return null;
  };

  const isSkinEquipped = (id: string, kind: 'castle' | 'soldier' | 'back' | 'frame' | null): boolean => {
    if (!kind) return false;
    if (kind === 'castle') return selectedCastleSkin === id;
    if (kind === 'soldier') return selectedSoldierSkin === id;
    if (kind === 'back') return selectedBackSkin === id;
    return selectedIconFrame === id;
  };

  const finishOpening = () => {
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    if (pendingRewardsRef.current) {
      setRewards(pendingRewardsRef.current);
      pendingRewardsRef.current = null;
    }
    setOpening(false);
  };

  const triggerRoll = async (count: 1 | 10) => {
    if (busy) return;
    setBusy(true);
    const rolled = await rollGacha(count);
    setBusy(false);
    if (!rolled) return;
    pendingRewardsRef.current = rolled;
    const rankOrder: Record<string, number> = { common: 0, uncommon: 1, rare: 2, epic: 3, legendary: 4 };
    const topRarity = rolled.reduce(
      (best, item) => ((rankOrder[item.rarity] ?? 0) > (rankOrder[best] ?? 0) ? item.rarity : best),
      'common'
    );
    setOpeningRarity(topRarity);
    setOpening(true);
    openTimerRef.current = window.setTimeout(finishOpening, 960);
  };

  // 値段・天井・提供割合は data/gacha.json から（サーバーのガチャも同じファイルを読む）
  const rules = useMemo(() => parseGachaRules(data?.gacha), [data]);
  const rates = useMemo(() => displayRates(rules, poolFromShop(data?.shop, rules)), [rules, data]);
  const epicAt = Math.max(1, rules.epicAt);
  const remainingPity = Math.max(1, epicAt - pityCount);
  const pityPct = Math.min(100, (pityCount / epicAt) * 100);
  const tenTag = rules.tenGuarantee === 'rare' ? 'R' : RARITY_LABEL[rules.tenGuarantee] || rules.tenGuarantee;
  const pct = (n: number) => (n >= 10 ? n.toFixed(1) : n.toFixed(2)).replace(/\.?0+$/, '');

  return (
    <section className={styles.page} aria-label="王国の宝箱ガチャ">
      <div className={styles.headerRow}>
        <div>
          <h1 className={styles.title}>王国の宝箱</h1>
          <div
            style={{
              display: 'inline-block',
              marginTop: 3,
              padding: '2px 10px',
              borderRadius: 999,
              background: 'rgba(255, 248, 228, 0.94)',
              border: '1.5px solid #4a2e1a',
              boxShadow: '0 2px 0 rgba(74, 46, 26, 0.25)',
              fontSize: 12,
              fontWeight: 900,
              color: 'var(--cf-ink)',
            }}
            className="tabular"
          >
            コイン {coins.toLocaleString()} ・ 交換pt {points.toLocaleString()}
            {walletMode === 'server' ? '（サーバー）' : ''}
          </div>
        </div>
        <div className={styles.utilIcons}>
          <RoundButton onClick={() => setSubModal('showcase')} aria-label="見本">
            <PaintedIcon name="catalog" size={20} />
          </RoundButton>
          <RoundButton onClick={() => setSubModal('rates')} aria-label="排出率">
            <PaintedIcon name="help" size={20} />
          </RoundButton>
          <RoundButton onClick={() => setSubModal('history')} aria-label="履歴">
            <PaintedIcon name="mission" size={20} />
          </RoundButton>
        </div>
      </div>

      <div
        className={`${styles.stageBox} ${opening ? styles.stageBoxOpening : ''}`}
        onClick={() => opening && finishOpening()}
        style={{ cursor: opening ? 'pointer' : 'default' }}
      >
        <div className={styles.stageCaption}>{opening ? '宝箱が開く…！' : '王国の秘宝コレクション'}</div>
        <div className={styles.stageCanvasWrap}>
          <GachaChestView opening={opening} quality={quality} highlightRarity={openingRarity} />
        </div>
        {opening && (
          <div
            style={{
              position: 'absolute',
              bottom: 10,
              zIndex: 2,
              padding: '3px 12px',
              borderRadius: 999,
              background: 'rgba(74, 46, 26, 0.88)',
              border: '1.5px solid #ffd98a',
              color: '#ffe37a',
              fontSize: 11,
              fontWeight: 900,
              pointerEvents: 'none',
            }}
          >
            タップでスキップ
          </div>
        )}
      </div>

      <div className={styles.pityBox}>
        <div className={styles.pityHeader}>
          <span>エピック以上確定天井</span>
          <span className="tabular">あと {remainingPity} 回</span>
        </div>
        <div className={styles.pityTrack}>
          <div className={styles.pityFill} style={{ width: `${pityPct}%` }} />
        </div>
      </div>

      <div className={styles.rollRow}>
        <GameButton
          variant="normal-stone"
          size="md"
          disabled={opening || coins < rules.costSingle}
          onClick={() => triggerRoll(1)}
        >
          <span>1回</span>
          <PaintedIcon name="coin" size={16} />
          <span className="tabular">{rules.costSingle}</span>
        </GameButton>

        <div className={styles.tenWrap}>
          <span className={styles.guaranteeTag}>{tenTag}以上1枠確定</span>
          <GameButton
            variant="primary-gold"
            size="md"
            fullWidth
            crown
            disabled={opening || coins < rules.costTen}
            onClick={() => triggerRoll(10)}
          >
            <span>10連</span>
            <PaintedIcon name="coin" size={16} />
            <span className="tabular">{rules.costTen}</span>
          </GameButton>
        </div>
      </div>

      {rewards && (
        <div className={styles.modalBackdrop} onClick={() => setRewards(null)}>
          <motion.div
            initial={{ scale: 0.86, opacity: 0 }}
            animate={{ scale: 1, opacity: 1 }}
            style={{ width: '100%', maxWidth: 620 }}
            onClick={(e) => e.stopPropagation()}
          >
            <ParchmentSheet style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <RibbonBanner tone="victory" label="宝箱オープン！" />
              <div className={styles.rewardGrid}>
                {rewards.map((r, i) => {
                  const rarityCls = styles[`rarity-${r.rarity}`] || '';
                  const equipKind = getEquipKind(r.id);
                  const equipped = isSkinEquipped(r.id, equipKind);
                  return (
                    <motion.div
                      key={`${r.id}-${i}`}
                      initial={{ scale: 0.72, opacity: 0, y: 12 }}
                      animate={{ scale: 1, opacity: 1, y: 0 }}
                      transition={{ delay: i * 0.05, type: 'spring', stiffness: 360, damping: 24 }}
                      className={`${styles.rewardTile} ${rarityCls}`}
                    >
                      <div className={styles.rewardPreviewWell}>
                        <img
                          src={iconFrameImage(r.id) ?? getSkinPreviewImage(shopMap[r.id]?.slot || r.id)}
                          alt={r.name}
                          style={{
                            width: 42,
                            height: 42,
                            objectFit: 'contain',
                            filter: getSkinFilter(data, r.id, 'blue'),
                          }}
                        />
                      </div>
                      <span>{r.name}</span>
                      <span style={{ fontSize: 10, opacity: 0.75 }}>{RARITY_LABEL[r.rarity] || r.rarity.toUpperCase()}</span>
                      <span style={{ fontSize: 10, color: r.isNew ? '#de4f46' : '#7a5638' }}>
                        {r.isNew ? 'NEW!' : '交換pt +25'}
                      </span>
                      {equipKind === 'back' && sampleCardEntry && (
                        <button
                          type="button"
                          className={styles.equipMiniBtn}
                          onClick={() => setPreviewBackSkin({ id: r.id, name: r.name })}
                        >
                          3Dで見る
                        </button>
                      )}
                      {equipKind && (
                        <button
                          type="button"
                          className={`${styles.equipMiniBtn} ${equipped ? styles.equipMiniBtnActive : ''}`}
                          onClick={() =>
                            equipKind === 'frame' && equipped ? equipSkin('frame', null) : equipSkin(equipKind, r.id)
                          }
                        >
                          {equipped ? '装備中' : '装備する'}
                        </button>
                      )}
                    </motion.div>
                  );
                })}
              </div>
              <GameButton variant="primary-gold" fullWidth onClick={() => setRewards(null)}>
                受け取る
              </GameButton>
            </ParchmentSheet>
          </motion.div>
        </div>
      )}

      {subModal !== 'none' && (
        <div className={styles.modalBackdrop} onClick={() => setSubModal('none')}>
          <div style={{ width: '100%', maxWidth: 420 }} onClick={(e) => e.stopPropagation()}>
            <ParchmentSheet style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div className={styles.headerRow}>
                <div>
                  <h2 style={{ margin: 0, fontSize: 17, fontWeight: 900 }}>
                    {subModal === 'showcase' ? '排出スキン見本' : subModal === 'rates' ? '提供割合' : '最近の獲得履歴'}
                  </h2>
                  {subModal === 'showcase' && (
                    <div style={{ fontSize: 11, fontWeight: 800, color: 'var(--cf-ink-muted)' }} className="tabular">
                      所持 {ownedInPool} / {gachaPool.length} 種
                    </div>
                  )}
                </div>
                <RoundButton onClick={() => setSubModal('none')} aria-label="閉じる">
                  <PaintedIcon name="close" size={18} />
                </RoundButton>
              </div>
              {subModal === 'showcase' ? (
                <>
                  <div className={styles.showcaseFilters}>
                    {SHOWCASE_FILTERS.map((f) => (
                      <button
                        key={f.id}
                        type="button"
                        className={`${styles.filterChip} ${showcaseRarity === f.id ? styles.filterChipActive : ''}`}
                        onClick={() => setShowcaseRarity(f.id)}
                      >
                        {f.label}
                      </button>
                    ))}
                  </div>
                  <div style={{ maxHeight: 300, overflowY: 'auto', display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 8 }}>
                    {filteredShowcase.map(([id, it]) => {
                      const rk = it.rarity || 'common';
                      const owned = ownedSkins.includes(id);
                      return (
                        <div
                          key={id}
                          className={`${styles.rewardTile} ${styles[`rarity-${rk}`] || ''}`}
                          style={{ padding: 6, position: 'relative' }}
                        >
                          {owned && <span className={styles.ownedBadge}>所持済</span>}
                          <div className={styles.showcasePreviewWell}>
                            <img
                              src={iconFrameImage(id) ?? getSkinPreviewImage(it.slot || id)}
                              alt={it.name || id}
                              style={{
                                width: 38,
                                height: 38,
                                objectFit: 'contain',
                                filter: getSkinFilter(data, id, 'blue'),
                              }}
                            />
                          </div>
                          <span style={{ fontSize: 11 }}>{it.name || id}</span>
                          <span style={{ fontSize: 9, opacity: 0.75 }}>{RARITY_LABEL[rk] || rk.toUpperCase()}</span>
                          {getEquipKind(id) === 'back' && sampleCardEntry && (
                            <button
                              type="button"
                              className={styles.equipMiniBtn}
                              onClick={() => setPreviewBackSkin({ id, name: it.name || id })}
                            >
                              3D試着
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </>
              ) : subModal === 'rates' ? (
                <div style={{ fontSize: 13, fontWeight: 700, lineHeight: 1.7 }}>
                  {[...rates].reverse().map((r) => (
                    <div key={r.rarity} style={{ display: 'flex', justifyContent: 'space-between' }}>
                      <span>{RARITY_LABEL[r.rarity]}</span>
                      <span className="tabular">{pct(r.percent)}%</span>
                    </div>
                  ))}
                  <div style={{ marginTop: 6 }}>
                    10連は{RARITY_LABEL[rules.tenGuarantee]}以上が1つ確定（9回目までに出ていなければ10回目）。
                    {rules.epicAt > 0 && `エピック以上が出ないまま${rules.epicAt}回目になると、エピック以上が確定。`}
                    すでに持っているスキンが出たときはポイントに変わります。
                  </div>
                </div>
              ) : walletMode === 'server' ? (
                <ServerGachaHistory />
              ) : (
                <div style={{ maxHeight: 240, overflowY: 'auto', fontSize: 13, fontWeight: 700 }}>
                  {gachaHistory.length === 0 ? 'まだ履歴がありません' : gachaHistory.map((h, i) => (
                    <div key={i} style={{ padding: '4px 0', borderBottom: '1px solid #d9c48a' }}>
                      {h.name}（{RARITY_LABEL[h.rarity] || h.rarity}）
                    </div>
                  ))}
                </div>
              )}
            </ParchmentSheet>
          </div>
        </div>
      )}
      {previewBackSkin && sampleCardEntry && (
        <Card3DModal
          typeKey={sampleCardEntry.key}
          card={sampleCardEntry.card}
          initialFlipped
          backSkinIdOverride={previewBackSkin.id}
          titleOverride={`${previewBackSkin.name}（3Dプレビュー）`}
          onClose={() => setPreviewBackSkin(null)}
        />
      )}
    </section>
  );
}
