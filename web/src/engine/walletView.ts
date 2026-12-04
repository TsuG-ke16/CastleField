// サーバーのお財布まわり（期間ミッション・出入りの記録・ガチャの履歴）を画面に出すための、純粋な整形関数。
// 時刻はすべて「エポックのミリ秒」。時差は日本時間（+9）に固定して、端末の設定に左右されないようにする。

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const JST = 9 * HOUR;

export interface LedgerEntry {
  currency: string;
  delta: number;
  reason: string;
  balanceAfter: number;
  at: number;
}

export interface GachaHistoryEntry {
  group: number;
  itemId: string;
  name: string;
  rarity: string;
  duplicate: boolean;
  pointsGained: number;
  at: number;
}

export interface GachaHistoryGroup {
  group: number;
  /** 「1回」「10連」「10連（一部）」のどれか。サーバーは1回か10連しか作らないので、大きさが2以上のまとまりは10連として扱う（2〜9連の札は出さない） */
  label: string;
  /** 30件で切れて、10連の一部しか入っていない */
  partial: boolean;
  at: number;
  entries: GachaHistoryEntry[];
}

const REASON_LABEL: Record<string, string> = {
  gacha: 'ガチャ',
  duplicate: '重複のポイント',
  shop: 'ショップ',
  exchange: 'ポイント交換',
  match: '対戦の報酬',
  ranked: 'ランクマッチ',
  mission: 'ミッション',
  levelReward: 'レベル報酬',
};

export function ledgerReasonLabel(reason: string): string {
  return REASON_LABEL[reason] ?? reason;
}

export function currencyLabel(currency: string): string {
  return currency === 'coins' ? 'コイン' : currency === 'points' ? 'ポイント' : currency;
}

/** 「+150」「-100」。0 は「0」 */
export function formatDelta(delta: number): string {
  if (!Number.isFinite(delta)) return '0';
  return delta > 0 ? `+${delta.toLocaleString('ja-JP')}` : delta.toLocaleString('ja-JP');
}

/** 新しい順に、最大 limit 件（入ってきた順番がどうでも、日時で並べ直す。同じ日時は元の順を保つ） */
export function recentLedger(ledger: LedgerEntry[] | undefined, limit = 30): LedgerEntry[] {
  if (!Array.isArray(ledger)) return [];
  return ledger
    .filter((e) => e && Number.isFinite(e.at))
    .map((e, i) => ({ e, i }))
    .sort((a, b) => b.e.at - a.e.at || a.i - b.i)
    .slice(0, Math.max(0, limit))
    .map((x) => x.e);
}

/** 「12/4 09:05」（日本時間）。今年でないときは「2025/12/4 09:05」。now は今年の判定用 */
export function formatDateTime(at: number, now: number = Date.now()): string {
  if (!Number.isFinite(at)) return '';
  const d = new Date(at + JST);
  const p2 = (n: number) => String(n).padStart(2, '0');
  const thisYear = Number.isFinite(now) ? new Date(now + JST).getUTCFullYear() : d.getUTCFullYear();
  const year = d.getUTCFullYear() === thisYear ? '' : `${d.getUTCFullYear()}/`;
  return `${year}${d.getUTCMonth() + 1}/${d.getUTCDate()} ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}`;
}

/** 残り時間。「あと5時間」「あと3日」「あと20分」「まもなく」「期限が切れました」 */
export function formatRemaining(resetsAt: number, now: number): string {
  const left = resetsAt - now;
  if (!Number.isFinite(left)) return '';
  if (left <= 0) return '期限が切れました';
  if (left < MIN) return 'まもなく';
  if (left < HOUR) return `あと${Math.floor(left / MIN)}分`;
  if (left < DAY) return `あと${Math.floor(left / HOUR)}時間`;
  return `あと${Math.floor(left / DAY)}日`;
}

/** 進み具合の割合（0〜100の整数）。目標が0以下のときは達成扱い */
export function progressPercent(progress: number, target: number): number {
  if (!(target > 0)) return 100;
  const v = Math.floor((progress / target) * 100);
  return Number.isFinite(v) ? Math.max(0, Math.min(100, v)) : 0;
}

export interface PeriodMissionLike {
  completed: boolean;
  claimed: boolean;
}

/** いちばん早い切り替わりの時刻（読み直しの予約用）。なければ null */
export function earliestReset(periods: Array<{ resetsAt: number } | undefined | null>): number | null {
  const xs = periods.map((p) => p?.resetsAt).filter((x): x is number => typeof x === 'number' && Number.isFinite(x));
  return xs.length ? Math.min(...xs) : null;
}

export function countClaimable(periods: Array<{ missions: PeriodMissionLike[] } | undefined | null>): number {
  let n = 0;
  for (const p of periods) for (const m of p?.missions ?? []) if (m.completed && !m.claimed) n += 1;
  return n;
}

/**
 * 新しい順の履歴を、同じ group ごとにまとめる（先頭が新しい）。
 * サーバーは1回か10連だけ。group は「その人の何回目のガチャから始まったか」なので、まとまりの大きさは
 * ひとつ新しい group との差で分かる（いちばん新しいものは件数）。大きさ1なら「1回」、10なら「10連」、
 * 件数が足りなければ「10連（一部）」。
 */
export function groupGachaHistory(history: GachaHistoryEntry[] | undefined, maxItems = 30): GachaHistoryGroup[] {
  if (!Array.isArray(history)) return [];
  const groups: GachaHistoryGroup[] = [];
  for (const h of history.slice(0, Math.max(0, maxItems))) {
    let g = groups.find((x) => x.group === h.group);
    if (!g) {
      g = { group: h.group, label: '1回', partial: false, at: h.at, entries: [] };
      groups.push(g);
    }
    g.entries.push(h);
    g.at = Math.max(g.at, h.at);
  }
  groups.forEach((g, i) => {
    const newer = i > 0 ? groups[i - 1] : null;
    const diff = newer ? newer.group - g.group : 0;
    const size = diff > 0 ? diff : g.entries.length;
    const ten = size > 1;
    g.partial = ten && g.entries.length < Math.min(size, 10);
    g.label = ten ? (g.partial ? '10連（一部）' : '10連') : '1回';
  });
  return groups;
}
