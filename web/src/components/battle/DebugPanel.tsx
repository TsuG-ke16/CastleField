import { useEffect, useMemo, useState } from 'react';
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
}

const SEATS: Array<'p1' | 'p2'> = ['p1', 'p2'];
const seatName = (pid: string) => (pid === 'p1' ? 'プレイヤー1' : 'プレイヤー2');

/**
 * デバッグ用パネル（URL に ?debug=1 のときだけ BattleScreen が遅延読み込みする）。
 * 城HP・手札・山札の先頭を、エンジンのデバッグ操作で直接変える。イベントは出ない。
 */
export default function DebugPanel({ adapter, state, cards, side, onChanged }: DebugPanelProps) {
  const [open, setOpen] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [hpDraft, setHpDraft] = useState<Record<string, string>>({});
  const [handPick, setHandPick] = useState('');
  const [deckQueue, setDeckQueue] = useState<string[]>([]);
  const [deckPick, setDeckPick] = useState('');

  const typeKeys = useMemo(
    () => Object.keys(cards).sort((a, b) => (cards[a].name || a).localeCompare(cards[b].name || b, 'ja')),
    [cards]
  );
  useEffect(() => {
    if (typeKeys.length === 0) return;
    setHandPick((v) => (v && cards[v] ? v : typeKeys[0]));
    setDeckPick((v) => (v && cards[v] ? v : typeKeys[0]));
  }, [typeKeys, cards]);

  if (!adapter || !state || !adapter.debugSetCastleHp || !adapter.debugSetHand || !adapter.debugSetDeck) {
    return null;
  }

  const nameOf = (t: string) => cards[t]?.name ?? t;
  const hand = state.players[side]?.hand ?? [];

  const run = (res: ActionResult | undefined, okText: string) => {
    if (!res || res.ok === false) {
      setMessage(res?.reason ?? '変更できませんでした');
      return;
    }
    setMessage(okText);
    onChanged();
  };

  const setHp = (pid: string, hp: number) => {
    run(adapter.debugSetCastleHp?.(pid, hp), `${seatName(pid)}の城HPを${hp}にしました`);
  };

  const setHand = (types: string[]) => {
    run(adapter.debugSetHand?.(side, types), `手札を${types.length}枚にしました`);
  };

  const applyDeck = () => {
    run(adapter.debugSetDeck?.(deckQueue, side), `山札を${deckQueue.length}枚にしました（上から順に引かれます）`);
  };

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
            <p className={styles.note}>開発用です。イベントは出ません。</p>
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
                        setHp(pid, draft.trim() === '' ? NaN : Number(draft));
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
                    onClick={() => setHand(hand.filter((_, j) => j !== i).map((x) => x.type))}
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
                  onClick={() => setHand([...hand.map((c) => c.type), handPick])}
                >
                  手札に足す
                </GameButton>
                <GameButton size="sm" onClick={() => setHand([])}>
                  全部外す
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
                <GameButton size="sm" variant="primary-gold" data-testid="debug-deck-apply" onClick={applyDeck}>
                  この並びで山札を作り直す
                </GameButton>
                <GameButton size="sm" onClick={() => setDeckQueue([])}>
                  並びを空にする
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
