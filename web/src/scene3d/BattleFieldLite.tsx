import { motion } from 'motion/react';
import { cardTypeToImagePath } from '../engine/dataLoader';
import type { MonsterState } from '../engine/types';
import type { BattleFieldSceneProps } from './BattleFieldView';
import styles from './BattleFieldLite.module.css';

const STAGE_BG: Record<string, string> = {
  meadow: 'linear-gradient(180deg, #87cb54 0%, #68ae3b 100%)',
  lava: 'linear-gradient(180deg, #4b2019 0%, #8f311d 55%, #c55324 100%)',
  ice: 'linear-gradient(180deg, #b8ecff 0%, #7cc4ea 100%)',
  ruins: 'linear-gradient(180deg, #7987a6 0%, #556077 100%)',
  darkForest: 'linear-gradient(180deg, #2b503f 0%, #193428 100%)',
  desert: 'linear-gradient(180deg, #f3cd7e 0%, #cf9545 100%)',
};

const STAGE_RENDER_MAP: Record<string, string> = {
  meadow: '/assets/v2/renders/battle-meadow.webp',
  lava: '/assets/v2/renders/battle-lava.webp',
  ice: '/assets/v2/renders/battle-ice.webp',
  ruins: '/assets/v2/renders/battle-ruins.webp',
  darkForest: '/assets/v2/renders/battle-darkForest.webp',
  desert: '/assets/v2/renders/battle-desert.webp',
};

export function BattleFieldLite(props: BattleFieldSceneProps) {
  const activeStage = props.state.stage || props.stageId || 'meadow';
  const bg = STAGE_BG[activeStage] || STAGE_BG.meadow;
  const boardImg = STAGE_RENDER_MAP[activeStage] || STAGE_RENDER_MAP.meadow;
  const isNight = props.state.time === 'night';
  const mySide: 'p1' | 'p2' = props.viewerSide || 'p1';
  const oppSide: 'p1' | 'p2' = mySide === 'p1' ? 'p2' : 'p1';
  const roads = props.state.roads;
  const laneLen = roads[0]?.length || 3;
  const midIdx = Math.floor(laneLen / 2);
  const isShaking = props.shakePower > 0.05;
  const myCastleImg =
    mySide === 'p1' ? '/assets/v2/renders/castle-blue-v2.webp' : '/assets/v2/renders/castle-orange-v2.webp';
  const oppCastleImg =
    oppSide === 'p1' ? '/assets/v2/renders/castle-blue-v2.webp' : '/assets/v2/renders/castle-orange-v2.webp';

  const myPlayer = props.state.players[mySide];
  const oppPlayer = props.state.players[oppSide];
  const myHpRatio = myPlayer ? myPlayer.castleHp / Math.max(1, myPlayer.castleMaxHp || 100) : 1;
  const oppHpRatio = oppPlayer ? oppPlayer.castleHp / Math.max(1, oppPlayer.castleMaxHp || 100) : 1;
  const myInDanger = myHpRatio > 0 && myHpRatio <= 0.3;
  const myDamaged = myHpRatio > 0 && myHpRatio <= 0.4;
  const oppDamaged = oppHpRatio > 0 && oppHpRatio <= 0.4;

  return (
    <div
      className={styles.fieldRoot}
      style={{
        background: isNight ? 'linear-gradient(180deg, #1b274b 0%, #314275 55%, #274435 100%)' : bg,
        transform: isShaking ? `translate(${Math.round(props.shakePower * 4)}px, -2px)` : undefined,
      }}
    >
      <img
        src={boardImg}
        alt=""
        className={`${styles.backdropImg} ${isNight ? styles.backdropNight : ''}`}
      />
      <div className={`${styles.atmosphereScrim} ${isNight ? styles.atmosphereNight : ''}`} />
      {myInDanger && <div className={styles.dangerVignette} aria-hidden="true" />}

      <div className={styles.boardOverlay}>
        {/* Opponent Castle */}
        <button
          type="button"
          onClick={() => props.highlightEnemyCastle && props.onSelectEnemyCastle()}
          className={`${styles.castleBtn} ${props.highlightEnemyCastle ? styles.castleTarget : ''} ${isShaking ? styles.castleShaking : ''} ${oppDamaged ? styles.castleDamaged : ''}`}
          style={{ pointerEvents: props.highlightEnemyCastle ? 'auto' : 'none' }}
          aria-label="相手の城"
        >
          <img
            src={oppCastleImg}
            alt="相手の城"
            className={styles.castleImg}
            style={
              props.oppCastleFilter
                ? { filter: [props.oppCastleFilter, 'drop-shadow(0 6px 10px rgba(34, 20, 8, 0.45))'].join(' ') }
                : undefined
            }
          />
          {props.highlightEnemyCastle && <span className={styles.targetHintPill}>攻撃！</span>}
        </button>

        {/* 3 Lanes Grid */}
        <div
          className={styles.lanesGrid}
          style={{ gridTemplateColumns: `repeat(${Math.max(1, roads.length)}, 1fr)` }}
        >
          {roads.map((road) => {
            const isTarget = props.highlightRoadIds.includes(road.roadId);
            const mySoldiers = (props.state.players[mySide]?.soldiers || []).filter((s) => s.roadId === road.roadId);
            const oppSoldiers = (props.state.players[oppSide]?.soldiers || []).filter((s) => s.roadId === road.roadId);
            const monsters = props.state.monsters.filter((m) => m.roadId === road.roadId);

            return (
              <div
                key={road.roadId}
                onClick={() => isTarget && props.onSelectRoad(road.roadId)}
                className={`${styles.laneCol} ${isTarget ? styles.laneTarget : ''}`}
              >
                {Array.from({ length: laneLen }).map((_, sqIdx) => {
                  const sqFromTop = sqIdx;
                  const sqFromBottom = laneLen - 1 - sqIdx;
                  const oppHere = oppSoldiers.filter((s) => s.position === sqFromTop);
                  const myHere = mySoldiers.filter((s) => s.position === sqFromBottom);
                  const monSquare = mySide === 'p1' ? sqFromBottom : sqFromTop;
                  const monHere = monsters.filter((m: MonsterState) => m.square === monSquare);

                  return (
                    <div
                      key={sqIdx}
                      className={`${styles.steppingStone} ${sqIdx === midIdx ? styles.steppingStoneMid : ''}`}
                    >
                      {[...oppHere, ...myHere].map((s) => {
                        const pid = props.state.players.p1?.soldiers.some((ps) => ps.soldierId === s.soldierId)
                          ? 'p1'
                          : 'p2';
                        const isSolTarget = props.highlightSoldierIds.includes(s.soldierId);
                        return (
                          <motion.button
                            key={s.soldierId}
                            type="button"
                            initial={{ scale: 0.65, y: 10, opacity: 0 }}
                            animate={{ scale: 1, y: 0, opacity: 1 }}
                            transition={{ type: 'spring', stiffness: 420, damping: 24 }}
                            onClick={(e) => {
                              if (isSolTarget) {
                                e.stopPropagation();
                                props.onSelectSoldier(s.soldierId);
                              }
                            }}
                            className={styles.unitBtn}
                            style={{ cursor: isSolTarget ? 'pointer' : 'default' }}
                          >
                            <img
                              src={cardTypeToImagePath(s.type)}
                              alt={s.name || s.type}
                              className={`${styles.unitImg} ${pid === 'p1' ? styles.unitImgP1 : styles.unitImgP2} ${isSolTarget ? styles.unitImgTarget : ''}`}
                              style={{ filter: pid === mySide ? props.mySoldierFilter : props.oppSoldierFilter }}
                            />
                            <span
                              className={`${styles.statPill} ${pid === 'p1' ? styles.statPillP1 : styles.statPillP2}`}
                            >
                              ⚔{s.attack} ❤{s.hp}
                              {s.shield > 0 ? ` 🛡${s.shield}` : ''}
                            </span>
                          </motion.button>
                        );
                      })}
                      {monHere.map((m) => {
                        const isMonTarget = props.highlightMonsterIds.includes(m.monsterId);
                        return (
                          <motion.button
                            key={m.monsterId}
                            type="button"
                            initial={{ scale: 0.55, y: -10, opacity: 0 }}
                            animate={{ scale: 1, y: 0, opacity: 1 }}
                            transition={{ type: 'spring', stiffness: 360, damping: 22 }}
                            onClick={(e) => {
                              if (isMonTarget) {
                                e.stopPropagation();
                                props.onSelectMonster(m.monsterId);
                              }
                            }}
                            className={styles.unitBtn}
                            style={{ cursor: isMonTarget ? 'pointer' : 'default' }}
                          >
                            <img
                              src={`/assets/cards/card-beast-${m.type.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase()}.png`}
                              alt={m.type}
                              className={`${styles.unitImg} ${styles.unitImgMonster} ${isMonTarget ? styles.unitImgTarget : ''}`}
                            />
                            <span className={`${styles.statPill} ${styles.statPillMonster}`}>
                              魔物 ❤{m.hp}
                            </span>
                          </motion.button>
                        );
                      })}
                    </div>
                  );
                })}
              </div>
            );
          })}
        </div>

        {/* Viewer Castle */}
        <div className={`${styles.castleBtn} ${isShaking ? styles.castleShaking : ''} ${myDamaged ? styles.castleDamaged : ''}`}>
          <img
            src={myCastleImg}
            alt="自分の城"
            className={`${styles.castleImg} ${styles.castleImgMine}`}
            style={{
              filter: [props.myCastleFilter, 'drop-shadow(0 6px 10px rgba(34, 20, 8, 0.45))']
                .filter(Boolean)
                .join(' '),
            }}
          />
        </div>
      </div>
    </div>
  );
}
