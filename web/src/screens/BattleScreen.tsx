import { useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { resolveProgression, useAppStore } from '../stores/useAppStore';
import type { GameEngineAdapter } from '../engine/adapter';
import { cardTypeToImagePath, loadModeBundle } from '../engine/dataLoader';
import { JsLegacyAdapter } from '../engine/jsLegacyAdapter';
import { OnlineEngineAdapter, type MatchOverInfo, type OnlineConnStatus } from '../engine/onlineAdapter';
import { saveOnlineRoom } from '../engine/onlineResume';
import { CHAT_INTERVAL_MS, CHAT_MAX, cpuReplyStamps, sanitizeChat } from '../engine/chatRules';
import { settleRematch, isWaitingMulligan } from '../engine/onlineRules';
import { readDebugParams } from '../engine/debugMode';
import { coinTossFirst } from '../engine/coinToss';
import { WasmEngineAdapter } from '../engine/wasmAdapter';
import { rankedApi, type RankedChange } from '../engine/rankedClient';
import { getSkinFilter } from '../engine/skinUtils';
import { DEFAULT_PROGRESSION, resolveResultXp, viewFromXp } from '../engine/progression';
import { cosmeticsToBoardFilters, opponentCosmetics, type SeatCosmeticsMap } from '../engine/seatCosmetics';
import type { CardDef, GameEvent, GameState, HandCard, PlayTarget, StampDef } from '../engine/types';
import { soundManager } from '../audio/soundManager';
import { BattleFxOverlay, type BattleFxHandle } from '../pixi/BattleFxOverlay';
import { BattleFieldView } from '../scene3d/BattleFieldView';
import { GameButton, RoundButton } from '../components/ui/GameButton';
import { GameCard } from '../components/ui/GameCard';
import { PaintedIcon } from '../components/ui/PaintedIcon';
import { ParchmentSheet } from '../components/ui/Surfaces';
import { ResultOverlay } from './ResultOverlay';
import { FramedAvatar } from '../components/ui/FramedAvatar';
import { IDLE_CLAIM_MS, summarizeEvent, type MatchSummary } from './battle/battleHelpers';
import { BattleMenuModal, HandoffCurtainModal, UpgradeShopModal, WaitingOpponentModal } from './battle/BattleModals';
import styles from './BattleScreen.module.css';

/** 決着してから、サーバーの経験値の知らせ（progressResult）を待つ時間 */
const PROGRESS_WAIT_MS = 4000;

export function BattleScreen() {
  const {
    data,
    mode,
    playMode,
    setPlayMode,
    selectedDeckId,
    selectedStageId,
    selectedFactionId,
    unlockedSkills,
    customDeck,
    customDecks,
    activeCustomSlot,
    cpuLevel,
    playerName,
    engineMode,
    onlinePassphrase,
    onlineServerUrl,
    selectedCastleSkin,
    selectedSoldierSkin,
    selectedBackSkin,
    quality,
    muted,
    toggleMute,
    bgmMuted,
    toggleBgmMute,
    stats,
    walletMode,
    serverProgress,
    lastLocalMatchXp,
    refreshProgress,
    mulliganEnabled,
    reducedMotion,
    tutorialSeen,
    markTutorialSeen,
    addMatchHistory,
    exitBattle,
    reportMatchReward,
    recordMatchResult,
    recallLocalMatchXp,
    rankedTicket,
    setRankedLobbyRequested,
  } = useAppStore();
  const [rankedChange, setRankedChange] = useState<RankedChange | null>(null);
  /** オンライン対戦の決着でサーバーが知らせた、自分の経験値（progressResult）。届くまでは null */
  const [progressWaitOver, setProgressWaitOver] = useState(false);
  const [progressChange, setProgressChange] = useState<{ xpGained: number; levelBefore: number; levelAfter: number } | null>(null);
  /** 試合を始めたときのサーバーの経験値（4秒待っても progressResult が来ないとき、差から今回の経験値を出す） */
  const startServerXpRef = useRef<number | null>(null);
  const [idleSince, setIdleSince] = useState(() => Date.now());
  const [idleNow, setIdleNow] = useState(() => Date.now());
  const [claimMsg, setClaimMsg] = useState<string | null>(null);

  const [matchSeed, setMatchSeed] = useState(() => Date.now());
  // ?debug=1（城HP・手札・山札を変えられる）と ?seed=（山札の順番を固定）。CLAUDE.md の「調整のしかた」
  const debugParams = useMemo(() => readDebugParams(typeof window === 'undefined' ? '' : window.location.search), []);
  const engineSeed = debugParams.seed ?? matchSeed;
  const adapterRef = useRef<GameEngineAdapter | null>(null);
  const fxRef = useRef<BattleFxHandle | null>(null);
  const modeCardsRef = useRef<Record<string, CardDef> | null>(null);
  /** 4陣営・クラシックのときの、そのモードの rules（コイントスの後攻の補正の表示に使う） */
  const modeRulesRef = useRef<Record<string, unknown> | null>(null);
  const [modeCards, setModeCards] = useState<Record<string, CardDef> | null>(null);
  const [activeEngine, setActiveEngine] = useState<'rust-wasm' | 'js-legacy' | 'online' | 'factions' | 'classic'>(engineMode);
  const [onlineSeatId, setOnlineSeatId] = useState<'p1' | 'p2'>('p1');
  const [onlineStatus, setOnlineStatus] = useState<OnlineConnStatus | null>(null);
  /** オンラインで、相手の接続が切れているか（サーバーの seatConnection） */
  const [opponentAway, setOpponentAway] = useState(false);
  /** 合言葉の部屋の「もう1回」：自分が押して待っているか・押した席 */
  const [rematchPending, setRematchPending] = useState(false);
  const [rematchVotes, setRematchVotes] = useState<string[]>([]);
  // 試合が始まるたびにサーバーから来る、席ごとの装備（最後に来たものを使う。来ないときは null）
  const [seatCosmetics, setSeatCosmetics] = useState<SeatCosmeticsMap | null>(null);
  /** 「もう1回」が断られた理由・相手が部屋を出たか */
  const [rematchError, setRematchError] = useState<string | null>(null);
  const [opponentLeft, setOpponentLeft] = useState(false);
  /** 試合の始めのコイントスの知らせ（先攻・後攻） */
  const [tossBanner, setTossBanner] = useState<{ id: number; mine: boolean; text: string } | null>(null);
  const tossShownForRef = useRef<unknown>(null);
  const tossBannerRef = useRef(tossBanner);
  tossBannerRef.current = tossBanner;
  const [onlineError, setOnlineError] = useState<string | null>(null);
  const [inviteCopied, setInviteCopied] = useState(false);
  const [confirmedSide, setConfirmedSide] = useState<'p1' | 'p2'>('p1');
  const playerNameRef = useRef(playerName);
  playerNameRef.current = playerName;

  const [gameState, setGameState] = useState<GameState | null>(null);
  const [selectedCard, setSelectedCard] = useState<HandCard | null>(null);
  const [targets, setTargets] = useState<PlayTarget[]>([]);
  const [handCollapsed, setHandCollapsed] = useState(false);
  const [toastMsg, setToastMsg] = useState<string>('カードをタップ、または上へ出して発動！');
  const [shakePower, setShakePower] = useState(0);
  const [damagePop, setDamagePop] = useState<{ id: number; text: string } | null>(null);
  const [showMenu, setShowMenu] = useState(false);
  const [showLog, setShowLog] = useState(false);
  const [showStamps, setShowStamps] = useState(false);
  const [showEnvDetail, setShowEnvDetail] = useState(false);
  const [myStamp, setMyStamp] = useState<{ id: number; text: string } | null>(null);
  const [oppStamp, setOppStamp] = useState<{ id: number; text: string } | null>(null);
  const [showUpgrades, setShowUpgrades] = useState(false);
  const [fuseMode, setFuseMode] = useState(false);
  const [fuseFirst, setFuseFirst] = useState<HandCard | null>(null);
  const [discardSelected, setDiscardSelected] = useState<string[]>([]);
  const [mulliganSelected, setMulliganSelected] = useState<string[]>([]);
  const [cutIn, setCutIn] = useState<{ id: number; name: string; typeKey: string; rarity: string } | null>(null);
  const [dicePop, setDicePop] = useState<{ id: number; text: string } | null>(null);
  const [turnBanner, setTurnBanner] = useState<{ id: number; mine: boolean; text: string } | null>(null);
  const turnBannerRef = useRef<{ id: number; mine: boolean; text: string } | null>(null);
  turnBannerRef.current = turnBanner;
  /** コイントスの帯のあいだにとっておいた、最初のターンの帯 */
  const [pendingTurnBanner, setPendingTurnBanner] = useState<{ id: number; mine: boolean; text: string } | null>(null);
  const prevTurnKeyRef = useRef<string | null>(null);
  const [battleLog, setBattleLog] = useState<string[]>([]);
  const reducedRef = useRef(reducedMotion);
  reducedRef.current = reducedMotion;
  const [summary, setSummary] = useState<MatchSummary>({
    winner: null,
    turns: 1,
    damageDealt: 0,
    cardsPlayed: 0,
    monstersDefeated: 0,
  });

  const statsAccRef = useRef({ damageDealt: 0, cardsPlayed: 0, monstersDefeated: 0 });
  const popCounterRef = useRef(0);
  const recordedMatchRef = useRef(false);
  /** 結果の材料（summary）を gameOver の知らせから作った。まだなら、決着済みの盤面から作る（読み直したあと） */
  const summaryFilledRef = useRef(false);
  const viewerSideRef = useRef<'p1' | 'p2'>('p1');
  const battleLogRef = useRef<string[]>([]);
  battleLogRef.current = battleLog;

  /** 自分からホームへ戻る。オンラインの部屋にいれば、出たことをサーバーに知らせる */
  const leaveAndExit = () => {
    if (adapterRef.current instanceof OnlineEngineAdapter) adapterRef.current.leave();
    exitBattle();
  };

  /** 決着を端末の戦績・履歴・報酬に入れて、結果画面の材料を作る。1試合に1回だけ（recordedMatchRef）。
   *  gameOver の知らせからも、盤面だけ届いた決着（読み直しの間にサーバーのリングからあふれた）からも使う。
   *  how：record は戦績に入れる。show は結果画面の材料だけ作る（オンラインは、記録するかを adapter が決めてから onMatchOver で知らせる）。
   *  replay は読み直しのあと送り直された記録済みの決着（戦績には入れず、経験値の行を出し直す） */
  const finishMatch = (w: string, myS: 'p1' | 'p2', finalSt: GameState, how: 'record' | 'show' | 'replay') => {
    const won = w === myS;
    summaryFilledRef.current = true;
    if (how === 'replay') {
      // 端末保存の経験値の行（lastLocalMatchXp）は読み直しで消えるので、記録済みの戦績から出し直す
      if (!debugParams.debug) recallLocalMatchXp(won);
    } else if (how === 'record' && !recordedMatchRef.current) {
      recordedMatchRef.current = true;
      if (debugParams.debug) {
        // デバッグで動かした試合（城HP・手札・山札を変えている）は、戦績・履歴・報酬・ミッションに入れない
        if (won) {
          soundManager.play('victory');
          fxRef.current?.burst('victory');
        } else soundManager.play('defeat');
      } else {
        recordMatchResult(won, statsAccRef.current.cardsPlayed);
        addMatchHistory({
          id: `${Date.now()}`,
          at: Date.now(),
          mode,
          playMode,
          stage: finalSt.stage || selectedStageId,
          won,
          turns: finalSt.turn,
          damageDealt: statsAccRef.current.damageDealt,
          cardsPlayed: statsAccRef.current.cardsPlayed,
          monstersDefeated: statsAccRef.current.monstersDefeated,
          deckLabel:
            selectedDeckId === 'custom'
              ? customDecks[activeCustomSlot]?.name || `デッキ${activeCustomSlot + 1}`
              : data?.decks?.[selectedDeckId]?.name || selectedDeckId,
          log: battleLogRef.current.slice(0, 15),
        });
        if (won) {
          soundManager.play('victory');
          fxRef.current?.burst('victory');
          reportMatchReward(true, playMode === 'ranked');
        } else {
          soundManager.play('defeat');
          reportMatchReward(false, playMode === 'ranked');
        }
      }
    }
    setSummary({
      winner: w || null,
      turns: finalSt.turn,
      damageDealt: statsAccRef.current.damageDealt,
      cardsPlayed: statsAccRef.current.cardsPlayed,
      monstersDefeated: statsAccRef.current.monstersDefeated,
    });
  };
  const finishMatchRef = useRef(finishMatch);
  finishMatchRef.current = finishMatch;
  /** オンライン：adapter が決めた決着の扱い（記録する・出し直す・別のタブが記録した） */
  const onMatchOverRef = useRef((info: MatchOverInfo) => {
    // 別のタブが記録した：このタブのメモリの戦績はその記録を含まないので、経験値の行は出さない（結果画面だけ）
    if (info.outcome === 'elsewhere') return;
    finishMatchRef.current(info.winner, viewerSideRef.current, info.state, info.outcome);
  });

  const showToast = (msg: string) => {
    setToastMsg(msg);
  };

  useEffect(() => {
    if (!data) return;
    let cancelled = false;
    setSeatCosmetics(null);
    let unsub: (() => void) | undefined;
    let unsubState: (() => void) | undefined;
    let created: GameEngineAdapter | null = null;
    statsAccRef.current = { damageDealt: 0, cardsPlayed: 0, monstersDefeated: 0 };
    recordedMatchRef.current = false;
    summaryFilledRef.current = false;
    // 前の試合の経験値の行を出さない（記録・出し直しのときに入れ直す。別のタブが記録した試合では出さない）
    useAppStore.setState({ lastLocalMatchXp: null });
    startServerXpRef.current = useAppStore.getState().walletMode === 'server' ? (useAppStore.getState().serverProgress?.xp ?? null) : null;
    setOnlineError(null);
    setOnlineStatus(null);
    setConfirmedSide('p1');
    setBattleLog([]);
    setRankedChange(null);
    setProgressChange(null);
    setProgressWaitOver(false);
    setClaimMsg(null);

    const initEngine = async () => {
      let adapter: GameEngineAdapter;
      // コイントス：ひとりで遊ぶ・同じ端末は試合の種から先攻を決める（オンラインはサーバーが決める）
      const tossFirst: 'p1' | 'p2' = playMode === 'cpu' || playMode === 'local' ? coinTossFirst(engineSeed) : 'p1';
      let resolvedMode: 'rust-wasm' | 'js-legacy' | 'online' | 'factions' | 'classic' = 'js-legacy';
      let seat: 'p1' | 'p2' = 'p1';

      if ((mode === 'factions' || mode === 'classic') && (playMode === 'casual' || playMode === 'ranked')) {
        // 合言葉対戦・ランクマッチのサーバーは通常モードだけ（相手のいない試合で止まらないように、理由を出す）
        setOnlineError('合言葉対戦・ランクマッチは「通常モード」で遊べます。4陣営・クラシックは CPU対戦か同じ端末で遊んでください。');
        return;
      }
      if (mode === 'factions' || mode === 'classic') {
        const bundle = await loadModeBundle(mode, data);
        if (cancelled) return;
        modeCardsRef.current = bundle.cards;
        modeRulesRef.current = bundle.rules;
        setModeCards(bundle.cards);
        adapter = JsLegacyAdapter.forMode(bundle, data, {
          factionId: selectedFactionId,
          skills: unlockedSkills,
          stage: selectedStageId,
          seed: engineSeed,
          firstPlayer: tossFirst,
          mulligan: mulliganEnabled,
        });
        resolvedMode = mode;
      } else {
        modeCardsRef.current = null;
        modeRulesRef.current = null;
        setModeCards(null);
        if (playMode === 'ranked') {
          if (!rankedTicket) {
            setOnlineError('ランクマッチは、ホームの「ランクマッチへ」から相手を探してください。');
            return;
          }
          const online = OnlineEngineAdapter.attach(data, rankedTicket.token, rankedTicket.playerId, rankedTicket.state, {
            serverUrl: onlineServerUrl,
            onStatus: (st) => !cancelled && setOnlineStatus(st),
            onOpponentConnection: (on) => !cancelled && setOpponentAway(!on),
            onSeatCosmetics: (seats) => !cancelled && setSeatCosmetics(seats),
            onMatchOver: (info) => !cancelled && onMatchOverRef.current(info),
          });
          adapter = online;
          online.setRejectHandler((reason) => !cancelled && showToast(reason));
          resolvedMode = 'online';
          seat = online.seatId;
          // 読み直したときに、同じタブならこの試合へつなぎ直せるように覚える
          saveOnlineRoom({ token: rankedTicket.token, playerId: online.seatId, passphrase: '', serverUrl: onlineServerUrl, ranked: true });
          // 読み直してからのつなぎ直しでは、端末に覚えたサーバーの経験値が試合の前の値とは限らない（今回の分を含むことがある）ので使わない
          if (rankedTicket.resumed) startServerXpRef.current = null;
          unsubState = online.onStateUpdate((nextSt) => {
            if (!cancelled) setGameState(nextSt);
          });
        } else if (playMode === 'casual' && !onlinePassphrase.trim()) {
          setOnlineError('合言葉が入っていません。ホームの「対戦形式」で合言葉を入れてください。');
          return;
        } else if (playMode === 'casual' && onlinePassphrase.trim()) {
          try {
            // ページを読み直したあとなら、覚えていた元の席につなぎ直す（1回だけ使う）
            const resume = useAppStore.getState().casualResume;
            if (resume) useAppStore.setState({ casualResume: null });
            const opts = {
              serverUrl: onlineServerUrl,
              name: playerNameRef.current,
              onStatus: (st: OnlineConnStatus) => !cancelled && setOnlineStatus(st),
              onOpponentConnection: (on: boolean) => !cancelled && setOpponentAway(!on),
              onRematchVotes: (v: string[]) => !cancelled && setRematchVotes(v),
              onSeatCosmetics: (seats: SeatCosmeticsMap) => !cancelled && setSeatCosmetics(seats),
              onMatchOver: (info: MatchOverInfo) => !cancelled && onMatchOverRef.current(info),
            };
            const online = resume
              ? OnlineEngineAdapter.attach(data, resume.token, resume.playerId, resume.state, opts)
              : await OnlineEngineAdapter.connect(data, onlinePassphrase.trim(), opts);
            saveOnlineRoom({ token: online.roomToken, playerId: online.seatId, passphrase: onlinePassphrase.trim(), serverUrl: onlineServerUrl });
            // 読み直してからのつなぎ直しでは、端末に覚えたサーバーの経験値を試合の前の値として使わない（「もう1回」の作り直しは除く）
            if (resume?.reloaded) startServerXpRef.current = null;
            adapter = online;
            online.setRejectHandler((reason) => !cancelled && showToast(reason));
            resolvedMode = 'online';
            seat = online.seatId;
            unsubState = online.onStateUpdate((nextSt) => {
              if (!cancelled) setGameState(nextSt);
            });
          } catch (err) {
            if (!cancelled) {
              setOnlineError(err instanceof Error ? err.message : String(err));
            }
            return;
          }
        } else if (engineMode === 'rust-wasm') {
          try {
            adapter = await WasmEngineAdapter.create(
              data,
              selectedDeckId,
              selectedStageId,
              engineSeed,
              customDeck,
              mulliganEnabled,
              tossFirst
            );
            resolvedMode = 'rust-wasm';
          } catch (err) {
            console.warn('[CastleField] Rust WASM load failed, falling back to JS engine:', err);
            adapter = new JsLegacyAdapter(data, selectedDeckId, selectedStageId, engineSeed, customDeck, mulliganEnabled, tossFirst);
          }
        } else {
          adapter = new JsLegacyAdapter(data, selectedDeckId, selectedStageId, engineSeed, customDeck, mulliganEnabled, tossFirst);
        }
      }

      if (cancelled) {
        adapter.dispose();
        return;
      }

      created = adapter;
      adapterRef.current = adapter;
      viewerSideRef.current = seat;
      setOnlineSeatId(seat);
      setActiveEngine(resolvedMode);

      unsub = adapter.onEvent((ev: GameEvent) => {
        const line = summarizeEvent(ev);
        if (line) {
          setBattleLog((prev) => [line, ...prev].slice(0, 20));
        }
        const myS = viewerSideRef.current;
        if (ev.type === 'turnStarted') {
          if (ev.playerId === myS || playMode === 'local') {
            soundManager.play('turn');
            setToastMsg('あなたの番！カードを出そう');
          } else {
            setToastMsg('相手の番です…');
          }
        } else if (ev.type === 'castleDamaged') {
          const amt = Number(ev.amount || 0);
          if (ev.playerId !== myS) statsAccRef.current.damageDealt += amt;
          soundManager.play('hit');
          fxRef.current?.burst('fire');
          if (!reducedRef.current) {
            setShakePower(Math.min(1.6, 0.5 + amt * 0.08));
            setTimeout(() => setShakePower(0), 220);
          }
          setDamagePop({ id: ++popCounterRef.current, text: `-${amt}` });
          setTimeout(() => setDamagePop(null), 650);
        } else if (ev.type === 'soldierDeployed') {
          soundManager.play('deploy');
          fxRef.current?.burst('deploy');
        } else if (ev.type === 'soldiersClashed') {
          soundManager.play('clash');
          fxRef.current?.burst('clash');
        } else if (ev.type === 'spellCast') {
          const stName = String(ev.spellType || '').toLowerCase();
          const fxKind =
            stName.includes('thunder') || stName.includes('bolt') || stName.includes('lightning')
              ? 'thunder'
              : stName.includes('water') || stName.includes('aqua') || stName.includes('ice') || stName.includes('frost') || stName.includes('spring') || stName.includes('wave')
                ? 'water'
                : stName.includes('wind') || stName.includes('gale') || stName.includes('leaf') || stName.includes('storm')
                  ? 'wind'
                  : stName.includes('earth') || stName.includes('quake') || stName.includes('rock') || stName.includes('root') || stName.includes('meteor') || stName.includes('hammer')
                    ? 'earth'
                    : 'fire';
          soundManager.play(fxKind === 'thunder' ? 'thunder' : 'spell');
          fxRef.current?.burst(fxKind);
        } else if (ev.type === 'spellReflected') {
          soundManager.play('shield');
          fxRef.current?.burst('shield');
        } else if (ev.type === 'cardsFused') {
          soundManager.play('fuse');
          fxRef.current?.burst('fuse');
        } else if (ev.type === 'castleHealed') {
          soundManager.play('heal');
          fxRef.current?.burst('heal');
        } else if (ev.type === 'cardPlayed') {
          if (ev.playerId === myS) statsAccRef.current.cardsPlayed += 1;
          const cardType = String(ev.cardType || '');
          const def = (modeCardsRef.current || data.cards)[cardType];
          if (def && (def.rarity === 'epic' || def.rarity === 'legendary')) {
            const cid = ++popCounterRef.current;
            setCutIn({ id: cid, name: def.name, typeKey: cardType, rarity: def.rarity });
            setTimeout(() => setCutIn((cur) => (cur?.id === cid ? null : cur)), 950);
          }
        } else if (ev.type === 'monsterAppeared') {
          soundManager.play('monster');
        } else if (ev.type === 'monsterDefeated') {
          soundManager.play('monsterDown');
          if (ev.playerId === myS) statsAccRef.current.monstersDefeated += 1;
        } else if (ev.type === 'diceRolled') {
          const val = ev.roll ?? ev.value ?? ev.result ?? '';
          const did = ++popCounterRef.current;
          soundManager.play('dice');
          setDicePop({ id: did, text: `🎲 ダイス結果: ${val}` });
          setTimeout(() => setDicePop((cur) => (cur?.id === did ? null : cur)), 1350);
        } else if (ev.type === 'stampSent' && ev.playerId !== myS) {
          soundManager.play('stamp');
          const sid = String(ev.stampId || '');
          const found = (data.stamps || []).find((s) => s.id === sid);
          const id = ++popCounterRef.current;
          setOppStamp({ id, text: found ? `${found.icon} ${found.label}` : sid });
          setTimeout(() => setOppStamp((cur) => (cur?.id === id ? null : cur)), 2200);
        } else if (ev.type === 'chatSent' && ev.playerId !== myS) {
          // 文字は人が入れたもの。React の文字として出す（HTML にしない）
          soundManager.play('stamp');
          const id = ++popCounterRef.current;
          setOppStamp({ id, text: `💬 ${String(ev.text || '')}` });
          setTimeout(() => setOppStamp((cur) => (cur?.id === id ? null : cur)), 3500);
        } else if (ev.type === 'seatLeft') {
          // 相手が自分から部屋を出た：もう戻ってこないので、待たせない
          if (ev.playerId !== viewerSideRef.current) {
            setOpponentLeft(true);
            setRematchPending(false);
          }
        } else if (ev.type === 'progressResult') {
          const changes = (ev.changes || {}) as Record<string, { xpGained?: number; levelBefore?: number; levelAfter?: number }>;
          const mine = changes[viewerSideRef.current];
          if (mine) {
            setProgressChange({ xpGained: Number(mine.xpGained) || 0, levelBefore: Number(mine.levelBefore) || 1, levelAfter: Number(mine.levelAfter) || 1 });
            void useAppStore.getState().refreshProgress();
          }
        } else if (ev.type === 'rankedResult') {
          const changes = (ev.changes || {}) as Record<string, RankedChange>;
          const mine = changes[viewerSideRef.current];
          if (mine) setRankedChange(mine);
        } else if (ev.type === 'gameOver') {
          const w = String(ev.winner || '');
          const finalSt = adapter.getState(myS);
          // オンラインは、ここでは結果画面の材料だけ作る。戦績に入れるか（送り直し・別のタブの記録で二重にしない）は adapter が決めて onMatchOver で知らせる
          finishMatchRef.current(w, myS, finalSt, adapter instanceof OnlineEngineAdapter ? 'show' : 'record');
        }
      });

      adapter.start();
      const initial = adapter.getState(seat);
      setGameState(initial);
      setSelectedCard(null);
      setTargets([]);
      setDiscardSelected([]);
      setMulliganSelected([]);
    };

    void initEngine();

    return () => {
      cancelled = true;
      unsub?.();
      unsubState?.();
      created?.dispose();
      adapterRef.current = null;
    };
  }, [
    data,
    mode,
    playMode,
    selectedDeckId,
    selectedStageId,
    selectedFactionId,
    unlockedSkills,
    customDeck,
    matchSeed,
    engineMode,
    mulliganEnabled,
    onlinePassphrase,
    onlineServerUrl,
    rankedTicket,
    reportMatchReward,
    recordMatchResult,
  ]);

  // 経験値の知らせ（progressResult）は試合ごと。決着していない間は消す。
  // 決着して PROGRESS_WAIT_MS たっても来ないときは、サーバーのレベルを読み直して、試合の前との差を出す
  const isGameOver = gameState?.phase === 'gameOver';
  useEffect(() => {
    if (!isGameOver) {
      setProgressChange(null);
      setProgressWaitOver(false);
      return;
    }
    let cancelled = false;
    const t = window.setTimeout(() => {
      void refreshProgress().then(() => !cancelled && setProgressWaitOver(true));
    }, PROGRESS_WAIT_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(t);
    };
  }, [isGameOver, refreshProgress]);

  // 合言葉の部屋の「もう1回」：新しい試合の盤面が届いたら、同じ席につなぎ直して画面を作り直す
  useEffect(() => {
    if (!rematchPending || !gameState || gameState.phase === 'gameOver') return;
    const online = adapterRef.current;
    if (online instanceof OnlineEngineAdapter) {
      useAppStore.setState({ casualResume: { token: online.roomToken, playerId: online.seatId, state: gameState } });
    }
    setRematchPending(false);
    setRematchVotes([]);
    setRematchError(null);
    setOpponentLeft(false);
    setMatchSeed(Date.now());
  }, [rematchPending, gameState]);

  // 読み直したあと、決着済みの盤面から結果画面を出すとき（gameOver の知らせが来ない）は、盤面から勝敗とターン数を出す
  useEffect(() => {
    if (gameState?.phase !== 'gameOver' || summaryFilledRef.current) return;
    setSummary((prev) => ({ ...prev, winner: gameState.winner || null, turns: gameState.turn }));
  }, [gameState]);

  // オンラインの試合が終わっても、部屋の記録はすぐには消さない（読み直しの間に届かなかった知らせを、つなぎ直しで受け取るため）。
  // 消すのは、ホームへ戻るとき（exitBattle・leave）と、つなぎ直しのとき決着済みで記録も済んでいたとき。
  // 読み直しの間に決着して、サーバーのリングから gameOver の知らせがあふれていた（盤面だけ届いた）ときは、
  // 試合中を見たあとに決着済みの盤面が届いた時点で、まだ記録していなければ盤面から記録する（adapter の onMatchOver）

  // ランクマッチ：相手が長く動かないとき、待っている側は勝ちを申し出られる（サーバーが時間を確かめる）
  useEffect(() => {
    setIdleSince(Date.now());
    setClaimMsg(null);
  }, [gameState]);
  useEffect(() => {
    if (playMode !== 'ranked') return;
    const iv = window.setInterval(() => setIdleNow(Date.now()), 5000);
    return () => window.clearInterval(iv);
  }, [playMode]);

  const activeSide: 'p1' | 'p2' = useMemo(() => {
    if (playMode === 'local' && gameState) {
      if (gameState.phase === 'defend' && gameState.defense?.defenderId) {
        return gameState.defense.defenderId === 'p2' ? 'p2' : 'p1';
      }
      return gameState.currentPlayer === 'p2' ? 'p2' : 'p1';
    }
    return onlineSeatId;
  }, [playMode, gameState, onlineSeatId]);

  viewerSideRef.current = activeSide;
  const oppSide: 'p1' | 'p2' = activeSide === 'p1' ? 'p2' : 'p1';

  useEffect(() => {
    if (!gameState || gameState.phase !== 'main') return;
    const turnKey = `${gameState.turn}:${gameState.currentPlayer}`;
    if (prevTurnKeyRef.current === turnKey) return;
    prevTurnKeyRef.current = turnKey;
    const mine = gameState.currentPlayer === activeSide;
    const bid = ++popCounterRef.current;
    const banner = { id: bid, mine, text: mine ? '⚔ あなたのターン' : '🛡 相手のターン' };
    if (tossBannerRef.current) {
      // コイントスの帯が出ているあいだは、あとで出す
      setPendingTurnBanner(banner);
      return;
    }
    turnBannerRef.current = banner; // 同じ描画のコイントスの effect が見られるように、すぐ書いておく
    setTurnBanner(banner);
    const t = window.setTimeout(() => setTurnBanner((cur) => (cur?.id === bid ? null : cur)), 780);
    return () => window.clearTimeout(t);
  }, [gameState?.turn, gameState?.currentPlayer, gameState?.phase, activeSide]);

  // コイントスの知らせ：試合が始まったら1回だけ（先攻・後攻と、後攻の補正）。タップで消える・2秒で消える
  useEffect(() => {
    const adapter = adapterRef.current;
    if (!adapter || !gameState || gameState.phase === 'ready' || gameState.phase === 'gameOver') return;
    if (tossShownForRef.current === adapter) return;
    tossShownForRef.current = adapter;
    if ((gameState.turn ?? 0) > 2) return; // つなぎ直しなど、途中から入ったときは出さない
    const st = gameState as GameState & { firstPlayer?: string };
    const first = st.firstPlayer ?? st.playerOrder?.[0] ?? 'p1';
    const rules = (modeRulesRef.current ?? data?.rules ?? {}) as { secondPlayerHandBonus?: number; secondPlayerArmor?: number };
    const bonus = [
      rules.secondPlayerHandBonus ? `手札+${rules.secondPlayerHandBonus}` : '',
      rules.secondPlayerArmor ? `城壁${rules.secondPlayerArmor}` : '',
    ].filter(Boolean).join('・');
    const mine = playMode === 'local' ? true : first === activeSide;
    const text =
      playMode === 'local'
        ? `🪙 コイントス：プレイヤー${first === 'p1' ? 1 : 2}が先攻！`
        : mine
          ? '🪙 コイントス：あなたが先攻！'
          : `🪙 コイントス：相手が先攻（あなたは後攻${bonus ? `：${bonus}` : ''}）`;
    const id = ++popCounterRef.current;
    setTossBanner({ id, mine, text });
    // 同じ描画で最初のターンの帯がもう出ていたら、取り下げてコイントスのあとに出す
    if (turnBannerRef.current) {
      setPendingTurnBanner(turnBannerRef.current);
      setTurnBanner(null);
    }
    const t = window.setTimeout(() => setTossBanner((cur) => (cur?.id === id ? null : cur)), 2000);
    return () => window.clearTimeout(t);
  }, [gameState, activeSide, playMode, data]);

  // 最初のターンの帯は、コイントスの帯のあいだ出さずにとっておく（出さないまま消えないように、消えたら出す）
  useEffect(() => {
    if (tossBanner || !pendingTurnBanner) return;
    const b = pendingTurnBanner;
    setPendingTurnBanner(null);
    setTurnBanner(b);
    const t = window.setTimeout(() => setTurnBanner((cur) => (cur?.id === b.id ? null : cur)), 780);
    return () => window.clearTimeout(t);
  }, [tossBanner, pendingTurnBanner]);

  // Automatic CPU turn driver only when playMode === 'cpu'
  useEffect(() => {
    const adapter = adapterRef.current;
    if (playMode !== 'cpu' || !adapter || !gameState || gameState.phase === 'gameOver') return;

    const needCpuAct =
      gameState.currentPlayer === 'p2' ||
      (gameState.phase === 'defend' && gameState.defense?.defenderId === 'p2');

    if (!needCpuAct) return;
    const timer = setTimeout(() => {
      adapter.runCpuTurn('p2', cpuLevel);
      setGameState(adapter.getState('p1'));
    }, 520);
    return () => clearTimeout(timer);
  }, [playMode, gameState, cpuLevel]);

  const refreshState = () => {
    if (!adapterRef.current) return;
    if (playMode === 'local') {
      const probe = adapterRef.current.getState(null);
      const nextSide: 'p1' | 'p2' =
        probe.phase === 'defend' && probe.defense?.defenderId
          ? (probe.defense.defenderId === 'p2' ? 'p2' : 'p1')
          : probe.currentPlayer === 'p2'
            ? 'p2'
            : 'p1';
      setGameState(adapterRef.current.getState(nextSide));
    } else {
      setGameState(adapterRef.current.getState(onlineSeatId));
    }
  };

  const pMe = gameState?.players[activeSide];
  const pOpp = gameState?.players[oppSide];
  const myTurn = gameState?.currentPlayer === activeSide;
  const cards = modeCards || data?.cards || {};

  useEffect(() => {
    if (!pMe || pMe.castleMaxHp <= 0) return;
    const hpRatio = pMe.castleHp / pMe.castleMaxHp;
    const hasMonster = (gameState?.monsters?.length || 0) > 0;
    const isNight = gameState?.time === 'night';
    soundManager.setBgmMode(
      hpRatio <= 0.34 ? 'pinch' : hasMonster ? 'monster' : isNight ? 'night' : 'battle'
    );
  }, [pMe?.castleHp, pMe?.castleMaxHp, gameState?.monsters?.length, gameState?.time]);

  // 自分の見た目も、席の色（p1 青・p2 橙）の filter にそろえる（CPU 対戦・同じ端末では自分は p1 のまま）
  const mySkinSide: 'blue' | 'orange' = activeSide === 'p2' ? 'orange' : 'blue';
  const myCastleFilter = useMemo(
    () => getSkinFilter(data, selectedCastleSkin, mySkinSide),
    [data, selectedCastleSkin, mySkinSide]
  );
  const mySoldierFilter = useMemo(
    () => getSkinFilter(data, selectedSoldierSkin, mySkinSide),
    [data, selectedSoldierSkin, mySkinSide]
  );
  const myBackFilter = useMemo(
    () => getSkinFilter(data, selectedBackSkin, mySkinSide),
    [data, selectedBackSkin, mySkinSide]
  );

  // 相手側（城・兵士）は、サーバーから来た相手の席の装備で描く。来ない・端末に無い品は既定の見た目
  const oppBoardFilters = useMemo(() => {
    const oppSeat: 'p1' | 'p2' = activeSide === 'p2' ? 'p1' : 'p2';
    return cosmeticsToBoardFilters(data, opponentCosmetics(seatCosmetics, activeSide), oppSeat);
  }, [data, seatCosmetics, activeSide]);

  const highlightRoadIds = useMemo(
    () => targets.map((t) => t.roadId).filter((x): x is string => Boolean(x)),
    [targets]
  );
  const highlightSoldierIds = useMemo(
    () => targets.map((t) => t.soldierId).filter((x): x is string => Boolean(x)),
    [targets]
  );
  const highlightMonsterIds = useMemo(
    () => targets.map((t) => t.monsterId).filter((x): x is string => Boolean(x)),
    [targets]
  );
  const highlightEnemyCastle = useMemo(
    () => targets.some((t) => t.playerId === oppSide && !t.roadId),
    [targets, oppSide]
  );

  const handleCardQuickPlay = (c: HandCard) => {
    const adapter = adapterRef.current;
    if (!adapter || !gameState) return;
    const check = adapter.canPlayCard(c.cardId);
    if (!check.ok && !check.needsTarget) {
      setSelectedCard(c);
      setTargets([]);
      showToast(check.reason || 'いまは出せません');
      return;
    }
    const tList = adapter.getTargets(c.cardId);
    if (tList.length <= 1) {
      const res =
        gameState.phase === 'defend'
          ? adapter.defend(c.cardId, tList[0])
          : adapter.playCard(c.cardId, tList[0]);
      if (res.ok) {
        setSelectedCard(null);
        setTargets([]);
        showToast(`${cards[c.type]?.name || 'カード'} を発動！`);
      } else {
        showToast(res.reason || '出せませんでした');
      }
      refreshState();
    } else {
      setSelectedCard(c);
      setTargets(tList);
      showToast('盤面の光っている場所（レーン／対象）をタップ！');
    }
  };

  const handleCardTap = (c: HandCard) => {
    const adapter = adapterRef.current;
    if (!adapter || !gameState) return;

    if (gameState.phase === 'mulligan') {
      // 選び終わって相手を待っているあいだは、選び直せない
      if (activeEngine === 'online' && isWaitingMulligan(gameState, activeSide)) {
        showToast('相手が最初の手札を選ぶのを待っています');
        return;
      }
      setMulliganSelected((prev) =>
        prev.includes(c.cardId) ? prev.filter((id) => id !== c.cardId) : [...prev, c.cardId]
      );
      return;
    }

    if (gameState.phase === 'discard' && myTurn) {
      setDiscardSelected((prev) =>
        prev.includes(c.cardId) ? prev.filter((id) => id !== c.cardId) : [...prev, c.cardId]
      );
      return;
    }

    if (fuseMode) {
      if (!fuseFirst) {
        setFuseFirst(c);
        showToast(`${cards[c.type]?.name || '1枚目'} を選択。同じ種類の2枚目をタップ！`);
        return;
      }
      if (fuseFirst.cardId === c.cardId) {
        setFuseFirst(null);
        return;
      }
      const res = adapter.fuse(fuseFirst.cardId, c.cardId);
      setFuseFirst(null);
      setFuseMode(false);
      if (!res.ok) showToast(res.reason || '合成できませんでした');
      else {
        soundManager.play('spell');
        showToast('合成成功！より強いカードになった！');
      }
      refreshState();
      return;
    }

    if (selectedCard?.cardId === c.cardId) {
      handlePlaySelected();
      return;
    }

    soundManager.play('card');
    const check = adapter.canPlayCard(c.cardId);
    if (!check.ok && !check.needsTarget) {
      setSelectedCard(c);
      setTargets([]);
      showToast(check.reason || 'いまは出せません');
      return;
    }

    const tList = adapter.getTargets(c.cardId);
    setSelectedCard(c);
    setTargets(tList);
    if (tList.length > 1) {
      showToast('盤面の光っている場所（レーン／対象）をタップ！');
    } else {
      showToast('もう一度タップ・上にスワイプ、または「使う」で発動！');
    }
  };

  const executeWithTarget = (target?: PlayTarget) => {
    const adapter = adapterRef.current;
    if (!adapter || !selectedCard || !gameState) return;
    const res =
      gameState.phase === 'defend'
        ? adapter.defend(selectedCard.cardId, target)
        : adapter.playCard(selectedCard.cardId, target);

    if (!res.ok) {
      showToast(res.reason || '出せませんでした');
    } else {
      setSelectedCard(null);
      setTargets([]);
      showToast(`${cards[selectedCard.type]?.name || 'カード'} を発動！`);
    }
    refreshState();
  };

  const handlePlaySelected = () => {
    if (!selectedCard || !adapterRef.current) return;
    const check = adapterRef.current.canPlayCard(selectedCard.cardId);
    if (!check.ok && !check.needsTarget) {
      showToast(check.reason || 'いまは出せません');
      return;
    }
    const tList = adapterRef.current.getTargets(selectedCard.cardId);
    if (tList.length <= 1) {
      executeWithTarget(tList[0]);
    } else {
      setTargets(tList);
      showToast('光っている場所（レーン／兵士）を選んでください');
    }
  };

  const handleEndTurn = () => {
    const adapter = adapterRef.current;
    if (!adapter) return;
    setSelectedCard(null);
    setTargets([]);
    const res = adapter.endTurn();
    if (!res.ok) showToast(res.reason || 'ターンを終えられません');
    else {
      if (!tutorialSeen) markTutorialSeen();
      showToast(playMode === 'local' ? '端末を相手へ渡してください…' : '相手の番です…');
    }
    refreshState();
  };

  const handleSendStamp = (stamp: StampDef) => {
    soundManager.play('stamp');
    setShowStamps(false);
    const id = ++popCounterRef.current;
    setMyStamp({ id, text: `${stamp.icon} ${stamp.label}` });
    setTimeout(() => setMyStamp((cur) => (cur?.id === id ? null : cur)), 2200);
    if (adapterRef.current instanceof OnlineEngineAdapter) {
      adapterRef.current.sendStamp(stamp.id);
    } else if (playMode === 'cpu' && (data?.stamps?.length || 0) > 0 && Math.random() < 0.55) {
      const pool = (data?.stamps || []).filter((s) => ['hello', 'nice', 'go', 'smug', 'gg'].includes(s.id));
      const reply = pool[Math.floor(Math.random() * Math.max(1, pool.length))] || stamp;
      setTimeout(() => {
        const oid = ++popCounterRef.current;
        setOppStamp({ id: oid, text: `${reply.icon} ${reply.label}` });
        setTimeout(() => setOppStamp((cur) => (cur?.id === oid ? null : cur)), 2200);
      }, 520);
    }
  };

  const [chatText, setChatText] = useState('');
  const lastChatAtRef = useRef(0);
  /** 文字のチャット（オンラインは相手に送る。ひとりで遊ぶときは、文字に合うスタンプで CPU が返す） */
  const handleSendChat = async () => {
    const r = sanitizeChat(chatText);
    if (!r.ok) {
      showToast(r.reason);
      return;
    }
    const now = Date.now();
    if (now - lastChatAtRef.current < CHAT_INTERVAL_MS) {
      showToast('少し待ってから送ってください');
      return;
    }
    lastChatAtRef.current = now;
    if (adapterRef.current instanceof OnlineEngineAdapter) {
      const res = await adapterRef.current.sendChat(r.text);
      if (!res.ok) {
        showToast(res.reason || '送れませんでした');
        return;
      }
    }
    soundManager.play('stamp');
    setChatText('');
    setShowStamps(false);
    const id = ++popCounterRef.current;
    setMyStamp({ id, text: `💬 ${r.text}` });
    setTimeout(() => setMyStamp((cur) => (cur?.id === id ? null : cur)), 3500);
    if (playMode === 'cpu') {
      const ids = cpuReplyStamps(r.text);
      const pool = (data?.stamps || []).filter((st) => ids.includes(st.id));
      const reply = pool[Math.floor(Math.random() * pool.length)];
      if (reply) {
        setTimeout(() => {
          const oid = ++popCounterRef.current;
          setOppStamp({ id: oid, text: `${reply.icon} ${reply.label}` });
          setTimeout(() => setOppStamp((cur) => (cur?.id === oid ? null : cur)), 2200);
        }, 700 + Math.random() * 700);
      }
    }
  };

  const shortcutRef = useRef({
    handleCardTap: (_c: HandCard) => {},
    handleEndTurn: () => {},
    hand: [] as HandCard[],
    phase: '' as string,
    myTurn: false,
    showMenu: false,
    showUpgrades: false,
    showStamps: false,
    showEnvDetail: false,
    selectedCard: null as HandCard | null,
    fuseMode: false,
    blocked: false,
  });
  shortcutRef.current = {
    handleCardTap,
    handleEndTurn,
    hand: pMe?.hand || [],
    phase: gameState?.phase || '',
    myTurn,
    showMenu,
    showUpgrades,
    showStamps,
    showEnvDetail,
    selectedCard,
    fuseMode,
    blocked: Boolean(onlineError || !gameState || (playMode === 'local' && activeSide !== confirmedSide)),
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT')) {
        return;
      }
      const s = shortcutRef.current;
      if (s.blocked || s.phase === 'gameOver') return;
      if (e.key === 'Escape') {
        if (s.showUpgrades) setShowUpgrades(false);
        else if (s.showStamps) setShowStamps(false);
        else if (s.showEnvDetail) setShowEnvDetail(false);
        else if (s.showMenu) setShowMenu(false);
        else if (s.selectedCard || s.fuseMode) {
          setSelectedCard(null);
          setTargets([]);
          setFuseMode(false);
          setFuseFirst(null);
        } else {
          setShowMenu(true);
        }
        return;
      }
      if (
        (e.key === ' ' || e.key === 'Enter') &&
        !(target && (target.tagName === 'BUTTON' || target.tagName === 'A' || target.getAttribute('role') === 'button')) &&
        !s.showMenu &&
        !s.showUpgrades &&
        !s.selectedCard &&
        s.myTurn &&
        s.phase === 'main'
      ) {
        e.preventDefault();
        s.handleEndTurn();
        return;
      }
      if (e.key >= '1' && e.key <= '9' && !s.showMenu && !s.showUpgrades && s.myTurn) {
        const card = s.hand[Number(e.key) - 1];
        if (card) s.handleCardTap(card);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  if (onlineError) {
    return (
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%', padding: 20 }}>
        <ParchmentSheet style={{ maxWidth: 380, display: 'flex', flexDirection: 'column', gap: 10 }}>
          <strong style={{ fontSize: 17 }}>オンライン接続エラー</strong>
          <p style={{ margin: 0, fontSize: 13, fontWeight: 700 }}>{onlineError}</p>
          <GameButton
            variant="primary-gold"
            fullWidth
            onClick={() => {
              setOnlineError(null);
              setPlayMode('cpu');
              setMatchSeed(Date.now());
            }}
          >
            CPU対戦へ切り替える
          </GameButton>
          <GameButton variant="normal-stone" fullWidth onClick={leaveAndExit}>
            ホームに戻る
          </GameButton>
        </ParchmentSheet>
      </div>
    );
  }

  // 部屋がサーバーからなくなった（再起動・後片付け）：つなぎ直しはやめているので、案内を出してホームへ戻ってもらう。
  // 決着のあと（結果画面）なら、結果画面のまま（ホームへのボタンがある）
  if (activeEngine === 'online' && onlineStatus === 'gone' && gameState?.phase !== 'gameOver') {
    return (
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%', padding: 20 }}>
        <ParchmentSheet style={{ maxWidth: 380, display: 'flex', flexDirection: 'column', gap: 10 }}>
          <strong style={{ fontSize: 17 }}>この対戦は終わりました</strong>
          <p role="alert" style={{ margin: 0, fontSize: 13, fontWeight: 700 }}>
            この対戦の部屋は、もうありません（サーバーの更新などで終わりました）。この試合は記録されません。
          </p>
          <GameButton variant="primary-gold" fullWidth onClick={exitBattle}>
            ホームへ戻る
          </GameButton>
        </ParchmentSheet>
      </div>
    );
  }

  if (!gameState || !pMe || !pOpp) {
    return (
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          height: '100%',
          gap: 12,
          padding: 20,
          background: 'radial-gradient(circle at 50% 42%, #fff8e2 0%, #c6e6ff 60%, #7ec2f5 100%)',
        }}
      >
        <div
          style={{
            width: 88,
            height: 88,
            borderRadius: '50%',
            background: 'radial-gradient(circle at 50% 38%, #ffffff 0%, #f6e7c7 72%, #e2c58a 100%)',
            border: '2.5px solid #4a2e1a',
            boxShadow: 'inset 0 2px 6px rgba(74, 46, 26, 0.18), 0 6px 16px rgba(74, 46, 26, 0.25)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          <img
            src="/assets/v2/icons/emblem-castlefield.webp"
            alt="CastleField"
            style={{ width: 66, height: 66, objectFit: 'contain' }}
          />
        </div>
        <div
          style={{
            padding: '6px 16px',
            borderRadius: 999,
            background: 'rgba(255, 250, 236, 0.96)',
            border: '2px solid #4a2e1a',
            boxShadow: '0 2px 0 rgba(74, 46, 26, 0.24)',
            fontSize: 13,
            fontWeight: 900,
            color: '#4a2e1a',
          }}
        >
          {playMode === 'casual' || playMode === 'ranked' ? 'オンライン戦場へ接続中…' : '戦場を準備中…'}
        </div>
        <GameButton size="sm" variant="normal-stone" onClick={leaveAndExit}>
          キャンセル
        </GameButton>
      </div>
    );
  }

  const isDefensePrompt = gameState.phase === 'defend' && gameState.defense?.defenderId === activeSide;
  const waitingMulligan = activeEngine === 'online' && isWaitingMulligan(gameState, activeSide);
  const needDiscardCount = gameState.phase === 'discard' && myTurn ? Math.max(0, (pMe.hand?.length || 0) - pMe.maxHand) : 0;
  const showHandoff = playMode === 'local' && gameState.phase !== 'gameOver' && activeSide !== confirmedSide;
  const stageKey = gameState.stage || (selectedStageId === 'random' ? 'meadow' : selectedStageId);
  const stageInfo = data?.stages?.[stageKey];
  const affordableUpgradeCount =
    myTurn && gameState.phase === 'main' && data?.upgrades
      ? Object.keys(data.upgrades).filter((uid) => adapterRef.current?.canBuyUpgrade(uid).ok).length
      : 0;


  // 結果画面のレベル・経験値：判断は engine/progression.ts の resolveResultXp（テストあり）
  const progressionCfg = data?.progression ?? DEFAULT_PROGRESSION;
  const baseView = resolveProgression({ data, stats, walletMode, serverProgress, onlineServerUrl });
  const xpResult = resolveResultXp(progressionCfg, {
    debug: debugParams.debug,
    walletMode,
    online: activeEngine === 'online',
    progressChange,
    waitOver: progressWaitOver,
    startXp: startServerXpRef.current,
    currentServerXp: serverProgress?.xp ?? null,
    local: lastLocalMatchXp,
  });
  const progressionView = xpResult.viewXp !== null ? viewFromXp(progressionCfg, xpResult.viewXp) : baseView;
  return (
    <section className={styles.battleRoot} aria-label="バトル画面">
      <header className={styles.topHud}>
        <span className={`${styles.turnBadge} ${myTurn ? styles.turnMe : styles.turnOpp}`}>
          {isDefensePrompt
            ? '防御チャンス！'
            : playMode === 'local'
              ? `${activeSide === 'p1' ? 'P1(青)' : 'P2(赤)'} の番`
              : myTurn
                ? 'あなたの番'
                : '相手の番'}
        </span>

        <div className={styles.hudRight}>
          <span
            className={styles.hudPill}
            title={
              activeEngine === 'online'
                ? 'Rustサーバー同期オンライン'
                : activeEngine === 'factions'
                  ? '4陣営モード稼働中'
                  : activeEngine === 'classic'
                    ? 'クラシックモード稼働中'
                    : activeEngine === 'rust-wasm'
                      ? 'Rust WebAssembly エンジン稼働中'
                      : 'Legacy JS エンジン稼働中'
            }
          >
            {activeEngine === 'online' ? (
              onlineStatus === 'waiting' ? (
                <>⏳<span className={styles.engineText}> 相手待ち</span></>
              ) : onlineStatus === 'reconnecting' ? (
                <>🟡<span className={styles.engineText}> 再接続中</span></>
              ) : onlineStatus === 'gone' ? (
                <>⚪<span className={styles.engineText}> 部屋なし</span></>
              ) : onlineStatus === 'closed' ? (
                <>🔴<span className={styles.engineText}> 切断</span></>
              ) : (
                <>🟢<span className={styles.engineText}> オンライン</span></>
              )
            ) : activeEngine === 'factions' ? (
              <>⚔<span className={styles.engineText}> 4陣営</span></>
            ) : activeEngine === 'classic' ? (
              <>📜<span className={styles.engineText}> クラシック</span></>
            ) : activeEngine === 'rust-wasm' ? (
              <>🦀<span className={styles.engineText}> Rust</span></>
            ) : (
              'JS'
            )}
          </span>
          <span className={`${styles.hudPill} tabular`}>{gameState.round}周</span>
          {pMe.maxMp !== undefined && (
            <span className={`${styles.hudPill} tabular`}>
              <PaintedIcon name="mp" size={14} />
              {pMe.mp ?? 0}/{pMe.maxMp}
            </span>
          )}
          <span className={`${styles.hudPill} tabular`}>
            <img
              src="/assets/v2/ui/frames/card-back-v2.webp"
              alt="山札"
              style={{ width: 12, height: 16, objectFit: 'contain', filter: myBackFilter }}
            />
            山{gameState.deckCount ?? 0} 捨{gameState.discardCount ?? 0}
          </span>
          <RoundButton onClick={() => setShowMenu(true)} aria-label="対戦メニュー">
            <PaintedIcon name="settings" size={18} />
          </RoundButton>
        </div>
      </header>

      {activeEngine === 'online' && onlineStatus === 'reconnecting' && (
        <div
          role="status"
          style={{
            padding: '5px 10px',
            background: '#fff3cd',
            borderBottom: '2px solid #4a2e1a',
            color: '#6b4200',
            fontSize: 11,
            fontWeight: 900,
            textAlign: 'center',
          }}
        >
          🟡 サーバーと再接続しています… 電波が安定すると自動で再開します
        </div>
      )}

      {activeEngine === 'online' && playMode !== 'ranked' && opponentLeft && gameState.phase !== 'gameOver' && (
        <div className={styles.idleClaim} role="status">
          <span>相手が部屋を出ました</span>
          <GameButton size="sm" variant="normal-stone" onClick={leaveAndExit}>
            ホームへ戻る
          </GameButton>
        </div>
      )}

      {activeEngine === 'online' && playMode !== 'ranked' && opponentAway && !opponentLeft && gameState.phase !== 'gameOver' && gameState.phase !== 'ready' && (
        <div className={styles.idleClaim} role="status">
          <span>接続が切れています。戻るのを待っています…</span>
          {/* 「やめる」は部屋を出てホームへ戻る（勝ち負けはつかない。CLAUDE.md の STEP 4） */}
          <GameButton size="sm" variant="normal-stone" onClick={leaveAndExit}>
            やめる
          </GameButton>
        </div>
      )}

      {playMode === 'ranked' &&
        gameState.phase !== 'gameOver' &&
        (gameState.phase === 'defend' ? gameState.defense?.defenderId !== activeSide : !myTurn) &&
        idleNow - idleSince >= IDLE_CLAIM_MS && (
          <div className={styles.idleClaim} role="status">
            <span>{opponentAway ? '相手の接続が切れています' : '相手が動きません'}</span>
            <GameButton
              size="sm"
              variant="selected-royal"
              onClick={async () => {
                const token = rankedTicket?.token;
                if (!token) return;
                try {
                  const r = await rankedApi.claimIdle(onlineServerUrl, token);
                  if (!r.ok) setClaimMsg(r.reason || 'まだ申し出られません');
                  else if (r.state) setGameState(r.state);
                } catch {
                  setClaimMsg('サーバーにつながりません');
                }
              }}
            >
              勝ちを申し出る
            </GameButton>
            {claimMsg && <span className={styles.idleClaimMsg}>{claimMsg}</span>}
          </div>
        )}

      <div className={`${styles.arenaWrap} ${isDefensePrompt ? styles.defendAlert : ''}`}>
        <div className={styles.hpOverlayTop}>
          <div className={styles.castleSign}>
            {playMode === 'ranked' && rankedTicket?.opponent && (
              // ランクマッチの相手：アバターと、サーバーが認めたフレーム・ランク
              <span style={{ display: 'inline-flex', margin: rankedTicket.opponent.iconFrame ? '0 6px 0 4px' : 0 }}>
                <FramedAvatar
                  cardType={rankedTicket.opponent.avatar || 'infantry'}
                  frameId={rankedTicket.opponent.iconFrame}
                  size={24}
                  alt="相手のアバター"
                />
              </span>
            )}
            <span>
              {playMode === 'local'
                ? oppSide === 'p1'
                  ? 'P1 (青)'
                  : 'P2 (赤)'
                : playMode === 'casual'
                  ? '対戦相手'
                  : playMode === 'ranked'
                    ? rankedTicket?.opponentName || '対戦相手'
                    : `CPU (${cpuLevel})`}
            </span>
            {playMode === 'ranked' && rankedTicket?.opponent?.rank && (
              <span style={{ color: rankedTicket.opponent.rank.color, textShadow: '0 1px 0 rgba(74,46,26,0.5)' }}>
                {rankedTicket.opponent.rank.divisionLabel}
              </span>
            )}
            <span>手札{pOpp.handCount}</span>
            {pOpp.castleHp > 0 && pOpp.castleHp <= Math.floor(pOpp.castleMaxHp / 3) && (
              <span className={styles.odBadge}>⚡OD</span>
            )}
          </div>
          <div className={styles.castleSign}>
            <PaintedIcon name="heart" size={16} />
            <div className={styles.hpBarOuter}>
              <div
                className={`${styles.hpBarFillOpp} ${pOpp.castleHp > 0 && pOpp.castleHp <= Math.floor(pOpp.castleMaxHp * 0.3) ? styles.hpBarLow : ''}`}
                style={{ width: `${Math.max(0, Math.min(100, (pOpp.castleHp / pOpp.castleMaxHp) * 100))}%` }}
              />
            </div>
            <span className="tabular">{pOpp.castleHp}/{pOpp.castleMaxHp}</span>
          </div>
        </div>

        <div className={styles.envBadges}>
          <button
            type="button"
            className={styles.envPill}
            onClick={() => setShowEnvDetail((v) => !v)}
            aria-label="地形と天候の詳細"
          >
            {stageInfo?.icon || '🌿'} {(stageInfo?.name || '草原').split('（')[0]} ⓘ
          </button>
          {gameState.weather && (
            <button
              type="button"
              className={styles.envPill}
              onClick={() => setShowEnvDetail((v) => !v)}
            >
              ☁ {gameState.weather.name || gameState.weather.id}
            </button>
          )}
          {gameState.time === 'night' && (
            <button
              type="button"
              className={styles.envPill}
              onClick={() => setShowEnvDetail((v) => !v)}
            >
              🌙 夜
            </button>
          )}
        </div>

        {showEnvDetail && (
          <div className={styles.envPopover}>
            <ParchmentSheet style={{ display: 'flex', flexDirection: 'column', gap: 6, padding: 10 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', paddingBottom: 4, borderBottom: '1.5px dashed #c9a25e' }}>
                <strong style={{ fontSize: 13 }}>
                  {stageInfo?.icon || '🌿'} {stageInfo?.name || '草原'}
                </strong>
                <button
                  type="button"
                  onClick={() => setShowEnvDetail(false)}
                  aria-label="地形詳細を閉じる"
                  style={{
                    background: 'none',
                    border: 'none',
                    fontSize: 16,
                    fontWeight: 900,
                    cursor: 'pointer',
                    padding: '0 4px',
                  }}
                >
                  ×
                </button>
              </div>
              <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--cf-ink-muted)', lineHeight: 1.5 }}>
                {stageInfo?.description || '標準の戦場です。'}
              </div>
              {gameState.weather && (
                <div style={{ fontSize: 11, fontWeight: 800, borderTop: '1px dashed #c9b075', paddingTop: 4 }}>
                  ☁ {gameState.weather.name || gameState.weather.id}:{' '}
                  {data?.weather?.[gameState.weather.id]?.description || '戦場全体に天候効果が発生中'}
                </div>
              )}
              <div style={{ fontSize: 11, fontWeight: 800 }}>
                {gameState.time === 'night' ? '🌙 夜：獣・隠密・魔物の攻撃が強化' : '☀ 昼：通常コンディション'}
              </div>
            </ParchmentSheet>
          </div>
        )}

        <AnimatePresence>
          {dicePop && (
            <motion.div
              key={dicePop.id}
              initial={{ scale: 0.78, x: '-50%', y: -8, opacity: 0 }}
              animate={{ scale: 1, x: '-50%', y: 0, opacity: 1 }}
              exit={{ scale: 0.85, x: '-50%', opacity: 0 }}
              className={styles.diceBanner}
            >
              {dicePop.text}
            </motion.div>
          )}
        </AnimatePresence>

        <AnimatePresence>
          {damagePop && (
            <motion.div
              key={damagePop.id}
              initial={{ scale: 0.4, y: 12, opacity: 1 }}
              animate={{ scale: 1.2, y: -34, opacity: 0 }}
              transition={{ duration: 0.6 }}
              className={styles.damagePop}
            >
              {damagePop.text}
            </motion.div>
          )}
        </AnimatePresence>

        <AnimatePresence>
          {tossBanner && (
            <motion.button
              type="button"
              key={`toss-${tossBanner.id}`}
              aria-label="コイントスの結果（タップで閉じる）"
              onClick={() => setTossBanner(null)}
              initial={reducedMotion ? { opacity: 1, x: '-50%', y: '-50%' } : { rotateY: 540, scale: 0.6, x: '-50%', y: '-50%', opacity: 0 }}
              animate={{ rotateY: 0, scale: 1, x: '-50%', y: '-50%', opacity: 1 }}
              exit={{ opacity: 0, x: '-50%', y: '-50%' }}
              transition={{ duration: reducedMotion ? 0.01 : 0.5 }}
              className={`${styles.turnBanner} ${styles.tossBanner} ${tossBanner.mine ? styles.turnBannerMe : styles.turnBannerOpp}`}
            >
              {tossBanner.text}
            </motion.button>
          )}
          {!tossBanner && turnBanner && (
            <motion.div
              key={turnBanner.id}
              initial={reducedMotion ? { opacity: 1, x: '-50%', y: '-50%' } : { scale: 0.8, x: '-50%', y: '-42%', opacity: 0 }}
              animate={{ scale: 1, x: '-50%', y: '-50%', opacity: 1 }}
              exit={reducedMotion ? { opacity: 0, x: '-50%', y: '-50%' } : { scale: 0.94, x: '-50%', y: '-56%', opacity: 0 }}
              transition={{ duration: reducedMotion ? 0.01 : 0.2 }}
              className={`${styles.turnBanner} ${turnBanner.mine ? styles.turnBannerMe : styles.turnBannerOpp}`}
            >
              {turnBanner.text}
            </motion.div>
          )}
        </AnimatePresence>

        <AnimatePresence>
          {cutIn && (
            <motion.div
              key={cutIn.id}
              initial={{ scale: 0.72, x: '-50%', y: '-35%', opacity: 0 }}
              animate={{ scale: 1, x: '-50%', y: '-50%', opacity: 1 }}
              exit={{ scale: 0.9, x: '-50%', y: '-60%', opacity: 0 }}
              transition={{ duration: 0.22 }}
              className={styles.cutInBanner}
            >
              <img
                src={cardTypeToImagePath(cutIn.typeKey)}
                alt={cutIn.name}
                style={{ width: 42, height: 42, objectFit: 'cover', borderRadius: 10, border: '2px solid #ffe37a' }}
              />
              <div>
                <div style={{ fontSize: 10, fontWeight: 900, color: '#ffe37a', letterSpacing: 1 }}>
                  {cutIn.rarity === 'legendary' ? '★ LEGENDARY ★' : '◆ EPIC ◆'}
                </div>
                <div style={{ fontSize: 16, fontWeight: 900 }}>{cutIn.name}</div>
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        <AnimatePresence>
          {oppStamp && (
            <motion.div
              key={oppStamp.id}
              initial={{ scale: 0.7, y: -6, opacity: 0 }}
              animate={{ scale: 1, y: 0, opacity: 1 }}
              exit={{ scale: 0.85, opacity: 0 }}
              className={styles.stampBubble}
              style={{ top: 52 }}
            >
              {oppStamp.text}
            </motion.div>
          )}
          {myStamp && (
            <motion.div
              key={myStamp.id}
              initial={{ scale: 0.7, y: 6, opacity: 0 }}
              animate={{ scale: 1, y: 0, opacity: 1 }}
              exit={{ scale: 0.85, opacity: 0 }}
              className={styles.stampBubble}
              style={{ bottom: 52 }}
            >
              {myStamp.text}
            </motion.div>
          )}
        </AnimatePresence>

        <BattleFieldView
          state={gameState}
          quality={quality}
          shakePower={shakePower}
          stageId={stageKey}
          viewerSide={activeSide}
          myCastleFilter={myCastleFilter}
          mySoldierFilter={mySoldierFilter}
          oppCastleFilter={oppBoardFilters.castleFilter}
          oppSoldierFilter={oppBoardFilters.soldierFilter}
          highlightRoadIds={highlightRoadIds}
          highlightSoldierIds={highlightSoldierIds}
          highlightMonsterIds={highlightMonsterIds}
          highlightEnemyCastle={highlightEnemyCastle}
          onSelectRoad={(roadId) => executeWithTarget(targets.find((t) => t.roadId === roadId))}
          onSelectSoldier={(soldierId) => executeWithTarget(targets.find((t) => t.soldierId === soldierId))}
          onSelectMonster={(monsterId) => executeWithTarget(targets.find((t) => t.monsterId === monsterId))}
          onSelectEnemyCastle={() => executeWithTarget(targets.find((t) => t.playerId === oppSide && !t.roadId))}
        />

        <BattleFxOverlay
          ref={fxRef}
          stageId={stageKey}
          weatherId={gameState.weather?.id}
          isNight={gameState.time === 'night'}
          quality={quality}
          reducedMotion={reducedMotion}
        />

        <div className={styles.hpOverlayBottom}>
          <div className={styles.castleSign}>
            <span>{playMode === 'local' ? (activeSide === 'p1' ? 'P1 (青)' : 'P2 (赤)') : 'あなた'}</span>
            {pMe.armor > 0 && <span>🛡{pMe.armor}</span>}
            {pMe.castleHp > 0 && pMe.castleHp <= Math.floor(pMe.castleMaxHp / 3) && (
              <span className={styles.odBadge}>⚡OD</span>
            )}
          </div>
          <div className={styles.castleSign}>
            <PaintedIcon name="heart" size={16} />
            <div className={styles.hpBarOuter}>
              <div
                className={`${styles.hpBarFillMe} ${pMe.castleHp > 0 && pMe.castleHp <= Math.floor(pMe.castleMaxHp * 0.3) ? styles.hpBarLow : ''}`}
                style={{ width: `${Math.max(0, Math.min(100, (pMe.castleHp / pMe.castleMaxHp) * 100))}%` }}
              />
            </div>
            <span className="tabular">{pMe.castleHp}/{pMe.castleMaxHp}</span>
          </div>
        </div>
      </div>

      <footer className={styles.controlsDock}>
        {!tutorialSeen && playMode === 'cpu' && gameState.phase === 'main' && myTurn && (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
              padding: '5px 10px',
              borderRadius: 12,
              background: 'linear-gradient(180deg, #fff8d6 0%, #f7dc88 100%)',
              border: '2px solid #4a2e1a',
              boxShadow: 'inset 0 1.5px 0 #ffffff, 0 2px 0 rgba(74, 46, 26, 0.28)',
              fontSize: 11,
              fontWeight: 900,
              color: '#4a2e1a',
            }}
            role="status"
          >
            <span>
              {statsAccRef.current.cardsPlayed > 0
                ? '③ 行動が終わったら右下の「ターン終了」を押そう！'
                : selectedCard
                  ? '② 「使う」または光っている場所をタップして発動！'
                  : '① 下の手札からカードをタップして選ぼう！'}
            </span>
            <button
              type="button"
              onClick={markTutorialSeen}
              aria-label="ヒントを閉じる"
              style={{ background: 'none', border: 'none', fontWeight: 900, fontSize: 14, cursor: 'pointer', padding: '0 4px', minWidth: 44, minHeight: 44, margin: '-12px -6px' }}
            >
              ×
            </button>
          </div>
        )}
        <div className={styles.toastBanner} role="status" aria-live="polite">{toastMsg}</div>
        <AnimatePresence>
          {selectedCard && cards[selectedCard.type] && !isDefensePrompt && (
            <motion.div
              initial={{ y: 14, opacity: 0 }}
              animate={{ y: 0, opacity: 1 }}
              exit={{ y: 14, opacity: 0 }}
              className={styles.inspectBar}
            >
              <ParchmentSheet style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontWeight: 900, fontSize: 14 }}>{cards[selectedCard.type].name}</div>
                  <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--cf-ink-muted)' }}>
                    {cards[selectedCard.type].description ||
                      (targets.length > 1 ? '盤面の光るマスを選択してください' : 'タップで発動できます')}
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                  {adapterRef.current?.canPlayCard(selectedCard.cardId).ok && targets.length <= 1 && (
                    <GameButton size="sm" variant="primary-gold" onClick={handlePlaySelected}>
                      使う
                    </GameButton>
                  )}
                  <RoundButton
                    onClick={() => {
                      setSelectedCard(null);
                      setTargets([]);
                      setToastMsg(myTurn ? 'あなたの番！カードを出そう' : '相手の番です…');
                    }}
                    aria-label="閉じる"
                  >
                    <PaintedIcon name="close" size={16} />
                  </RoundButton>
                </div>
              </ParchmentSheet>
            </motion.div>
          )}
        </AnimatePresence>

        {isDefensePrompt && (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
              background: 'linear-gradient(180deg, #fff4d1 0%, #f9d89c 100%)',
              padding: '6px 10px',
              borderRadius: 12,
              border: '2px solid #a82a24',
              boxShadow: 'inset 0 1.5px 0 #ffffff, 0 3px 0 rgba(168, 42, 36, 0.28)',
            }}
          >
            <span style={{ fontSize: 12, fontWeight: 900 }}>
              攻撃（{gameState.defense?.amount}）が飛んできた！防御カードを出すか選択：
            </span>
            <GameButton
              size="sm"
              variant="danger-ruby"
              onClick={() => {
                adapterRef.current?.passDefense();
                refreshState();
              }}
            >
              そのまま受ける
            </GameButton>
          </div>
        )}

        {gameState.phase === 'mulligan' && (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
              background: 'linear-gradient(180deg, #f0f6ff 0%, #d4e4ff 100%)',
              padding: '6px 10px',
              borderRadius: 12,
              border: '2px solid #22479b',
              boxShadow: 'inset 0 1.5px 0 #ffffff, 0 3px 0 rgba(34, 71, 155, 0.24)',
            }}
          >
            <span style={{ fontSize: 12, fontWeight: 900 }}>
              {waitingMulligan
                ? '手札が決まりました。相手を待っています…'
                : `初期手札マリガン：引き直すカードを選択 (${mulliganSelected.length}枚)`}
            </span>
            {!waitingMulligan && <GameButton
              size="sm"
              variant="primary-gold"
              onClick={() => {
                const adapter = adapterRef.current;
                if (!adapter) return;
                adapter.mulligan(activeSide, mulliganSelected);
                if (playMode === 'cpu' || playMode === 'local') {
                  adapter.mulligan('p2', []);
                }
                setMulliganSelected([]);
                refreshState();
              }}
            >
              {mulliganSelected.length > 0 ? '引き直す' : 'そのまま開始'}
            </GameButton>}
          </div>
        )}

        {needDiscardCount > 0 && (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
              background: 'linear-gradient(180deg, #fff1dc 0%, #fad0a2 100%)',
              padding: '6px 10px',
              borderRadius: 12,
              border: '2px solid #b85616',
              boxShadow: 'inset 0 1.5px 0 #ffffff, 0 3px 0 rgba(184, 86, 22, 0.24)',
            }}
          >
            <span style={{ fontSize: 12, fontWeight: 900 }}>
              手札上限オーバー！あと {needDiscardCount} 枚選んで捨てる ({discardSelected.length}/{needDiscardCount})
            </span>
            <GameButton
              size="sm"
              variant="primary-gold"
              disabled={discardSelected.length !== needDiscardCount}
              onClick={() => {
                adapterRef.current?.discard(discardSelected);
                setDiscardSelected([]);
                refreshState();
              }}
            >
              捨てる
            </GameButton>
          </div>
        )}

        {showStamps && (data?.stamps?.length || 0) > 0 && (
          <div className={styles.stampPalette} aria-label="スタンプ選択">
            {(data?.stamps || []).map((st) => (
              <button
                key={st.id}
                type="button"
                className={styles.stampBtn}
                onClick={() => handleSendStamp(st)}
              >
                <span>{st.icon}</span>
                <span>{st.label}</span>
              </button>
            ))}
          </div>
        )}
        {showStamps && (activeEngine === 'online' || playMode === 'cpu') && (
          <form
            className={styles.chatForm}
            onSubmit={(e) => {
              e.preventDefault();
              void handleSendChat();
            }}
          >
            <input
              type="text"
              value={chatText}
              maxLength={CHAT_MAX + 10}
              placeholder={`ひとこと（${CHAT_MAX}文字まで）`}
              aria-label="チャットのひとこと"
              enterKeyHint="send"
              onChange={(e) => setChatText(e.target.value)}
              className={styles.chatInput}
            />
            <GameButton size="sm" variant="primary-gold" type="submit" disabled={!chatText.trim()}>
              送る
            </GameButton>
          </form>
        )}

        <div className={styles.actionBar}>
          <div className={styles.actionLeft}>
            <GameButton
              size="sm"
              variant={fuseMode ? 'selected-royal' : 'normal-stone'}
              disabled={!myTurn || gameState.phase !== 'main'}
              onClick={() => {
                const next = !fuseMode;
                setFuseMode(next);
                setFuseFirst(null);
                if (next) showToast('同じカードを2枚順番にタップして合成！');
              }}
            >
              {fuseMode ? '合成中' : '合成'}
            </GameButton>
            <GameButton
              size="sm"
              variant={affordableUpgradeCount > 0 ? 'primary-gold' : 'normal-stone'}
              disabled={!myTurn || gameState.phase !== 'main'}
              title={affordableUpgradeCount > 0 ? `コインで強化（${affordableUpgradeCount}件購入可能）` : 'コインで強化'}
              aria-label={affordableUpgradeCount > 0 ? `コインで強化（所持${pMe.coins}、${affordableUpgradeCount}件購入可能）` : `コインで強化（所持${pMe.coins}）`}
              onClick={() => setShowUpgrades(true)}
            >
              <PaintedIcon name="coin" size={14} />
              <span className="tabular">{pMe.coins}</span>
            </GameButton>
            <button
              type="button"
              onClick={() => setShowStamps((v) => !v)}
              aria-label="スタンプ"
              aria-expanded={showStamps}
              style={{
                minWidth: 44,
                minHeight: 44,
                background: showStamps
                  ? 'linear-gradient(180deg, #5b8ef2 0%, #24499e 100%)'
                  : 'linear-gradient(180deg, rgba(117, 73, 37, 0.92) 0%, rgba(74, 46, 26, 0.92) 100%)',
                color: '#fff6e0',
                border: '1.5px solid #ffd98a',
                borderRadius: 10,
                boxShadow: 'inset 0 1px 0 rgba(255, 255, 255, 0.32), 0 2px 0 rgba(44, 24, 10, 0.36)',
                padding: '6px 9px',
                fontSize: 12,
                fontWeight: 900,
                cursor: 'pointer',
              }}
            >
              💬
            </button>
            <button
              type="button"
              onClick={() => setHandCollapsed((v) => !v)}
              aria-label={handCollapsed ? `手札を広げる（${(pMe.hand || []).length}枚）` : '手札をたたむ'}
              aria-expanded={!handCollapsed}
              style={{
                minWidth: 44,
                minHeight: 44,
                background: 'linear-gradient(180deg, rgba(117, 73, 37, 0.92) 0%, rgba(74, 46, 26, 0.92) 100%)',
                color: '#fff6e0',
                border: '1.5px solid #ffd98a',
                borderRadius: 10,
                boxShadow: 'inset 0 1px 0 rgba(255, 255, 255, 0.32), 0 2px 0 rgba(44, 24, 10, 0.36)',
                padding: '6px 9px',
                fontSize: 12,
                fontWeight: 900,
                cursor: 'pointer',
              }}
            >
              {handCollapsed ? `▲${(pMe.hand || []).length}` : '▼'}
            </button>
          </div>

          <GameButton
            size="md"
            variant="primary-gold"
            disabled={!myTurn || gameState.phase !== 'main'}
            onClick={handleEndTurn}
          >
            ターン終了
          </GameButton>
        </div>

        {!handCollapsed && (
          <div className={styles.handStrip} aria-label="手札">
            {(showHandoff ? [] : pMe.hand || []).map((c) => {
              const def = cards[c.type];
              if (!def) return null;
              const playable = adapterRef.current?.canPlayCard(c.cardId).ok ?? false;
              const isSel =
                selectedCard?.cardId === c.cardId ||
                discardSelected.includes(c.cardId) ||
                mulliganSelected.includes(c.cardId);
              return (
                <motion.div
                  key={c.cardId}
                  style={{ flexShrink: 0, touchAction: 'pan-x' }}
                  initial={reducedMotion ? false : { opacity: 0, y: 18, scale: 0.92 }}
                  animate={{ opacity: 1, y: isSel ? -10 : 0, scale: isSel ? 1.03 : 1 }}
                  transition={reducedMotion ? { duration: 0.01 } : { type: 'spring', stiffness: 420, damping: 28 }}
                  drag={playable && !fuseMode && gameState.phase === 'main' ? 'y' : false}
                  dragDirectionLock
                  dragConstraints={{ top: -90, bottom: 0 }}
                  dragElastic={0.2}
                  dragSnapToOrigin
                  onDragEnd={(_, info) => {
                    if (info.offset.y < -42) {
                      handleCardQuickPlay(c);
                    }
                  }}
                >
                  <GameCard
                    typeKey={c.type}
                    card={def}
                    width={92}
                    selected={isSel}
                    disabled={(myTurn && gameState.phase === 'main' && !playable) || (isDefensePrompt && !playable)}
                    onClick={() => handleCardTap(c)}
                  />
                </motion.div>
              );
            })}
          </div>
        )}
      </footer>

      {activeEngine === 'online' && onlineStatus === 'waiting' && gameState.phase === 'ready' && (
        <WaitingOpponentModal
          onlinePassphrase={onlinePassphrase}
          selectedStageId={selectedStageId}
          inviteCopied={inviteCopied}
          onCopyResult={setInviteCopied}
          onLeave={leaveAndExit}
        />
      )}

      {showHandoff && (
        <HandoffCurtainModal
          activeSide={activeSide}
          isDefensePrompt={isDefensePrompt}
          onConfirm={() => {
            setConfirmedSide(activeSide);
            setToastMsg(`${activeSide === 'p1' ? 'P1(青)' : 'P2(赤)'} の番！カードを出そう`);
            refreshState();
          }}
        />
      )}

      {showUpgrades && data?.upgrades && (
        <UpgradeShopModal
          coins={pMe.coins}
          upgrades={data.upgrades}
          canBuy={(uid) => adapterRef.current?.canBuyUpgrade(uid).ok ?? false}
          onBuy={(uid) => {
            adapterRef.current?.buyUpgrade(uid);
            soundManager.play('coin');
            refreshState();
          }}
          onClose={() => setShowUpgrades(false)}
        />
      )}

      {showMenu && (
        <BattleMenuModal
          muted={muted}
          bgmMuted={bgmMuted}
          showLog={showLog}
          battleLog={battleLog}
          debugEnabled={debugParams.debug}
          debugControls={adapterRef.current?.debug}
          debugSeed={debugParams.seed}
          gameState={gameState}
          activeSide={activeSide}
          cards={modeCards ?? data?.cards ?? {}}
          isOnlineRankedActive={activeEngine === 'online' && playMode === 'ranked' && gameState.phase !== 'gameOver'}
          onToggleMute={toggleMute}
          onToggleBgmMute={toggleBgmMute}
          onToggleLog={() => setShowLog((v) => !v)}
          onDebugChanged={refreshState}
          onSurrender={() => {
            setShowMenu(false);
            adapterRef.current?.surrender(activeSide);
            refreshState();
          }}
          onLeave={leaveAndExit}
          onClose={() => setShowMenu(false)}
        />
      )}

      {gameState.phase === 'gameOver' && (
        <ResultOverlay
          won={summary.winner === activeSide}
          turns={summary.turns}
          damageDealt={summary.damageDealt}
          cardsPlayed={summary.cardsPlayed}
          monstersDefeated={summary.monstersDefeated}
          progression={progressionView}
          xpGain={xpResult.gain}
          xpNote={xpResult.note}
          xpUnknown={xpResult.unknown}
          leveledUpTo={xpResult.leveledUpTo}
          battleLog={battleLog}
          onRematch={() => {
            if (playMode === 'ranked') {
              // ランクマッチの「もう1回」は、待合室で次の相手を探す
              leaveAndExit();
              setRankedLobbyRequested(true);
              return;
            }
            // 合言葉の部屋は、サーバーに「もう1回」を送り、相手も押すまで待つ（同じ部屋・同じ席で新しい試合）
            if (playMode === 'casual' && adapterRef.current instanceof OnlineEngineAdapter) {
              setRematchError(null);
              setRematchPending(true);
              const adapter = adapterRef.current;
              void adapter.rematch().then((r) => {
                // 断られたら待たせたままにしない（押せる状態に戻して理由を出す）。相手が出ていたらもう押せない
                const st = settleRematch(r);
                if (st.pending) return;
                setRematchPending(false);
                setRematchError(st.message);
                if (st.opponentLeft) setOpponentLeft(true);
              });
              return;
            }
            setMatchSeed(Date.now());
          }}
          rematchPending={rematchPending}
          rematchDisabled={opponentLeft}
          rematchNote={
            opponentLeft
              ? '相手が部屋を出ました'
              : rematchError
                ? rematchError
                : playMode === 'casual' && !rematchPending && rematchVotes.some((v) => v !== activeSide)
                  ? '相手が「もう1回」を押しました'
                  : null
          }
          rematchLabel={playMode === 'ranked' ? '次の相手を探す' : undefined}
          rankedChange={playMode === 'ranked' ? rankedChange : undefined}
          debugNote={debugParams.debug ? 'デバッグのため記録しません（戦績・報酬・ミッションに入りません）' : null}
          coinReward={
            debugParams.debug
              ? 0
              : playMode === 'ranked'
              ? (rankedChange?.coins ?? null)
              : summary.winner === activeSide
                ? (data?.economy?.matchReward.win ?? 150)
                : (data?.economy?.matchReward.loss ?? 40)
          }
          onHome={leaveAndExit}
        />
      )}
    </section>
  );
}
