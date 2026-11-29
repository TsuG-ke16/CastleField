// フレンド画面の、画面（React）に依存しない部分。動作をテストできるよう切り出してある。
import type { ListResponse, SearchResult } from '../engine/friendsClient';

/** 読み直しの連番。最後に送った読み込みだけが反映でき、片付けたあと（アンマウント後）は何も反映できない */
export function createLatestGate() {
  let seq = 0;
  let alive = true;
  return {
    /** 読み込みを始める。返した関数が true のあいだだけ、その結果を反映してよい */
    begin(): () => boolean {
      const n = ++seq;
      return () => alive && n === seq;
    },
    dispose() {
      alive = false;
    },
    /** StrictMode の二重実行で、片付けのあとにもう一度使い始めるとき */
    revive() {
      alive = true;
    },
  };
}

interface Timers {
  set: (fn: () => void, ms: number) => unknown;
  clear: (handle: unknown) => void;
}

/** 解除・ブロックの確認の2段階。1回目（arm）で確認待ちになり、ms 経つと元に戻る。2回目（take）で実行できる */
export function createArmer<K>(ms: number, onChange: (armed: K | null) => void, timers: Timers = { set: (f, t) => setTimeout(f, t), clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) }) {
  let current: K | null = null;
  let handle: unknown = null;
  const clearTimer = () => {
    if (handle !== null) timers.clear(handle);
    handle = null;
  };
  const set = (v: K | null) => {
    current = v;
    onChange(v);
  };
  return {
    arm(v: K) {
      clearTimer();
      set(v);
      handle = timers.set(() => {
        handle = null;
        set(null);
      }, ms);
    },
    /** 確認待ちの操作を取り出して、確認待ちを終える。なければ null */
    take(): K | null {
      const v = current;
      clearTimer();
      if (v !== null) set(null);
      return v;
    },
    cancel() {
      clearTimer();
      if (current !== null) set(null);
    },
    dispose() {
      clearTimer();
    },
  };
}

/** 検索結果の「フレンド済み／申請中／相手から申請」を、最新の一覧から計算し直す。ブロックした人は消す */
export function reconcileResults(results: SearchResult[], list: ListResponse): SearchResult[] {
  const friends = new Set((list.friends ?? []).map((x) => x.userId));
  const incoming = new Set((list.incoming ?? []).map((x) => x.userId));
  const outgoing = new Set((list.outgoing ?? []).map((x) => x.userId));
  const blocked = new Set((list.blocked ?? []).map((x) => x.userId));
  return results
    .filter((r) => !blocked.has(r.userId))
    .map((r) => {
      if (friends.has(r.userId)) return { ...r, isFriend: true, request: 'none' as const };
      if (incoming.has(r.userId)) return { ...r, isFriend: false, request: 'incoming' as const };
      if (outgoing.has(r.userId)) return { ...r, isFriend: false, request: 'outgoing' as const };
      return { ...r, isFriend: false, request: 'none' as const };
    });
}

export const SEARCH_MAX = 16;

/** 文字数（サロゲートペアの絵文字も1文字）。サーバーも文字で数える */
export function charLength(s: string): number {
  return [...s].length;
}

/** 入力中の Esc は画面を閉じない（入力の取り消しに使われるため） */
export function escapeShouldClose(key: string, targetTag: string | null, editable = false): boolean {
  if (key !== 'Escape') return false;
  if (editable) return false;
  const tag = (targetTag || '').toUpperCase();
  return tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT';
}
