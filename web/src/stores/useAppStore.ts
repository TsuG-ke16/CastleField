import { gachaPool, parseGachaRules, rollMany, shopPrice } from '../engine/gachaRules';
import { clearOnlineRoom } from '../engine/onlineResume';
import { create } from 'zustand';
import type { AppTab, CpuLevel, LoadedGameData, ModeId, PlayMode, QualityMode } from '../engine/types';
import { loadAllGameData } from '../engine/dataLoader';
import { soundManager } from '../audio/soundManager';
import type { PublicProfile, RankedSummary } from '../engine/rankedClient';
import { economyApi, type ServerWallet } from '../engine/economyClient';
import { clearIdentity, transferApi } from '../engine/rankedClient';
import {
  DECK_PUSH_DELAY_MS,
  classifyPutResult,
  decideAfterGet,
  fromCloudDecks,
  parseCloudDeckSet,
  planDeckSync,
  toCloudDecks,
  type CloudDeckSet,
  type DeckSyncMeta,
} from '../engine/deckSync';
import { backupLocalDecks, deckApi, markDeckSyncDirty, readDeckSyncMeta, writeDeckSyncMeta } from '../engine/deckSyncClient';

/** お財布（コイン・交換pt・所持品）をどこで持つか。server はサーバーが正（端末の値は表示用の写し） */
export type WalletMode = 'local' | 'server';
import type { GameState } from '../engine/types';

/** ランクマッチで成立した試合の席（サーバーが発行した鍵）。対戦画面がこれでつなぐ */
export interface RankedTicket {
  token: string;
  playerId: 'p1' | 'p2';
  opponentName: string;
  /** 相手のアバター・フレーム・ランク（サーバーから） */
  opponent: PublicProfile | null;
  state: GameState;
}

export interface GachaRecord {
  id: string;
  name: string;
  rarity: string;
  isNew: boolean;
}

export type EngineMode = 'rust-wasm' | 'js-legacy';
export type FactionId = 'kingdom' | 'forest' | 'demon' | 'dragon';

export interface PlayerStats {
  matchesPlayed: number;
  wins: number;
  gachaRolls: number;
  cardsPlayed: number;
}

export function computePlayerProgression(stats: PlayerStats): {
  xp: number;
  level: number;
  title: string;
  currentLevelXp: number;
  nextLevelXp: number;
} {
  const xp = stats.wins * 60 + stats.matchesPlayed * 25 + stats.cardsPlayed * 2 + stats.gachaRolls * 5;
  const level = Math.min(20, 1 + Math.floor(xp / 100));
  const titles = [
    '見習い兵',
    '王国の騎士',
    '近衛隊長',
    '城塞将軍',
    '王国英雄',
    '伝説の覇者',
  ];
  const titleIdx = Math.min(titles.length - 1, Math.floor((level - 1) / 3));
  return {
    xp,
    level,
    title: titles[titleIdx],
    currentLevelXp: xp % 100,
    nextLevelXp: 100,
  };
}

export function countClaimableMissions(
  data: LoadedGameData | null,
  stats: PlayerStats,
  ownedSkins: string[],
  unlockedSkills: string[],
  claimedMissions: string[]
): number {
  const missions = data?.economy?.missions || [];
  const progressOf: Record<string, number> = {
    always: 1,
    matches: stats.matchesPlayed,
    wins: stats.wins,
    gachaRolls: stats.gachaRolls,
    skins: ownedSkins.length,
    skills: unlockedSkills.length,
  };
  let count = 0;
  for (const m of missions) {
    if (claimedMissions.includes(m.id)) continue;
    if ((progressOf[m.kind] ?? 0) >= m.goal) count += 1;
  }
  return count;
}

export interface CustomDeckSlot {
  name: string;
  cards: Record<string, number>;
}

/** マイデッキとクラウドの同期のようす（お財布をサーバーに保存しているときだけ動く。デッキ画面に小さく出す） */
export interface DeckSyncStatus {
  status: 'idle' | 'saving' | 'saved' | 'error' | 'conflict';
  message: string | null;
}

export const DECK_CONFLICT_MESSAGE = 'ほかの端末で変わっていたので、サーバーのデッキを読み込みました（この端末の内容は控えに残しました）';

export interface MatchHistoryEntry {
  id: string;
  at: number;
  mode: ModeId;
  playMode: PlayMode;
  stage: string;
  won: boolean;
  turns: number;
  damageDealt: number;
  cardsPlayed: number;
  monstersDefeated: number;
  deckLabel: string;
  log: string[];
}

const STORAGE_KEY = 'castlefield_v2_save_v1';

interface SavedSlice {
  playerName?: string;
  avatarCardType?: string;
  coins?: number;
  points?: number;
  pityCount?: number;
  ownedSkins?: string[];
  gachaHistory?: GachaRecord[];
  selectedCastleSkin?: string;
  selectedSoldierSkin?: string;
  selectedBackSkin?: string;
  selectedIconFrame?: string | null;
  selectedDeckId?: string;
  selectedStageId?: string;
  selectedFactionId?: FactionId;
  customDeck?: Record<string, number>;
  customDecks?: CustomDeckSlot[];
  activeCustomSlot?: number;
  unlockedSkills?: string[];
  quality?: QualityMode;
  muted?: boolean;
  bgmMuted?: boolean;
  volume?: number;
  mulliganEnabled?: boolean;
  reducedMotion?: boolean;
  tutorialSeen?: boolean;
  matchHistory?: MatchHistoryEntry[];
  engineMode?: EngineMode;
  stats?: PlayerStats;
  claimedMissions?: string[];
  walletMode?: WalletMode;
}

function loadSaved(): SavedSlice {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as SavedSlice;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function persistState(s: AppStoreState): void {
  try {
    const payload: SavedSlice = {
      playerName: s.playerName,
      avatarCardType: s.avatarCardType,
      coins: s.coins,
      points: s.points,
      pityCount: s.pityCount,
      ownedSkins: s.ownedSkins,
      gachaHistory: s.gachaHistory,
      selectedCastleSkin: s.selectedCastleSkin,
      selectedSoldierSkin: s.selectedSoldierSkin,
      selectedBackSkin: s.selectedBackSkin,
      selectedIconFrame: s.selectedIconFrame,
      selectedDeckId: s.selectedDeckId,
      selectedStageId: s.selectedStageId,
      selectedFactionId: s.selectedFactionId,
      customDeck: s.customDeck,
      customDecks: s.customDecks,
      activeCustomSlot: s.activeCustomSlot,
      unlockedSkills: s.unlockedSkills,
      quality: s.quality,
      muted: s.muted,
      bgmMuted: s.bgmMuted,
      volume: s.volume,
      mulliganEnabled: s.mulliganEnabled,
      reducedMotion: s.reducedMotion,
      tutorialSeen: s.tutorialSeen,
      matchHistory: s.matchHistory,
      engineMode: s.engineMode,
      stats: s.stats,
      claimedMissions: s.claimedMissions,
      walletMode: s.walletMode,
    };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage quota or private mode failures
  }
}

interface AppStoreState {
  tab: AppTab;
  mode: ModeId;
  playMode: PlayMode;
  cpuLevel: CpuLevel;
  playerName: string;
  avatarCardType: string;
  engineMode: EngineMode;
  onlinePassphrase: string;
  onlineServerUrl: string;
  selectedDeckId: string;
  selectedStageId: string;
  selectedFactionId: FactionId;
  customDeck: Record<string, number>;
  customDecks: CustomDeckSlot[];
  activeCustomSlot: number;
  selectedCastleSkin: string;
  selectedSoldierSkin: string;
  selectedBackSkin: string;
  /** 装備しているアイコンフレーム（shop.json の frame_*）。なければ null */
  selectedIconFrame: string | null;
  quality: QualityMode;
  muted: boolean;
  bgmMuted: boolean;
  volume: number;
  mulliganEnabled: boolean;
  reducedMotion: boolean;
  tutorialSeen: boolean;
  matchHistory: MatchHistoryEntry[];
  coins: number;
  points: number;
  pityCount: number;
  ownedSkins: string[];
  gachaHistory: GachaRecord[];
  unlockedSkills: string[];
  stats: PlayerStats;
  claimedMissions: string[];
  inBattle: boolean;
  walletMode: WalletMode;
  /** お財布の操作の結果の知らせ（失敗の理由・上限など）。画面が出して消す */
  walletMessage: string | null;
  deckSync: DeckSyncStatus;
  /** マイデッキをクラウドと合わせる。start＝起動・切りかえ（読む／初めてなら取り込む）、push＝変えたので送る */
  syncDecks: (trigger?: 'start' | 'push') => Promise<void>;
  rankedTicket: RankedTicket | null;
  /** ページを読み直したあと、合言葉の部屋の元の席へつなぎ直すための鍵（sessionStorage から） */
  casualResume: { token: string; playerId: 'p1' | 'p2'; state: GameState } | null;
  resumeCasualBattle: (r: { token: string; playerId: 'p1' | 'p2'; passphrase: string; state: GameState }) => void;
  rankedSummary: RankedSummary | null;
  /** ホームに戻ったら、ランクマッチの待合室を開く */
  rankedLobbyRequested: boolean;
  data: LoadedGameData | null;
  loading: boolean;
  error: string | null;

  init: () => Promise<void>;
  setTab: (tab: AppTab) => void;
  setMode: (mode: ModeId) => void;
  setPlayMode: (playMode: PlayMode) => void;
  setCpuLevel: (level: CpuLevel) => void;
  setPlayerName: (name: string) => void;
  setAvatarCardType: (cardType: string) => void;
  setEngineMode: (engineMode: EngineMode) => void;
  setOnlinePassphrase: (passphrase: string) => void;
  /** 招待された部屋（URL の ?room= かフレンドの招待）。バトルのタブに「準備OK」の帯を出す */
  invitedRoom: { passphrase: string; label: string } | null;
  /** 届いているフレンド申請の数（招待の通知が15秒ごとに読む。メニューのバッジ） */
  friendRequestCount: number;
  setFriendRequestCount: (n: number) => void;
  setInvitedRoom: (room: { passphrase: string; label: string } | null) => void;
  /** 合言葉対戦の準備をしてバトルのタブへ（フレンドの招待で使う） */
  prepareFriendRoom: (passphrase: string, label: string) => void;
  setOnlineServerUrl: (url: string) => void;
  setSelectedDeckId: (deckId: string) => void;
  setSelectedStageId: (stageId: string) => void;
  setSelectedFactionId: (factionId: FactionId) => void;
  clonePresetToCustomDeck: (presetId: string) => void;
  updateCustomDeckCard: (cardKey: string, delta: number) => void;
  resetCustomDeck: () => void;
  selectCustomSlot: (slot: number) => void;
  renameCustomDeck: (slot: number, name: string) => void;
  importCustomDeck: (cards: Record<string, number>, name?: string) => void;
  setQuality: (q: QualityMode) => void;
  toggleMute: () => void;
  toggleBgmMute: () => void;
  setVolume: (vol: number) => void;
  toggleMulliganEnabled: () => void;
  toggleReducedMotion: () => void;
  markTutorialSeen: () => void;
  resetTutorial: () => void;
  addMatchHistory: (entry: MatchHistoryEntry) => void;
  startBattle: () => void;
  exitBattle: () => void;
  startRankedBattle: (ticket: RankedTicket) => void;
  setRankedSummary: (summary: RankedSummary | null) => void;
  setRankedLobbyRequested: (open: boolean) => void;
  spendCoinsAndRollGacha: (count: 1 | 10) => GachaRecord[] | null;
  buyShopItem: (itemId: string, price: number, usePoints?: boolean) => boolean;
  /** シーズン報酬などで受け取った品を所持品に入れる */
  grantOwnedItems: (itemIds: string[]) => void;
  equipSkin: (kind: 'castle' | 'soldier' | 'back' | 'frame', skinId: string | null) => void;
  toggleSkillNode: (nodeId: string) => void;
  resetSkills: () => void;
  grantRewardCoins: (amount: number) => void;
  recordMatchResult: (won: boolean, cardsPlayed: number) => void;
  claimMissionReward: (missionId: string, rewardCoins: number) => boolean;
  /** サーバーのお財布をこの端末に写す */
  applyWallet: (w: ServerWallet) => void;
  /** お財布をサーバーに切りかえる（端末の所持品を1回だけ移す。コインは移らない） */
  enableServerWallet: () => Promise<{ ok: boolean; reason?: string }>;
  disableServerWallet: () => void;
  /** サーバーのアカウントを消した（または使えなくなった）あとの後始末。端末の写し（コイン・スキン）は残す */
  forgetServerAccount: () => void;
  /** 引き継ぎコードで、この端末を別の端末のゲストにする（お財布はサーバーに切りかえる） */
  redeemTransferCode: (code: string) => Promise<{ ok: boolean; reason?: string }>;
  refreshWallet: () => Promise<void>;
  /** ガチャ（お財布の場所に合わせて、端末かサーバーで引く） */
  rollGacha: (count: 1 | 10) => Promise<GachaRecord[] | null>;
  /** 試合の報酬（ranked はサーバーが決着で渡すので、ここでは読み直すだけ） */
  reportMatchReward: (won: boolean, ranked: boolean) => void;
  setWalletMessage: (msg: string | null) => void;
}

const initial = loadSaved();

// クラウドのデッキの同期（ストアの外に持つ、その場かぎりの状態）
let deckPushTimer: ReturnType<typeof setTimeout> | null = null;
/** 端末でデッキを変えた回数。通信中に変わったら、その結果で端末を上書きしない */
let deckEditSeq = 0;
let deckSyncRunning = false;
let deckSyncQueued: 'start' | 'push' | null = null;
if (initial.muted) {
  soundManager.setMuted(true);
}
if (initial.bgmMuted) {
  soundManager.setBgmMuted(true);
}

export const useAppStore = create<AppStoreState>((set, get) => {
  const savePatch = (patch: Partial<AppStoreState>) => {
    set(patch);
    persistState(get());
  };

  /** マイデッキを変えた：端末に保存し、サーバー保存なら 600ms まとめて送る（端末保存なら送らず、しるしだけ残す） */
  const saveDecks = (patch: Partial<AppStoreState>) => {
    savePatch(patch);
    deckEditSeq += 1;
    markDeckSyncDirty();
    if (get().walletMode !== 'server') return;
    if (deckPushTimer) clearTimeout(deckPushTimer);
    deckPushTimer = setTimeout(() => {
      deckPushTimer = null;
      void get().syncDecks('push');
    }, DECK_PUSH_DELAY_MS);
    set({ deckSync: { status: 'saving', message: null } });
  };

  /** サーバーのデッキを端末に入れる（送るしるしは付けない） */
  const applyCloudDecks = (cloud: CloudDeckSet) => {
    const l = fromCloudDecks(cloud);
    savePatch({ customDecks: l.slots, activeCustomSlot: l.active, customDeck: { ...(l.slots[l.active]?.cards || {}) } });
  };

  const deckFail = (reason: string) =>
    set({ deckSync: { status: 'error', message: `保存できませんでした：${reason}` } });
  const deckSaved = (message: string | null = null) => set({ deckSync: { status: 'saved', message } });
  const reasonOf = (json: unknown) => {
    const r = (json as { reason?: unknown } | null)?.reason;
    return typeof r === 'string' && r ? r : 'サーバーの返事が読めませんでした';
  };

  /** 端末のデッキを取り込んでから、サーバーの内容を端末に入れる（上書きする前に控えをとる） */
  const deckImport = async (userId: string, seq: number) => {
    const { onlineServerUrl, playerName, customDecks, activeCustomSlot } = get();
    backupLocalDecks(customDecks, activeCustomSlot, userId);
    const c = toCloudDecks(customDecks, activeCustomSlot);
    const r = await deckApi.import(onlineServerUrl, playerName, c.active, c.slots);
    const cloud = parseCloudDeckSet(r.json);
    if (!cloud) return deckFail(reasonOf(r.json));
    // 通信中に変えていたら、上書きしない（すぐあとの送信で、取り込みからやり直す。何度送っても同じ）
    if (deckEditSeq !== seq) return;
    applyCloudDecks(cloud);
    writeDeckSyncMeta({ userId, revision: cloud.revision, dirty: false });
    const skipped = (r.json as { skipped?: unknown }).skipped;
    deckSaved(
      typeof skipped === 'number' && skipped > 0
        ? `クラウドに保存済み（空き枠がなく入らなかったデッキ${skipped}個は、この端末の控えに残しました）`
        : null
    );
  };

  /** ほかの端末で変わっていた：端末の内容を控えにとって、サーバーの内容を入れる */
  const deckTakeCloud = (userId: string, cloud: CloudDeckSet) => {
    backupLocalDecks(get().customDecks, get().activeCustomSlot, userId);
    applyCloudDecks(cloud);
    writeDeckSyncMeta({ userId, revision: cloud.revision, dirty: false });
    set({ deckSync: { status: 'conflict', message: DECK_CONFLICT_MESSAGE } });
  };

  const deckPut = async (userId: string, meta: DeckSyncMeta, seq: number) => {
    const { onlineServerUrl, playerName, customDecks, activeCustomSlot } = get();
    const c = toCloudDecks(customDecks, activeCustomSlot);
    const r = await deckApi.put(onlineServerUrl, playerName, c.active, c.slots, meta.revision);
    const out = classifyPutResult(r.status, r.json);
    if (out.kind === 'rejected') return deckFail(out.reason); // 端末の内容はそのまま（未送信のしるしも残す）
    if (out.kind === 'conflict') {
      const g = await deckApi.get(onlineServerUrl, playerName);
      const cloud = parseCloudDeckSet(g.json);
      if (!cloud) return deckFail(reasonOf(g.json));
      return deckTakeCloud(userId, cloud);
    }
    // 送っている間にまた変えていたら、未送信のしるしは残す（待っている送信がもう一度送る）
    const edited = deckEditSeq !== seq;
    writeDeckSyncMeta({ userId, revision: out.set.revision, dirty: edited });
    if (!edited) deckSaved();
  };

  const runDeckSync = async (trigger: 'start' | 'push') => {
    const { onlineServerUrl, playerName } = get();
    const seq = deckEditSeq;
    const userId = await deckApi.whoami(onlineServerUrl, playerName);
    const meta = readDeckSyncMeta();
    const plan = planDeckSync(meta, userId, trigger);
    if (plan === 'import' || !meta) return deckImport(userId, seq);
    if (plan === 'put') return deckPut(userId, meta, seq);
    const r = await deckApi.get(onlineServerUrl, playerName);
    const cloud = parseCloudDeckSet(r.json);
    if (!cloud) return deckFail(reasonOf(r.json));
    if (deckEditSeq !== seq) return; // 読んでいる間に変えた：待っている送信にまかせる
    const now = readDeckSyncMeta() ?? meta;
    switch (decideAfterGet(now, cloud.revision)) {
      case 'none':
        return deckSaved();
      case 'apply':
        applyCloudDecks(cloud);
        writeDeckSyncMeta({ userId, revision: cloud.revision, dirty: false });
        return deckSaved();
      case 'conflict':
        return deckTakeCloud(userId, cloud);
      case 'push':
        return deckPut(userId, now, seq);
      case 'reimport':
        return deckImport(userId, seq);
    }
  };

  return {
    tab: 'battle',
    mode: 'kingdom',
    playMode: 'cpu',
    cpuLevel: 'normal',
    playerName: initial.playerName ?? '王国の領主',
    avatarCardType: initial.avatarCardType ?? 'infantry',
    engineMode: initial.engineMode ?? 'rust-wasm',
    onlinePassphrase: '',
    invitedRoom: null,
    friendRequestCount: 0,
    onlineServerUrl: '',
    selectedDeckId: initial.selectedDeckId ?? 'costBalance',
    selectedStageId: initial.selectedStageId ?? 'meadow',
    selectedFactionId: initial.selectedFactionId ?? 'kingdom',
    customDeck: initial.customDeck ?? {},
    customDecks:
      Array.isArray(initial.customDecks) && initial.customDecks.length === 4
        ? initial.customDecks
        : [
            { name: 'デッキ1', cards: initial.customDeck ?? {} },
            { name: 'デッキ2', cards: {} },
            { name: 'デッキ3', cards: {} },
            { name: 'デッキ4', cards: {} },
          ],
    activeCustomSlot:
      typeof initial.activeCustomSlot === 'number' && initial.activeCustomSlot >= 0 && initial.activeCustomSlot < 4
        ? initial.activeCustomSlot
        : 0,
    selectedCastleSkin: initial.selectedCastleSkin ?? 'castle-blue',
    selectedSoldierSkin: initial.selectedSoldierSkin ?? 'infantry-blue',
    selectedBackSkin: initial.selectedBackSkin ?? 'card-back',
    selectedIconFrame: initial.selectedIconFrame ?? null,
    quality: initial.quality ?? '2d',
    muted: initial.muted ?? false,
    bgmMuted: initial.bgmMuted ?? false,
    volume: typeof initial.volume === 'number' ? initial.volume : 0.75,
    mulliganEnabled: initial.mulliganEnabled ?? false,
    reducedMotion:
      initial.reducedMotion ??
      (typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
        : false),
    tutorialSeen: initial.tutorialSeen ?? false,
    matchHistory: Array.isArray(initial.matchHistory) ? initial.matchHistory.slice(0, 12) : [],
    coins: initial.coins ?? 2400,
    points: initial.points ?? 350,
    pityCount: initial.pityCount ?? 0,
    ownedSkins: initial.ownedSkins ?? ['castle-blue', 'infantry-blue', 'card-back'],
    gachaHistory: initial.gachaHistory ?? [],
    unlockedSkills: initial.unlockedSkills ?? [],
    stats: initial.stats ?? { matchesPlayed: 0, wins: 0, gachaRolls: 0, cardsPlayed: 0 },
    claimedMissions: initial.claimedMissions ?? [],
    inBattle: false,
    walletMode: initial.walletMode ?? 'local',
    walletMessage: null,
    deckSync: { status: 'idle', message: null },
    rankedTicket: null,
    casualResume: null,
    rankedSummary: null,
    rankedLobbyRequested: false,
    data: null,
    loading: true,
    error: null,

    init: async () => {
      try {
        soundManager.setVolume(get().volume);
        soundManager.setMuted(get().muted);
        soundManager.setBgmMuted(get().bgmMuted);
        const data = await loadAllGameData();
        const deckKeys = Object.keys(data.decks || {});
        const savedDeck = get().selectedDeckId;
        const firstDeckKey =
          savedDeck === 'custom' || (savedDeck && deckKeys.includes(savedDeck))
            ? savedDeck
            : deckKeys.includes('costBalance')
              ? 'costBalance'
              : deckKeys[0] || 'balanced';
        const fallbackCards = data.decks?.['costBalance']?.cards || data.decks?.[firstDeckKey]?.cards || {};
        const slotPresets = ['costBalance', 'costAssault', 'costDefense', 'costSpell'];
        const existingCustom = get().customDeck;
        const currentSlots = get().customDecks;
        const seededSlots: CustomDeckSlot[] = [0, 1, 2, 3].map((i) => {
          const cur = currentSlots[i];
          if (cur && Object.keys(cur.cards || {}).length > 0) return cur;
          if (i === 0 && existingCustom && Object.keys(existingCustom).length > 0) {
            return { name: cur?.name || 'デッキ1', cards: { ...existingCustom } };
          }
          const presetKey = slotPresets[i];
          const src = data.decks?.[presetKey]?.cards || fallbackCards;
          return { name: cur?.name || `デッキ${i + 1}`, cards: { ...src } };
        });
        const slotIdx = get().activeCustomSlot;
        const seededCustom = { ...(seededSlots[slotIdx]?.cards || fallbackCards) };
        savePatch({
          data,
          loading: false,
          selectedDeckId: firstDeckKey,
          customDecks: seededSlots,
          customDeck: seededCustom,
        });
      } catch (e) {
        set({ loading: false, error: e instanceof Error ? e.message : String(e) });
      }
    },

    setTab: (tab) => {
      soundManager.play('tap');
      set({ tab });
    },
    setMode: (mode) => {
      soundManager.play('tap');
      set({ mode });
    },
    setPlayMode: (playMode) => {
      soundManager.play('tap');
      set({ playMode });
    },
    setCpuLevel: (cpuLevel) => {
      soundManager.play('tap');
      set({ cpuLevel });
    },
    setPlayerName: (playerName) => {
      const cleaned = playerName.trim() || '王国の領主';
      savePatch({ playerName: cleaned });
    },
    setAvatarCardType: (avatarCardType) => {
      soundManager.play('tap');
      savePatch({ avatarCardType });
    },
    setEngineMode: (engineMode) => {
      soundManager.play('tap');
      savePatch({ engineMode });
    },
    setOnlinePassphrase: (onlinePassphrase) => set({ onlinePassphrase }),
    setInvitedRoom: (invitedRoom) => set({ invitedRoom }),
    setFriendRequestCount: (friendRequestCount) => set({ friendRequestCount }),
    prepareFriendRoom: (passphrase, label) => {
      soundManager.play('tap');
      set({ playMode: 'casual', onlinePassphrase: passphrase, invitedRoom: { passphrase, label }, tab: 'battle' });
    },
    setOnlineServerUrl: (onlineServerUrl) => set({ onlineServerUrl }),
    setSelectedDeckId: (selectedDeckId) => {
      soundManager.play('tap');
      savePatch({ selectedDeckId });
    },
    setSelectedStageId: (selectedStageId) => {
      soundManager.play('tap');
      savePatch({ selectedStageId });
    },
    setSelectedFactionId: (selectedFactionId) => {
      soundManager.play('tap');
      savePatch({ selectedFactionId });
    },
    clonePresetToCustomDeck: (presetId) => {
      const decks = get().data?.decks || {};
      const src = decks[presetId]?.cards;
      if (!src) return;
      soundManager.play('tap');
      const idx = get().activeCustomSlot;
      const nextSlots = get().customDecks.map((s, i) => (i === idx ? { ...s, cards: { ...src } } : s));
      saveDecks({ customDecks: nextSlots, customDeck: { ...src }, selectedDeckId: 'custom' });
    },
    updateCustomDeckCard: (cardKey, delta) => {
      const next = { ...get().customDeck };
      const cur = next[cardKey] ?? 0;
      const updated = Math.max(0, Math.min(6, cur + delta));
      if (updated === 0) delete next[cardKey];
      else next[cardKey] = updated;
      soundManager.play('tap');
      const idx = get().activeCustomSlot;
      const nextSlots = get().customDecks.map((s, i) => (i === idx ? { ...s, cards: next } : s));
      saveDecks({ customDecks: nextSlots, customDeck: next, selectedDeckId: 'custom' });
    },
    resetCustomDeck: () => {
      const decks = get().data?.decks || {};
      const slotPresets = ['costBalance', 'costAssault', 'costDefense', 'costSpell'];
      const idx = get().activeCustomSlot;
      const base = decks[slotPresets[idx]]?.cards || decks['costBalance']?.cards || Object.values(decks)[0]?.cards || {};
      soundManager.play('tap');
      const nextSlots = get().customDecks.map((s, i) => (i === idx ? { ...s, cards: { ...base } } : s));
      saveDecks({ customDecks: nextSlots, customDeck: { ...base }, selectedDeckId: 'custom' });
    },
    selectCustomSlot: (slot) => {
      const idx = Math.max(0, Math.min(3, slot));
      const slots = get().customDecks;
      const picked = slots[idx]?.cards || {};
      soundManager.play('tap');
      if (idx === get().activeCustomSlot) savePatch({ customDeck: { ...picked }, selectedDeckId: 'custom' });
      else saveDecks({ activeCustomSlot: idx, customDeck: { ...picked }, selectedDeckId: 'custom' });
    },
    renameCustomDeck: (slot, name) => {
      const idx = Math.max(0, Math.min(3, slot));
      const cleaned = name.slice(0, 14);
      const nextSlots = get().customDecks.map((s, i) =>
        i === idx ? { ...s, name: cleaned || `デッキ${idx + 1}` } : s
      );
      saveDecks({ customDecks: nextSlots });
    },
    importCustomDeck: (cards, name) => {
      soundManager.play('tap');
      const idx = get().activeCustomSlot;
      const nextCards = { ...cards };
      const cleanedName = name?.trim().slice(0, 14);
      const nextSlots = get().customDecks.map((s, i) =>
        i === idx ? { name: cleanedName || s.name || `デッキ${idx + 1}`, cards: nextCards } : s
      );
      saveDecks({ customDecks: nextSlots, customDeck: nextCards, selectedDeckId: 'custom' });
    },
    setQuality: (quality) => {
      soundManager.play('tap');
      savePatch({ quality });
    },
    toggleMute: () => {
      const next = !get().muted;
      soundManager.setMuted(next);
      savePatch({ muted: next });
    },
    toggleBgmMute: () => {
      const next = !get().bgmMuted;
      soundManager.setBgmMuted(next);
      savePatch({ bgmMuted: next });
    },
    setVolume: (vol) => {
      const clamped = Math.max(0, Math.min(1, vol));
      soundManager.setVolume(clamped);
      savePatch({ volume: clamped });
    },
    toggleMulliganEnabled: () => {
      soundManager.play('tap');
      savePatch({ mulliganEnabled: !get().mulliganEnabled });
    },
    toggleReducedMotion: () => {
      soundManager.play('tap');
      savePatch({ reducedMotion: !get().reducedMotion });
    },
    markTutorialSeen: () => {
      if (!get().tutorialSeen) savePatch({ tutorialSeen: true });
    },
    resetTutorial: () => {
      soundManager.play('tap');
      savePatch({ tutorialSeen: false });
    },
    addMatchHistory: (entry) => {
      const next = [entry, ...get().matchHistory].slice(0, 12);
      savePatch({ matchHistory: next });
    },
    startBattle: () => {
      soundManager.play('deploy');
      set({ inBattle: true });
    },
    startRankedBattle: (ticket) => {
      soundManager.play('deploy');
      set({ rankedTicket: ticket, playMode: 'ranked', inBattle: true });
    },
    resumeCasualBattle: (r) => {
      set({
        playMode: 'casual',
        onlinePassphrase: r.passphrase,
        casualResume: { token: r.token, playerId: r.playerId, state: r.state },
        inBattle: true,
        tab: 'battle',
      });
    },
    setRankedSummary: (rankedSummary) => set({ rankedSummary }),
    setRankedLobbyRequested: (rankedLobbyRequested) => set({ rankedLobbyRequested }),
    exitBattle: () => {
      soundManager.play('tap');
      // 自分から出たので、読み直してもその部屋にはつなぎ直さない
      clearOnlineRoom();
      set({ inBattle: false, tab: 'battle', rankedTicket: null, casualResume: null });
    },

    spendCoinsAndRollGacha: (count) => {
      const { coins, pityCount, data, ownedSkins, gachaHistory, stats } = get();
      if (!data) return null;
      // data/gacha.json の決まりで引く（サーバーの gacha.rs と同じ手順。web/src/engine/gachaRules.ts）
      const rules = parseGachaRules(data.gacha);
      const cost = count === 10 ? rules.costTen : rules.costSingle;
      if (coins < cost) return null;
      const pool = gachaPool(data.shop, rules);
      if (pool.length === 0) return null;

      const rolled = rollMany(rules, pool, Math.random, pityCount, count);
      const currentPity = rolled.pity;
      const nextOwned = new Set(ownedSkins);
      let bonusPoints = 0;
      const results: GachaRecord[] = rolled.items.map((picked) => {
        const rarity = picked.rarity || 'common';
        const isNew = !nextOwned.has(picked.id);
        if (isNew) nextOwned.add(picked.id);
        else bonusPoints += rules.duplicatePoints[rarity] ?? 0;
        return { id: picked.id, name: picked.name || picked.id, rarity, isNew };
      });

      soundManager.play('coin');
      savePatch({
        coins: coins - cost,
        points: get().points + bonusPoints,
        pityCount: currentPity,
        ownedSkins: Array.from(nextOwned),
        gachaHistory: [...results, ...gachaHistory].slice(0, 40),
        stats: { ...stats, gachaRolls: stats.gachaRolls + count },
      });
      return results;
    },

    grantOwnedItems: (itemIds) => {
      const owned = get().ownedSkins;
      const add = itemIds.filter((id) => !owned.includes(id));
      if (add.length) savePatch({ ownedSkins: [...owned, ...add] });
    },
    buyShopItem: (itemId, price, usePoints = false) => {
      if (get().walletMode === 'server') {
        const { onlineServerUrl, playerName } = get();
        economyApi
          .buy(onlineServerUrl, playerName, itemId, usePoints)
          .then((r) => {
            if (r.ok) {
              soundManager.play('coin');
              get().applyWallet(r.wallet);
            } else set({ walletMessage: r.reason });
          })
          .catch((e) => set({ walletMessage: e instanceof Error ? e.message : String(e) }));
        return true;
      }
      const { coins, points, ownedSkins, data } = get();
      if (ownedSkins.includes(itemId)) return false;
      // 値段は画面から渡された数ではなく、サーバーと同じ決まりで決め直す（gachaRules.ts の shopPrice）。
      // コインで買えない品（price が null）も、ポイントなら交換できる。ランク報酬はどちらでも手に入らない
      const shopItems = (data?.shop as { items?: Record<string, { price?: number | null; rarity?: string; rankReward?: unknown }> } | undefined)?.items;
      const item = shopItems && !Array.isArray(shopItems) ? shopItems[itemId] : undefined;
      if (!item) return false;
      const real = shopPrice(item, parseGachaRules(data?.gacha), usePoints);
      if (real === null) return false;
      price = real;
      if (usePoints) {
        if (points < price) return false;
        soundManager.play('coin');
        savePatch({ points: points - price, ownedSkins: [...ownedSkins, itemId] });
        return true;
      }
      if (coins < price) return false;
      soundManager.play('coin');
      savePatch({ coins: coins - price, ownedSkins: [...ownedSkins, itemId] });
      return true;
    },

    equipSkin: (kind, skinId) => {
      soundManager.play('tap');
      if (kind === 'frame') {
        // 持っていないフレームは付けられない（null は外す）
        if (skinId === null || get().ownedSkins.includes(skinId)) savePatch({ selectedIconFrame: skinId });
        return;
      }
      if (skinId === null) return;
      if (kind === 'castle') savePatch({ selectedCastleSkin: skinId });
      if (kind === 'soldier') savePatch({ selectedSoldierSkin: skinId });
      if (kind === 'back') savePatch({ selectedBackSkin: skinId });
    },

    toggleSkillNode: (nodeId) => {
      const { unlockedSkills } = get();
      soundManager.play('tap');
      if (unlockedSkills.includes(nodeId)) {
        savePatch({ unlockedSkills: unlockedSkills.filter((id) => id !== nodeId) });
      } else if (unlockedSkills.length < 12) {
        savePatch({ unlockedSkills: [...unlockedSkills, nodeId] });
      }
    },

    resetSkills: () => {
      soundManager.play('tap');
      savePatch({ unlockedSkills: [] });
    },

    grantRewardCoins: (amount) => {
      savePatch({ coins: get().coins + amount });
    },

    recordMatchResult: (won, cardsPlayed) => {
      const st = get().stats;
      savePatch({
        stats: {
          matchesPlayed: st.matchesPlayed + 1,
          wins: st.wins + (won ? 1 : 0),
          gachaRolls: st.gachaRolls,
          cardsPlayed: st.cardsPlayed + cardsPlayed,
        },
      });
    },

    claimMissionReward: (missionId, rewardCoins) => {
      if (get().walletMode === 'server') {
        const { onlineServerUrl, playerName } = get();
        economyApi
          .mission(onlineServerUrl, playerName, missionId)
          .then((r) => {
            if (r.ok) {
              soundManager.play('coin');
              get().applyWallet(r);
            } else set({ walletMessage: r.reason });
          })
          .catch((e) => set({ walletMessage: e instanceof Error ? e.message : String(e) }));
        return true;
      }
      const claimed = get().claimedMissions;
      if (claimed.includes(missionId)) return false;
      soundManager.play('coin');
      savePatch({
        coins: get().coins + rewardCoins,
        claimedMissions: [...claimed, missionId],
      });
      return true;
    },

    applyWallet: (w) => {
      savePatch({
        coins: w.coins,
        points: w.points,
        pityCount: w.pityCount,
        ownedSkins: w.ownedSkins,
        claimedMissions: w.claimedMissions,
        // サーバーの所持品にないフレームは外す（端末だけで持っていたものは移らない）
        selectedIconFrame: get().selectedIconFrame && w.ownedSkins.includes(get().selectedIconFrame as string) ? get().selectedIconFrame : null,
      });
    },

    enableServerWallet: async () => {
      const { onlineServerUrl, playerName, ownedSkins } = get();
      try {
        const m = await economyApi.migrate(onlineServerUrl, playerName, ownedSkins);
        const w = m.ok ? m : await economyApi.wallet(onlineServerUrl, playerName);
        if (!w.ok) return { ok: false, reason: w.reason };
        get().applyWallet(w);
        savePatch({ walletMode: 'server' });
        void get().syncDecks('start');
        return { ok: true };
      } catch (e) {
        return { ok: false, reason: e instanceof Error ? e.message : String(e) };
      }
    },

    redeemTransferCode: async (code) => {
      const { onlineServerUrl } = get();
      try {
        const r = await transferApi.redeem(onlineServerUrl, code.trim());
        if (!r.ok) return { ok: false, reason: r.reason || '引き継げませんでした' };
        savePatch({ walletMode: 'server', rankedSummary: null, ...(r.name ? { playerName: r.name } : {}) });
        await get().refreshWallet();
        void get().syncDecks('start');
        return { ok: true };
      } catch (e) {
        return { ok: false, reason: e instanceof Error ? e.message : String(e) };
      }
    },

    disableServerWallet: () => {
      // 端末のお財布に戻す（今の写しから続ける。サーバーの値はそのまま残る）
      if (deckPushTimer) clearTimeout(deckPushTimer);
      deckPushTimer = null;
      savePatch({ walletMode: 'local', deckSync: { status: 'idle', message: null } });
    },

    forgetServerAccount: () => {
      clearIdentity();
      savePatch({ walletMode: 'local', rankedSummary: null, friendRequestCount: 0 });
    },

    refreshWallet: async () => {
      if (get().walletMode !== 'server') return;
      const { onlineServerUrl, playerName } = get();
      try {
        const w = await economyApi.wallet(onlineServerUrl, playerName);
        if (w.ok) get().applyWallet(w);
      } catch {
        // つながらないときは、写しのまま
      }
    },

    rollGacha: async (count) => {
      if (get().walletMode !== 'server') return get().spendCoinsAndRollGacha(count);
      const { onlineServerUrl, playerName } = get();
      try {
        const r = await economyApi.gacha(onlineServerUrl, playerName, count);
        if (!r.ok) {
          set({ walletMessage: r.reason });
          return null;
        }
        soundManager.play('coin');
        get().applyWallet(r.wallet);
        const st = get().stats;
        savePatch({
          gachaHistory: [...r.results, ...get().gachaHistory].slice(0, 40),
          stats: { ...st, gachaRolls: st.gachaRolls + count },
        });
        return r.results;
      } catch (e) {
        set({ walletMessage: e instanceof Error ? e.message : String(e) });
        return null;
      }
    },

    reportMatchReward: (won, ranked) => {
      const { walletMode, data, onlineServerUrl, playerName } = get();
      if (walletMode !== 'server') {
        // 端末のお財布：data/v2/economy.json の報酬
        const r = data?.economy?.matchReward;
        get().grantRewardCoins(won ? (r?.win ?? 150) : (r?.loss ?? 40));
        return;
      }
      if (ranked) {
        void get().refreshWallet();
        return;
      }
      economyApi
        .matchReward(onlineServerUrl, playerName, won)
        .then((r) => {
          if (!r.ok) {
            set({ walletMessage: r.reason });
            return;
          }
          get().applyWallet(r);
          if (!r.granted) set({ walletMessage: '今日の対戦報酬は上限に達しました（ランクマッチの報酬は上限なし）' });
        })
        .catch(() => set({ walletMessage: 'サーバーにつながらず、報酬を受け取れませんでした' }));
    },

    setWalletMessage: (walletMessage) => set({ walletMessage }),

    syncDecks: async (trigger = 'start') => {
      if (get().walletMode !== 'server') return; // 端末保存のときは通信しない
      if (deckSyncRunning) {
        // 動いている同期が終わったら、もう一度（start は push も含む：未送信があれば送る）
        deckSyncQueued = deckSyncQueued === 'start' || trigger === 'start' ? 'start' : 'push';
        return;
      }
      deckSyncRunning = true;
      set({ deckSync: { status: 'saving', message: null } });
      try {
        await runDeckSync(trigger);
      } catch (e) {
        // つながらない：端末で続ける。次に変えたとき・次の起動でまた送る
        deckFail(e instanceof Error ? `${e.message}（この端末には残っています）` : String(e));
      } finally {
        deckSyncRunning = false;
        const q = deckSyncQueued;
        deckSyncQueued = null;
        if (q && !deckPushTimer) void get().syncDecks(q);
      }
    },
  };
});
