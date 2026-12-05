import type { GameState } from '../engine/types';
import { BattleFieldLite } from './BattleFieldLite';

export interface BattleFieldSceneProps {
  state: GameState;
  quality?: '3d' | '2d';
  shakePower: number;
  stageId?: string;
  viewerSide?: 'p1' | 'p2';
  myCastleFilter?: string;
  mySoldierFilter?: string;
  /** 相手の席の装備から決めた filter（来ないときは既定の見た目） */
  oppCastleFilter?: string;
  oppSoldierFilter?: string;
  highlightRoadIds: string[];
  highlightSoldierIds: string[];
  highlightMonsterIds: string[];
  highlightEnemyCastle: boolean;
  onSelectRoad: (roadId: string) => void;
  onSelectSoldier: (soldierId: string) => void;
  onSelectMonster: (monsterId: string) => void;
  onSelectEnemyCastle: () => void;
}

export function BattleFieldView(props: BattleFieldSceneProps) {
  return <BattleFieldLite {...props} />;
}
