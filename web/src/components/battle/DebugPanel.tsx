import { useEffect, useMemo, useRef, useState } from 'react';
import type { GameEngineAdapter } from '../../engine/adapter';
import type { ActionResult, CardDef, GameState } from '../../engine/types';
import { GameButton } from '../ui/GameButton';
import { ParchmentSheet } from '../ui/Surfaces';
import styles from './DebugPanel.module.css';

interface DebugPanelProps {
  adapter: GameEngineAdapter | null;
  state: GameState | null;
  cards: Record<string, CardDef>;
  /** 手札・山札を変える相手（いま画面を見ている側） */
  side: 'p1' | 'p2';
  /** 変更が通ったあとに呼ぶ（盤面の選択を解いて状態を読み直す） */
  onChanged: () => void;
  /** デバッグ操作が成功したときに呼ぶ（この試合は戦績・報酬に記録しない） */
  onUsed: () => void;
  /** 同じ端末で遊ぶときの手番交代の目隠し画面では隠す */
  hidden?: boolean;
}

/** 試験・手動確認用に window.castlefield へ出す口（?debug=1 のときだけ） */
interface DebugApi {
  adapter: GameEngineAdapter | null;
  getState: (viewerId: string | null) => GameState | null;
  refresh: () => void;
  setCastleHp: (playerId: string, hp: number) => ActionResult;
  setHand: (types: string[], playerId?: string) => ActionResult;
  setDeck: (types: string[], playerId?: string) => ActionResult;
}

const SEATS: Array<'p1' | 'p2'> = ['p1', 'p2'];
const seatName = (pid: string) => (pid === 'p1' ? 'プレイヤー1' : 'プレイヤー2');
const FAILED: ActionResult = { ok: false, reason: '変更できませんでした' };

/**
 * デバッグ用パネル（URL に ?debug=1 のときだけ BattleScreen が遅延読み込みする）。
 * 城HP・手札・山札の先頭を、エンジンのデバッグ操作で直接変える。イベントは出ない。
 */
export default function DebugPanel({ adapter, state, cards, side, onChanged, onUsed, hidden = false }: DebugPanelProps) {
  const [open, setOpen] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [hpDraft, setHpDraft] = useState<Record<string, string>>({});
  const [handPick, setHandPick] = useState('');
  const [handText, setHandText] = useState('');
  const [deckQueue, setDeckQueue] = useState<string[]>([]);
  const [deckPick, setDeckPick] = useState('');
  const [deckText, setDeckText] = useState('');
  const liveRef = useRef<DebugApi | null>(null);

  const typeKeys = useMemo(
    () => Object.keys(cards).sort((a, b) => (cards[a].name || a).localeCompare(cards[b].name || b, 'ja')),
    [cards]
  );
  useEffect(() => {
    if (typeKeys.length === 0) return;
    setHandPick((v) => (v && cards[v] ? v : typeKeys[0]));
    setDeckPick((v) => (v && cards[v] ? v : typeKeys[0]));
  }, [typeKeys, cards]);

  // window.castlefield（Playwright などから触る口）。パネルが消えたら外す
  useEffect(() => {
    const host = window as unknown as { castlefield?: DebugApi };
    host.castlefield = {
      get adapter() {
        return liveRef.current?.adapter ?? null;
      },
      getState: (v) => liveRef.current?.getState(v) ?? null,
      refresh: () => liveRef.current?.refresh(),
      setCastleHp: (pid, hp) => liveRef.current?.setCastleHp(pid, hp) ?? FAILED,
      setHand: (t, pid) => liveRef.current?.setHand(t, pid) ?? FAILED,
      setDeck: (t, pid) => liveRef.current?.setDeck(t, pid) ?? FAILED,
    };
    return () => {
      delete host.castlefield;
    };
  }, []);

  const nameOf = (t: string) => cards[t]?.name ?? t;
  const hand = state?.players[side]?.hand ?? [];

  /** エンジンの呼び出しを、例外も含めて ActionResult にそろえる。成功したら印をつけて画面を読み直す */
  const run = (fn: () => ActionResult | undefined, okText: string): ActionResult => {
    let res: ActionResult;
    try {
      res = fn() ?? FAILED;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setMessage(`デバッグ操作に失敗しました：${msg}`);
      return { ok: false, reason: msg };
    }
    if (res.ok === false) {
      setMessage(res.reason ?? FAILED.reason ?? '変更できませんでした');
      return res;
    }
    setMessage(okText);
    onUsed();
    onChanged();
    return res;
  };

  const doHp = (pid: string, hp: number) =>
    run(() => adapter?.debugSetCastleHp?.(pid, hp), `${seatName(pid)}の城HPを${hp}にしました`);
  const doHand = (types: string[], pid: string = side) =>
    run(() => adapter?.debugSetHand?.(pid, types), `手札を${types.length}枚にしました`);
  const doDeck = (types: string[], pid: string = side) =>
    run(() => adapter?.debugSetDeck?.(types, pid), `山札を${types.length}枚にしました（上から順に引かれます）`);

  liveRef.current = {
    adapter,
    getState: (v) => adapter?.getState(v) ?? null,
    refresh: onChanged,
    setCastleHp: doHp,
    setHand: (t, pid) => doHand(t, pid),
    setDeck: (t, pid) => doDeck(t, pid),
  };

  /** 「infantry,fireball」や「歩兵、ファイアボール」を、カード種類の並びにする */
  const parseTypes = (text: string): string[] =>
    text
      .split(/[,、\s]+/)
      .map((s) => s.trim())
      .filter(Boolean)
      .map((tok) => (cards[tok] ? tok : (typeKeys.find((k) => cards[k].name === tok) ?? tok)));

  if (hidden || !adapter || !state || !adapter.debugSetCastleHp || !adapter.debugSetHand || !adapter.debugSetDeck) {
    return null;
  }

  return (
    <>
      <button
        type="button"
        className={styles.toggle}
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-label="デバッグパネル"
      >
        DEBUG
      </button>
      {open && (
        <div className={styles.sheetWrap} role="dialog" aria-label="デバッグパネル">
          <ParchmentSheet className={styles.sheet}>
            <div className={styles.head}>
              <h3 className={styles.title}>デバッグ</h3>
              <GameButton size="sm" onClick={() => setOpen(false)}>
                閉じる
              </GameButton>
            </div>
            <p className={styles.note}>開発用です。使うと、この試合は戦績・報酬に記録されません。</p>
            {message && (
              <p className={styles.message} role="status" data-testid="debug-message">
                {message}
              </p>
            )}

            <section className={styles.section}>
              <h4 className={styles.sub}>城HP</h4>
              {SEATS.map((pid) => {
                const p = state.players[pid];
                if (!p) return null;
                const draft = hpDraft[pid] ?? String(p.castleHp);
                return (
                  <div key={pid} className={styles.row}>
                    <span className={styles.label}>{seatName(pid)}</span>
                    <input
                      className={styles.input}
                      type="number"
                      inputMode="numeric"
                      min={1}
                      max={p.castleMaxHp}
                      value={draft}
                      aria-label={`${seatName(pid)}の城HP`}
                      data-testid={`debug-hp-${pid}`}
                      onChange={(e) => setHpDraft((d) => ({ ...d, [pid]: e.target.value }))}
                    />
                    <span className={styles.max}>/ {p.castleMaxHp}</span>
                    <GameButton
                      size="sm"
                      variant="primary-gold"
                      data-testid={`debug-hp-set-${pid}`}
                      onClick={() => {
                        doHp(pid, draft.trim() === '' ? Number.NaN : Number(draft));
                        setHpDraft((d) => {
                          const rest = { ...d };
                          delete rest[pid];
                          return rest;
                        });
                      }}
                    >
                      設定
                    </GameButton>
                  </div>
                );
              })}
            </section>

            <section className={styles.section}>
              <h4 className={styles.sub}>
                {seatName(side)}の手札（{hand.length}枚）
              </h4>
              <div className={styles.chips} data-testid="debug-hand">
                {hand.length === 0 && <span className={styles.note}>手札がありません</span>}
                {hand.map((c, i) => (
                  <button
                    key={c.cardId}
                    type="button"
                    className={styles.chip}
                    onClick={() => doHand(hand.filter((_, j) => j !== i).map((x) => x.type))}
                    aria-label={`${nameOf(c.type)}を手札から外す`}
                  >
                    {nameOf(c.type)} ×
                  </button>
                ))}
              </div>
              <div className={styles.row}>
                <select
                  className={styles.select}
                  value={handPick}
                  aria-label="手札に足すカード"
                  data-testid="debug-hand-pick"
                  onChange={(e) => setHandPick(e.target.value)}
                >
                  {typeKeys.map((k) => (
                    <option key={k} value={k}>
                      {nameOf(k)}
                    </option>
                  ))}
                </select>
                <GameButton
                  size="sm"
                  variant="primary-gold"
                  data-testid="debug-hand-add"
                  onClick={() => doHand([...hand.map((c) => c.type), handPick])}
                >
                  手札に足す
                </GameButton>
                <GameButton size="sm" onClick={() => doHand([])}>
                  全部外す
                </GameButton>
              </div>
              <div className={styles.row}>
                <input
                  className={styles.text}
                  type="text"
                  value={handText}
                  placeholder="infantry,fireball,knight"
                  aria-label="手札をカード種類で入れる"
                  data-testid="debug-hand-text"
                  onChange={(e) => setHandText(e.target.value)}
                />
                <GameButton size="sm" data-testid="debug-hand-text-set" onClick={() => doHand(parseTypes(handText))}>
                  この手札にする
                </GameButton>
              </div>
            </section>

            <section className={styles.section}>
              <h4 className={styles.sub}>山札の並び（上から引く順）</h4>
              <div className={styles.chips} data-testid="debug-deck">
                {deckQueue.length === 0 && <span className={styles.note}>まだ並べていません</span>}
                {deckQueue.map((t, i) => (
                  <button
                    key={`${t}-${i}`}
                    type="button"
                    className={styles.chip}
                    onClick={() => setDeckQueue((q) => q.filter((_, j) => j !== i))}
                    aria-label={`${nameOf(t)}を並びから外す`}
                  >
                    {i + 1}. {nameOf(t)} ×
                  </button>
                ))}
              </div>
              <div className={styles.row}>
                <select
                  className={styles.select}
                  value={deckPick}
                  aria-label="山札に積むカード"
                  onChange={(e) => setDeckPick(e.target.value)}
                >
                  {typeKeys.map((k) => (
                    <option key={k} value={k}>
                      {nameOf(k)}
                    </option>
                  ))}
                </select>
                <GameButton size="sm" onClick={() => setDeckQueue((q) => [...q, deckPick])}>
                  並びに足す
                </GameButton>
              </div>
              <div className={styles.row}>
                <GameButton size="sm" variant="primary-gold" data-testid="debug-deck-apply" onClick={() => doDeck(deckQueue)}>
                  この並びで山札を作り直す
                </GameButton>
                <GameButton size="sm" onClick={() => setDeckQueue([])}>
                  並びを空にする
                </GameButton>
              </div>
              <div className={styles.row}>
                <input
                  className={styles.text}
                  type="text"
                  value={deckText}
                  placeholder="knight,infantry,fireball"
                  aria-label="山札をカード種類で入れる"
                  data-testid="debug-deck-text"
                  onChange={(e) => setDeckText(e.target.value)}
                />
                <GameButton size="sm" data-testid="debug-deck-text-set" onClick={() => doDeck(parseTypes(deckText))}>
                  この山札にする
                </GameButton>
              </div>
              <p className={styles.note}>
                山札は並べたカードだけになります（引き切ると捨て札から作り直し）。共通の山札のときは全員の山札です。
              </p>
            </section>
          </ParchmentSheet>
        </div>
      )}
    </>
  );
}
