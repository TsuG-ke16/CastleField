// デバッグモード（CLAUDE.md の「調整のしかた」：URL に ?debug=1 で、城HP・手札・山札の順番を変えられる）。
// ?seed=123 で乱数の種を決める（山札の順番が毎回同じになる）。ほかのファイルを import しない（node --test から読むため）
export interface DebugParams {
  debug: boolean;
  /** 乱数の種（整数）。なければ null（毎回変わる） */
  seed: number | null;
}

export function readDebugParams(search: string): DebugParams {
  const p = new URLSearchParams(search);
  const d = p.get('debug');
  const raw = p.get('seed');
  const n = raw !== null && /^-?\d{1,10}$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  const debug = d === '1' || d === 'true';
  // ?seed= は ?debug=1 のときだけ効く（debug なしの URL で山札の順番を固定できないように）
  return { debug, seed: debug && Number.isSafeInteger(n) ? n >>> 0 : null };
}

/** 「infantry, fireball 2」「infantry×3」のような並びを、カード種類の配列にする。知らない種類は unknown に入れる */
export function parseCardList(text: string, known: Record<string, unknown>): { types: string[]; unknown: string[] } {
  const types: string[] = [];
  const unknown: string[] = [];
  for (const part of text.split(/[,、\n]+/)) {
    const t = part.normalize('NFKC').trim();
    if (!t) continue;
    const m = /^([A-Za-z0-9_]+)\s*(?:[x×*]\s*)?(\d+)?$/.exec(t);
    if (!m) {
      unknown.push(t);
      continue;
    }
    const [, type, cnt] = m;
    if (!(type in known)) {
      unknown.push(type);
      continue;
    }
    const n = Math.min(40, Math.max(1, Number(cnt || 1)));
    for (let i = 0; i < n; i++) types.push(type);
  }
  return { types, unknown };
}
