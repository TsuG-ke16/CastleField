import { AnimatedSprite, Assets, Container, Rectangle, Texture } from 'pixi.js';

export type FxBlendMode = 'normal' | 'add' | 'screen';

export interface FxSheetEntry {
  file: string;
  cols: number;
  rows: number;
  frames: number;
  fps?: number;
  scale?: number;
  blendMode?: FxBlendMode;
  tint?: string;
  anchorY?: number;
  keepParticles?: boolean;
}

export interface FxManifest {
  version: number;
  basePath: string;
  effects: Record<string, FxSheetEntry>;
}

export interface FrameRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** スプライトシートの格子サイズから各フレームの切り出し矩形を計算する（純粋関数） */
export function computeSheetFrames(
  sheetWidth: number,
  sheetHeight: number,
  cols: number,
  rows: number,
  frames: number
): FrameRect[] {
  if (sheetWidth <= 0 || sheetHeight <= 0 || cols <= 0 || rows <= 0 || frames <= 0) {
    return [];
  }
  const maxFrames = Math.min(frames, cols * rows);
  const fw = Math.floor(sheetWidth / cols);
  const fh = Math.floor(sheetHeight / rows);
  if (fw <= 0 || fh <= 0) return [];
  const out: FrameRect[] = [];
  for (let i = 0; i < maxFrames; i++) {
    const col = i % cols;
    const row = Math.floor(i / cols);
    out.push({ x: col * fw, y: row * fh, w: fw, h: fh });
  }
  return out;
}

const VALID_BLENDS = new Set<FxBlendMode>(['normal', 'add', 'screen']);

/** fx-manifest.json を安全にパース・検証する（不正な項目は無視してフォールバックさせる） */
export function parseFxManifest(raw: unknown): FxManifest {
  const empty: FxManifest = { version: 1, basePath: '/assets/v2/fx/', effects: {} };
  if (!raw || typeof raw !== 'object') return empty;
  const obj = raw as Record<string, unknown>;
  const basePath =
    typeof obj.basePath === 'string' && obj.basePath.startsWith('/')
      ? obj.basePath.endsWith('/')
        ? obj.basePath
        : `${obj.basePath}/`
      : '/assets/v2/fx/';
  const effectsRaw = obj.effects;
  const effects: Record<string, FxSheetEntry> = {};
  if (effectsRaw && typeof effectsRaw === 'object') {
    for (const [kind, val] of Object.entries(effectsRaw as Record<string, unknown>)) {
      if (!val || typeof val !== 'object') continue;
      const e = val as Record<string, unknown>;
      const file = typeof e.file === 'string' ? e.file.trim() : '';
      const cols = Number(e.cols);
      const rows = Number(e.rows);
      const frames = Number(e.frames);
      if (!file || !/\.(webp|png)$/i.test(file) || file.includes('..')) continue;
      if (!Number.isInteger(cols) || cols <= 0 || !Number.isInteger(rows) || rows <= 0) continue;
      if (!Number.isInteger(frames) || frames <= 0 || frames > cols * rows) continue;
      const blendMode =
        typeof e.blendMode === 'string' && VALID_BLENDS.has(e.blendMode as FxBlendMode)
          ? (e.blendMode as FxBlendMode)
          : 'add';
      effects[kind] = {
        file,
        cols,
        rows,
        frames,
        fps: typeof e.fps === 'number' && e.fps > 0 ? e.fps : 24,
        scale: typeof e.scale === 'number' && e.scale > 0 ? e.scale : 1.5,
        blendMode,
        tint: typeof e.tint === 'string' ? e.tint : undefined,
        anchorY: typeof e.anchorY === 'number' ? e.anchorY : undefined,
        keepParticles: e.keepParticles !== false,
      };
    }
  }
  return {
    version: typeof obj.version === 'number' ? obj.version : 1,
    basePath,
    effects,
  };
}

function parseHexTint(hex?: string): number | undefined {
  if (!hex) return undefined;
  const clean = hex.trim().replace(/^#/, '');
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return undefined;
  return Number.parseInt(clean, 16);
}

/** PixiJS 8 向けスプライトシート読み込み・キャッシュ・ワンショット再生マネージャ */
export class FxSheetPlayer {
  private manifest: FxManifest = { version: 1, basePath: '/assets/v2/fx/', effects: {} };
  private frameCache = new Map<string, Texture[]>();
  private loading = new Map<string, Promise<Texture[] | null>>();
  private manifestLoaded = false;

  async loadManifest(url = '/assets/v2/fx/fx-manifest.json'): Promise<void> {
    if (this.manifestLoaded) return;
    this.manifestLoaded = true;
    try {
      const resp = await fetch(url);
      if (!resp.ok) return;
      const json: unknown = await resp.json();
      this.manifest = parseFxManifest(json);
    } catch {
      // マニフェスト未配置・オフライン時は既存のパーティクル演出のまま動作
    }
  }

  getEntry(kind: string): FxSheetEntry | undefined {
    return this.manifest.effects[kind];
  }

  private async ensureFrames(kind: string, entry: FxSheetEntry): Promise<Texture[] | null> {
    const cached = this.frameCache.get(kind);
    if (cached) return cached;
    const inflight = this.loading.get(kind);
    if (inflight) return inflight;

    const task = (async () => {
      try {
        const url = `${this.manifest.basePath}${entry.file}`;
        const baseTex = (await Assets.load(url)) as Texture;
        if (!baseTex || !baseTex.source) return null;
        const rects = computeSheetFrames(
          baseTex.width,
          baseTex.height,
          entry.cols,
          entry.rows,
          entry.frames
        );
        if (rects.length === 0) return null;
        const frames = rects.map(
          (r) =>
            new Texture({
              source: baseTex.source,
              frame: new Rectangle(r.x, r.y, r.w, r.h),
            })
        );
        this.frameCache.set(kind, frames);
        return frames;
      } catch {
        return null;
      } finally {
        this.loading.delete(kind);
      }
    })();

    this.loading.set(kind, task);
    return task;
  }

  /**
   * 登録済みスプライトシートがあれば再生を予約する。
   * 戻り値: `true` ならパーティクルも重ねて出す（未登録時は常に `true`）。
   */
  trigger(
    kind: string,
    layer: Container | null,
    opts: { x: number; y: number; height: number; reducedMotion: boolean }
  ): boolean {
    const entry = this.manifest.effects[kind];
    if (!entry || !layer) return true;

    void this.ensureFrames(kind, entry).then((frames) => {
      if (!frames || frames.length === 0 || layer.destroyed) return;
      const sprite = new AnimatedSprite(frames);
      sprite.anchor.set(0.5);
      sprite.x = opts.x;
      sprite.y = typeof entry.anchorY === 'number' ? opts.height * entry.anchorY : opts.y;
      const scale = entry.scale ?? 1.5;
      sprite.scale.set(opts.reducedMotion ? scale * 0.85 : scale);
      sprite.blendMode = entry.blendMode ?? 'add';
      const tint = parseHexTint(entry.tint);
      if (tint !== undefined) sprite.tint = tint;
      sprite.animationSpeed = (entry.fps ?? 24) / 60;
      sprite.loop = false;
      sprite.onComplete = () => {
        sprite.removeFromParent();
        sprite.destroy();
      };
      layer.addChild(sprite);
      sprite.play();
    });

    return entry.keepParticles !== false;
  }

  dispose(): void {
    for (const frames of this.frameCache.values()) {
      for (const tex of frames) {
        tex.destroy(false);
      }
    }
    this.frameCache.clear();
    this.loading.clear();
  }
}
