// オンライン対戦の「判定だけ」の部品。通信・画面を import しない（node --test から直接読んで確かめるため）。
// onlineAdapter / onlineResume / BattleScreen が使う。

/** サーバーの返事から、断られたかどうかと理由を取り出す。
 *  ふつうは result に入るが、部屋・席の確かめで断られたときは最上位に ok:false と理由が入る（どちらも見る）。 */
export interface RawActionResponse {
  ok?: boolean;
  reason?: string;
  left?: boolean;
  result?: { ok?: boolean; reason?: string; left?: boolean } | null;
}

export function readActionResult(resp: RawActionResponse | null | undefined): { ok: boolean; reason?: string; left?: boolean } {
  if (!resp) return { ok: false, reason: '送れませんでした' };
  const r = resp.result;
  if (r && typeof r.ok === 'boolean') return { ok: r.ok, reason: r.reason, left: r.left };
  if (resp.ok === false) return { ok: false, reason: resp.reason, left: resp.left };
  if (r) return { ok: true };
  // result がなく ok:false でもない（state だけなど）は成功として扱う
  return { ok: true };
}

/** サーバーが送った「今出せるか」の1件と、選んだ対象を比べる。キーと値がちょうど一致する対象だけ通す（値が undefined のキーは無いものとみなす） */
export function judgePlayable(
  known: { ok: boolean; reason?: string; targets: Array<Record<string, string>> },
  target?: object
): { ok: boolean; reason?: string; needsTarget?: boolean } {
  if (!known.ok) return { ok: false, reason: known.reason || '出せません' };
  if (target) {
    const t = target as Record<string, unknown>;
    const hit = known.targets.some((x) => {
      const keys = new Set([...Object.keys(x), ...Object.keys(t).filter((k) => t[k] !== undefined)]);
      return [...keys].every((k) => x[k] === t[k]);
    });
    return hit ? { ok: true } : { ok: false, reason: 'そこには出せません' };
  }
  return known.targets.length > 1 ? { ok: true, needsTarget: true } : { ok: true };
}

/** 「もう1回」を送った結果から、画面の状態（待っているか・相手が出たか・出す文）を決める */
export function settleRematch(r: { ok: boolean; reason?: string; left?: boolean } | null | undefined): {
  pending: boolean;
  opponentLeft: boolean;
  message: string | null;
} {
  if (r && r.ok) return { pending: true, opponentLeft: false, message: null };
  const left = Boolean(r?.left);
  // 断られた：待たせたままにしない（ボタンを押せる状態に戻す）。相手が出ていたら、もう押せない
  return { pending: false, opponentLeft: left, message: left ? '相手が部屋を出ました' : r?.reason || '送れませんでした' };
}

/** オンラインのマリガンで、自分は選び終わって相手を待っているか。
 *  サーバーの getState().mulligan.pending は「まだ選んでいない席」。送ってこないサーバーでは false（帯は今までどおり） */
export function isWaitingMulligan(
  state: { phase?: string; mulligan?: { pending?: string[] } | null },
  seat: string
): boolean {
  const pending = state.mulligan?.pending;
  return state.phase === 'mulligan' && Array.isArray(pending) && !pending.includes(seat);
}

/** 覚えている部屋の鍵がまだ使えるかの判定。
 *  alive：続いている／finished：試合は終わっている（盤面つき。まだ戦績に入れていなければ結果画面へつなぎ直す）／gone：サーバーがはっきり断った・試合が終わった（記録を消してよい）／unknown：通信の失敗（記録を残して、あとで再試行する） */
export type ResumeVerdict<S> = { kind: 'alive'; state: S } | { kind: 'finished'; state: S } | { kind: 'gone' } | { kind: 'unknown' };

export async function judgeResume<S extends { phase?: string }>(
  send: () => Promise<RawActionResponse & { state?: S; httpStatus?: number }>
): Promise<ResumeVerdict<S>> {
  let resp: RawActionResponse & { state?: S; httpStatus?: number };
  try {
    resp = await send();
  } catch {
    return { kind: 'unknown' };
  }
  const refused = !readActionResult(resp).ok;
  // 5xx は一時的な不調かもしれないので「断られた」とは数えない（403・404 など4xx と、状態が200で ok:false のときだけ消す）
  if (refused) return resp.httpStatus !== undefined && resp.httpStatus >= 500 ? { kind: 'unknown' } : { kind: 'gone' };
  if (!resp.state) return { kind: 'unknown' };
  if (resp.state.phase === 'gameOver') return { kind: 'finished', state: resp.state };
  return { kind: 'alive', state: resp.state };
}
