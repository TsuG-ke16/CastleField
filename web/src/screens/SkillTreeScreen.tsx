import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { useAppStore } from '../stores/useAppStore';
import { SkillTreeCanvas, type SkillTreeCanvasHandle } from '../pixi/SkillTreeCanvas';
import { GameButton } from '../components/ui/GameButton';
import { PaintedIcon } from '../components/ui/PaintedIcon';
import styles from './SkillTreeScreen.module.css';

interface NormalizedNode {
  id: string;
  name: string;
  group: string;
  kind?: string;
  x: number;
  y: number;
  desc?: string;
  ends: string[] | null;
}

const TIER_LABELS: Record<string, string> = {
  '01': '入門',
  '02': '分岐・左',
  '03': '分岐・右',
  '04': '連携・左',
  '05': '連携・右',
  '06': '熟練・左',
  '07': '熟練・右',
  '08': '★ 奥義',
};

/** BFSで現在の取得済みネットワーク（START含む）から対象ノードへの最短未取得経路を求める */
function findShortestUnlockPath(
  targetId: string,
  adjacency: Map<string, string[]>,
  unlockedSet: Set<string>
): string[] {
  if (targetId === 'START' || unlockedSet.has(targetId)) return [];
  const roots = ['START', ...unlockedSet];
  const visited = new Set<string>(roots);
  const parent = new Map<string, string | null>();
  const queue: string[] = [];
  for (const r of roots) {
    parent.set(r, null);
    queue.push(r);
  }
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const nxt of adjacency.get(cur) || []) {
      if (visited.has(nxt)) continue;
      visited.add(nxt);
      parent.set(nxt, cur);
      if (nxt === targetId) {
        // Reconstruct path including the starting unlocked anchor for edge highlighting
        const rev: string[] = [nxt];
        let p = parent.get(nxt) ?? null;
        while (p !== null) {
          rev.push(p);
          if (p === 'START' || unlockedSet.has(p)) break;
          p = parent.get(p) ?? null;
        }
        return rev.reverse();
      }
      queue.push(nxt);
    }
  }
  return [];
}

export function SkillTreeScreen({ onBack }: { onBack: () => void }) {
  const { data, unlockedSkills, toggleSkillNode, resetSkills } = useAppStore();
  const canvasRef = useRef<SkillTreeCanvasHandle | null>(null);
  const [viewMode, setViewMode] = useState<'map' | 'tree'>('map');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [activeGroup, setActiveGroup] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [searchHitIdx, setSearchHitIdx] = useState(0);
  const [resetArmed, setResetArmed] = useState(false);

  const groupsMeta = useMemo(() => data?.skillTree?.groups || {}, [data]);
  const budget = data?.skillTree?.budget ?? 12;

  useEffect(() => {
    if (!resetArmed) return;
    if (unlockedSkills.length === 0) {
      setResetArmed(false);
      return;
    }
    const timer = window.setTimeout(() => setResetArmed(false), 4000);
    return () => window.clearTimeout(timer);
  }, [resetArmed, unlockedSkills.length]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && selectedId) {
        setSelectedId(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selectedId]);

  const nodes = useMemo<NormalizedNode[]>(() => {
    const raw = data?.skillTree;
    if (!raw) return [];
    const list: NormalizedNode[] = (raw.nodes || []).map((n) => ({
      id: n.id,
      name: n.name,
      group: n.group,
      kind: n.ultimate ? 'ultimate' : n.cross ? 'cross' : n.kind,
      x: n.layout?.x ?? n.x ?? 0,
      y: n.layout?.y ?? n.y ?? 0,
      desc: n.desc || n.description,
      ends: n.ends || null,
    }));
    if (raw.start && !list.some((n) => n.id === 'START')) {
      list.unshift({
        id: raw.start.id || 'START',
        name: raw.start.name || 'スタート',
        group: 'START',
        kind: 'start',
        x: raw.start.layout?.x ?? 0,
        y: raw.start.layout?.y ?? 0,
        desc: 'すべてのスキル経路の起点です。ここから好きな系統へ伸ばせます。',
        ends: null,
      });
    }
    return list;
  }, [data]);

  const nodeById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);

  const edges = useMemo(() => {
    const raw = data?.skillTree;
    if (!raw) return [] as Array<[string, string]>;
    const template = raw.edges || [];
    const nonCrossGroups = new Set((raw.nodes || []).filter((n) => !n.cross).map((n) => n.group));
    const expanded: Array<[string, string]> = [];
    for (const g of nonCrossGroups) {
      for (const [a, b] of template) {
        const na = a === 'START' ? 'START' : `${g}${a}`;
        const nb = b === 'START' ? 'START' : `${g}${b}`;
        expanded.push([na, nb]);
      }
    }
    for (const n of raw.nodes || []) {
      if (Array.isArray(n.ends)) {
        for (const endId of n.ends) {
          expanded.push([n.id, endId]);
        }
      }
    }
    return expanded;
  }, [data]);

  const adjacency = useMemo(() => {
    const map = new Map<string, string[]>();
    const add = (a: string, b: string) => {
      const list = map.get(a);
      if (list) list.push(b);
      else map.set(a, [b]);
    };
    for (const [a, b] of edges) {
      add(a, b);
      add(b, a);
    }
    return map;
  }, [edges]);

  const orderedGroups = useMemo(() => {
    const raw = data?.skillTree;
    const list: string[] = [];
    const seen = new Set<string>();
    for (const g of raw?.ring || []) {
      if (!seen.has(g)) {
        seen.add(g);
        list.push(g);
      }
    }
    if (raw?.center && !seen.has(raw.center)) {
      seen.add(raw.center);
      list.push(raw.center);
    }
    for (const n of nodes) {
      if (n.group && n.group !== 'START' && n.kind !== 'cross' && !seen.has(n.group)) {
        seen.add(n.group);
        list.push(n.group);
      }
    }
    return list;
  }, [data, nodes]);

  const unlockedSet = useMemo(() => new Set(unlockedSkills), [unlockedSkills]);

  const unlockableSet = useMemo(() => {
    const set = new Set<string>();
    for (const [aId, bId] of edges) {
      const aReady = aId === 'START' || unlockedSet.has(aId);
      const bReady = bId === 'START' || unlockedSet.has(bId);
      if (aReady && !bReady) set.add(bId);
      if (bReady && !aReady) set.add(aId);
    }
    return set;
  }, [edges, unlockedSet]);

  const unlockedByGroup = useMemo(() => {
    const counts = new Map<string, number>();
    for (const n of nodes) {
      if (n.group && n.group !== 'START' && unlockedSet.has(n.id)) {
        counts.set(n.group, (counts.get(n.group) || 0) + 1);
      }
    }
    return counts;
  }, [nodes, unlockedSet]);

  const currentTreeGroup = useMemo(() => {
    if (activeGroup && orderedGroups.includes(activeGroup)) return activeGroup;
    const firstWithUnlock = orderedGroups.find((g) => (unlockedByGroup.get(g) || 0) > 0);
    return firstWithUnlock || orderedGroups[0] || 'C';
  }, [activeGroup, orderedGroups, unlockedByGroup]);

  const groupLabel = (g: string) => {
    if (g === 'START') return '起点';
    if (g === 'X') return '交差';
    return groupsMeta[g]?.name || `${g}系`;
  };

  const groupColor = (g: string) => {
    if (g === 'X') return '#d97706';
    return groupsMeta[g]?.color || '#c9a15a';
  };

  const searchQuery = search.trim().toLowerCase();

  const searchMatches = useMemo(() => {
    if (!searchQuery) return [];
    return nodes.filter((n) => {
      if (n.id === 'START') return false;
      const gName = groupLabel(n.group).toLowerCase();
      return (
        n.name.toLowerCase().includes(searchQuery) ||
        n.id.toLowerCase().includes(searchQuery) ||
        gName.includes(searchQuery) ||
        (n.desc || '').toLowerCase().includes(searchQuery)
      );
    });
  }, [nodes, searchQuery, groupsMeta]);

  const searchHighlightIds = useMemo(() => searchMatches.map((m) => m.id), [searchMatches]);

  useEffect(() => {
    setSearchHitIdx(0);
  }, [searchQuery]);

  // PoE 2 auto-path preview: hover takes priority on desktop, otherwise selected node
  const previewTargetId = hoveredId || selectedId;
  const previewPathWithAnchor = useMemo(() => {
    if (!previewTargetId) return [];
    return findShortestUnlockPath(previewTargetId, adjacency, unlockedSet);
  }, [previewTargetId, adjacency, unlockedSet]);

  // Selected node's unlockable path (excluding anchor node that is already unlocked/START)
  const selectedUnlockPath = useMemo(() => {
    if (!selectedId) return [];
    const full = findShortestUnlockPath(selectedId, adjacency, unlockedSet);
    return full.filter((id) => id !== 'START' && !unlockedSet.has(id));
  }, [selectedId, adjacency, unlockedSet]);

  const remainingPt = Math.max(0, budget - unlockedSkills.length);
  const isMaxed = unlockedSkills.length >= budget;

  const selectedNode = useMemo(
    () => (selectedId ? nodeById.get(selectedId) || null : null),
    [nodeById, selectedId]
  );

  const isSelectedUnlocked = selectedNode ? unlockedSet.has(selectedNode.id) : false;
  const isSelectedUnlockable = selectedNode ? unlockableSet.has(selectedNode.id) : false;

  const handleUnlockPath = (ids: string[]) => {
    for (const id of ids) {
      if (!unlockedSet.has(id)) {
        toggleSkillNode(id);
      }
    }
  };

  const handleJumpNextSearch = () => {
    if (searchMatches.length === 0) return;
    const hit = searchMatches[searchHitIdx % searchMatches.length];
    setSearchHitIdx((i) => (i + 1) % searchMatches.length);
    setSelectedId(hit.id);
    if (viewMode === 'map') {
      canvasRef.current?.focusNode(hit.id, 1.08);
    }
  };

  const groupSlotNode = (slot: string) => nodeById.get(`${currentTreeGroup}${slot}`) || null;

  const relatedCrossNodes = useMemo(() => {
    return nodes.filter((n) => {
      if (n.kind !== 'cross' || !Array.isArray(n.ends)) return false;
      return n.ends.some((endId) => nodeById.get(endId)?.group === currentTreeGroup);
    });
  }, [nodes, nodeById, currentTreeGroup]);

  const renderNodeCard = (node: NormalizedNode | null, extraSubtitle?: string) => {
    if (!node) return <div />;
    const unlocked = unlockedSet.has(node.id);
    const unlockable = !unlocked && unlockableSet.has(node.id);
    const isUltimate = node.kind === 'ultimate';
    const isCross = node.kind === 'cross';
    const selected = selectedId === node.id;
    const suffix = node.id.slice(-2);
    const tierTag = extraSubtitle || (isCross ? '交差' : TIER_LABELS[suffix] || node.id);
    const accent = groupColor(node.group);

    return (
      <button
        key={node.id}
        type="button"
        onClick={() => setSelectedId(node.id)}
        className={[
          styles.nodeCard,
          unlocked
            ? styles.nodeCardUnlocked
            : unlockable
              ? styles.nodeCardUnlockable
              : styles.nodeCardLocked,
          isUltimate ? styles.nodeCardUltimate : '',
          selected ? styles.nodeCardSelected : '',
        ]
          .filter(Boolean)
          .join(' ')}
        style={{ '--node-accent': accent } as CSSProperties}
      >
        <div className={styles.nodeTop}>
          <span className={styles.nodeTierTag}>{tierTag}</span>
          <span
            className={[
              styles.nodeStatePill,
              unlocked ? styles.pillUnlocked : unlockable ? styles.pillUnlockable : styles.pillLocked,
            ].join(' ')}
          >
            {unlocked ? '取得済' : unlockable ? '取得可' : '未到達'}
          </span>
        </div>
        <div className={styles.nodeName}>{node.name}</div>
        {node.desc && <div className={styles.nodeDesc}>{node.desc}</div>}
      </button>
    );
  };

  const n01 = groupSlotNode('01');
  const n02 = groupSlotNode('02');
  const n03 = groupSlotNode('03');
  const n04 = groupSlotNode('04');
  const n05 = groupSlotNode('05');
  const n06 = groupSlotNode('06');
  const n07 = groupSlotNode('07');
  const n08 = groupSlotNode('08');

  const isLit = (a: NormalizedNode | null, b: NormalizedNode | null) =>
    Boolean(a && b && unlockedSet.has(a.id) && unlockedSet.has(b.id));

  const currentAccent = groupColor(currentTreeGroup);
  const currentGroupUnlocked = unlockedByGroup.get(currentTreeGroup) || 0;

  return (
    <section className={styles.root} aria-label="スキルツリー">
      <header className={styles.header}>
        <GameButton size="sm" variant="normal-stone" onClick={onBack}>
          もどる
        </GameButton>
        <strong className={styles.title}>
          <PaintedIcon name="crown" size={18} />
          <span>スキル作戦図</span>
        </strong>
        <span className={`tabular ${styles.ptBadge} ${isMaxed ? styles.ptBadgeMax : ''}`}>
          残り {remainingPt}pt（{unlockedSkills.length}/{budget}）
        </span>
      </header>

      <div className={styles.toolbar}>
        <input
          type="search"
          placeholder="スキル名・効果でハイライト検索…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          aria-label="スキル名・効果で検索"
          className={styles.searchInput}
        />
        {searchMatches.length > 0 && (
          <button type="button" className={styles.searchJumpBtn} onClick={handleJumpNextSearch}>
            {searchMatches.length}件・次へ
          </button>
        )}
        <div className={styles.viewSwitch} role="tablist" aria-label="表示切替">
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === 'map'}
            className={`${styles.viewBtn} ${viewMode === 'map' ? styles.viewBtnActive : ''}`}
            onClick={() => setViewMode('map')}
          >
            星座マップ
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === 'tree'}
            className={`${styles.viewBtn} ${viewMode === 'tree' ? styles.viewBtnActive : ''}`}
            onClick={() => setViewMode('tree')}
          >
            系統ツリー
          </button>
        </div>
        <GameButton
          size="sm"
          variant={resetArmed ? 'danger-ruby' : 'normal-stone'}
          disabled={unlockedSkills.length === 0}
          onClick={() => {
            if (!resetArmed) {
              setResetArmed(true);
              return;
            }
            setResetArmed(false);
            resetSkills();
          }}
          style={{ flexShrink: 0, whiteSpace: 'nowrap' }}
        >
          {resetArmed ? '確認' : 'リセット'}
        </GameButton>
      </div>

      {orderedGroups.length > 0 && (
        <div className={styles.groupBar} aria-label="スキル系統ジャンプ">
          {viewMode === 'map' && (
            <button
              type="button"
              onClick={() => {
                setActiveGroup(null);
                canvasRef.current?.resetView();
              }}
              className={`${styles.groupPill} ${activeGroup === null ? styles.groupPillActive : ''}`}
            >
              全体
            </button>
          )}
          {orderedGroups.map((g) => {
            const count = unlockedByGroup.get(g) || 0;
            const active = viewMode === 'tree' ? currentTreeGroup === g : activeGroup === g;
            return (
              <button
                key={g}
                type="button"
                onClick={() => {
                  if (viewMode === 'tree') {
                    setActiveGroup(g);
                    setSearch('');
                  } else if (active) {
                    setActiveGroup(null);
                    canvasRef.current?.resetView();
                  } else {
                    setActiveGroup(g);
                    canvasRef.current?.focusGroup(g);
                  }
                }}
                className={`${styles.groupPill} ${active ? styles.groupPillActive : ''}`}
              >
                <span className={styles.groupDot} style={{ background: groupColor(g) }} aria-hidden="true" />
                <span>{groupLabel(g)}</span>
                {count > 0 && <span className={`tabular ${styles.groupCount}`}>{count}</span>}
              </button>
            );
          })}
        </div>
      )}

      {viewMode === 'map' ? (
        <div className={styles.canvasWrap}>
          <SkillTreeCanvas
            ref={canvasRef}
            nodes={nodes}
            edges={edges}
            groupsMeta={groupsMeta}
            unlockedIds={unlockedSkills}
            selectedId={selectedId}
            previewPathIds={previewPathWithAnchor}
            highlightIds={searchHighlightIds}
            activeGroup={activeGroup}
            onSelectNode={(id) => {
              setSelectedId(id);
            }}
            onHoverNode={setHoveredId}
          />

          <div className={styles.mapHintPill}>
            系統タップで拡大・遠いノードも1タップ経路取得OK
          </div>

          <div
            className={`${styles.zoomControls} ${selectedNode ? styles.zoomControlsRaised : ''}`}
            aria-label="ズーム操作"
          >
            <button
              type="button"
              className={styles.zoomBtn}
              onClick={() => canvasRef.current?.zoomBy(1.3)}
              aria-label="拡大"
            >
              ＋
            </button>
            <button
              type="button"
              className={styles.zoomBtn}
              onClick={() => canvasRef.current?.zoomBy(0.77)}
              aria-label="縮小"
            >
              －
            </button>
            <button
              type="button"
              className={styles.zoomBtn}
              style={{ fontSize: 11 }}
              onClick={() => {
                setActiveGroup(null);
                canvasRef.current?.resetView();
              }}
              aria-label="全体表示"
            >
              全体
            </button>
          </div>
        </div>
      ) : (
        <div className={styles.scrollArea}>
          {searchQuery ? (
            searchMatches.length > 0 ? (
              <div className={styles.searchGrid}>
                {searchMatches.map((node) =>
                  renderNodeCard(node, `${groupLabel(node.group)}${node.kind === 'ultimate' ? '・奥義' : ''}`)
                )}
              </div>
            ) : (
              <div className={styles.emptyState}>「{search.trim()}」に一致するスキルが見つかりませんでした</div>
            )
          ) : (
            <div className={styles.treeWrap}>
              <div className={styles.groupBanner}>
                <div className={styles.groupBannerLeft}>
                  <span className={styles.groupCrest} style={{ background: currentAccent }} aria-hidden="true">
                    {groupLabel(currentTreeGroup).slice(0, 1)}
                  </span>
                  <div>
                    <div className={styles.groupBannerTitle}>{groupLabel(currentTreeGroup)}ツリー</div>
                    <div className={styles.groupBannerSub}>
                      上から順に解放して最下段の「★ 奥義」を目指そう（取得 {currentGroupUnlocked}/8）
                    </div>
                  </div>
                </div>
              </div>

              <div className={styles.treeBoard}>
                <div className={styles.tierSingle}>{renderNodeCard(n01)}</div>
                <div className={styles.connSplit} aria-hidden="true">
                  <div className={`${styles.connSplitStem} ${n01 && unlockedSet.has(n01.id) ? styles.connLit : ''}`} />
                  <div className={`${styles.connSplitBar} ${isLit(n01, n02) || isLit(n01, n03) ? styles.connLit : ''}`} />
                  <div className={`${styles.connSplitLeft} ${isLit(n01, n02) ? styles.connLit : ''}`} />
                  <div className={`${styles.connSplitRight} ${isLit(n01, n03) ? styles.connLit : ''}`} />
                </div>
                <div className={styles.tierPair}>
                  {renderNodeCard(n02)}
                  {renderNodeCard(n03)}
                </div>
                <div className={styles.connParallel} aria-hidden="true">
                  <div className={`${styles.connStick} ${isLit(n02, n04) ? styles.connLit : ''}`} />
                  <div className={`${styles.connStick} ${isLit(n03, n05) ? styles.connLit : ''}`} />
                </div>
                <div className={styles.tierPairBridged}>
                  {renderNodeCard(n04)}
                  <div
                    className={`${styles.bridgeLine} ${isLit(n04, n05) ? styles.bridgeLineActive : ''}`}
                    aria-hidden="true"
                  />
                  {renderNodeCard(n05)}
                </div>
                <div className={styles.connParallel} aria-hidden="true">
                  <div className={`${styles.connStick} ${isLit(n04, n06) ? styles.connLit : ''}`} />
                  <div className={`${styles.connStick} ${isLit(n05, n07) ? styles.connLit : ''}`} />
                </div>
                <div className={styles.tierPair}>
                  {renderNodeCard(n06)}
                  {renderNodeCard(n07)}
                </div>
                <div className={styles.connMerge} aria-hidden="true">
                  <div className={`${styles.connMergeLeft} ${isLit(n06, n08) ? styles.connLit : ''}`} />
                  <div className={`${styles.connMergeRight} ${isLit(n07, n08) ? styles.connLit : ''}`} />
                  <div className={`${styles.connMergeBar} ${isLit(n06, n08) || isLit(n07, n08) ? styles.connLit : ''}`} />
                  <div className={`${styles.connMergeStem} ${n08 && unlockedSet.has(n08.id) ? styles.connLit : ''}`} />
                </div>
                <div className={styles.tierSingle}>{renderNodeCard(n08)}</div>
              </div>

              {relatedCrossNodes.length > 0 && (
                <div className={styles.crossSection}>
                  <div className={styles.sectionHeading}>
                    <span>他系統との交差スキル（{relatedCrossNodes.length}件）</span>
                    <span style={{ fontSize: 11, fontWeight: 700, color: '#9ba8c4' }}>
                      接続先を取ると解放可能
                    </span>
                  </div>
                  <div className={styles.crossGrid}>
                    {relatedCrossNodes.map((cn) => {
                      const pairLabel = (cn.ends || [])
                        .map((id) => {
                          const target = nodeById.get(id);
                          return target ? groupLabel(target.group) : id;
                        })
                        .join(' × ');
                      return renderNodeCard(cn, `交差: ${pairLabel}`);
                    })}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      <AnimatePresence>
        {selectedNode && (
          <motion.div
            key={selectedNode.id}
            initial={{ y: 24, opacity: 0, scale: 0.98 }}
            animate={{ y: 0, opacity: 1, scale: 1 }}
            exit={{ y: 20, opacity: 0, scale: 0.98 }}
            transition={{ type: 'spring', stiffness: 440, damping: 32 }}
            className={styles.detailSheetWrap}
          >
            <div className={styles.poeCard} role="dialog" aria-label={selectedNode.name}>
              <div className={styles.poeCardHead}>
                <strong className={styles.poeCardTitle}>
                  <span
                    className={styles.groupDot}
                    style={{ background: groupColor(selectedNode.group), width: 11, height: 11 }}
                    aria-hidden="true"
                  />
                  <span>{selectedNode.name}</span>
                </strong>
                <button
                  type="button"
                  className={styles.poeCloseBtn}
                  onClick={() => setSelectedId(null)}
                  aria-label="閉じる"
                >
                  ×
                </button>
              </div>
              <div className={styles.poeMetaRow}>
                <span
                  className={[
                    styles.nodeStatePill,
                    isSelectedUnlocked
                      ? styles.pillUnlocked
                      : isSelectedUnlockable
                        ? styles.pillUnlockable
                        : styles.pillLocked,
                  ].join(' ')}
                >
                  {isSelectedUnlocked ? '取得済み' : isSelectedUnlockable ? 'いま取得可能' : `最短 ${selectedUnlockPath.length}pt で到達`}
                </span>
                <span
                  className={styles.nodeStatePill}
                  style={{
                    background:
                      selectedNode.kind === 'ultimate'
                        ? 'linear-gradient(180deg, #ffe785 0%, #d99b26 100%)'
                        : groupColor(selectedNode.group),
                    color: selectedNode.kind === 'ultimate' ? '#1c1104' : '#fffaf0',
                  }}
                >
                  {selectedNode.kind === 'ultimate'
                    ? `★ ${groupLabel(selectedNode.group)}・奥義`
                    : selectedNode.kind === 'cross'
                      ? '交差スキル'
                      : `${groupLabel(selectedNode.group)}系統`}
                </span>
              </div>
              <p className={styles.poeDesc}>
                {selectedNode.desc || `${groupLabel(selectedNode.group)}系統のスキル`}
              </p>

              {!isSelectedUnlocked && selectedUnlockPath.length > 1 && (
                <div className={styles.poeRouteBox}>
                  最短経路（{selectedUnlockPath.length}pt）：
                  {selectedUnlockPath.map((id) => nodeById.get(id)?.name || id).join(' → ')}
                </div>
              )}

              {selectedNode.id !== 'START' && (
                <GameButton
                  size="sm"
                  fullWidth
                  variant={isSelectedUnlocked ? 'danger-ruby' : 'primary-gold'}
                  disabled={
                    !isSelectedUnlocked &&
                    (selectedUnlockPath.length === 0 || selectedUnlockPath.length > remainingPt)
                  }
                  onClick={() => {
                    if (isSelectedUnlocked) {
                      toggleSkillNode(selectedNode.id);
                    } else if (selectedUnlockPath.length > 0 && selectedUnlockPath.length <= remainingPt) {
                      handleUnlockPath(selectedUnlockPath);
                    }
                  }}
                >
                  {isSelectedUnlocked
                    ? 'このスキルを解除する'
                    : selectedUnlockPath.length > remainingPt
                      ? `ポイント不足（必要 ${selectedUnlockPath.length}pt / 残り ${remainingPt}pt）`
                      : selectedUnlockPath.length > 1
                        ? `この経路を一括取得する（${selectedUnlockPath.length}pt）`
                        : 'このスキルを取得する（1pt）'}
                </GameButton>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </section>
  );
}
