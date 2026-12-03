import { useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { useAppStore } from '../stores/useAppStore';
import { SkillTreeCanvas, type SkillTreeCanvasHandle } from '../pixi/SkillTreeCanvas';
import { GameButton, RoundButton } from '../components/ui/GameButton';
import { PaintedIcon } from '../components/ui/PaintedIcon';
import { ParchmentSheet } from '../components/ui/Surfaces';

export function SkillTreeScreen({ onBack }: { onBack: () => void }) {
  const { data, unlockedSkills, toggleSkillNode, resetSkills } = useAppStore();
  const canvasRef = useRef<SkillTreeCanvasHandle | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [activeGroup, setActiveGroup] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [resetArmed, setResetArmed] = useState(false);

  useEffect(() => {
    if (!resetArmed) return;
    if (unlockedSkills.length === 0) {
      setResetArmed(false);
      return;
    }
    const timer = window.setTimeout(() => setResetArmed(false), 4000);
    return () => window.clearTimeout(timer);
  }, [resetArmed, unlockedSkills.length]);

  const nodes = useMemo(() => {
    const raw = data?.skillTree;
    if (!raw) return [];
    const list = (raw.nodes || []).map((n) => ({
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
        desc: 'すべてのスキル経路の起点です。',
        ends: null,
      });
    }
    return list;
  }, [data]);

  const edges = useMemo(() => {
    const raw = data?.skillTree;
    if (!raw) return [] as Array<[string, string]>;
    const template = raw.edges || [];
    const groups = new Set((raw.nodes || []).filter((n) => !n.cross).map((n) => n.group));
    const expanded: Array<[string, string]> = [];
    for (const g of groups) {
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

  const groups = useMemo(() => {
    const set = new Set<string>();
    for (const n of nodes) {
      if (n.group && n.group !== 'START') set.add(n.group);
    }
    return Array.from(set);
  }, [nodes]);

  const filteredNodes = useMemo(() => {
    const q = search.trim().toLowerCase();
    return nodes.filter((n) => {
      if (n.id === 'START') return true;
      if (
        q &&
        !n.name.toLowerCase().includes(q) &&
        !n.id.toLowerCase().includes(q) &&
        !(n.desc || '').toLowerCase().includes(q)
      ) {
        return false;
      }
      return true;
    });
  }, [nodes, search]);

  const matchedCount = useMemo(
    () => filteredNodes.filter((n) => n.id !== 'START').length,
    [filteredNodes]
  );

  const selectedNode = useMemo(
    () => nodes.find((n) => n.id === selectedId) || null,
    [nodes, selectedId]
  );

  const unlockedByGroup = useMemo(() => {
    const unlockedSet = new Set(unlockedSkills);
    const counts = new Map<string, number>();
    for (const n of nodes) {
      if (n.group && n.group !== 'START' && unlockedSet.has(n.id)) {
        counts.set(n.group, (counts.get(n.group) || 0) + 1);
      }
    }
    return counts;
  }, [nodes, unlockedSkills]);

  const isMaxed = unlockedSkills.length >= 12;

  const isUnlocked = selectedNode ? unlockedSkills.includes(selectedNode.id) : false;

  return (
    <section
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 45,
        display: 'flex',
        flexDirection: 'column',
        background: '#f7e7c4',
      }}
      aria-label="スキルツリー"
    >
      <header
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          padding: '8px 12px',
          background: 'linear-gradient(180deg, #3e6fd4 0%, #24499e 58%, #1a377d 100%)',
          borderBottom: '3px solid #4a2e1a',
          boxShadow: 'inset 0 1px 0 rgba(255, 250, 240, 0.32), inset 0 -2px 0 #ffd98a, 0 4px 10px rgba(20, 38, 88, 0.28)',
          color: '#fffaf0',
        }}
      >
        <GameButton size="sm" variant="normal-stone" onClick={onBack}>
          もどる
        </GameButton>
        <strong
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 6,
            fontSize: 15,
            textShadow: '0 1.5px 2px rgba(0, 0, 0, 0.45)',
          }}
        >
          <PaintedIcon name="crown" size={18} />
          <span>スキル作戦図</span>
        </strong>
        <span
          className="tabular"
          style={{
            fontWeight: 900,
            fontSize: 12,
            padding: '3px 10px',
            borderRadius: 999,
            background: isMaxed
              ? 'linear-gradient(180deg, #ffe785 0%, #f5b726 100%)'
              : 'linear-gradient(180deg, #27489e 0%, #152b69 100%)',
            border: isMaxed ? '1.5px solid #4a2e1a' : '1.5px solid #ffd98a',
            color: isMaxed ? '#4a2e1a' : '#ffe37a',
            boxShadow: isMaxed
              ? 'inset 0 1px 0 #fff9d6, 0 2px 6px rgba(245, 183, 38, 0.45)'
              : 'inset 0 1px 0 rgba(255, 245, 210, 0.35), 0 2px 0 rgba(20, 38, 88, 0.45)',
          }}
        >
          {unlockedSkills.length}/12pt
        </span>
      </header>

      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          padding: '8px 12px',
          background: 'linear-gradient(180deg, #fffaf0 0%, #f7e6bf 100%)',
          borderBottom: '2px solid #c9ad7b',
          boxShadow: 'inset 0 1px 0 #ffffff',
        }}
      >
        <input
          type="search"
          placeholder="スキル名・効果で探す…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          aria-label="スキル名・効果で探す"
          style={{
            flex: 1,
            // min-width: 0 がないと、入力欄が縮まずに「全リセット」が画面の外へ押し出される（360px幅）
            minWidth: 0,
            minHeight: 44,
            borderRadius: 10,
            border: '2px solid #4a2e1a',
            background: '#fffdf7',
            boxShadow: 'inset 0 2px 4px rgba(74, 46, 26, 0.14), 0 1px 0 rgba(255, 255, 255, 0.72)',
            padding: '4px 10px',
            fontWeight: 700,
          }}
        />
        {search.trim() && (
          <span
            className="tabular"
            style={{
              flexShrink: 0,
              padding: '4px 8px',
              borderRadius: 999,
              background: '#3465cc',
              color: '#fffaf0',
              fontSize: 11,
              fontWeight: 900,
            }}
          >
            ヒット {matchedCount}件
          </span>
        )}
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
          {resetArmed ? 'もう一度押す' : '全リセット'}
        </GameButton>
      </div>

      {groups.length > 0 && (
        <div
          style={{
            display: 'flex',
            gap: 6,
            overflowX: 'auto',
            padding: '6px 12px',
            background: '#faecc4',
            borderBottom: '2px solid #c9ad7b',
            flexShrink: 0,
            scrollbarWidth: 'none',
          }}
          aria-label="スキル系統フィルタ"
        >
          <button
            type="button"
            onClick={() => setActiveGroup(null)}
            style={{
              flexShrink: 0,
              minHeight: 44,
              minWidth: 44,
              padding: '4px 10px',
              borderRadius: 999,
              border: '2px solid #4a2e1a',
              background:
                activeGroup === null
                  ? 'linear-gradient(180deg, #5b8ef2 0%, #3465cc 60%, #22479b 100%)'
                  : 'linear-gradient(180deg, #fffef8 0%, #f4e3bd 100%)',
              boxShadow:
                activeGroup === null
                  ? 'inset 0 1.5px 0 rgba(255, 255, 255, 0.4), inset 0 0 0 1.5px #ffd98a, 0 2px 0 rgba(26, 48, 104, 0.45)'
                  : 'inset 0 1.5px 0 #ffffff, 0 2px 0 rgba(74, 46, 26, 0.22)',
              color: activeGroup === null ? '#fffaf0' : '#4a2e1a',
              fontSize: 11,
              fontWeight: 900,
              cursor: 'pointer',
            }}
          >
            すべて
          </button>
          {groups.map((g) => {
            const count = unlockedByGroup.get(g) || 0;
            const active = activeGroup === g;
            return (
              <button
                key={g}
                type="button"
                onClick={() => setActiveGroup(active ? null : g)}
                style={{
                  flexShrink: 0,
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 5,
                  minHeight: 44,
                  minWidth: 44,
                  padding: '4px 10px',
                  borderRadius: 999,
                  border: '2px solid #4a2e1a',
                  background: active
                    ? 'linear-gradient(180deg, #5b8ef2 0%, #3465cc 60%, #22479b 100%)'
                    : 'linear-gradient(180deg, #fffef8 0%, #f4e3bd 100%)',
                  boxShadow: active
                    ? 'inset 0 1.5px 0 rgba(255, 255, 255, 0.4), inset 0 0 0 1.5px #ffd98a, 0 2px 0 rgba(26, 48, 104, 0.45)'
                    : 'inset 0 1.5px 0 #ffffff, 0 2px 0 rgba(74, 46, 26, 0.22)',
                  color: active ? '#fffaf0' : '#4a2e1a',
                  fontSize: 11,
                  fontWeight: 900,
                  cursor: 'pointer',
                }}
              >
                <span>{g}系</span>
                {count > 0 && (
                  <span
                    className="tabular"
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      minWidth: 18,
                      height: 18,
                      padding: '0 5px',
                      borderRadius: 999,
                      background: 'linear-gradient(180deg, #ffe785 0%, #f5b726 100%)',
                      border: '1px solid #4a2e1a',
                      color: '#4a2e1a',
                      fontSize: 10,
                      fontWeight: 900,
                      lineHeight: 1,
                    }}
                  >
                    {count}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}

      <div style={{ position: 'relative', flex: 1, minHeight: 0 }}>
        <SkillTreeCanvas
          ref={canvasRef}
          nodes={filteredNodes.length ? filteredNodes : nodes}
          edges={edges}
          unlockedIds={unlockedSkills}
          selectedId={selectedId}
          activeGroup={activeGroup}
          onSelectNode={setSelectedId}
        />

        <div
          style={{
            position: 'absolute',
            right: 12,
            bottom: selectedNode ? 132 : 14,
            zIndex: 8,
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
            transition: 'bottom 180ms cubic-bezier(0.22, 1, 0.36, 1)',
          }}
          aria-label="ズーム操作"
        >
          <RoundButton onClick={() => canvasRef.current?.zoomBy(1.25)} aria-label="拡大">
            <span style={{ fontWeight: 900, fontSize: 18 }}>＋</span>
          </RoundButton>
          <RoundButton onClick={() => canvasRef.current?.zoomBy(0.8)} aria-label="縮小">
            <span style={{ fontWeight: 900, fontSize: 18 }}>－</span>
          </RoundButton>
          <RoundButton onClick={() => canvasRef.current?.resetView()} aria-label="全体表示">
            <span style={{ fontWeight: 900, fontSize: 11 }}>全体</span>
          </RoundButton>
        </div>

        <AnimatePresence>
          {selectedNode && (
            <motion.div
              key={selectedNode.id}
              initial={{ y: 24, opacity: 0, scale: 0.98 }}
              animate={{ y: 0, opacity: 1, scale: 1 }}
              exit={{ y: 20, opacity: 0, scale: 0.98 }}
              transition={{ type: 'spring', stiffness: 420, damping: 32 }}
              style={{ position: 'absolute', left: 12, right: 12, bottom: 12, zIndex: 10, maxWidth: 460, margin: '0 auto' }}
            >
              <ParchmentSheet style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    paddingBottom: 6,
                    borderBottom: '1.5px dashed #c9a25e',
                  }}
                >
                  <strong style={{ fontSize: 16 }}>
                    {selectedNode.name} <small style={{ color: 'var(--cf-ink-muted)' }}>{selectedNode.id}</small>
                  </strong>
                  <RoundButton onClick={() => setSelectedId(null)} aria-label="閉じる">
                    <PaintedIcon name="close" size={16} />
                  </RoundButton>
                </div>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  <span
                    style={{
                      padding: '2px 8px',
                      borderRadius: 999,
                      border: '1.5px solid #4a2e1a',
                      background: isUnlocked
                        ? 'linear-gradient(180deg, #43b06f 0%, #287a4a 100%)'
                        : 'linear-gradient(180deg, #fffef8 0%, #ead6a4 100%)',
                      color: isUnlocked ? '#fffaf0' : '#4a2e1a',
                      fontSize: 10,
                      fontWeight: 900,
                    }}
                  >
                    {isUnlocked ? '取得済み' : '未取得'}
                  </span>
                  <span
                    style={{
                      padding: '2px 8px',
                      borderRadius: 999,
                      border: '1.5px solid #4a2e1a',
                      background:
                        selectedNode.kind === 'ultimate'
                          ? 'linear-gradient(180deg, #ffe37a 0%, #f5b726 100%)'
                          : 'linear-gradient(180deg, #5b8ef2 0%, #24499e 100%)',
                      color: selectedNode.kind === 'ultimate' ? '#4a2e1a' : '#fffaf0',
                      fontSize: 10,
                      fontWeight: 900,
                    }}
                  >
                    {selectedNode.kind === 'ultimate' ? '奥義' : `${selectedNode.group}系`}
                  </span>
                </div>
                <p style={{ margin: 0, fontSize: 12, fontWeight: 700, color: 'var(--cf-ink-muted)' }}>
                  {selectedNode.desc || `系統: ${selectedNode.group}`}
                </p>
                {selectedNode.id !== 'START' && (
                  <GameButton
                    size="sm"
                    fullWidth
                    variant={isUnlocked ? 'danger-ruby' : 'primary-gold'}
                    onClick={() => toggleSkillNode(selectedNode.id)}
                  >
                    {isUnlocked ? '解除する' : 'このスキルを取得'}
                  </GameButton>
                )}
              </ParchmentSheet>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </section>
  );
}
