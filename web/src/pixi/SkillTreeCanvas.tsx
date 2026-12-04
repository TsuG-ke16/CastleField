import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react';
import { Application, Container, Graphics, Text } from 'pixi.js';

export interface SkillTreeCanvasHandle {
  zoomBy: (factor: number) => void;
  resetView: () => void;
}

interface SkillNode {
  id: string;
  name: string;
  group: string;
  kind?: string;
  x: number;
  y: number;
}

interface SkillGroupMeta {
  name: string;
  color?: string;
}

interface SkillTreeCanvasProps {
  nodes: SkillNode[];
  edges: Array<[string, string]>;
  groupsMeta?: Record<string, SkillGroupMeta>;
  unlockedIds: string[];
  selectedId: string | null;
  activeGroup?: string | null;
  onSelectNode: (nodeId: string) => void;
}

function parseHexColor(hex?: string, fallback = 0x8a6d43): number {
  if (!hex) return fallback;
  const clean = hex.trim().replace(/^#/, '');
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return fallback;
  return Number.parseInt(clean, 16);
}

export const SkillTreeCanvas = forwardRef<SkillTreeCanvasHandle, SkillTreeCanvasProps>(
  function SkillTreeCanvas(
    { nodes, edges, groupsMeta = {}, unlockedIds, selectedId, activeGroup = null, onSelectNode },
    ref
  ) {
    const hostRef = useRef<HTMLDivElement>(null);
    const redrawRef = useRef<() => void>(() => {});
    const controlsRef = useRef<SkillTreeCanvasHandle>({
      zoomBy: () => {},
      resetView: () => {},
    });
    const propsRef = useRef({ nodes, edges, groupsMeta, unlockedIds, selectedId, activeGroup, onSelectNode });
    propsRef.current = { nodes, edges, groupsMeta, unlockedIds, selectedId, activeGroup, onSelectNode };

    useImperativeHandle(ref, () => ({
      zoomBy: (factor: number) => controlsRef.current.zoomBy(factor),
      resetView: () => controlsRef.current.resetView(),
    }));

    useEffect(() => {
      const el = hostRef.current;
      if (!el) return;
      let destroyed = false;
      const app = new Application();

      const init = async () => {
        await app.init({
          resizeTo: el,
          backgroundAlpha: 0,
          antialias: true,
          resolution: Math.min(window.devicePixelRatio || 1, 2),
          autoDensity: true,
        });
        if (destroyed) {
          app.destroy(true);
          return;
        }
        el.appendChild(app.canvas);

        const world = new Container();
        app.stage.addChild(world);

        let minX = Infinity,
          minY = Infinity,
          maxX = -Infinity,
          maxY = -Infinity;
        for (const n of propsRef.current.nodes) {
          if (n.x < minX) minX = n.x;
          if (n.y < minY) minY = n.y;
          if (n.x > maxX) maxX = n.x;
          if (n.y > maxY) maxY = n.y;
        }
        const cx = (minX + maxX) / 2 || 0;
        const cy = (minY + maxY) / 2 || 0;
        const span = Math.max(maxX - minX, maxY - minY, 600);
        const fitScale = Math.max(0.22, Math.min(1.1, Math.min(el.clientWidth, el.clientHeight) / (span * 1.15)));

        const resetView = () => {
          world.scale.set(fitScale);
          world.position.set(el.clientWidth / 2 - cx * fitScale, el.clientHeight / 2 - cy * fitScale);
        };
        resetView();

        const zoomAt = (factor: number, px: number, py: number) => {
          const nextScale = Math.max(0.18, Math.min(2.4, world.scale.x * factor));
          const wx = (px - world.x) / world.scale.x;
          const wy = (py - world.y) / world.scale.y;
          world.scale.set(nextScale);
          world.x = px - wx * nextScale;
          world.y = py - wy * nextScale;
        };

        controlsRef.current = {
          zoomBy: (factor: number) => {
            zoomAt(factor, el.clientWidth / 2, el.clientHeight / 2);
          },
          resetView,
        };

        const bgLayer = new Graphics();
        const edgeLayer = new Graphics();
        const pulseLayer = new Graphics();
        const nodeLayer = new Container();
        const labelLayer = new Container();
        world.addChild(bgLayer, edgeLayer, pulseLayer, nodeLayer, labelLayer);

        for (const mult of [0.16, 0.3, 0.44, 0.56]) {
          bgLayer.circle(cx, cy, span * mult).stroke({ width: 2, color: 0xb8924f, alpha: 0.22 });
        }
        const outerR = span * 0.58;
        for (let i = 0; i < 8; i++) {
          const ang = (Math.PI * 2 * i) / 8;
          bgLayer
            .moveTo(cx, cy)
            .lineTo(cx + Math.cos(ang) * outerR, cy + Math.sin(ang) * outerR)
            .stroke({ width: 1.5, color: 0xb8924f, alpha: 0.16 });
        }
        // 中央の羅針盤（コンパスローズ）装飾
        const cr = span * 0.12;
        const ci = cr * 0.26;
        bgLayer
          .poly(
            [
              cx, cy - cr,
              cx + ci, cy - ci,
              cx + cr, cy,
              cx + ci, cy + ci,
              cx, cy + cr,
              cx - ci, cy + ci,
              cx - cr, cy,
              cx - ci, cy - ci,
            ],
            true
          )
          .fill({ color: 0xd9a84e, alpha: 0.16 })
          .stroke({ width: 1.5, color: 0x8a562d, alpha: 0.22 });

        const draw = () => {
          const {
            nodes: ns,
            edges: es,
            groupsMeta: gMeta,
            unlockedIds: unl,
            selectedId: sel,
            activeGroup: grp,
          } = propsRef.current;
          const unlockedSet = new Set(unl);
          const unlockableSet = new Set<string>();
          for (const [aId, bId] of es) {
            const aReady = aId === 'START' || unlockedSet.has(aId);
            const bReady = bId === 'START' || unlockedSet.has(bId);
            if (aReady && !bReady) unlockableSet.add(bId);
            if (bReady && !aReady) unlockableSet.add(aId);
          }
          const byId = new Map(ns.map((n) => [n.id, n]));

          edgeLayer.clear();
          for (const [aId, bId] of es) {
            const a = byId.get(aId);
            const b = byId.get(bId);
            if (!a || !b) continue;
            const isCrossEdge = a.kind === 'cross' || b.kind === 'cross';
            const dimmed =
              grp &&
              a.group !== grp &&
              b.group !== grp &&
              a.id !== 'START' &&
              b.id !== 'START';
            const bothUnlocked = unlockedSet.has(aId) && unlockedSet.has(bId);
            const oneUnlocked =
              unlockedSet.has(aId) || unlockedSet.has(bId) || aId === 'START' || bId === 'START';
            const groupColor = parseHexColor(
              gMeta[b.group]?.color || gMeta[a.group]?.color,
              0xd99b38
            );
            const mx = (a.x + b.x) * 0.5;
            const my = (a.y + b.y) * 0.5 - 10;
            if (bothUnlocked && !dimmed) {
              edgeLayer.moveTo(a.x, a.y);
              edgeLayer.quadraticCurveTo(mx, my, b.x, b.y);
              edgeLayer.stroke({ width: 9, color: 0xffe37a, alpha: 0.36 });
            }
            edgeLayer.moveTo(a.x, a.y);
            edgeLayer.quadraticCurveTo(mx, my, b.x, b.y);
            edgeLayer.stroke({
              width: bothUnlocked ? 4.5 : oneUnlocked ? 3 : isCrossEdge ? 1.5 : 2,
              color: bothUnlocked ? 0x3465cc : oneUnlocked ? groupColor : groupColor,
              alpha: dimmed
                ? 0.08
                : bothUnlocked
                  ? 0.95
                  : isCrossEdge
                    ? oneUnlocked
                      ? 0.45
                      : 0.14
                    : oneUnlocked
                      ? 0.78
                      : 0.34,
            });
          }

          nodeLayer.removeChildren();
          labelLayer.removeChildren();

          // 各系統の奥義（最外周ノード）の近くに系統名のラベルを配置して視認性を確保
          const labeledGroups = new Set<string>();
          for (const n of ns) {
            const isStart = n.id === 'START';
            const isUltimate = n.kind === 'ultimate' || n.kind === '奥義';
            const isCross = n.kind === 'cross';
            const isUnlocked = isStart || unlockedSet.has(n.id);
            const isUnlockable = !isUnlocked && unlockableSet.has(n.id);
            const isSelected = n.id === sel;
            const isDimmed = Boolean(grp && !isStart && n.group !== grp);
            const r = isStart ? 26 : isUltimate ? 20 : isCross ? 11 : 13;
            const gColor = parseHexColor(gMeta[n.group]?.color, 0x8a6d43);

            const g = new Graphics();
            const drawShape = (radius: number, offsetY = 0) => {
              if (isUltimate) {
                const pts: number[] = [];
                for (let k = 0; k < 6; k++) {
                  const ang = (Math.PI / 3) * k - Math.PI / 2;
                  pts.push(Math.cos(ang) * radius, Math.sin(ang) * radius + offsetY);
                }
                g.poly(pts, true);
              } else if (isCross) {
                g.poly([0, -radius + offsetY, radius, offsetY, 0, radius + offsetY, -radius, offsetY], true);
              } else {
                g.circle(0, offsetY, radius);
              }
            };

            drawShape(r, 3);
            g.fill({ color: 0x4a2e1a, alpha: isDimmed ? 0.06 : 0.24 });

            if (isStart || isUltimate || isSelected) {
              drawShape(r + 6);
              g.fill({ color: isSelected ? 0x3465cc : 0xffe37a, alpha: isDimmed ? 0.1 : 0.38 });
            } else if (isUnlockable) {
              drawShape(r + 5);
              g.fill({ color: 0x58c47a, alpha: isDimmed ? 0.08 : 0.3 });
            }

            drawShape(r);
            g.fill({
              color: isStart
                ? 0x3465cc
                : isUnlocked
                  ? 0x4a7de0
                  : isUltimate
                    ? 0xffc64d
                    : isUnlockable
                      ? 0xfff3c4
                      : 0xfff8e6,
              alpha: isDimmed ? 0.24 : 1,
            });
            g.stroke({
              width: isSelected ? 4 : isUnlockable ? 3 : 2.5,
              color: isSelected ? 0xffb833 : isUnlockable ? 0x2f855a : isStart ? 0x4a2e1a : gColor,
              alpha: isDimmed ? 0.25 : 1,
            });

            if (isStart || isUltimate || isUnlocked) {
              g.circle(0, 0, Math.max(4, r - 4)).stroke({
                width: 1.5,
                color: 0xffe37a,
                alpha: isDimmed ? 0.15 : 0.72,
              });
            }
            if (isStart || isUltimate) {
              const s = r * 0.44;
              const si = s * 0.34;
              g.poly(
                [0, -s, si, -si, s, 0, si, si, 0, s, -si, si, -s, 0, -si, -si],
                true
              ).fill({ color: isStart ? 0xffe88a : 0xfffdf0, alpha: isDimmed ? 0.2 : 0.94 });
            }
            g.position.set(n.x, n.y);
            g.eventMode = 'static';
            g.cursor = 'pointer';
            g.on('pointerover', () => {
              g.scale.set(1.18);
            });
            g.on('pointerout', () => {
              g.scale.set(1);
            });
            g.on('pointertap', () => propsRef.current.onSelectNode(n.id));
            nodeLayer.addChild(g);

            // 奥義ノードの外側に系統名バッジを表示
            if (isUltimate && n.group && !labeledGroups.has(n.group) && gMeta[n.group]?.name) {
              labeledGroups.add(n.group);
              const dist = Math.hypot(n.x - cx, n.y - cy) || 1;
              const ux = (n.x - cx) / dist;
              const uy = (n.y - cy) / dist;
              const label = new Text({
                text: gMeta[n.group].name,
                style: {
                  fontFamily: 'M PLUS Rounded 1c, Hiragino Maru Gothic ProN, sans-serif',
                  fontSize: 22,
                  fontWeight: '900',
                  fill: isDimmed ? 0x9b8260 : 0x3a2210,
                  stroke: { color: 0xfff8e6, width: 5 },
                },
              });
              label.anchor.set(0.5);
              label.position.set(n.x + ux * 46, n.y + uy * 46);
              label.alpha = isDimmed ? 0.35 : 0.96;
              labelLayer.addChild(label);
            }

            // 選択中のノードにはスキル名ラベルを直上に表示
            if (isSelected) {
              const selLabel = new Text({
                text: n.name,
                style: {
                  fontFamily: 'M PLUS Rounded 1c, Hiragino Maru Gothic ProN, sans-serif',
                  fontSize: 18,
                  fontWeight: '900',
                  fill: 0x1a377d,
                  stroke: { color: 0xfffdf6, width: 5 },
                },
              });
              selLabel.anchor.set(0.5, 1);
              selLabel.position.set(n.x, n.y - r - 10);
              labelLayer.addChild(selLabel);
            }
          }
        };

        const reducedMotion =
          typeof window !== 'undefined' &&
          typeof window.matchMedia === 'function' &&
          window.matchMedia('(prefers-reduced-motion: reduce)').matches;

        let pulsePhase = 0;
        app.ticker.add((ticker) => {
          if (destroyed) return;
          pulsePhase += (ticker.deltaMS || 16) * 0.004;
          pulseLayer.clear();
          const sel = propsRef.current.selectedId;
          if (!sel) return;
          const node = propsRef.current.nodes.find((n) => n.id === sel);
          if (!node) return;
          const baseR = node.id === 'START' ? 26 : node.kind === 'ultimate' || node.kind === '奥義' ? 20 : 13;
          const wave = reducedMotion ? 0.35 : (Math.sin(pulsePhase) + 1) * 0.5;
          pulseLayer
            .circle(node.x, node.y, baseR + 6 + wave * 8)
            .stroke({ width: 3, color: 0xffe37a, alpha: 0.72 - wave * 0.42 });
        });

        redrawRef.current = draw;
        draw();

        // Multi-touch pinch zoom + single pointer drag pan + double-tap zoom + wheel zoom
        const pointers = new Map<number, { x: number; y: number }>();
        let prevPinchDist = 0;
        let prevX = 0;
        let prevY = 0;
        let lastTapTime = 0;
        const canvas = app.canvas;

        const onDown = (e: PointerEvent) => {
          pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
          el.style.cursor = 'grabbing';
          if (pointers.size === 1) {
            prevX = e.clientX;
            prevY = e.clientY;
            const now = performance.now();
            if (now - lastTapTime < 280) {
              const rect = canvas.getBoundingClientRect();
              zoomAt(1.35, e.clientX - rect.left, e.clientY - rect.top);
              lastTapTime = 0;
            } else {
              lastTapTime = now;
            }
          } else if (pointers.size === 2) {
            const pts = Array.from(pointers.values());
            prevPinchDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
          }
        };

        const onMove = (e: PointerEvent) => {
          if (!pointers.has(e.pointerId)) return;
          pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

          if (pointers.size === 2) {
            const pts = Array.from(pointers.values());
            const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
            if (prevPinchDist > 4 && dist > 4) {
              const rect = canvas.getBoundingClientRect();
              const midX = (pts[0].x + pts[1].x) * 0.5 - rect.left;
              const midY = (pts[0].y + pts[1].y) * 0.5 - rect.top;
              zoomAt(dist / prevPinchDist, midX, midY);
            }
            prevPinchDist = dist;
          } else if (pointers.size === 1) {
            world.x += e.clientX - prevX;
            world.y += e.clientY - prevY;
            prevX = e.clientX;
            prevY = e.clientY;
          }
        };

        const onUp = (e: PointerEvent) => {
          pointers.delete(e.pointerId);
          if (pointers.size === 0) el.style.cursor = 'grab';
          if (pointers.size === 1) {
            const remaining = Array.from(pointers.values())[0];
            prevX = remaining.x;
            prevY = remaining.y;
          }
          if (pointers.size < 2) prevPinchDist = 0;
        };

        const onWheel = (e: WheelEvent) => {
          e.preventDefault();
          const factor = e.deltaY < 0 ? 1.12 : 0.89;
          const rect = canvas.getBoundingClientRect();
          zoomAt(factor, e.clientX - rect.left, e.clientY - rect.top);
        };

        canvas.addEventListener('pointerdown', onDown);
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
        window.addEventListener('pointercancel', onUp);
        canvas.addEventListener('wheel', onWheel, { passive: false });

        return () => {
          canvas.removeEventListener('pointerdown', onDown);
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', onUp);
          window.removeEventListener('pointercancel', onUp);
          canvas.removeEventListener('wheel', onWheel);
        };
      };

      const cleanupPromise = init();
      return () => {
        destroyed = true;
        cleanupPromise.then((fn) => fn?.()).catch(() => {});
        try {
          app.destroy(true, { children: true });
        } catch {
          // ignore if destroyed early
        }
      };
    }, []);

    useEffect(() => {
      redrawRef.current();
    }, [nodes, edges, groupsMeta, unlockedIds, selectedId, activeGroup]);

    return (
      <div
        ref={hostRef}
        aria-label="スキルツリーマップ"
        style={{
          width: '100%',
          height: '100%',
          background: 'radial-gradient(circle at 50% 45%, #fffaf0 0%, #f5e2b5 58%, #dfc082 100%)',
          touchAction: 'none',
          cursor: 'grab',
        }}
      />
    );
  }
);
