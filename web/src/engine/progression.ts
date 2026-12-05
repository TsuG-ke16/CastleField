// プレイヤーレベルの計算（純粋な関数）。式と数値は data/progression.json（サーバーの rust/server/src/progress.rs と同じ結果になる）。
// - 経験値 → レベル・次までの残り・称号。最大レベルで止まる
// - 端末保存の人は、端末の戦績（試合数・勝ち数）から経験値を出す。1試合 round((base + 勝ちなら win) × cpuMultiplier)
//   （端末の試合は CPU・同じ端末なので、サーバーと同じく倍率をかける。minTurns は端末の戦績に無いので見ない）

export interface ProgressionConfig {
  maxLevel: number;
  xpBase: number;
  xpGrowth: number;
  matchBase: number;
  matchWin: number;
  cpuMultiplier: number;
  rewardCoins: number;
  milestones: Record<number, number>;
  /** レベルの低い順。空にはならない */
  titles: Array<{ level: number; name: string }>;
}

/** progression.json が無い・読めないときの既定（サーバーの ProgressConfig::default と同じ） */
export const DEFAULT_PROGRESSION: ProgressionConfig = {
  maxLevel: 100,
  xpBase: 60,
  xpGrowth: 20,
  matchBase: 20,
  matchWin: 15,
  cpuMultiplier: 0.5,
  rewardCoins: 20,
  milestones: {},
  titles: [{ level: 1, name: '見習い兵' }],
};

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isInt = (v: unknown, min: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= min;
const isNum = (v: unknown, min: number): v is number => typeof v === 'number' && Number.isFinite(v) && v >= min;

/**
 * 読んだ JSON を設定にする。サーバーは値がおかしいと起動を止めるが、画面は止めずに、
 * おかしい項目（のまとまり）だけ既定に戻す。無い項目も既定。
 */
export function parseProgression(raw: unknown): ProgressionConfig {
  const c: ProgressionConfig = { ...DEFAULT_PROGRESSION, milestones: {}, titles: [...DEFAULT_PROGRESSION.titles] };
  if (!isObj(raw)) return c;
  if (isInt(raw.maxLevel, 1)) c.maxLevel = raw.maxLevel;
  const x = raw.xpToNext;
  if (isObj(x) && isInt(x.base, 1) && isInt(x.growth, 0)) {
    c.xpBase = x.base;
    c.xpGrowth = x.growth;
  }
  const m = raw.match;
  if (isObj(m) && isNum(m.base, 0) && isNum(m.win, 0) && isNum(m.cpuMultiplier, 0)) {
    c.matchBase = m.base;
    c.matchWin = m.win;
    c.cpuMultiplier = m.cpuMultiplier;
  }
  const r = raw.levelReward;
  if (isObj(r) && isInt(r.coins, 0)) {
    c.rewardCoins = r.coins;
    if (isObj(r.milestones)) {
      const ms: Record<number, number> = {};
      let ok = true;
      for (const [k, v] of Object.entries(r.milestones)) {
        const lv = Number(k);
        if (!isInt(lv, 0) || !isInt(v, 0)) {
          ok = false;
          break;
        }
        ms[lv] = v;
      }
      if (ok) c.milestones = ms;
    }
  }
  if (Array.isArray(raw.titles)) {
    const ts: Array<{ level: number; name: string }> = [];
    let ok = true;
    for (const t of raw.titles) {
      if (!isObj(t) || !isInt(t.level, 0) || typeof t.name !== 'string') {
        ok = false;
        break;
      }
      ts.push({ level: t.level, name: t.name });
    }
    if (ok && ts.length > 0) c.titles = ts.sort((a, b) => a.level - b.level);
  }
  return c;
}

export interface LevelInfo {
  level: number;
  xp: number;
  xpIntoLevel: number;
  /** 次のレベルまでに必要な経験値の幅（最大レベルなら 0） */
  xpForNext: number;
  maxed: boolean;
}

function xpToNext(cfg: ProgressionConfig, level: number): number {
  return cfg.xpBase + cfg.xpGrowth * (level - 1);
}

/** 経験値からレベル（サーバーの level_info と同じ） */
export function levelInfo(cfg: ProgressionConfig, xpRaw: number): LevelInfo {
  const xp = Number.isFinite(xpRaw) && xpRaw > 0 ? Math.floor(xpRaw) : 0;
  let level = 1;
  let start = 0;
  while (level < cfg.maxLevel && xp >= start + xpToNext(cfg, level)) {
    start += xpToNext(cfg, level);
    level += 1;
  }
  const maxed = level >= cfg.maxLevel;
  return { level, xp, xpIntoLevel: maxed ? 0 : xp - start, xpForNext: maxed ? 0 : xpToNext(cfg, level), maxed };
}

/** レベルの称号（サーバーの title_for と同じ。titles の最初より下のレベルは最初の称号） */
export function titleFor(cfg: ProgressionConfig, level: number): string {
  let name = cfg.titles[0]?.name ?? '';
  for (const t of cfg.titles) if (level >= t.level) name = t.name;
  return name;
}

/** そのレベルに上がったときの報酬コイン */
export function rewardCoinsFor(cfg: ProgressionConfig, level: number): number {
  return cfg.milestones[level] ?? cfg.rewardCoins;
}

/** 端末の1試合の経験値（CPU・同じ端末なので倍率つき。試合ごとに四捨五入） */
export function deviceMatchXp(cfg: ProgressionConfig, won: boolean): number {
  return Math.max(0, Math.round((cfg.matchBase + (won ? cfg.matchWin : 0)) * cfg.cpuMultiplier));
}

/** 端末の戦績から経験値：負け試合 × round(base×m) ＋ 勝ち試合 × round((base+win)×m) */
export function deviceXp(cfg: ProgressionConfig, stats: { matchesPlayed: number; wins: number }): number {
  const matches = Math.max(0, Math.floor(stats.matchesPlayed) || 0);
  const wins = Math.min(matches, Math.max(0, Math.floor(stats.wins) || 0));
  return (matches - wins) * deviceMatchXp(cfg, false) + wins * deviceMatchXp(cfg, true);
}

/** 画面に出すレベルの見た目（端末の計算でも、サーバーの値でも同じ形）。loading は「サーバーの値がまだ一度も届いていない」 */
export interface ProgressionView {
  level: number;
  title: string;
  xp: number;
  currentLevelXp: number;
  nextLevelXp: number;
  maxed: boolean;
  loading: boolean;
}

export function viewFromXp(cfg: ProgressionConfig, xp: number): ProgressionView {
  const lv = levelInfo(cfg, xp);
  return { level: lv.level, title: titleFor(cfg, lv.level), xp: lv.xp, currentLevelXp: lv.xpIntoLevel, nextLevelXp: lv.xpForNext, maxed: lv.maxed, loading: false };
}

/** サーバーの値がまだ無いときの見た目（「Lv.–」。端末の値には落とさない） */
export const LOADING_VIEW: ProgressionView = { level: 1, title: '', xp: 0, currentLevelXp: 0, nextLevelXp: 1, maxed: false, loading: true };

/** 最後に受け取ったサーバーのレベル（端末に保存する。userId が違えば使わない） */
export interface CachedServerProgress {
  userId: string;
  xp: number;
  level: number;
  xpIntoLevel: number;
  xpForNext: number;
  maxed: boolean;
  title: string;
}

/**
 * 画面に出すレベル。サーバー保存の人：最後に受け取ったサーバーの値（同じ userId のものだけ。無ければ loading）。
 * 端末保存の人：端末の戦績から同じ式で計算
 */
export function resolveProgressionView(
  cfg: ProgressionConfig,
  o: { walletMode: 'local' | 'server'; cached: CachedServerProgress | null; userId: string | null; stats: { matchesPlayed: number; wins: number } }
): ProgressionView {
  if (o.walletMode === 'server') {
    const p = o.cached;
    if (!p || !o.userId || p.userId !== o.userId) return LOADING_VIEW;
    return { level: p.level, title: p.title, xp: p.xp, currentLevelXp: p.xpIntoLevel, nextLevelXp: p.xpForNext, maxed: p.maxed, loading: false };
  }
  return viewFromXp(cfg, deviceXp(cfg, o.stats));
}

/** 「Lv.3 見習い兵」「Lv.–」 */
export function levelLabel(v: Pick<ProgressionView, 'level' | 'title' | 'loading'>): string {
  return v.loading ? 'Lv.–' : `Lv.${v.level} ${v.title}`;
}

/** 経験値ゲージの割合（0〜1。最大レベルは満タン。読み込み中は空） */
export function xpFraction(v: Pick<ProgressionView, 'currentLevelXp' | 'nextLevelXp' | 'maxed'> & { loading?: boolean }): number {
  if (v.loading) return 0;
  if (v.maxed) return 1;
  return Math.min(1, Math.max(0, v.currentLevelXp / Math.max(1, v.nextLevelXp)));
}

/** 「XP 12/60」「最大レベル」 */
export function xpLabel(v: Pick<ProgressionView, 'currentLevelXp' | 'nextLevelXp' | 'maxed'> & { loading?: boolean }): string {
  if (v.loading) return 'XP –';
  return v.maxed ? '最大レベル' : `XP ${v.currentLevelXp}/${v.nextLevelXp}`;
}

/** 端末保存の人の1試合ぶん（記録した時点の経験値とレベルの変わり方） */
export interface LocalMatchXp {
  gain: number;
  levelBefore: number;
  levelAfter: number;
}

/** 試合を戦績に入れるとき（入れる前の戦績から）端末の経験値の増え方を出す */
export function localMatchXp(cfg: ProgressionConfig, statsBefore: { matchesPlayed: number; wins: number }, won: boolean): LocalMatchXp {
  const gain = deviceMatchXp(cfg, won);
  const before = deviceXp(cfg, statsBefore);
  return { gain, levelBefore: levelInfo(cfg, before).level, levelAfter: levelInfo(cfg, before + gain).level };
}

/** 結果画面の経験値の判断に要るもの */
export interface ResultXpInput {
  debug: boolean;
  walletMode: 'local' | 'server';
  /** サーバーが決着を決めた対戦（合言葉・ランクマッチ）か */
  online: boolean;
  /** サーバーの progressResult（自分の席）。届くまで null */
  progressChange: { xpGained: number; levelBefore: number; levelAfter: number } | null;
  /** 決着から待ち時間がたったか */
  waitOver: boolean;
  /** 試合を始めたときのサーバーの経験値（分からなければ null） */
  startXp: number | null;
  /** 今のサーバーの経験値（読み直した最新。分からなければ null） */
  currentServerXp: number | null;
  /** 端末保存：記録した時点の経験値（まだなら null） */
  local: LocalMatchXp | null;
}

export interface ResultXp {
  /** 今回の経験値。null は計算中、undefined は行を出さない */
  gain: number | null | undefined;
  /** 経験値が確認できなかった（「—」を出す） */
  unknown: boolean;
  note: string | null;
  leveledUpTo: number | null;
  /** レベルの行に出す経験値（サーバーの最新と比べて大きい方を出す）。null なら今の値のまま */
  viewXp: number | null;
}

export const RESULT_NOTE_ONLINE_ONLY = '経験値はオンライン対戦で入ります';
export const RESULT_NOTE_NOT_COUNTED = 'この試合は経験値の対象外です';
export const RESULT_NOTE_UNKNOWN = '経験値を確認できませんでした';

/** 結果画面の経験値の行・一言・レベルアップを決める（純粋な関数） */
export function resolveResultXp(cfg: ProgressionConfig, i: ResultXpInput): ResultXp {
  const none: ResultXp = { gain: undefined, unknown: false, note: null, leveledUpTo: null, viewXp: null };
  if (i.debug) return { ...none, gain: 0 };
  if (i.walletMode === 'local') {
    if (!i.local) return none;
    return { ...none, gain: i.local.gain, leveledUpTo: i.local.levelAfter > i.local.levelBefore ? i.local.levelAfter : null };
  }
  if (!i.online) return { ...none, note: RESULT_NOTE_ONLINE_ONLY };
  // サーバー保存・オンライン対戦
  let gain: number | null = null;
  if (i.progressChange) gain = i.progressChange.xpGained;
  else if (i.waitOver && i.startXp !== null && i.currentServerXp !== null) gain = Math.max(0, i.currentServerXp - i.startXp);
  if (gain === null) {
    return i.waitOver ? { ...none, gain: undefined, unknown: true, note: RESULT_NOTE_UNKNOWN } : { ...none, gain: null };
  }
  const notCounted = gain === 0 ? RESULT_NOTE_NOT_COUNTED : null;
  // レベルは、試合開始時の経験値 ＋ 今回の経験値 から同じ式で出す（開始時が分からないときは progressResult の levelAfter）
  if (i.startXp !== null) {
    const expected = i.startXp + gain;
    const shown = Math.max(expected, i.currentServerXp ?? 0);
    const before = levelInfo(cfg, i.startXp).level;
    const after = levelInfo(cfg, shown).level;
    return { gain, unknown: false, note: notCounted, leveledUpTo: after > before ? after : null, viewXp: shown };
  }
  const c = i.progressChange;
  return { gain, unknown: false, note: notCounted, leveledUpTo: c && c.levelAfter > c.levelBefore ? c.levelAfter : null, viewXp: null };
}
