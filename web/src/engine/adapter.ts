import type { ActionResult, GameEvent, GameState, PlayTarget } from './types';

export interface GameEngineAdapter {
  start(): void;
  getState(viewerId: string | null): GameState;
  canPlayCard(cardId: string, target?: PlayTarget): ActionResult;
  getTargets(cardId: string): PlayTarget[];
  playCard(cardId: string, target?: PlayTarget): ActionResult;
  mulligan(playerId: string, cardIds: string[]): ActionResult;
  discard(cardIds: string[]): ActionResult;
  canBuyUpgrade(upgradeId: string): ActionResult;
  buyUpgrade(upgradeId: string): ActionResult;
  canDefend(cardId: string, target?: PlayTarget): ActionResult;
  getDefenseTargets(cardId: string): PlayTarget[];
  defend(cardId: string, target?: PlayTarget): ActionResult;
  passDefense(): ActionResult;
  canFuse(cardIdA: string, cardIdB: string): ActionResult;
  fuse(cardIdA: string, cardIdB: string): ActionResult;
  endTurn(): ActionResult;
  surrender(playerId: string): ActionResult;
  runCpuTurn(playerId: string, level: 'easy' | 'normal' | 'hard'): void;
  onEvent(handler: (event: GameEvent) => void): () => void;
  dispose(): void;
  /** デバッグ用（?debug=1 のときだけ画面が呼ぶ。イベントは出さない）。オンラインの接続は持たない */
  debugSetCastleHp?(playerId: string, hp: number): ActionResult;
  debugSetHand?(playerId: string, types: string[]): ActionResult;
  /** types の先頭から順に引かれる。playerId を省略すると手番の人（共通の山札のときは共通の山札） */
  debugSetDeck?(types: string[], playerId?: string): ActionResult;
}
