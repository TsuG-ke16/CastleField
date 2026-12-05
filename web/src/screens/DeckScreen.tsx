import { useEffect, useMemo, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { useAppStore } from '../stores/useAppStore';
import { cardTypeToImagePath } from '../engine/dataLoader';
import { decodeDeckCode, encodeDeckCode } from '../engine/deckCode';
import { GameCard } from '../components/ui/GameCard';
import { GameButton, RoundButton } from '../components/ui/GameButton';
import { PaintedIcon } from '../components/ui/PaintedIcon';
import { ParchmentSheet } from '../components/ui/Surfaces';
import { Card3DModal } from '../scene3d/Card3DModal';
import styles from './DeckScreen.module.css';

const KIND_FILTERS: Array<{ id: string; label: string }> = [
  { id: 'all', label: 'すべて' },
  { id: 'soldier', label: '兵士' },
  { id: 'spell', label: '魔法' },
  { id: 'weapon', label: '武器' },
  { id: 'defense', label: '防御' },
];

const RARITY_FILTERS: Array<{ id: string; label: string }> = [
  { id: 'all', label: '全レア' },
  { id: 'common', label: 'C' },
  { id: 'uncommon', label: 'UC' },
  { id: 'rare', label: 'R' },
  { id: 'epic', label: 'SR' },
  { id: 'legendary', label: 'UR' },
];

const RARITY_BAR_GRADIENT: Record<string, string> = {
  common: 'linear-gradient(180deg, #b59a6e 0%, #8a6c42 100%)',
  uncommon: 'linear-gradient(180deg, #5fd188 0%, #2f8c52 100%)',
  rare: 'linear-gradient(180deg, #6ba6ff 0%, #2c62c9 100%)',
  epic: 'linear-gradient(180deg, #c278f5 0%, #7d2db5 100%)',
  legendary: 'linear-gradient(180deg, #ffe780 0%, #e89a14 100%)',
};

const ELEM_META: Record<string, { label: string; bg: string; border: string; color: string }> = {
  fire: { label: '火属性', bg: 'linear-gradient(180deg, #fff3e3 0%, #ffd2a8 100%)', border: '#c95624', color: '#7a2508' },
  water: { label: '水属性', bg: 'linear-gradient(180deg, #ebf7ff 0%, #b5deff 100%)', border: '#2c68b8', color: '#173e75' },
  wind: { label: '風属性', bg: 'linear-gradient(180deg, #effef6 0%, #b2ecd0 100%)', border: '#278252', color: '#134d2e' },
  earth: { label: '土属性', bg: 'linear-gradient(180deg, #fff9ec 0%, #e5c68e 100%)', border: '#8c6028', color: '#4a2e1a' },
  light: { label: '光属性', bg: 'linear-gradient(180deg, #fffce0 0%, #ffe073 100%)', border: '#b88212', color: '#5a3808' },
  dark: { label: '闇属性', bg: 'linear-gradient(180deg, #4b3d7d 0%, #261b47 100%)', border: '#8c6ad9', color: '#f3e8ff' },
};

export function DeckScreen() {
  const {
    data,
    selectedDeckId,
    setSelectedDeckId,
    customDeck,
    customDecks,
    activeCustomSlot,
    selectCustomSlot,
    renameCustomDeck,
    clonePresetToCustomDeck,
    updateCustomDeckCard,
    resetCustomDeck,
    importCustomDeck,
    setTab,
    walletMode,
    deckSync,
    removeUnknownCards,
    listDeckBackups,
    restoreDeckBackup,
  } = useAppStore();
  const [backupOpen, setBackupOpen] = useState(false);
  /** 控えから戻せなかった理由（gone＝控えがもうない、full＝今のデッキを控えにとれない） */
  const [backupError, setBackupError] = useState<null | 'gone' | 'full'>(null);
  /** 一覧を読み直す（控えがもうなかったとき） */
  const [backupListRev, setBackupListRev] = useState(0);

  // お財布をサーバーに保存しているときだけ、マイデッキのクラウド保存のようすを出す
  const syncText =
    walletMode !== 'server' || deckSync.status === 'idle'
      ? null
      : deckSync.status === 'saving'
        ? 'クラウドに保存中…'
        : deckSync.message ?? (deckSync.status === 'saved' ? 'クラウドに保存済み' : null);

  const [subMode, setSubMode] = useState<'deck' | 'catalog'>('deck');
  const [kindFilter, setKindFilter] = useState('all');
  const [rarityFilter, setRarityFilter] = useState('all');
  const [inDeckOnly, setInDeckOnly] = useState(false);
  const [query, setQuery] = useState('');
  const [inspectType, setInspectType] = useState<string | null>(null);
  const [tilt, setTilt] = useState({ rx: 0, ry: 0, gx: 50, gy: 50, active: false });
  const [shareOpen, setShareOpen] = useState(false);
  const [importDraft, setImportDraft] = useState('');
  const [shareStatus, setShareStatus] = useState<string | null>(null);
  const [resetArmed, setResetArmed] = useState(false);

  useEffect(() => {
    setResetArmed(false);
  }, [selectedDeckId, activeCustomSlot]);

  useEffect(() => {
    if (!resetArmed) return;
    const timer = window.setTimeout(() => setResetArmed(false), 4000);
    return () => window.clearTimeout(timer);
  }, [resetArmed]);

  const decks = data?.decks || {};
  const cards = data?.cards || {};
  const rarities = data?.rarities || {};

  const deckKeysList = Object.keys(decks);
  const isCustom = selectedDeckId === 'custom';
  const activeCardsMap: Record<string, number> = isCustom
    ? customDeck
    : (decks[selectedDeckId] || decks[deckKeysList[0]] || { cards: {} }).cards;
  const activeCustomName = customDecks[activeCustomSlot]?.name || `デッキ${activeCustomSlot + 1}`;
  // data/cards.json にないカード（図鑑に出ないので、名前（ID）をそのまま出す。自動では外さない）
  const unknownIds = isCustom ? Object.keys(customDeck).filter((k) => !Object.prototype.hasOwnProperty.call(cards, k)) : [];
  // eslint-disable-next-line react-hooks/exhaustive-deps -- backupListRev は読み直しの合図
  const backups = useMemo(() => (backupOpen ? listDeckBackups() : []), [backupOpen, listDeckBackups, backupListRev]);
  const activeDeckName = isCustom
    ? `★ ${activeCustomName}`
    : (decks[selectedDeckId] || decks[deckKeysList[0]])?.name || 'デッキ';

  const cardDeckCost = (typeKey: string): number => {
    const r = cards[typeKey]?.rarity || 'common';
    return rarities[r]?.deckCost ?? 1;
  };

  const stats = useMemo(() => {
    const entries = Object.entries(activeCardsMap);
    let total = 0;
    let totalCost = 0;
    const kinds = { soldier: 0, spell: 0, weapon: 0, defense: 0 };
    const rarityCounts: Record<string, number> = {
      common: 0,
      uncommon: 0,
      rare: 0,
      epic: 0,
      legendary: 0,
    };
    for (const [k, count] of entries) {
      total += count;
      totalCost += cardDeckCost(k) * count;
      const def = cards[k];
      if (def) {
        if (def.kind in kinds) kinds[def.kind] += count;
        const rk = def.rarity || 'common';
        rarityCounts[rk] = (rarityCounts[rk] ?? 0) + count;
      }
    }
    return { entries, total, totalCost, kinds, rarityCounts };
  }, [activeCardsMap, cards, rarities]);

  const filteredCatalog = useMemo(() => {
    const q = query.trim().toLowerCase();
    return Object.entries(cards).filter(([key, def]) => {
      if (kindFilter !== 'all' && def.kind !== kindFilter) return false;
      if (rarityFilter !== 'all' && (def.rarity || 'common') !== rarityFilter) return false;
      if (q) {
        const hay = `${def.name} ${key} ${def.description || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [cards, kindFilter, rarityFilter, query]);

  const deckEditorCards = useMemo(() => {
    if (!inDeckOnly) return filteredCatalog;
    return filteredCatalog.filter(([key]) => (customDeck[key] ?? 0) > 0);
  }, [filteredCatalog, inDeckOnly, customDeck]);

  const [view3DType, setView3DType] = useState<string | null>(null);

  const fusionChain = useMemo(() => {
    if (!inspectType || !cards[inspectType]) return [];
    const reverseMap = new Map<string, string>();
    for (const [k, d] of Object.entries(cards)) {
      if (d.fuseTo && !reverseMap.has(d.fuseTo)) {
        reverseMap.set(d.fuseTo, k);
      }
    }
    const chain: string[] = [inspectType];
    const seen = new Set(chain);
    let prev = reverseMap.get(inspectType);
    while (prev && !seen.has(prev)) {
      chain.unshift(prev);
      seen.add(prev);
      prev = reverseMap.get(prev);
    }
    let next = cards[inspectType]?.fuseTo;
    while (next && cards[next] && !seen.has(next)) {
      chain.push(next);
      seen.add(next);
      next = cards[next]?.fuseTo;
    }
    return chain;
  }, [inspectType, cards]);

  const totalCatalogCount = Object.keys(cards).length;
  const inspectedDef = inspectType ? cards[inspectType] : null;

  return (
    <section className={styles.page} aria-label="デッキと図鑑">
      <div className={styles.headerRow}>
        <h1 className={styles.title}>{subMode === 'deck' ? 'デッキ工房' : '王国のカード図鑑'}</h1>
        <span className={`${styles.headerPill} tabular`}>
          {subMode === 'deck' ? `${stats.total}枚 ・ コスト ${stats.totalCost}/100` : `全 ${totalCatalogCount} 種`}
        </span>
      </div>

      <div className={styles.topTabRow}>
        <div style={{ display: 'flex', gap: 6 }}>
          <GameButton
            size="sm"
            variant={subMode === 'deck' ? 'selected-royal' : 'normal-stone'}
            onClick={() => setSubMode('deck')}
          >
            <PaintedIcon name="deck" size={16} />
            <span>デッキ編成</span>
          </GameButton>
          <GameButton
            size="sm"
            variant={subMode === 'catalog' ? 'selected-royal' : 'normal-stone'}
            onClick={() => setSubMode('catalog')}
          >
            <PaintedIcon name="catalog" size={16} />
            <span>カード図鑑 ({totalCatalogCount})</span>
          </GameButton>
        </div>
      </div>

      {subMode === 'deck' && (
        <>
          <div className={styles.deckStrip}>
            <GameButton
              size="sm"
              variant={isCustom ? 'selected-royal' : 'normal-stone'}
              onClick={() => setSelectedDeckId('custom')}
            >
              ★ {activeCustomName}
            </GameButton>
            {Object.entries(decks).map(([id, d]) => (
              <GameButton
                key={id}
                size="sm"
                variant={selectedDeckId === id ? 'selected-royal' : 'normal-stone'}
                onClick={() => setSelectedDeckId(id)}
              >
                {d.name}
              </GameButton>
            ))}
          </div>

          {syncText && (
            <div
              className={styles.syncNote}
              data-state={deckSync.status}
              role="status"
              aria-live="polite"
            >
              {syncText}
            </div>
          )}

          {isCustom && (
            <div className={styles.slotStrip} aria-label="マイデッキ枠">
              {customDecks.map((slot, i) => (
                <GameButton
                  key={i}
                  size="sm"
                  variant={activeCustomSlot === i ? 'selected-royal' : 'normal-stone'}
                  onClick={() => selectCustomSlot(i)}
                >
                  {slot.name || `デッキ${i + 1}`}
                </GameButton>
              ))}
            </div>
          )}

          <div className={styles.layout}>
            <ParchmentSheet className={styles.summaryCol}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                {isCustom ? (
                  <input
                    type="text"
                    className={styles.renameInput}
                    value={activeCustomName}
                    maxLength={14}
                    aria-label="デッキ名を変更"
                    onChange={(e) => renameCustomDeck(activeCustomSlot, e.target.value)}
                  />
                ) : (
                  <strong style={{ fontSize: 15 }}>{activeDeckName}</strong>
                )}
                <span className="tabular" style={{ fontWeight: 900, fontSize: 13, flexShrink: 0 }}>
                  {stats.total}枚 / コスト {stats.totalCost}
                </span>
              </div>

              <div className={styles.balanceBox}>
                <div className={styles.barRow}>
                  <span>コスト</span>
                  <div className={styles.barTrack}>
                    <div
                      className={styles.barFill}
                      style={{
                        width: `${Math.min(100, stats.totalCost)}%`,
                        background: stats.totalCost > 100 ? '#de4f46' : '#ffb833',
                      }}
                    />
                  </div>
                  <span className="tabular">{stats.totalCost}/100</span>
                </div>

                {/* デッキ構成グラフ（種別比率＋レアリティ別分布） */}
                <div className={styles.stackedBar} title="種別比率">
                  {[
                    { key: 'soldier', val: stats.kinds.soldier, color: '#3465cc' },
                    { key: 'spell', val: stats.kinds.spell, color: '#de4f46' },
                    { key: 'weapon', val: stats.kinds.weapon, color: '#e4881a' },
                    { key: 'defense', val: stats.kinds.defense, color: '#4ea85f' },
                  ].map((seg) => (
                    <div
                      key={seg.key}
                      className={styles.stackedSeg}
                      style={{
                        width: `${stats.total ? (seg.val / stats.total) * 100 : 0}%`,
                        background: seg.color,
                      }}
                    />
                  ))}
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, fontWeight: 800 }}>
                  <span style={{ color: '#3465cc' }}>■兵士 {stats.kinds.soldier}</span>
                  <span style={{ color: '#de4f46' }}>■魔法 {stats.kinds.spell}</span>
                  <span style={{ color: '#e4881a' }}>■武器 {stats.kinds.weapon}</span>
                  <span style={{ color: '#4ea85f' }}>■防御 {stats.kinds.defense}</span>
                </div>

                <div className={styles.rarityDistRow} aria-label="レアリティ別枚数グラフ">
                  {[
                    { id: 'common', label: 'C' },
                    { id: 'uncommon', label: 'UC' },
                    { id: 'rare', label: 'R' },
                    { id: 'epic', label: 'SR' },
                    { id: 'legendary', label: 'UR' },
                  ].map((rk) => {
                    const cnt = stats.rarityCounts[rk.id] ?? 0;
                    const maxR = Math.max(1, ...Object.values(stats.rarityCounts));
                    return (
                      <div key={rk.id} className={styles.rarityBarCol}>
                        <span className="tabular">{cnt}</span>
                        <div className={styles.rarityBarTrack}>
                          <div
                            className={styles.rarityBarFill}
                            style={{
                              height: `${Math.round((cnt / maxR) * 100)}%`,
                              background: RARITY_BAR_GRADIENT[rk.id],
                            }}
                          />
                        </div>
                        <span>{rk.label}</span>
                      </div>
                    );
                  })}
                </div>
              </div>

              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                <GameButton
                  variant="primary-gold"
                  size="sm"
                  style={{ flex: 1 }}
                  disabled={isCustom && (stats.totalCost > 100 || stats.total === 0)}
                  onClick={() => setTab('battle')}
                >
                  このデッキで戦う
                </GameButton>
                {!isCustom ? (
                  <GameButton
                    variant="normal-stone"
                    size="sm"
                    onClick={() => clonePresetToCustomDeck(selectedDeckId)}
                  >
                    複製して編集
                  </GameButton>
                ) : (
                  <GameButton
                    variant={resetArmed ? 'danger-ruby' : 'normal-stone'}
                    size="sm"
                    onClick={() => {
                      if (!resetArmed) {
                        setResetArmed(true);
                        return;
                      }
                      setResetArmed(false);
                      resetCustomDeck();
                    }}
                  >
                    {resetArmed ? 'もう一度押す' : '初期に戻す'}
                  </GameButton>
                )}
                <GameButton
                  variant="normal-stone"
                  size="sm"
                  onClick={() => {
                    setShareOpen(true);
                    setShareStatus(null);
                  }}
                >
                  共有コード
                </GameButton>
                {isCustom && (
                  <GameButton
                    variant="normal-stone"
                    size="sm"
                    onClick={() => {
                      setBackupError(null);
                      setBackupOpen(true);
                    }}
                  >
                    控え
                  </GameButton>
                )}
              </div>
              {isCustom && stats.totalCost > 100 && (
                <div style={{ fontSize: 11, fontWeight: 900, color: '#a82a24', background: '#fde8e8', border: '1.5px solid #de4f46', borderRadius: 8, padding: '4px 8px' }}>
                  コスト上限(100)を超えています（現在 {stats.totalCost}）。カードを減らしてください。
                </div>
              )}
              {isCustom && unknownIds.length > 0 && (
                <div
                  style={{ fontSize: 11, fontWeight: 900, color: '#a82a24', background: '#fde8e8', border: '1.5px solid #de4f46', borderRadius: 8, padding: '4px 8px', display: 'flex', flexDirection: 'column', gap: 4, overflowWrap: 'anywhere' }}
                >
                  <span>図鑑にないカードが入っています（クラウドには送れません）：{unknownIds.join('、')}</span>
                  <GameButton size="sm" variant="normal-stone" onClick={removeUnknownCards}>
                    知らないカードを外す
                  </GameButton>
                </div>
              )}
              {isCustom && stats.total === 0 && (
                <div style={{ fontSize: 11, fontWeight: 900, color: '#8a562d', background: '#fff3cd', border: '1.5px solid #d4a64a', borderRadius: 8, padding: '4px 8px' }}>
                  カードが0枚です。1枚以上追加してください。
                </div>
              )}
            </ParchmentSheet>

            {isCustom ? (
              <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div className={styles.searchRow}>
                  <input
                    type="search"
                    className={styles.searchInput}
                    placeholder="カード名で検索…"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                  />
                  <span className={`${styles.countPill} tabular`}>{deckEditorCards.length} 件</span>
                </div>
                <div className={styles.chipStrip}>
                  {KIND_FILTERS.map((k) => (
                    <button
                      key={k.id}
                      type="button"
                      className={`${styles.chip} ${kindFilter === k.id ? styles.chipActive : ''}`}
                      onClick={() => setKindFilter(k.id)}
                    >
                      {k.label}
                    </button>
                  ))}
                </div>
                <div className={styles.chipStrip}>
                  <button
                    type="button"
                    className={`${styles.chip} ${inDeckOnly ? styles.chipActive : ''}`}
                    onClick={() => setInDeckOnly((v) => !v)}
                  >
                    採用中のみ ({stats.entries.length}種)
                  </button>
                  {RARITY_FILTERS.map((r) => (
                    <button
                      key={r.id}
                      type="button"
                      className={`${styles.chip} ${rarityFilter === r.id ? styles.chipActive : ''}`}
                      onClick={() => setRarityFilter(r.id)}
                    >
                      {r.label}
                    </button>
                  ))}
                </div>

                <div className={styles.cardsCol}>
                  {deckEditorCards.map(([typeKey, def]) => {
                    const cnt = customDeck[typeKey] ?? 0;
                    return (
                      <div key={typeKey} className={styles.cardTile}>
                        <GameCard
                      lazy
                          typeKey={typeKey}
                          card={def}
                          selected={cnt > 0}
                          countBadge={cnt > 0 ? cnt : undefined}
                          onClick={() => setInspectType(typeKey)}
                        />
                        <div className={styles.stepControls}>
                          <button
                            type="button"
                            className={styles.stepBtn}
                            disabled={cnt <= 0}
                            aria-label={`${def.name}を減らす`}
                            onClick={() => updateCustomDeckCard(typeKey, -1)}
                          >
                            -
                          </button>
                          <span className="tabular">
                            {cnt}枚 (C{cardDeckCost(typeKey)})
                          </span>
                          <button
                            type="button"
                            className={styles.stepBtn}
                            disabled={cnt >= 6}
                            aria-label={`${def.name}を増やす`}
                            onClick={() => updateCustomDeckCard(typeKey, 1)}
                          >
                            +
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            ) : (
              <div className={styles.cardsCol}>
                {stats.entries.map(([typeKey, count]) => {
                  const def = cards[typeKey];
                  if (!def) return null;
                  return (
                    <GameCard
                      lazy
                      key={typeKey}
                      typeKey={typeKey}
                      card={def}
                      countBadge={count}
                      onClick={() => setInspectType(typeKey)}
                    />
                  );
                })}
              </div>
            )}
          </div>
        </>
      )}

      {subMode === 'catalog' && (
        <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div className={styles.searchRow}>
            <input
              type="search"
              className={styles.searchInput}
              placeholder="全カードから検索…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            <span className={`${styles.countPill} tabular`}>{filteredCatalog.length} 件</span>
          </div>
          <div className={styles.chipStrip}>
            {KIND_FILTERS.map((k) => (
              <button
                key={k.id}
                type="button"
                className={`${styles.chip} ${kindFilter === k.id ? styles.chipActive : ''}`}
                onClick={() => setKindFilter(k.id)}
              >
                {k.label}
              </button>
            ))}
          </div>
          <div className={styles.chipStrip}>
            {RARITY_FILTERS.map((r) => (
              <button
                key={r.id}
                type="button"
                className={`${styles.chip} ${rarityFilter === r.id ? styles.chipActive : ''}`}
                onClick={() => setRarityFilter(r.id)}
              >
                {r.label}
              </button>
            ))}
          </div>

          <div className={styles.cardsCol}>
            {filteredCatalog.map(([typeKey, def]) => (
              <GameCard
                      lazy
                key={typeKey}
                typeKey={typeKey}
                card={def}
                countBadge={customDeck[typeKey] || undefined}
                onClick={() => setInspectType(typeKey)}
              />
            ))}
          </div>
        </div>
      )}

      <AnimatePresence>
        {inspectType && inspectedDef && (
          <motion.div
            key="deck-inspect-modal"
            className={styles.modalBackdrop}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.16 }}
            onClick={() => setInspectType(null)}
          >
            <motion.div
              initial={{ scale: 0.92, y: 16, opacity: 0 }}
              animate={{ scale: 1, y: 0, opacity: 1 }}
              exit={{ scale: 0.94, y: 12, opacity: 0 }}
              transition={{ type: 'spring', stiffness: 420, damping: 30 }}
              style={{ width: '100%', maxWidth: 440 }}
              onClick={(e) => e.stopPropagation()}
            >
              <ParchmentSheet style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, paddingBottom: 8, borderBottom: '1.5px dashed #c9a25e' }}>
                <strong style={{ fontSize: 17 }}>{inspectedDef.name}</strong>
                <RoundButton onClick={() => setInspectType(null)} aria-label="閉じる">
                  <PaintedIcon name="close" size={16} />
                </RoundButton>
              </div>

              <div style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
                <div
                  className={styles.tiltWrap}
                  onPointerMove={(e) => {
                    const rect = e.currentTarget.getBoundingClientRect();
                    const px = (e.clientX - rect.left) / rect.width;
                    const py = (e.clientY - rect.top) / rect.height;
                    setTilt({
                      rx: (0.5 - py) * 24,
                      ry: (px - 0.5) * 24,
                      gx: Math.round(px * 100),
                      gy: Math.round(py * 100),
                      active: true,
                    });
                  }}
                  onPointerLeave={() => setTilt({ rx: 0, ry: 0, gx: 50, gy: 50, active: false })}
                  style={{
                    transform: `perspective(560px) rotateX(${tilt.rx}deg) rotateY(${tilt.ry}deg) scale(${tilt.active ? 1.04 : 1})`,
                    borderColor:
                      inspectedDef.rarity === 'legendary'
                        ? '#d98212'
                        : inspectedDef.rarity === 'epic'
                          ? '#8837b8'
                          : inspectedDef.rarity === 'rare'
                            ? '#2f65c4'
                            : inspectedDef.rarity === 'uncommon'
                              ? '#2f7d44'
                              : '#4a2e1a',
                    boxShadow:
                      inspectedDef.rarity === 'legendary'
                        ? '0 6px 16px rgba(255, 184, 51, 0.42), inset 0 1.5px 0 #ffffff'
                        : inspectedDef.rarity === 'epic'
                          ? '0 6px 14px rgba(154, 72, 209, 0.36), inset 0 1.5px 0 #ffffff'
                          : '0 4px 10px rgba(74, 46, 26, 0.24), inset 0 1.5px 0 #ffffff',
                  }}
                >
                  <img
                    src={cardTypeToImagePath(inspectType)}
                    alt={inspectedDef.name}
                    style={{ width: '100%', height: '100%', objectFit: 'contain' }}
                  />
                  {(inspectedDef.rarity === 'rare' ||
                    inspectedDef.rarity === 'epic' ||
                    inspectedDef.rarity === 'legendary') && (
                    <div
                      className={styles.holoSheen}
                      style={{
                        background: `radial-gradient(circle at ${tilt.gx}% ${tilt.gy}%, rgba(255,244,170,0.65), rgba(110,220,255,0.28) 45%, transparent 72%)`,
                      }}
                    />
                  )}
                </div>
                <div style={{ flex: 1, fontSize: 11, fontWeight: 900, display: 'flex', flexWrap: 'wrap', gap: 5, alignContent: 'flex-start' }}>
                  <span style={{ padding: '2px 8px', borderRadius: 999, background: '#fffaf0', border: '1.5px solid #c9a25e' }}>
                    {KIND_FILTERS.find((k) => k.id === inspectedDef.kind)?.label || inspectedDef.kind}
                  </span>
                  <span style={{ padding: '2px 8px', borderRadius: 999, background: '#fffaf0', border: '1.5px solid #c9a25e' }}>
                    {rarities[inspectedDef.rarity || 'common']?.name || inspectedDef.rarity || 'コモン'}（コスト {cardDeckCost(inspectType)}）
                  </span>
                  {inspectedDef.element && ELEM_META[inspectedDef.element] && (
                    <span
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 4,
                        padding: '2px 8px',
                        borderRadius: 999,
                        background: ELEM_META[inspectedDef.element].bg,
                        border: `1.5px solid ${ELEM_META[inspectedDef.element].border}`,
                        color: ELEM_META[inspectedDef.element].color,
                      }}
                    >
                      {inspectedDef.element === 'fire' ||
                      inspectedDef.element === 'water' ||
                      inspectedDef.element === 'wind' ||
                      inspectedDef.element === 'earth' ? (
                        <PaintedIcon name={inspectedDef.element} size={13} />
                      ) : inspectedDef.element === 'light' ? (
                        '✦'
                      ) : (
                        '☾'
                      )}
                      <span>{ELEM_META[inspectedDef.element].label}</span>
                    </span>
                  )}
                  {inspectedDef.mpCost !== undefined && (
                    <span style={{ padding: '2px 8px', borderRadius: 999, background: '#ebf2ff', border: '1.5px solid #3465cc', color: '#22479b' }}>
                      消費MP {inspectedDef.mpCost}
                    </span>
                  )}
                  {inspectedDef.kind === 'soldier' && (
                    <span style={{ padding: '2px 8px', borderRadius: 999, background: '#fffaf0', border: '1.5px solid #c9a25e' }}>
                      攻撃 {inspectedDef.attack ?? 0} / HP {inspectedDef.hp ?? 0}
                      {inspectedDef.range && inspectedDef.range > 1
                        ? ` / 射程 ${inspectedDef.range}`
                        : ` / 速度 ${inspectedDef.speed ?? 1}`}
                    </span>
                  )}
                </div>
              </div>

              {inspectedDef.description && (
                <p
                  style={{
                    margin: 0,
                    fontSize: 12,
                    fontWeight: 700,
                    lineHeight: 1.55,
                    background: 'linear-gradient(180deg, #fffdf6 0%, #f7e9c8 100%)',
                    border: '1.5px solid #c9a25e',
                    boxShadow: 'inset 0 1.5px 0 #ffffff',
                    padding: 9,
                    borderRadius: 10,
                  }}
                >
                  {inspectedDef.description}
                </p>
              )}

              {fusionChain.length > 1 && (
                <div>
                  <div style={{ fontSize: 12, fontWeight: 900, marginBottom: 4 }}>合成進化ルート</div>
                  <div className={styles.chainRow}>
                    {fusionChain.map((cid, idx) => {
                      const d = cards[cid];
                      if (!d) return null;
                      return (
                        <div key={cid} style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                          <button
                            type="button"
                            className={`${styles.chainNode} ${cid === inspectType ? styles.chainNodeActive : ''}`}
                            onClick={() => setInspectType(cid)}
                          >
                            <img
                              src={cardTypeToImagePath(cid)}
                              alt={d.name}
                              style={{ width: 34, height: 34, objectFit: 'contain' }}
                            />
                            <span>{d.name}</span>
                          </button>
                          {idx < fusionChain.length - 1 && <span style={{ fontWeight: 900 }}>→</span>}
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                {(customDeck[inspectType] ?? 0) > 0 && (
                  <GameButton
                    size="sm"
                    variant="normal-stone"
                    onClick={() => updateCustomDeckCard(inspectType, -1)}
                  >
                    -1
                  </GameButton>
                )}
                <GameButton
                  size="sm"
                  variant="normal-stone"
                  style={{ flex: '1 1 160px', minWidth: 0 }}
                  disabled={(customDeck[inspectType] ?? 0) >= 6}
                  onClick={() => updateCustomDeckCard(inspectType, 1)}
                >
                  ★ {activeCustomName} に追加 ({customDeck[inspectType] ?? 0}枚)
                </GameButton>
                <GameButton
                  size="sm"
                  variant="selected-royal"
                  onClick={() => setView3DType(inspectType)}
                >
                  3Dで眺める
                </GameButton>
                <GameButton size="sm" variant="primary-gold" onClick={() => setInspectType(null)}>
                  閉じる
                </GameButton>
              </div>
            </ParchmentSheet>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {view3DType && cards[view3DType] && (
        <Card3DModal
          typeKey={view3DType}
          card={cards[view3DType]}
          onClose={() => setView3DType(null)}
        />
      )}

      <AnimatePresence>
        {shareOpen && (
          <motion.div
            key="deck-share-modal"
            className={styles.modalBackdrop}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.16 }}
            onClick={() => setShareOpen(false)}
          >
            <motion.div
              initial={{ scale: 0.92, y: 16, opacity: 0 }}
              animate={{ scale: 1, y: 0, opacity: 1 }}
              exit={{ scale: 0.94, y: 12, opacity: 0 }}
              transition={{ type: 'spring', stiffness: 420, damping: 30 }}
              style={{ width: '100%', maxWidth: 420 }}
              onClick={(e) => e.stopPropagation()}
            >
              <ParchmentSheet style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, paddingBottom: 8, borderBottom: '1.5px dashed #c9a25e' }}>
                <strong style={{ fontSize: 17 }}>デッキ共有コード</strong>
                <RoundButton onClick={() => setShareOpen(false)} aria-label="閉じる">
                  <PaintedIcon name="close" size={16} />
                </RoundButton>
              </div>

              <div style={{ fontSize: 12, fontWeight: 800, color: 'var(--cf-ink-muted)' }}>
                現在のデッキ（{activeDeckName}）の共有コード：
              </div>
              <textarea
                readOnly
                rows={3}
                aria-label="共有コード出力"
                className={styles.codeTextarea}
                value={encodeDeckCode(activeCardsMap)}
              />
              <GameButton
                size="sm"
                variant="normal-stone"
                fullWidth
                onClick={async () => {
                  const code = encodeDeckCode(activeCardsMap);
                  try {
                    await navigator.clipboard?.writeText(code);
                    setShareStatus('共有コードをコピーしました！');
                  } catch {
                    setShareStatus('上の枠からテキストをコピーしてください。');
                  }
                }}
              >
                コードをコピー
              </GameButton>

              <div style={{ borderTop: '1.5px dashed #c9b075', paddingTop: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
                <strong style={{ fontSize: 13 }}>共有コードを読み込む</strong>
                <textarea
                  rows={2}
                  aria-label="共有コード入力"
                  placeholder="CF2-..."
                  className={styles.codeTextarea}
                  value={importDraft}
                  onChange={(e) => setImportDraft(e.target.value)}
                />
                <GameButton
                  size="sm"
                  variant="primary-gold"
                  fullWidth
                  onClick={() => {
                    const res = decodeDeckCode(importDraft, cards);
                    if (!res.ok) {
                      setShareStatus(res.reason);
                      return;
                    }
                    importCustomDeck(res.cards);
                    setImportDraft('');
                    setShareStatus(
                      res.skipped > 0
                        ? `読み込み完了！（${Object.keys(res.cards).length}種・未対応${res.skipped}件除外）`
                        : `読み込み完了！（${Object.keys(res.cards).length}種）`
                    );
                  }}
                >
                  ★ {activeCustomName} に読み込む
                </GameButton>
              </div>

              {shareStatus && (
                <div style={{ fontSize: 12, fontWeight: 900, color: '#24479b', textAlign: 'center' }} role="status">
                  {shareStatus}
                </div>
              )}
              </ParchmentSheet>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      <AnimatePresence>
        {backupOpen && (
          <motion.div
            key="deck-backup-modal"
            className={styles.modalBackdrop}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.16 }}
            onClick={() => setBackupOpen(false)}
          >
            <motion.div
              initial={{ scale: 0.92, y: 16, opacity: 0 }}
              animate={{ scale: 1, y: 0, opacity: 1 }}
              exit={{ scale: 0.94, y: 12, opacity: 0 }}
              transition={{ type: 'spring', stiffness: 420, damping: 30 }}
              style={{ width: '100%', maxWidth: 420 }}
              onClick={(e) => e.stopPropagation()}
            >
              <ParchmentSheet className={styles.backupSheet}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, paddingBottom: 8, borderBottom: '1.5px dashed #c9a25e' }}>
                  <strong style={{ fontSize: 17 }}>マイデッキの控え</strong>
                  <RoundButton onClick={() => setBackupOpen(false)} aria-label="閉じる">
                    <PaintedIcon name="close" size={16} />
                  </RoundButton>
                </div>
                <div style={{ fontSize: 11, fontWeight: 800, color: 'var(--cf-ink-muted)', lineHeight: 1.5 }}>
                  クラウドのデッキで上書きする前の、この端末のマイデッキです（種類ごとに新しい3つ）。戻すと、今の4枠は控えに残してから入れかわります。
                </div>
                {backupError && (
                  <div role="alert" style={{ fontSize: 12, fontWeight: 800, color: '#a3322a', lineHeight: 1.5 }}>
                    {backupError === 'gone'
                      ? 'この控えは、もうありません（ほかのタブで新しい控えができて、押し出されました）。一覧を読み直しました。'
                      : '端末の空きが足りず、今のデッキを控えにとれないので、戻せませんでした。'}
                  </div>
                )}
                {backups.length === 0 ? (
                  <div style={{ fontSize: 12, fontWeight: 800 }}>控えはまだありません</div>
                ) : (
                  <ul className={styles.backupList} aria-label="控えの一覧">
                    {backups.map((b) => (
                      <li key={b.key} className={styles.backupItem}>
                        <div className={styles.backupHead}>
                          <span className="tabular">{new Date(b.at).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</span>
                          <span className={styles.backupKind} data-kind={b.kind}>
                            {b.kind === 'conflict' ? '競合のとき' : b.kind === 'tab' ? 'ほかのタブのとき' : '読み込みのとき'}
                          </span>
                        </div>
                        <div className={styles.backupNames}>
                          {b.decks.slots.map((d, i) => (
                            <span key={i} data-active={i === b.decks.active ? 'true' : undefined}>
                              {d.name}
                            </span>
                          ))}
                        </div>
                        <GameButton
                          size="sm"
                          variant="normal-stone"
                          onClick={() => {
                            const result = restoreDeckBackup(b.key);
                            if (result === 'ok') {
                              setBackupError(null);
                              setBackupOpen(false);
                            } else {
                              setBackupError(result);
                              if (result === 'gone') setBackupListRev((n) => n + 1);
                            }
                          }}
                        >
                          この控えに戻す
                        </GameButton>
                      </li>
                    ))}
                  </ul>
                )}
              </ParchmentSheet>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </section>
  );
}
