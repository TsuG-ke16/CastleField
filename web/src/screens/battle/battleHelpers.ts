import type { GameEvent } from '../../engine/types';

export interface MatchSummary {
  winner: string | null;
  turns: number;
  damageDealt: number;
  cardsPlayed: number;
  monstersDefeated: number;
}

/** ランクマッチで、相手が動かないまま勝ちを申し出られるまでの時間（サーバーの ranks.json の ranked.idleTurnMs と同じ） */
export const IDLE_CLAIM_MS = 180_000;

export function describeUpgrade(u: { description?: string; effect?: string; amount?: number }): string {
  if (u.description && u.description.trim()) return u.description;
  switch (u.effect) {
    case 'repairCastle':
      return `城HPを${u.amount ?? 0}回復`;
    case 'drawCards':
      return `カードを${u.amount ?? 0}枚引く`;
    case 'sharpenSoldiers':
      return `盤面の味方兵士の攻撃+${u.amount ?? 0}`;
    default:
      return 'コインで戦力を強化';
  }
}

export function summarizeEvent(ev: GameEvent): string | null {
  switch (ev.type) {
    case 'turnStarted':
      return `ターン${ev.turn}: ${ev.playerId === 'p1' ? 'P1' : 'P2'} の行動開始`;
    case 'soldierDeployed':
      return `${ev.playerId === 'p1' ? 'P1' : 'P2'} が兵士を配置 (⚔${ev.attack} ❤${ev.hp})`;
    case 'spellCast':
      return `${ev.playerId === 'p1' ? 'P1' : 'P2'} が魔法発動`;
    case 'castleDamaged':
      return `${ev.playerId === 'p1' ? 'P1' : 'P2'} の城に ${ev.amount} ダメージ`;
    case 'castleHealed':
      return `${ev.playerId === 'p1' ? 'P1' : 'P2'} の城が ${ev.amount} 回復`;
    case 'monsterAppeared':
      return `野生の魔物が出現！(❤${ev.hp})`;
    case 'monsterDefeated':
      return `${ev.playerId === 'p1' ? 'P1' : 'P2'} が魔物を撃破 (+報酬)`;
    case 'cardsFused':
      return `カード合成成功！上位カードへ進化`;
    case 'spellReflected':
      return `反射で魔法を跳ね返した！(${ev.amount})`;
    case 'diceRolled': {
      const val = ev.roll ?? ev.value ?? ev.result ?? '';
      return `🎲 ダイス結果: ${val}`;
    }
    case 'gameOver':
      return ev.winner ? `決着！ ${ev.winner === 'p1' ? 'P1' : 'P2'} の勝利` : '引き分け';
    default:
      return null;
  }
}
