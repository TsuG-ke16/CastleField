import { useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { motion } from 'motion/react';
import { useAppStore } from '../stores/useAppStore';
import { cardTypeToImagePath, loadCardStories, loadModeBundle } from '../engine/dataLoader';
import type { ModeBundle } from '../engine/dataLoader';
import type { CardDef, ModeId } from '../engine/types';
import {
  KIND_LABEL,
  type ElementTable,
  cardDescription,
  cardShort,
  elementName,
  fusionPaths,
  mpCostOf,
  searchText,
  soldierFamilies,
} from '../engine/cardText';
// @ts-ignore - vanilla JS Setup helpers
import { dropRates, rewardOdds } from '@game/Setup.js';
import { GameCard } from '../components/ui/GameCard';
import { GameButton } from '../components/ui/GameButton';
import { ParchmentSheet } from '../components/ui/Surfaces';
import { Card3DModal } from '../scene3d/Card3DModal';
import styles from './CardGuideScreen.module.css';

type GuideCardDef = CardDef & { monster?: string; faction?: string };
type RarityDef = { name: string; color?: string; mpCost?: number; special?: boolean; dropRate?: number };
type MonsterDef = {
  name: string;
  hp: number;
  attack: number;
  element?: string;
  castleAttack: number;
  attackEvery: number;
  rewardRarity?: string;
  reward?: number;
};
type Tab = 'cards' | 'monsters' | 'rates';
type Rules = Record<string, unknown> & { maxMp?: number; mpAllCards?: boolean };

const TABS: Array<{ id: Tab; label: string }> = [
  { id: 'cards', label: 'カード' },
  { id: 'monsters', label: '魔物' },
  { id: 'rates', label: '排出率' },
];

const MODES: Array<{ id: ModeId; label: string }> = [
  { id: 'kingdom', label: '通常' },
  { id: 'classic', label: 'クラシック' },
  { id: 'factions', label: '4陣営' },
];

const KIND_CHIPS = [
  { id: '', label: 'すべて' },
  { id: 'soldier', label: '兵士' },
  { id: 'spell', label: '魔法' },
  { id: 'weapon', label: '武器' },
  { id: 'defense', label: '防御' },
  { id: 'beast', label: '魔物の駒' },
];

const FACTION_LABEL: Record<string, string> = { king: '王国', forest: '森の同盟', demon: '魔族軍', dragon: '竜族帝国' };

function factionOfKey(type: string): string {
  const m = type.match(/^(?:fac|classic)_(king|forest|demon|dragon)_/);
  return m ? m[1] : '';
}

function fmtRate(rate: number, digits = 3): string {
  return `${rate.toFixed(digits)}%`;
}

export function CardGuideScreen({ onBack }: { onBack: () => void }) {
  const data = useAppStore((s) => s.data);
  const pageRef = useRef<HTMLElement>(null);
  const savedScroll = useRef(0);

  const [tab, setTab] = useState<Tab>('cards');
  const [mode, setMode] = useState<ModeId>('kingdom');
  const [bundle, setBundle] = useState<ModeBundle | null>(null);
  const [stories, setStories] = useState<Record<string, string>>({});
  const [query, setQuery] = useState('');
  const [rarityFilter, setRarityFilter] = useState('');
  const [kindFilter, setKindFilter] = useState('');
  const [familyFilter, setFamilyFilter] = useState('');
  const [factionFilter, setFactionFilter] = useState('');
  const [detail, setDetail] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    void loadCardStories().then((m) => {
      if (alive) setStories(m);
    });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    if (!data) return;
    let alive = true;
    setBundle(null);
    void loadModeBundle(mode, data).then((b) => {
      if (alive) setBundle(b);
    });
    return () => {
      alive = false;
    };
  }, [mode, data]);

  const [view3D, setView3D] = useState(false);

  // 詳細を開く・閉じるときに、一覧のスクロール位置を覚えて戻す
  useLayoutEffect(() => {
    const el = pageRef.current;
    if (!el) return;
    el.scrollTop = detail ? 0 : savedScroll.current;
    if (!detail) setView3D(false);
  }, [detail]);

  const rarities = (data?.rarities ?? {}) as Record<string, RarityDef>;
  const cards = (bundle?.cards ?? {}) as Record<string, GuideCardDef>;
  const rules = (bundle?.rules ?? {}) as Rules;
  const useRarities = bundle?.useRarities ?? true;
  const monsters = (data?.monsters ?? {}) as unknown as Record<string, MonsterDef>;
  const kingdomRules = (data?.rules ?? {}) as Rules;

  const families = useMemo(() => (mode === 'kingdom' ? soldierFamilies(cards) : []), [cards, mode]);

  const deferredQuery = useDeferredValue(query);
  const matches = useMemo(() => {
    const q = searchText(deferredQuery.trim());
    const familyTypes = families.find((f) => f.root === familyFilter)?.types;
    return Object.entries(cards).filter(([type, card]) => {
      if (useRarities && rarityFilter && card.rarity !== rarityFilter) return false;
      if (kindFilter === 'beast' ? !card.monster : kindFilter && card.kind !== kindFilter) return false;
      if (familyFilter && !familyTypes?.includes(type)) return false;
      if (factionFilter && factionOfKey(type) !== factionFilter) return false;
      if (q && !searchText(card.name).includes(q)) return false;
      return true;
    });
  }, [cards, families, deferredQuery, rarityFilter, kindFilter, familyFilter, factionFilter, useRarities]);

  const groups = useMemo(() => {
    if (useRarities) {
      return Object.entries(rarities)
        .map(([id, r]) => ({ id, title: r.name, color: r.color, members: matches.filter(([, c]) => c.rarity === id) }))
        .filter((g) => g.members.length);
    }
    return Object.entries(KIND_LABEL)
      .map(([id, title]) => ({ id, title, color: undefined as string | undefined, members: matches.filter(([, c]) => c.kind === id) }))
      .filter((g) => g.members.length);
  }, [matches, rarities, useRarities]);

  const flatOrder = useMemo(() => groups.flatMap((g) => g.members.map(([type]) => type)), [groups]);
  const detailIndex = detail ? flatOrder.indexOf(detail) : -1;
  const prevType = detailIndex > 0 ? flatOrder[detailIndex - 1] : null;
  const nextType = detailIndex >= 0 && detailIndex < flatOrder.length - 1 ? flatOrder[detailIndex + 1] : null;

  const baseRates = useMemo<Record<string, number>>(
    () => (data ? (dropRates(data.cards, data.rarities) as Record<string, number>) : {}),
    [data],
  );
  const rates = mode === 'kingdom' ? baseRates : {};

  const openDetail = (type: string) => {
    savedScroll.current = pageRef.current?.scrollTop ?? 0;
    setDetail(type);
  };
  const jumpDetail = (type: string) => {
    // 詳細から別のカード（合成先など）へ。戻る先は元の一覧のまま
    setDetail(type);
    if (pageRef.current) pageRef.current.scrollTop = 0;
  };
  const backLabel = tab === 'monsters' ? '← 魔物一覧へ' : tab === 'rates' ? '← 排出率へ' : '← カード一覧へ';
  const closeDetail = () => {
    const type = detail;
    setDetail(null);
    // 一覧は消していないので、開いたカードにフォーカスを戻す
    requestAnimationFrame(() => {
      const el = pageRef.current?.querySelector<HTMLElement>(`[data-guide-type="${type}"] [role="button"]`);
      el?.focus({ preventScroll: true });
    });
  };

  useEffect(() => {
    if (!detail || view3D) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'ArrowLeft' && prevType) {
        e.preventDefault();
        jumpDetail(prevType);
      } else if (e.key === 'ArrowRight' && nextType) {
        e.preventDefault();
        jumpDetail(nextType);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        closeDetail();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  const resetFilters = () => {
    setQuery('');
    setRarityFilter('');
    setKindFilter('');
    setFamilyFilter('');
    setFactionFilter('');
  };

  const changeMode = (next: ModeId) => {
    setMode(next);
    resetFilters();
  };

  const header = (title: string, back: () => void, backLabel: string) => (
    <div className={styles.headerRow}>
      <GameButton size="sm" variant="normal-stone" onClick={back}>
        {backLabel}
      </GameButton>
      <h1 className={styles.title}>{title}</h1>
    </div>
  );

  if (!data) {
    return (
      <section className={styles.page} ref={pageRef} aria-label="図鑑">
        {header('カード・魔物図鑑', onBack, '← メニュー')}
        <p className={styles.note}>読み込み中…</p>
      </section>
    );
  }

  const detailDef = detail ? cards[detail] ?? (data.cards as Record<string, GuideCardDef>)[detail] : undefined;

  function renderDetail(def: GuideCardDef, type: string) {
    const detailCards = cards[type] ? cards : (data!.cards as Record<string, GuideCardDef>);
    const detailRules = cards[type] ? rules : kingdomRules;
    const rarity = rarities[def.rarity ?? ''];
    const isKingdom = detailCards === (data!.cards as Record<string, GuideCardDef>);
    const mp = mpCostOf(def, detailRules, rarities);
    const family = isKingdom ? soldierFamilies(detailCards).find((f) => f.types.includes(type)) : undefined;
    const story = stories[type];
    const element = def.element ?? (def as GuideCardDef & { innateElement?: string }).innateElement;
    const rate = isKingdom ? baseRates[type] : undefined;
    const paths = isKingdom && !def.monster ? fusionPaths(type, detailCards) : [];
    const multiplier = Number(detailRules.soldierCastleDamageMultiplier ?? 1);
    return (
      <motion.div
        key={type}
        className={styles.body}
        aria-label={`${def.name}のくわしい説明`}
        initial={{ opacity: 0, y: 10 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.18, ease: 'easeOut' }}
      >

        <ParchmentSheet className={styles.detailSheet}>
          <div className={styles.detailHero}>
            <div className={styles.detailCard}>
              <GameCard typeKey={type} card={def} width={132} />
            </div>
            <div className={styles.detailInfo}>
              <h2 className={styles.detailName}>{def.name}</h2>
              <div className={styles.tagRow}>
                {rarity && (
                  <span className={styles.tag} style={{ borderColor: rarity.color, color: rarity.color }}>
                    {rarity.name}
                  </span>
                )}
                <span className={styles.tag}>{KIND_LABEL[def.kind] ?? def.kind}</span>
                {element && <span className={styles.tag}>{elementName(element)}属性</span>}
                {factionOfKey(type) && <span className={styles.tag}>{FACTION_LABEL[factionOfKey(type)]}</span>}
              </div>
              {family && (
                <p className={styles.small}>
                  {family.name}：{family.note}
                </p>
              )}
              <p className={styles.small}>
                MPコスト：{mp}。
                {def.effect === 'gainMp'
                  ? `MPを${def.amount}回復。上限${detailRules.maxMp ?? '-'}、超過分は失われます。`
                  : Number(detailRules.mpPerTurn) > 0
                    ? `自分のターンの始めにMP+${detailRules.mpPerTurn}。`
                    : detailRules.maxMp
                      ? 'MPは自然回復しません。'
                      : ''}
              </p>
            </div>
          </div>

          <p className={styles.effect}>{cardDescription(def, detailRules, { monsters: isKingdom, elements: isKingdom ? null : (bundle?.elements as { elements?: ElementTable } | undefined)?.elements })}</p>

          {story && (
            <details className={styles.story} open>
              <summary>ストーリー</summary>
              <p>{story}</p>
            </details>
          )}

          {def.kind === 'soldier' && (
            <p className={styles.small}>
              {def.range
                ? `射程${def.range}マス。出した次の自分の番から撃ち、${def.stay}回で帰還。撃てない・凍結の番も回数が減る。向かってくる兵士とは通常の戦いになる。`
                : `速さ${def.speed}マス。出した番は動かず、次の自分の番から進軍。城に届くと攻撃力×${multiplier}のダメージ。`}
            </p>
          )}

          {def.monster ? (
            <p className={styles.small}>魔物を倒してとどめを刺すと手札に入ります。使ったり捨てたりすると、使い切り置き場へ移ります。</p>
          ) : (
            <>
              {rate !== undefined && <p className={styles.small}>排出率：{fmtRate(rate)}</p>}
              {isKingdom && (
                <>
                  <h3 className={styles.sub}>合成の流れ</h3>
                  {paths.map((path) => (
                    <p key={path.join('>')} className={styles.fusionPath}>
                      {path.map((id, i) => (
                        <span key={id}>
                          {i > 0 && <span className={styles.arrow}> → </span>}
                          {id === type ? (
                            <b>{detailCards[id].name}</b>
                          ) : (
                            <button type="button" className={styles.linkBtn} onClick={() => jumpDetail(id)}>
                              {detailCards[id].name}
                            </button>
                          )}
                        </span>
                      ))}
                    </p>
                  ))}
                  <p className={styles.small}>
                    {def.fuseTo && detailCards[def.fuseTo]
                      ? `同じ${def.name}を2枚で、${detailCards[def.fuseTo].name}に合成できます。`
                      : 'これ以上は合成できません。'}
                  </p>
                </>
              )}
            </>
          )}
          <div style={{ marginTop: 12, display: 'flex', flexDirection: 'column', gap: 8 }}>
            <GameButton size="sm" variant="selected-royal" fullWidth onClick={() => setView3D(true)}>
              3Dで眺める（表面・裏面スキン）
            </GameButton>
            {detailIndex >= 0 && flatOrder.length > 1 && (
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <GameButton
                  size="sm"
                  variant="normal-stone"
                  disabled={!prevType}
                  onClick={() => prevType && jumpDetail(prevType)}
                >
                  ← 前のカード
                </GameButton>
                <span className="tabular" style={{ fontSize: 12, fontWeight: 900, color: 'var(--cf-ink-muted)' }}>
                  {detailIndex + 1} / {flatOrder.length}
                </span>
                <GameButton
                  size="sm"
                  variant="normal-stone"
                  disabled={!nextType}
                  onClick={() => nextType && jumpDetail(nextType)}
                >
                  次のカード →
                </GameButton>
              </div>
            )}
          </div>
        </ParchmentSheet>
        {view3D && <Card3DModal typeKey={type} card={def} onClose={() => setView3D(false)} />}
      </motion.div>
    );
  }

  // ---------- 魔物 ----------
  const growthEvery = Number(kingdomRules.monsterEvolveEvery ?? 0);
  const growthMultiplier = kingdomRules.monsterEvolveMultiplier;
  const renderMonsters = () => {
    const cardPool = data.cards as Record<string, GuideCardDef>;
    const chain = Object.entries(rarities).filter(([, r]) => !r.special).map(([id]) => id);
    return (
      <div className={styles.monsterList}>
        <p className={styles.note}>
          魔物は通常モードの内容です（クラシック・4陣営には魔物の図鑑はありません）。放置するほど城への攻撃が重くなる。とどめを刺すとカード！ 表示は出現時の基準値で、広場では人数に応じてHPが増えます。
        </p>
        {Object.entries(monsters).map(([type, def]) => {
          const piece = Object.keys(cardPool).find((key) => cardPool[key].monster === type);
          const odds = def.rewardRarity
            ? (rewardOdds(data.cards, data.rarities, def.rewardRarity, Number(kingdomRules.rewardLuckyChance ?? 0)) as Array<{
                rarity: string;
                rate: number;
                lucky: boolean;
              }>)
            : [];
          const start = chain.indexOf(def.rewardRarity ?? '');
          const stages = start < 0 ? [] : chain.slice(start).map((id, i) => `${i * growthEvery}周後：${rarities[id].name}`);
          return (
            <ParchmentSheet key={type} className={styles.monsterSheet}>
              <div className={styles.monsterRow}>
                <img
                  className={styles.monsterArt}
                  src={cardTypeToImagePath(`beast_${type}`)}
                  alt=""
                  loading="lazy"
                  decoding="async"
                />
                <div className={styles.monsterInfo}>
                  <h3 className={styles.monsterName}>{def.name}</h3>
                  <p className={styles.small}>
                    HP {def.hp} ／ 攻撃 {def.attack} ／ {elementName(def.element) || '属性なし'}
                  </p>
                  <p className={styles.small}>
                    {def.attackEvery}周ごとに城へ{def.castleAttack}ダメージ。攻めるたびに＋{String(kingdomRules.monsterAttackGrowth ?? 0)}
                  </p>
                  {odds.length > 0 ? (
                    <p className={styles.small}>
                      {odds
                        .map((o) => `${rarities[o.rarity]?.name ?? o.rarity} ${o.rate.toFixed(1)}%${o.lucky ? '（ラッキー）' : ''}`)
                        .join(' ／ ')}
                    </p>
                  ) : (
                    <p className={styles.small}>コイン {def.reward ?? 0}</p>
                  )}
                  {growthEvery > 0 && stages.length > 0 && (
                    <p className={styles.small}>
                      出現から{growthEvery}周ごとに成長。HP・攻撃・城への攻撃が{String(growthMultiplier)}倍（端数調整あり）。{stages.join(' → ')}。最高レア到達後も能力は成長。
                    </p>
                  )}
                  {piece && (
                    <button
                      type="button"
                      className={styles.chip}
                      onClick={() => openDetail(piece)}
                    >
                      仲間になった姿を見る
                    </button>
                  )}
                </div>
              </div>
            </ParchmentSheet>
          );
        })}
      </div>
    );
  };

  // ---------- 排出率 ----------
  const renderRates = () => (
    <div className={styles.rateList}>
      <p className={styles.note}>
        表示は通常モードの基本のドロー確率です（クラシック・4陣営は排出で手に入れません）。入手券は指定レアリティ、合成は決まったカードを獲得します。加護・運命の祈りの効果は試合中のみ。
      </p>
      {Object.entries(rarities).map(([id, def]) => {
        const members = Object.entries(data.cards as Record<string, GuideCardDef>).filter(([, c]) => c.rarity === id);
        if (!members.length) return null;
        const total = members.reduce((sum, [key]) => sum + (baseRates[key] ?? 0), 0);
        return (
          <details key={id} className={styles.rateGroup} style={{ borderColor: def.color }}>
            <summary className={styles.rateSummary}>
              <span className={styles.rateName}>{def.name}</span>
              <span className={`${styles.rateTotal} tabular`}>{total.toFixed(2)}%</span>
              <span className={styles.meter} aria-hidden="true">
                <span className={styles.meterFill} style={{ width: `${Math.min(100, total)}%`, background: def.color }} />
              </span>
            </summary>
            {members.map(([key, card]) => (
              <button type="button" key={key} className={styles.rateRow} onClick={() => openDetail(key)}>
                <span>{card.name}</span>
                <b className="tabular">{fmtRate(baseRates[key] ?? 0)}</b>
              </button>
            ))}
          </details>
        );
      })}
      <h3 className={styles.sub}>魔物の報酬とラッキーの内訳</h3>
      {renderMonsters()}
    </div>
  );

  // ---------- カード一覧 ----------
  const renderCards = () => (
    <>
      <div className={styles.modeRow} role="group" aria-label="モード">
        {MODES.map((m) => (
          <button
            key={m.id}
            type="button"
            aria-pressed={mode === m.id}
            className={`${styles.chip} ${mode === m.id ? styles.chipActive : ''}`}
            onClick={() => changeMode(m.id)}
          >
            {m.label}
          </button>
        ))}
      </div>
      <div className={styles.searchRow}>
        <input
          type="search"
          className={styles.searchInput}
          placeholder="カード名で探す（例：歩兵、ドラゴン）"
          aria-label="カード名で探す"
          autoComplete="off"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <span className={`${styles.countPill} tabular`} role="status">
          {matches.length}種
        </span>
      </div>
      {useRarities && (
        <div className={styles.chipStrip} role="group" aria-label="レアリティ">
          {[['', 'すべて'], ...Object.entries(rarities).map(([id, r]) => [id, r.name])].map(([id, label]) => (
            <button
              key={id}
              type="button"
              className={`${styles.chip} ${rarityFilter === id ? styles.chipActive : ''}`}
              onClick={() => setRarityFilter(id)}
            >
              {label}
            </button>
          ))}
        </div>
      )}
      <div className={styles.chipStrip} role="group" aria-label="種類">
        {KIND_CHIPS.filter((k) => k.id !== 'beast' || mode === 'kingdom').map((k) => (
          <button
            key={k.id}
            type="button"
            className={`${styles.chip} ${kindFilter === k.id ? styles.chipActive : ''}`}
            onClick={() => {
              setKindFilter(k.id);
              if (k.id !== 'soldier') setFamilyFilter('');
            }}
          >
            {k.label}
          </button>
        ))}
      </div>
      {families.length > 0 && (
        <div className={styles.chipStrip} role="group" aria-label="兵士の系統">
          {[{ root: '', name: '全系統' }, ...families].map((f) => (
            <button
              key={f.root}
              type="button"
              className={`${styles.chip} ${familyFilter === f.root ? styles.chipActive : ''}`}
              onClick={() => {
                setFamilyFilter(f.root);
                if (f.root) setKindFilter('soldier');
              }}
            >
              {f.name}
            </button>
          ))}
        </div>
      )}
      {mode === 'factions' && (
        <div className={styles.chipStrip} role="group" aria-label="陣営">
          {[['', '全陣営'], ...Object.entries(FACTION_LABEL)].map(([id, label]) => (
            <button
              key={id}
              type="button"
              className={`${styles.chip} ${factionFilter === id ? styles.chipActive : ''}`}
              onClick={() => setFactionFilter(id)}
            >
              {label}
            </button>
          ))}
        </div>
      )}

      {!bundle ? (
        <p className={styles.note}>読み込み中…</p>
      ) : matches.length === 0 ? (
        <div className={styles.empty}>
          <p>この条件のカードはありません。</p>
          <GameButton size="sm" onClick={resetFilters}>
            検索と絞り込みを解除
          </GameButton>
        </div>
      ) : (
        groups.map((g) => (
          <section key={g.id} className={styles.group}>
            <h2 className={styles.groupTitle} style={g.color ? { borderLeftColor: g.color } : undefined}>
              {g.title} · {g.members.length}種
            </h2>
            <div className={styles.grid}>
              {g.members.map(([type, def]) => (
                <div key={type} className={styles.tile} data-guide-type={type}>
                  <GameCard typeKey={type} card={def} lazy onClick={() => openDetail(type)} />
                  <div className={`${styles.short} tabular`}>
                    {cardShort(def).map(([mark, text], i) => (
                      <span key={`${i}-${mark}`}>
                        {mark}
                        {text}
                      </span>
                    ))}
                  </div>
                  <small className={styles.source}>
                    {def.monster ? '魔物を倒して獲得' : rates[type] !== undefined ? fmtRate(rates[type]) : ''}
                  </small>
                </div>
              ))}
            </div>
          </section>
        ))
      )}
    </>
  );

  return (
    <section className={styles.page} ref={pageRef} aria-label="カード・魔物図鑑">
      {detail && detailDef ? header(detailDef.name, closeDetail, backLabel) : header('カード・魔物図鑑', onBack, '← メニュー')}
      <div className={styles.body} hidden={Boolean(detail && detailDef)}>
        <div className={styles.tabRow} role="tablist" aria-label="図鑑の種類">
          {TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={tab === t.id}
              className={`${styles.tab} ${tab === t.id ? styles.tabActive : ''}`}
              onClick={() => setTab(t.id)}
            >
              {t.label}
            </button>
          ))}
        </div>
        {tab === 'cards' && renderCards()}
        {tab === 'monsters' && renderMonsters()}
        {tab === 'rates' && renderRates()}
      </div>
      {detail && detailDef && renderDetail(detailDef, detail)}
    </section>
  );
}
