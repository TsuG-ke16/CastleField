import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react';
import { Application, Container, Graphics, Text } from 'pixi.js';

export interface SkillTreeCanvasHandle {
  zoomBy: (factor: number) => void;
  resetView: () => void;
  focusNode: (nodeId: string, targetScale?: number) => void;
  focusGroup: (groupId: string) => void;
}

export interface SkillCanvasNode {
  id: string;
  name: string;
  group: string;
  kind?: string;
  x: number;
  y: number;
}

export interface SkillGroupMeta {
  name: string;
  color?: string;
}

interface SkillTreeCanvasProps {
  nodes: SkillCanvasNode[];
  edges: Array<[string, string]>;
  groupsMeta?: Record<string, SkillGroupMeta>;
  unlockedIds: string[];
  selectedId: string | null;
  previewPathIds?: string[];
  highlightIds?: string[];
  activeGroup?: string | null;
  onSelectNode: (nodeId: string) => void;
  onHoverNode?: (nodeId: string | null) => void;
}

function parseHexColor(hex?: string, fallback = 0xd4a44c): number {
  if (!hex) return fallback;
  const clean = hex.trim().replace(/^#/, '');
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return fallback;
  return Number.parseInt(clean, 16);
}

function edgeKey(a: string, b: string): string {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

export const SkillTreeCanvas = forwardRef<SkillTreeCanvasHandle, SkillTreeCanvasProps>(
  function SkillTreeCanvas(
    {
      nodes,
      edges,
      groupsMeta = {},
      unlockedIds,
      selectedId,
      previewPathIds = [],
      highlightIds = [],
      activeGroup = null,
      onSelectNode,
      onHoverNode,
    },
    ref
  ) {
    const hostRef = useRef<HTMLDivElement>(null);
    const redrawRef = useRef<() => void>(() => {});
    const controlsRef = useRef<SkillTreeCanvasHandle>({
      zoomBy: () => {},
      resetView: () => {},
      focusNode: () => {},
      focusGroup: () => {},
    });
    const propsRef = useRef({
      nodes,
      edges,
      groupsMeta,
      unlockedIds,
      selectedId,
      previewPathIds,
      highlightIds,
      activeGroup,
      onSelectNode,
      onHoverNode,
    });
    propsRef.current = {
      nodes,
      edges,
      groupsMeta,
      unlockedIds,
      selectedId,
      previewPathIds,
      highlightIds,
      activeGroup,
      onSelectNode,
      onHoverNode,
    };

    useImperativeHandle(ref, () => ({
      zoomBy: (factor: number) => controlsRef.current.zoomBy(factor),
      resetView: () => controlsRef.current.resetView(),
      focusNode: (nodeId: string, targetScale?: number) => controlsRef.current.focusNode(nodeId, targetScale),
      focusGroup: (groupId: string) => controlsRef.current.focusGroup(groupId),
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
        const computeFitScale = () =>
          Math.max(0.14, Math.min(1.05, Math.min(el.clientWidth, el.clientHeight) / (span * 1.34)));

        // Smooth PoE2-style camera state
        const fit0 = computeFitScale();
        const cam = {
          scale: fit0,
          x: el.clientWidth / 2 - cx * fit0,
          y: el.clientHeight / 2 - cy * fit0,
          targetScale: fit0,
          targetX: el.clientWidth / 2 - cx * fit0,
          targetY: el.clientHeight / 2 - cy * fit0,
          animating: false,
        };
        world.scale.set(cam.scale);
        world.position.set(cam.x, cam.y);

        const animateTo = (wx: number, wy: number, targetScale: number) => {
          const clamped = Math.max(0.18, Math.min(2.4, targetScale));
          cam.targetScale = clamped;
          cam.targetX = el.clientWidth / 2 - wx * clamped;
          cam.targetY = el.clientHeight * 0.44 - wy * clamped;
          cam.animating = true;
        };

        const resetView = () => {
          const f = computeFitScale();
          cam.targetScale = f;
          cam.targetX = el.clientWidth / 2 - cx * f;
          cam.targetY = el.clientHeight / 2 - cy * f;
          cam.animating = true;
        };

        const zoomAt = (factor: number, px: number, py: number, smooth = false) => {
          const baseScale = smooth ? cam.targetScale : world.scale.x;
          const baseX = smooth ? cam.targetX : world.x;
          const baseY = smooth ? cam.targetY : world.y;
          const nextScale = Math.max(0.18, Math.min(2.4, baseScale * factor));
          const wx = (px - baseX) / baseScale;
          const wy = (py - baseY) / baseScale;
          const nx = px - wx * nextScale;
          const ny = py - wy * nextScale;
          if (smooth) {
            cam.targetScale = nextScale;
            cam.targetX = nx;
            cam.targetY = ny;
            cam.animating = true;
          } else {
            cam.animating = false;
            cam.scale = cam.targetScale = nextScale;
            cam.x = cam.targetX = nx;
            cam.y = cam.targetY = ny;
            world.scale.set(nextScale);
            world.position.set(nx, ny);
          }
        };

        controlsRef.current = {
          zoomBy: (factor: number) => {
            zoomAt(factor, el.clientWidth / 2, el.clientHeight / 2, true);
          },
          resetView,
          focusNode: (nodeId: string, targetScale = 1.05) => {
            const node = propsRef.current.nodes.find((n) => n.id === nodeId);
            if (!node) return;
            animateTo(node.x, node.y, targetScale);
          },
          focusGroup: (groupId: string) => {
            const members = propsRef.current.nodes.filter((n) => n.group === groupId);
            if (!members.length) return;
            let gx = 0;
            let gy = 0;
            for (const m of members) {
              gx += m.x;
              gy += m.y;
            }
            gx /= members.length;
            gy /= members.length;
            const targetScale = Math.max(0.56, Math.min(0.92, Math.min(el.clientWidth, el.clientHeight) / 860));
            animateTo(gx, gy, targetScale);
          },
        };

        // Layers: Starfield & Astrolabe -> Nebula -> Edges -> Dynamic Pulse -> Nodes -> Group Banners -> Detail Node Labels
        const bgLayer = new Graphics();
        const nebulaLayer = new Graphics();
        const edgeLayer = new Graphics();
        const pulseLayer = new Graphics();
        const nodeLayer = new Container();
        const groupLabelLayer = new Container();
        const nodeLabelLayer = new Container();
        world.addChild(bgLayer, nebulaLayer, edgeLayer, pulseLayer, nodeLayer, groupLabelLayer, nodeLabelLayer);

        // 1. Cosmic Starfield (seeded deterministic starlight dust)
        let seed = 4219;
        const rand = () => {
          seed = (seed * 1664525 + 1013904223) >>> 0;
          return seed / 4294967296;
        };
        const starSpan = span * 1.5;
        for (let i = 0; i < 220; i++) {
          const sx = cx + (rand() - 0.5) * starSpan;
          const sy = cy + (rand() - 0.5) * starSpan;
          const sr = 0.9 + rand() * 2.1;
          const sa = 0.14 + rand() * 0.42;
          const scolor = i % 7 === 0 ? 0xffe49e : i % 5 === 0 ? 0x8fc3ff : 0xdbe6ff;
          bgLayer.circle(sx, sy, sr).fill({ color: scolor, alpha: sa });
        }

        // 2. Antique-Gold Astrolabe Rings & Degree Ticks (PoE 2 signature framing)
        const rings = [
          { mult: 0.17, width: 2, alpha: 0.24 },
          { mult: 0.31, width: 1.5, alpha: 0.2 },
          { mult: 0.44, width: 1.5, alpha: 0.22 },
          { mult: 0.54, width: 2.5, alpha: 0.32 },
          { mult: 0.57, width: 1.2, alpha: 0.18 },
        ];
        for (const r of rings) {
          bgLayer.circle(cx, cy, span * r.mult).stroke({ width: r.width, color: 0xc9a15a, alpha: r.alpha });
        }
        // 72 fine astrolabe degree ticks around outer brass ring
        const tickInner = span * 0.54;
        const tickOuter = span * 0.562;
        for (let i = 0; i < 72; i++) {
          const ang = (Math.PI * 2 * i) / 72;
          const major = i % 4 === 0;
          bgLayer
            .moveTo(cx + Math.cos(ang) * tickInner, cy + Math.sin(ang) * tickInner)
            .lineTo(
              cx + Math.cos(ang) * (major ? tickOuter + 8 : tickOuter),
              cy + Math.sin(ang) * (major ? tickOuter + 8 : tickOuter)
            )
            .stroke({ width: major ? 2 : 1, color: 0xd4ad62, alpha: major ? 0.36 : 0.18 });
        }
        // 18 radial constellation spokes
        const spokeOuter = span * 0.54;
        for (let i = 0; i < 18; i++) {
          const ang = (Math.PI * 2 * i) / 18 - Math.PI / 2;
          bgLayer
            .moveTo(cx, cy)
            .lineTo(cx + Math.cos(ang) * spokeOuter, cy + Math.sin(ang) * spokeOuter)
            .stroke({ width: 1, color: 0x8f7748, alpha: 0.16 });
        }

        // Central Ornate Astrolabe Compass Rose
        const cr = span * 0.11;
        const ci = cr * 0.25;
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
          .fill({ color: 0xd4a64c, alpha: 0.12 })
          .stroke({ width: 1.5, color: 0xe6bf6e, alpha: 0.35 });

        const draw = () => {
          const {
            nodes: ns,
            edges: es,
            groupsMeta: gMeta,
            unlockedIds: unl,
            selectedId: sel,
            previewPathIds: previewIds,
            highlightIds: searchIds,
            activeGroup: grp,
          } = propsRef.current;
          const unlockedSet = new Set(unl);
          const previewSet = new Set(previewIds);
          const searchSet = new Set(searchIds);
          const hasSearch = searchSet.size > 0;

          // Build set of edges along the preview path
          const previewEdgeSet = new Set<string>();
          for (let i = 0; i < previewIds.length - 1; i++) {
            previewEdgeSet.add(edgeKey(previewIds[i], previewIds[i + 1]));
          }

          const unlockableSet = new Set<string>();
          for (const [aId, bId] of es) {
            const aReady = aId === 'START' || unlockedSet.has(aId);
            const bReady = bId === 'START' || unlockedSet.has(bId);
            if (aReady && !bReady) unlockableSet.add(bId);
            if (bReady && !aReady) unlockableSet.add(aId);
          }
          const byId = new Map(ns.map((n) => [n.id, n]));

          // Engraved PoE 2 Brass Wheel Frames around each constellation cluster (no flat polka dots!)
          nebulaLayer.clear();
          const groupCenters = new Map<string, { x: number; y: number; n: number }>();
          for (const n of ns) {
            if (!n.group || n.group === 'START' || n.kind === 'cross') continue;
            const cur = groupCenters.get(n.group) || { x: 0, y: 0, n: 0 };
            cur.x += n.x;
            cur.y += n.y;
            cur.n += 1;
            groupCenters.set(n.group, cur);
          }
          // Sacred Inner Astrolabe Halo around START / 幸運
          nebulaLayer
            .circle(cx, cy, 265)
            .stroke({ width: 2, color: 0xc9a15a, alpha: 0.28 });
          nebulaLayer
            .circle(cx, cy, 274)
            .stroke({ width: 1, color: 0x8f7748, alpha: 0.16 });

          for (const [gId, c] of groupCenters.entries()) {
            const mx = c.x / c.n;
            const my = c.y / c.n;
            if (Math.hypot(mx - cx, my - cy) < 200) continue; // skip inner center halo
            const col = parseHexColor(gMeta[gId]?.color, 0xc9a15a);
            const focused = grp === gId;
            // Fine brass cluster wheel rings (architectural PoE 2 style)
            nebulaLayer
              .circle(mx, my, 195)
              .stroke({ width: focused ? 2.4 : 1.4, color: focused ? col : 0x9d7d43, alpha: focused ? 0.52 : grp ? 0.08 : 0.2 });
            nebulaLayer
              .circle(mx, my, 182)
              .stroke({ width: 1, color: col, alpha: focused ? 0.34 : grp ? 0.05 : 0.14 });
          }

          // Constellation Edges
          edgeLayer.clear();
          for (const [aId, bId] of es) {
            const a = byId.get(aId);
            const b = byId.get(bId);
            if (!a || !b) continue;
            const isCrossEdge = a.kind === 'cross' || b.kind === 'cross';
            const inPreview = previewEdgeSet.has(edgeKey(aId, bId));
            const dimmed =
              !inPreview &&
              ((grp && a.group !== grp && b.group !== grp && a.id !== 'START' && b.id !== 'START') ||
                (hasSearch && !searchSet.has(aId) && !searchSet.has(bId)));
            const bothUnlocked =
              (aId === 'START' || unlockedSet.has(aId)) && (bId === 'START' || unlockedSet.has(bId));
            const oneUnlocked =
              unlockedSet.has(aId) || unlockedSet.has(bId) || aId === 'START' || bId === 'START';
            const groupColor = parseHexColor(gMeta[b.group]?.color || gMeta[a.group]?.color, 0x7b8fb8);

            const mx = (a.x + b.x) * 0.5;
            const my = (a.y + b.y) * 0.5;

            if (bothUnlocked && !dimmed) {
              // PoE 2 blazing molten gold allocated path
              edgeLayer.moveTo(a.x, a.y).lineTo(b.x, b.y);
              edgeLayer.stroke({ width: 11, color: 0xf5b833, alpha: 0.28 });
              edgeLayer.moveTo(a.x, a.y).lineTo(b.x, b.y);
              edgeLayer.stroke({ width: 4.5, color: 0xffe48f, alpha: 0.96 });
              continue;
            }

            if (inPreview) {
              // PoE 2 planned shortest-path glowing cyan-gold trail
              edgeLayer.moveTo(a.x, a.y).lineTo(b.x, b.y);
              edgeLayer.stroke({ width: 10, color: 0x5ce1e6, alpha: 0.3 });
              edgeLayer.moveTo(a.x, a.y).lineTo(b.x, b.y);
              edgeLayer.stroke({ width: 3.8, color: 0xa6f7fa, alpha: 0.95 });
              continue;
            }

            edgeLayer.moveTo(a.x, a.y).quadraticCurveTo(mx, my, b.x, b.y);
            edgeLayer.stroke({
              width: oneUnlocked ? 2.6 : isCrossEdge ? 1.2 : 1.8,
              color: oneUnlocked ? groupColor : isCrossEdge ? 0x4b5873 : groupColor,
              alpha: dimmed
                ? 0.08
                : isCrossEdge
                  ? oneUnlocked
                    ? 0.42
                    : 0.13
                  : oneUnlocked
                    ? 0.68
                    : 0.3,
            });
          }

          nodeLayer.removeChildren();
          groupLabelLayer.removeChildren();
          nodeLabelLayer.removeChildren();

          const labeledGroups = new Set<string>();
          for (const n of ns) {
            const isStart = n.id === 'START';
            const isUltimate = n.kind === 'ultimate' || n.kind === '奥義';
            const isCross = n.kind === 'cross';
            const isNotable = !isStart && !isUltimate && !isCross && (n.id.endsWith('06') || n.id.endsWith('07'));
            const isUnlocked = isStart || unlockedSet.has(n.id);
            const isUnlockable = !isUnlocked && unlockableSet.has(n.id);
            const isInPreview = !isUnlocked && previewSet.has(n.id);
            const isSearchHit = searchSet.has(n.id);
            const isSelected = n.id === sel;
            const isDimmed =
              !isSelected &&
              !isInPreview &&
              !isSearchHit &&
              Boolean((grp && !isStart && n.group !== grp) || (hasSearch && !isStart));
            const r = isStart ? 34 : isUltimate ? 28 : isNotable ? 20 : isCross ? 15 : 16;
            const gColor = parseHexColor(gMeta[n.group]?.color, 0xc9a15a);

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

            // Outer ambient halo for unlocked / preview / keystone / selected
            if (isStart || isUnlocked || isUltimate || isInPreview || isSelected) {
              drawShape(r + (isUltimate ? 9 : 7));
              g.fill({
                color: isSelected
                  ? 0xffe48f
                  : isInPreview
                    ? 0x5ce1e6
                    : isUnlocked
                      ? 0xf5b833
                      : gColor,
                alpha: isDimmed ? 0.06 : isSelected || isInPreview ? 0.36 : 0.24,
              });
            } else if (isUnlockable) {
              drawShape(r + 5);
              g.fill({ color: 0x58c47a, alpha: isDimmed ? 0.06 : 0.22 });
            }

            // Dark iron-bronze outer socket bezel
            drawShape(r + 2);
            g.fill({ color: 0x0b0f1a, alpha: isDimmed ? 0.35 : 0.95 });

            // Socket core fill
            drawShape(r);
            g.fill({
              color: isStart
                ? 0x25489c
                : isUnlocked
                  ? 0xe8a825
                  : isInPreview
                    ? 0x1e5c6b
                    : isUltimate
                      ? 0x2a2013
                      : 0x161d2e,
              alpha: isDimmed ? 0.35 : 1,
            });

            // Ornate metallic rim stroke
            g.stroke({
              width: isSelected ? 3.5 : isUltimate || isNotable ? 3 : 2.2,
              color: isSelected
                ? 0xfff0a6
                : isInPreview
                  ? 0x7ef3f7
                  : isUnlocked
                    ? 0xffe58f
                    : isUnlockable
                      ? 0x58c47a
                      : isUltimate
                        ? 0xe5b95c
                        : gColor,
              alpha: isDimmed ? 0.3 : 1,
            });

            // Inner gem / star glyph
            if (isStart || isUltimate) {
              const s = r * 0.48;
              const si = s * 0.34;
              g.poly(
                [0, -s, si, -si, s, 0, si, si, 0, s, -si, si, -s, 0, -si, -si],
                true
              ).fill({
                color: isUnlocked || isStart ? 0xfff8d6 : 0xf2c96b,
                alpha: isDimmed ? 0.22 : 0.94,
              });
            } else {
              // Category gem core
              g.circle(0, 0, isUnlocked ? r * 0.48 : r * 0.36).fill({
                color: isUnlocked ? 0xfff4c2 : gColor,
                alpha: isDimmed ? 0.22 : isUnlocked ? 0.95 : 0.78,
              });
            }

            g.position.set(n.x, n.y);
            g.eventMode = 'static';
            g.cursor = 'pointer';
            g.on('pointerover', () => {
              g.scale.set(1.2);
              propsRef.current.onHoverNode?.(n.id);
            });
            g.on('pointerout', () => {
              g.scale.set(1);
              propsRef.current.onHoverNode?.(null);
            });
            g.on('pointertap', () => propsRef.current.onSelectNode(n.id));
            nodeLayer.addChild(g);

            // Outer astrolabe Category Constellation Banner (always visible)
            if (isUltimate && n.group && !labeledGroups.has(n.group) && gMeta[n.group]?.name) {
              labeledGroups.add(n.group);
              const dist = Math.hypot(n.x - cx, n.y - cy) || 1;
              const ux = (n.x - cx) / dist;
              const uy = (n.y - cy) / dist;
              const labelOffset = dist < 300 ? 44 : 74;
              const label = new Text({
                text: gMeta[n.group].name,
                style: {
                  fontFamily: 'M PLUS Rounded 1c, Hiragino Maru Gothic ProN, sans-serif',
                  fontSize: dist < 300 ? 28 : 34,
                  fontWeight: '900',
                  fill: grp === n.group ? 0xffe89e : 0xe9d7b0,
                  stroke: { color: 0x090d18, width: 7 },
                },
              });
              label.anchor.set(0.5);
              label.position.set(n.x + ux * labelOffset, n.y + uy * labelOffset);
              label.alpha = grp && grp !== n.group ? 0.28 : 0.96;
              groupLabelLayer.addChild(label);
            }

            // LOD Skill Name Labels (visible when zoomed in or selected/search-matched)
            if (!isStart) {
              const showAlways = isSelected || isSearchHit || isInPreview;
              const nLabel = new Text({
                text: n.name,
                style: {
                  fontFamily: 'M PLUS Rounded 1c, Hiragino Maru Gothic ProN, sans-serif',
                  fontSize: isUltimate ? 20 : 15,
                  fontWeight: '800',
                  fill: isSelected
                    ? 0xfff0a6
                    : isInPreview
                      ? 0xa6f7fa
                      : isUnlocked
                        ? 0xffe49c
                        : 0xe2e8f5,
                  stroke: { color: 0x070a12, width: 5 },
                },
              });
              nLabel.anchor.set(0.5, 0);
              nLabel.position.set(n.x, n.y + r + 8);
              nLabel.alpha = isDimmed ? 0.18 : 0.96;
              (nLabel as Text & { __alwaysVisible?: boolean }).__alwaysVisible = showAlways;
              nodeLabelLayer.addChild(nLabel);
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
          const dt = Math.min(0.05, (ticker.deltaMS || 16) / 1000);

          // Smooth camera interpolation
          if (cam.animating) {
            const ease = reducedMotion ? 1 : 1 - Math.exp(-10 * dt);
            cam.scale += (cam.targetScale - cam.scale) * ease;
            cam.x += (cam.targetX - cam.x) * ease;
            cam.y += (cam.targetY - cam.y) * ease;
            world.scale.set(cam.scale);
            world.position.set(cam.x, cam.y);
            if (
              Math.abs(cam.targetScale - cam.scale) < 0.002 &&
              Math.abs(cam.targetX - cam.x) < 0.5 &&
              Math.abs(cam.targetY - cam.y) < 0.5
            ) {
              cam.scale = cam.targetScale;
              cam.x = cam.targetX;
              cam.y = cam.targetY;
              world.scale.set(cam.scale);
              world.position.set(cam.x, cam.y);
              cam.animating = false;
            }
          }

          // LOD visibility for skill name labels based on current zoom
          const showDetailLabels = world.scale.x >= 0.45;
          for (const child of nodeLabelLayer.children) {
            const always = (child as Text & { __alwaysVisible?: boolean }).__alwaysVisible;
            child.visible = Boolean(always || showDetailLabels);
          }

          // Dynamic pulse rings for selected node + search hits
          pulsePhase += (ticker.deltaMS || 16) * 0.0045;
          pulseLayer.clear();
          const wave = reducedMotion ? 0.35 : (Math.sin(pulsePhase) + 1) * 0.5;
          const { selectedId: sel, highlightIds: searchIds, nodes: ns } = propsRef.current;

          if (searchIds.length > 0) {
            const sSet = new Set(searchIds);
            for (const n of ns) {
              if (!sSet.has(n.id)) continue;
              const baseR = n.kind === 'ultimate' ? 23 : 14;
              pulseLayer
                .circle(n.x, n.y, baseR + 7 + wave * 11)
                .stroke({ width: 3.5, color: 0xff5a5f, alpha: 0.85 - wave * 0.45 });
            }
          }

          if (sel) {
            const node = ns.find((n) => n.id === sel);
            if (node) {
              const baseR = node.id === 'START' ? 28 : node.kind === 'ultimate' ? 23 : 14;
              pulseLayer
                .circle(node.x, node.y, baseR + 6 + wave * 9)
                .stroke({ width: 3, color: 0xffe48f, alpha: 0.82 - wave * 0.45 });
            }
          }
        });

        redrawRef.current = draw;
        draw();

        // Multi-touch pinch zoom + drag pan + double-tap zoom + wheel zoom
        const pointers = new Map<number, { x: number; y: number }>();
        let prevPinchDist = 0;
        let prevX = 0;
        let prevY = 0;
        let lastTapTime = 0;
        const canvas = app.canvas;

        const onDown = (e: PointerEvent) => {
          cam.animating = false;
          pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
          el.style.cursor = 'grabbing';
          if (pointers.size === 1) {
            prevX = e.clientX;
            prevY = e.clientY;
            const now = performance.now();
            if (now - lastTapTime < 280) {
              const rect = canvas.getBoundingClientRect();
              zoomAt(1.38, e.clientX - rect.left, e.clientY - rect.top, true);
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
              zoomAt(dist / prevPinchDist, midX, midY, false);
            }
            prevPinchDist = dist;
          } else if (pointers.size === 1) {
            world.x += e.clientX - prevX;
            world.y += e.clientY - prevY;
            cam.x = cam.targetX = world.x;
            cam.y = cam.targetY = world.y;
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
          const factor = e.deltaY < 0 ? 1.15 : 0.87;
          const rect = canvas.getBoundingClientRect();
          zoomAt(factor, e.clientX - rect.left, e.clientY - rect.top, false);
        };

        const onVisibilityChange = () => {
          if (destroyed || !app.ticker) return;
          if (document.hidden) app.ticker.stop();
          else app.ticker.start();
        };

        canvas.addEventListener('pointerdown', onDown);
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
        window.addEventListener('pointercancel', onUp);
        canvas.addEventListener('wheel', onWheel, { passive: false });
        document.addEventListener('visibilitychange', onVisibilityChange);

        return () => {
          canvas.removeEventListener('pointerdown', onDown);
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', onUp);
          window.removeEventListener('pointercancel', onUp);
          canvas.removeEventListener('wheel', onWheel);
          document.removeEventListener('visibilitychange', onVisibilityChange);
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
    }, [nodes, edges, groupsMeta, unlockedIds, selectedId, previewPathIds, highlightIds, activeGroup]);

    return (
      <div
        ref={hostRef}
        aria-label="スキルツリー星座マップ"
        style={{
          width: '100%',
          height: '100%',
          background:
            'radial-gradient(circle at 50% 48%, #151d33 0%, #0d1221 52%, #070a13 100%)',
          touchAction: 'none',
          cursor: 'grab',
        }}
      />
    );
  }
);
