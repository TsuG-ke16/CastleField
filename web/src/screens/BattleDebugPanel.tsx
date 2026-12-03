// デバッグモード（?debug=1）の操作パネル。対戦メニューの中に出す。JS のエンジンのときだけ（Rust のコアには操作がない）
import { useState } from 'react';
import type { DebugControls } from '../engine/adapter';
import { parseCardList } from '../engine/debugMode';
import { GameButton } from '../components/ui/GameButton';
import { PaintedIcon } from '../components/ui/PaintedIcon';
import type { GameState } from '../engine/types';

const inputStyle = {
  flex: 1,
  minWidth: 0,
  minHeight: 44,
  padding: '6px 8px',
  borderRadius: 8,
  border: '2px solid #4a2e1a',
  background: '#fffdf7',
  fontSize: 13,
  fontWeight: 700,
} as const;

export function BattleDebugPanel({
  debug,
  state,
  me,
  cards,
  seed,
  onChanged,
}: {
  debug: DebugControls;
  state: GameState;
  me: string;
  cards: Record<string, unknown>;
  seed: number | null;
  onChanged: () => void;
}) {
  const players = state.playerOrder ?? Object.keys(state.players);
  const [hp, setHp] = useState<Record<string, string>>({});
  const [hand, setHand] = useState('');
  const [deck, setDeck] = useState('');
  const [note, setNote] = useState<string | null>(null);

  const report = (r: { ok: boolean; reason?: string }, done: string) => {
    setNote(r.ok ? done : r.reason || 'できませんでした');
    if (r.ok) onChanged();
  };
  const cardsFrom = (text: string): string[] | null => {
    const { types, unknown } = parseCardList(text, cards);
    if (unknown.length) {
      setNote(`知らないカード：${unknown.join('、')}`);
      return null;
    }
    return types;
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8, borderTop: '2px dashed #c9a25e', paddingTop: 8 }}>
      <strong style={{ fontSize: 14, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
        <PaintedIcon name="settings" size={16} />
        デバッグ（?debug=1）
      </strong>
      <div style={{ fontSize: 11, fontWeight: 700 }}>
        乱数の種：{seed ?? '毎回変わる'}（URL に ?seed=数 で固定）・JS のエンジンで動いています
      </div>
      {players.map((pid) => {
        const label = pid === me ? 'あなた' : pid;
        const maxHp = state.players[pid]?.castleMaxHp ?? 20;
        const lowHp = Math.max(1, Math.floor(maxHp * 0.3));
        const applyHp = (val: number) => {
          setHp((prev) => ({ ...prev, [pid]: String(val) }));
          report(debug.setCastleHp(pid, val), `${label}の城HPを ${val} にしました`);
        };
        return (
          <div key={pid} style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
            <span style={{ fontSize: 12, fontWeight: 900, width: 64 }}>{label}の城</span>
            <input
              type="number"
              inputMode="numeric"
              aria-label={`${pid} の城HP`}
              placeholder={`${state.players[pid]?.castleHp ?? ''}`}
              value={hp[pid] ?? ''}
              onChange={(e) => setHp({ ...hp, [pid]: e.target.value })}
              style={inputStyle}
            />
            <GameButton
              size="sm"
              onClick={() => report(debug.setCastleHp(pid, Math.trunc(Number(hp[pid]))), `${label}の城HPを変えました`)}
              disabled={!hp[pid]}
            >
              城HP
            </GameButton>
            <GameButton size="sm" variant="normal-stone" onClick={() => applyHp(lowHp)}>
              30%
            </GameButton>
            <GameButton size="sm" variant="danger-ruby" onClick={() => applyHp(1)}>
              HP1
            </GameButton>
          </div>
        );
      })}
      <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
        <input
          type="text"
          aria-label="手札（カード種類をカンマ区切り）"
          placeholder="手札：infantry, fireball 2"
          value={hand}
          onChange={(e) => setHand(e.target.value)}
          style={inputStyle}
        />
        <GameButton
          size="sm"
          disabled={!hand.trim()}
          onClick={() => {
            const t = cardsFrom(hand);
            if (t) report(debug.setHand(me, t), '手札を作り直しました');
          }}
        >
          手札
        </GameButton>
      </div>
      <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
        <input
          type="text"
          aria-label="山札（先頭から引く順）"
          placeholder="山札（引く順）：meteor, heal"
          value={deck}
          onChange={(e) => setDeck(e.target.value)}
          style={inputStyle}
        />
        <GameButton
          size="sm"
          disabled={!deck.trim()}
          onClick={() => {
            const t = cardsFrom(deck);
            if (t) report(debug.setDeck(t, me), '山札を作り直しました');
          }}
        >
          山札
        </GameButton>
      </div>
      {note && (
        <div
          role="status"
          style={{
            fontSize: 12,
            fontWeight: 800,
            padding: '6px 10px',
            borderRadius: 8,
            background: '#f7ead0',
            border: '1.5px solid #c9a25e',
            color: '#4a2e1a',
          }}
        >
          {note}
        </div>
      )}
    </div>
  );
}
