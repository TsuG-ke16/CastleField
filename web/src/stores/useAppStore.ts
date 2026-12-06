import { gachaPool, parseGachaRules, rollMany, shopPrice } from '../engine/gachaRules';
import { clearOnlineRoom } from '../engine/onlineResume';
import { create } from 'zustand';
import type { AppTab, CpuLevel, LoadedGameData, ModeId, PlayMode, QualityMode } from '../engine/types';
import { trimPlayerName } from '../engine/nameRules';
import { loadAllGameData } from '../engine/dataLoader';
import { soundManager } from '../audio/soundManager';
import type { PublicProfile, RankedSummary } from '../engine/rankedClient';
import { economyApi, progressApi, type PeriodMissionsView, type ServerProgress, type ServerWallet } from '../engine/economyClient';
import { DEFAULT_PROGRESSION, localMatchXp, resolveProgressionView, type CachedServerProgress, type LocalMatchXp, type ProgressionView } from '../engine/progression';
import { countClaimable } from '../engine/walletView';
import { EQUIP_KIND_TO_SLOT, localEquipmentToServerSlots, serverEquippedToLocal, serverItemFor } from '../engine/seatCosmetics';
import { clearIdentity, loadIdentity, transferApi } from '../engine/rankedClient';
import {
  DECK_SLOT_PRESETS,
  markPresetSlots,
  sameLocalDecks,
  type DeckBackupEntry,
  type DeckRules,
  type DeckSyncStatus,
  type LocalDecks,
} from '../engine/deckSync';
import { deckApiFor } from '../engine/deckSyncClient';
import { createDeckSync } from '../engine/deckSyncRunner';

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
  /** ページを読み直したあと、続いている試合へつなぎ直すために作った（試合の前の経験値が分からない） */
  resumed?: boolean;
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

/**
 * 画面に出すプレイヤーレベル。サーバー保存の人は最後に受け取ったサーバーの値（無ければ「Lv.–」。端末の値には落とさない）、
 * 端末保存の人は端末の戦績から同じ式（data/progression.json）で計算する
 */
export function resolveProgression(s: Pick<AppStoreState, 'data' | 'stats' | 'walletMode' | 'serverProgress' | 'onlineServerUrl'>): ProgressionView {
  return resolveProgressionView(s.data?.progression ?? DEFAULT_PROGRESSION, {
    walletMode: s.walletMode,
    cached: s.serverProgress,
    userId: s.walletMode === 'server' ? (loadIdentity(s.onlineServerUrl)?.userId ?? null) : null,
    stats: s.stats,
  });
}

/** レベルの読み直し（refreshProgress）の番号と、実行中の1本。古い返事が新しい値を上書きしないために使う */
let progressSeq = 0;
let progressInflight: Promise<void> | null = null;
let progressAgain = false;

/** メニュー・ナビ・ホームのバッジ用：1回きり＋期間つき（サーバー保存のときだけ）の受取可の数 */
export function countAllClaimable(s: Pick<AppStoreState, 'data' | 'stats' | 'ownedSkins' | 'unlockedSkills' | 'claimedMissions' | 'walletMode' | 'periodMissions'>): number {
  const once = countClaimableMissions(s.data, s.stats, s.ownedSkins, s.unlockedSkills, s.claimedMissions);
  const pm = s.walletMode === 'server' ? s.periodMissions : null;
  return once + (pm ? countClaimable([pm.daily, pm.weekly, pm.season]) : 0);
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
  /** 見本のまま（data/decks.json のキー）。手で変えたら外す。クラウドの同期は、使用中でない見本の枠を送らない */
  preset?: string;
}

/** 手で変えた枠：見本の印を外す */
function edited(slot: CustomDeckSlot, patch: Partial<CustomDeckSlot>): CustomDeckSlot {
  const { preset: _preset, ...rest } = slot;
  return { ...rest, ...patch };
}

export type { DeckSyncStatus } from '../engine/deckSync';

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
  /** 最後に受け取ったサーバーのレベル（userId つき。ちらつかないように端末に残す） */
  serverProgress?: CachedServerProgress | null;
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

/** マイデッキの欄（書いてよいのは、デッキを変える・入れかえる操作だけ） */
const DECK_FIELDS = ['customDeck', 'customDecks', 'activeCustomSlot'] as const;

/**
 * 端末に保存する。マイデッキの欄は decksFromMemory のときだけこのタブのメモリから書き、それ以外は端末に今ある値のまま書く
 * （デッキ以外の保存で、ほかのタブが書いた新しいデッキを、このタブの古いデッキで上書きしないように）
 */
function persistState(s: AppStoreState, decksFromMemory: boolean): void {
  try {
    let decks: Pick<SavedSlice, 'customDeck' | 'customDecks' | 'activeCustomSlot'> = {
      customDeck: s.customDeck,
      customDecks: s.customDecks,
      activeCustomSlot: s.activeCustomSlot,
    };
    if (!decksFromMemory) {
      const stored = loadSaved();
      if (Array.isArray(stored.customDecks) && stored.customDecks.length === 4) {
        decks = { customDeck: stored.customDeck, customDecks: stored.customDecks, activeCustomSlot: stored.activeCustomSlot };
      }
    }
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
      ...decks,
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
      serverProgress: s.serverProgress,
    };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage quota or private mode failures
  }
}

/** マイデッキの欄だけを書く（端末に今ある保存を読み、デッキの3つの欄だけを入れかえる） */
function persistDecksOnly(decks: Pick<SavedSlice, 'customDeck' | 'customDecks' | 'activeCustomSlot'>): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...loadSaved(), ...decks }));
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
  /** サーバー保存のとき：最後に受け取ったサーバーのレベル・経験値・称号（userId つきで端末に保存。userId が違えば使わない） */
  serverProgress: CachedServerProgress | null;
  /** サーバー保存のとき：受け取れるレベル報酬（メモリだけ） */
  levelRewards: ServerProgress['rewards'];
  /** レベル報酬の受け取りを送っている間（二重送信しない） */
  claimingLevel: boolean;
  /** サーバー保存のとき：お財布の戦績（試合数・勝ち数。プロフィールの勝率） */
  serverRecord: { matches: number; wins: number } | null;
  /** 端末保存：直前の試合の経験値（記録した時点のもの。結果画面が出す） */
  lastLocalMatchXp: LocalMatchXp | null;
  /** お財布の操作の結果の知らせ（失敗の理由・上限など）。画面が出して消す */
  walletMessage: string | null;
  deckSync: DeckSyncStatus;
  /** マイデッキをクラウドと合わせる。start＝起動・切りかえ（読む／初めてなら取り込む）、push＝変えたので送る */
  syncDecks: (trigger?: 'start' | 'push') => Promise<void>;
  /** ほかのタブが localStorage を書いた（storage イベント） */
  deckStorageChanged: (key: string | null) => void;
  /** ページを閉じる前に、待っているデッキの送信を送る */
  flushDecksOnHide: () => void;
  /** bfcache から戻った（pageshow persisted） */
  resumeDecksOnShow: () => void;
  /** 使用中の枠から、data/cards.json にないカードを外す（押したときだけ） */
  removeUnknownCards: () => void;
  /** デッキの控え（ふつう・競合。新しい順） */
  listDeckBackups: () => DeckBackupEntry[];
  /** 控えに戻す（ふつうの編集として扱い、同期される。戻す前の今の内容も控えにとる） */
  restoreDeckBackup: (key: string) => 'ok' | 'gone' | 'full';
  rankedTicket: RankedTicket | null;
  /** ページを読み直したあと、合言葉の部屋の元の席へつなぎ直すための鍵（sessionStorage から） */
  /** reloaded：ページを読み直したあとのつなぎ直し（「もう1回」の作り直しではない。試合の前の経験値が分からない） */
  casualResume: { token: string; playerId: 'p1' | 'p2'; state: GameState; reloaded?: boolean } | null;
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
  /** 「サーバーに保存する」に切りかえた直後だけ：端末の今の装備をまとめてサーバーに送る（断られた品は黙って無視） */
  syncEquipmentToServer: () => Promise<void>;
  /** サーバー保存のとき：サーバーの装備を端末の装備にする（起動時・引き継ぎ直後。サーバーが正） */
  loadEquipmentFromServer: () => Promise<void>;
  toggleSkillNode: (nodeId: string) => void;
  resetSkills: () => void;
  grantRewardCoins: (amount: number) => void;
  recordMatchResult: (won: boolean, cardsPlayed: number) => void;
  /** 記録済みの試合の経験値（lastLocalMatchXp）を、今の戦績から出し直す（読み直しのあと、記録済みの決着の結果画面を出すとき） */
  recallLocalMatchXp: (won: boolean) => void;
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
  /** サーバー保存のとき：サーバーのレベルを読み直す（起動時・試合のあと） */
  refreshProgress: () => Promise<void>;
  /** サーバー保存のとき：受け取れるレベル報酬を全部受け取る（コインはサーバーの値を写す） */
  claimLevelRewards: () => Promise<{ ok: boolean; coinsGained?: number; reason?: string }>;
  /** 期間つきのミッション（サーバー保存のときだけ。メモリだけで、端末には残さない） */
  periodMissions: PeriodMissionsView | null;
  /** 読み込みの状態。error のときは periodMissionsError に理由 */
  periodMissionsStatus: 'idle' | 'loading' | 'error';
  periodMissionsError: string | null;
  loadPeriodMissions: () => Promise<{ ok: boolean; reason?: string }>;
  setPeriodMissions: (v: PeriodMissionsView | null) => void;
  /** サーバーが返したコインの値をそのまま写す */
  setServerCoins: (coins: number) => void;
  /** ガチャ（お財布の場所に合わせて、端末かサーバーで引く） */
  rollGacha: (count: 1 | 10) => Promise<GachaRecord[] | null>;
  /** 試合の報酬（ranked はサーバーが決着で渡すので、ここでは読み直すだけ） */
  reportMatchReward: (won: boolean, ranked: boolean) => void;
  setWalletMessage: (msg: string | null) => void;
}

const initial = loadSaved();

/** 枠 i の見本デッキのカード（起動時に空の枠へ入れるもの。見本がなければバランス・最初のデッキ） */
function slotPresetCards(data: LoadedGameData, i: number): Record<string, number> | null {
  const decks = data.decks || {};
  return decks[DECK_SLOT_PRESETS[i]]?.cards || decks['costBalance']?.cards || Object.values(decks)[0]?.cards || null;
}

if (initial.muted) {
  soundManager.setMuted(true);
}
if (initial.bgmMuted) {
  soundManager.setBgmMuted(true);
}

/** サーバーへの装備の送信は1本の列で順に行う（あとから積んだものが最後に効く） */
let equipChain: Promise<unknown> = Promise.resolve();
function enqueueEquip(get: () => AppStoreState, slot: string, itemId: string | null): void {
  equipChain = equipChain
    .then(() => {
      const { onlineServerUrl, playerName } = get();
      return economyApi.equip(onlineServerUrl, playerName, slot, itemId);
    })
    .catch(() => undefined);
}

export const useAppStore = create<AppStoreState>((set, get) => {
  /** 変えて端末に保存する。マイデッキの欄を含むときだけ、デッキもメモリから書く（含むのは saveDecks・同期の入れかえ・起動の手入れ） */
  const savePatch = (patch: Partial<AppStoreState>) => {
    set(patch);
    persistState(
      get(),
      DECK_FIELDS.some((k) => k in patch)
    );
  };

  // マイデッキとクラウドのデッキの同期（お財布をサーバーに保存しているときだけ。流れは engine/deckSyncRunner.ts）
  const deckSyncer = createDeckSync({
    storage: typeof localStorage !== 'undefined' ? localStorage : null,
    api: deckApiFor(() => get().onlineServerUrl),
    loadIdentity: () => loadIdentity(get().onlineServerUrl),
    isServerMode: () => get().walletMode === 'server',
    rules: (): DeckRules | null => {
      const d = get().data;
      if (!d) return null;
      return {
        knownCards: new Set(Object.keys(d.cards || {})),
        presets: DECK_SLOT_PRESETS.map((_, i) => slotPresetCards(d, i)),
      };
    },
    getLocal: (): LocalDecks => ({ active: get().activeCustomSlot, slots: get().customDecks }),
    readStoredLocal: (): LocalDecks | null => {
      const saved = loadSaved();
      if (!Array.isArray(saved.customDecks) || saved.customDecks.length !== 4) return null;
      const a = saved.activeCustomSlot;
      return { active: typeof a === 'number' && a >= 0 && a < 4 ? a : 0, slots: saved.customDecks };
    },
    setLocal: (next) => {
      const decks = {
        customDecks: next.slots,
        activeCustomSlot: next.active,
        customDeck: { ...(next.slots[next.active]?.cards || {}) },
      };
      set(decks);
      // デッキの欄だけを書く：同期の入れかえ・書き戻しで、ほかのタブが書いたデッキ以外の値（コイン・戦績など）を巻き戻さない
      persistDecksOnly(decks);
    },
    reloadLocal: () => {
      const saved = loadSaved();
      if (!Array.isArray(saved.customDecks) || saved.customDecks.length !== 4) return;
      const active =
        typeof saved.activeCustomSlot === 'number' && saved.activeCustomSlot >= 0 && saved.activeCustomSlot < 4
          ? saved.activeCustomSlot
          : 0;
      // ほかのタブがすでに保存した内容なので、書き戻さない
      set({ customDecks: saved.customDecks, activeCustomSlot: active, customDeck: { ...(saved.customDecks[active]?.cards || {}) } });
    },
    setStatus: (deckSync) => set({ deckSync }),
    now: () => Date.now(),
    lock:
      typeof navigator !== 'undefined' && navigator.locks
        ? <T,>(fn: () => Promise<T>) => navigator.locks.request('castlefield-deck-sync', fn) as Promise<T>
        : undefined,
  });

  /** マイデッキを変えた：系譜の印を付けてから端末に保存し、サーバー保存なら 600ms まとめて送る（端末保存なら送らない） */
  const saveDecks = (patch: Partial<AppStoreState>) => {
    deckSyncer.noteEdit();
    savePatch(patch);
  };

  /** サーバーのレベルの返事を、store と端末に写す（userId つき） */
  const applyServerProgress = (r: ServerProgress) => {
    const userId = loadIdentity(get().onlineServerUrl)?.userId;
    set({ levelRewards: r.rewards });
    if (!userId) return;
    savePatch({
      serverProgress: { userId, xp: r.xp, level: r.level, xpIntoLevel: r.xpIntoLevel, xpForNext: r.xpForNext, maxed: r.maxed, title: r.title },
    });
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
    serverProgress: initial.walletMode === 'server' ? (initial.serverProgress ?? null) : null,
    levelRewards: [],
    claimingLevel: false,
    serverRecord: null,
    lastLocalMatchXp: null,
    periodMissions: null,
    periodMissionsStatus: 'idle',
    periodMissionsError: null,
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
        // 読み込みのあいだに、ほかのタブがデッキを書いたかもしれない：端末に今ある値から作る
        const nowSaved = loadSaved();
        const storedOk = Array.isArray(nowSaved.customDecks) && nowSaved.customDecks.length === 4;
        const existingCustom = storedOk ? (nowSaved.customDeck ?? {}) : get().customDeck;
        const currentSlots = storedOk ? nowSaved.customDecks! : get().customDecks;
        const storedActive = nowSaved.activeCustomSlot;
        const slotIdx =
          storedOk && typeof storedActive === 'number' && storedActive >= 0 && storedActive < 4 ? storedActive : get().activeCustomSlot;
        const seededSlots: CustomDeckSlot[] = [0, 1, 2, 3].map((i) => {
          const cur = currentSlots[i];
          if (cur && Object.keys(cur.cards || {}).length > 0) return cur;
          if (i === 0 && existingCustom && Object.keys(existingCustom).length > 0) {
            return { name: cur?.name || 'デッキ1', cards: { ...existingCustom } };
          }
          // 見本（印を付ける。クラウドの同期は、使用中でない見本の枠を送らない）
          const preset = slotPresetCards(data, i);
          const name = cur?.name || `デッキ${i + 1}`;
          return preset && name === `デッキ${i + 1}`
            ? { name, cards: { ...preset }, preset: DECK_SLOT_PRESETS[i] }
            : { name, cards: { ...(preset || fallbackCards) } };
        });
        // 前の保存（印がない）：名前もカードも見本と同じ枠に印を付ける
        const markedSlots = markPresetSlots(seededSlots, DECK_SLOT_PRESETS.map((_, i) => slotPresetCards(data, i)));
        const seededCustom = { ...(markedSlots[slotIdx]?.cards || fallbackCards) };
        const decksChanged =
          !storedOk ||
          !sameLocalDecks({ active: slotIdx, slots: markedSlots }, { active: slotIdx, slots: nowSaved.customDecks! });
        if (decksChanged) {
          // 見本を入れた・印を直した：デッキを書く（系譜の印を付けてから）
          deckSyncer.noteWrite();
          savePatch({
            data,
            loading: false,
            selectedDeckId: firstDeckKey,
            customDecks: markedSlots,
            activeCustomSlot: slotIdx,
            customDeck: seededCustom,
          });
        } else {
          set({ customDecks: markedSlots, activeCustomSlot: slotIdx, customDeck: seededCustom });
          savePatch({ data, loading: false, selectedDeckId: firstDeckKey });
        }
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
      const cleaned = trimPlayerName(playerName) || '王国の領主';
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
      const nextSlots = get().customDecks.map((s, i) => (i === idx ? edited(s, { cards: { ...src } }) : s));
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
      const nextSlots = get().customDecks.map((s, i) => (i === idx ? edited(s, { cards: next }) : s));
      saveDecks({ customDecks: nextSlots, customDeck: next, selectedDeckId: 'custom' });
    },
    resetCustomDeck: () => {
      const data = get().data;
      const idx = get().activeCustomSlot;
      const base = (data && slotPresetCards(data, idx)) || {};
      soundManager.play('tap');
      // 初期に戻す＝見本に戻す。名前も「デッキN」なら見本の印を付ける（送らない）
      const nextSlots = get().customDecks.map((s, i) => {
        if (i !== idx) return s;
        const plain = edited(s, { cards: { ...base } });
        return plain.name === `デッキ${idx + 1}` ? { ...plain, preset: DECK_SLOT_PRESETS[idx] } : plain;
      });
      saveDecks({ customDecks: nextSlots, customDeck: { ...base }, selectedDeckId: 'custom' });
    },
    selectCustomSlot: (slot) => {
      const idx = Math.max(0, Math.min(3, slot));
      const slots = get().customDecks;
      const picked = slots[idx]?.cards || {};
      soundManager.play('tap');
      if (idx === get().activeCustomSlot) {
        // デッキは変えない（選び直しただけ）：デッキの欄は書かない
        set({ customDeck: { ...picked } });
        savePatch({ selectedDeckId: 'custom' });
      } else saveDecks({ activeCustomSlot: idx, customDeck: { ...picked }, selectedDeckId: 'custom' });
    },
    renameCustomDeck: (slot, name) => {
      const idx = Math.max(0, Math.min(3, slot));
      const cleaned = name.slice(0, 14);
      const nextSlots = get().customDecks.map((s, i) =>
        i === idx ? edited(s, { name: cleaned || `デッキ${idx + 1}` }) : s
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
        casualResume: { token: r.token, playerId: r.playerId, state: r.state, reloaded: true },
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
      // サーバー保存のときは、対戦の相手にも見せるためサーバーにも送る（既定の品は外す。断られたら黙って無視）
      const sendToServer = () => {
        if (get().walletMode !== 'server') return;
        const slot = EQUIP_KIND_TO_SLOT[kind];
        enqueueEquip(get, slot, serverItemFor(get().data, slot, skinId));
      };
      if (kind === 'frame') {
        // 持っていないフレームは付けられない（null は外す）
        if (skinId === null || get().ownedSkins.includes(skinId)) {
          savePatch({ selectedIconFrame: skinId });
          sendToServer();
        }
        return;
      }
      if (skinId === null) return;
      if (kind === 'castle') savePatch({ selectedCastleSkin: skinId });
      if (kind === 'soldier') savePatch({ selectedSoldierSkin: skinId });
      if (kind === 'back') savePatch({ selectedBackSkin: skinId });
      sendToServer();
    },

    syncEquipmentToServer: async () => {
      if (get().walletMode !== 'server') return;
      // 1本の列に順に積む（あとの操作が必ず勝つ）。持っていない品で断られても、ほかの枠は続ける
      for (const { slot, itemId } of localEquipmentToServerSlots(get(), get().data)) enqueueEquip(get, slot, itemId);
      await equipChain;
    },

    loadEquipmentFromServer: async () => {
      if (get().walletMode !== 'server') return;
      const { onlineServerUrl, playerName, data } = get();
      try {
        await equipChain; // 送りかけの装備があれば、先に終わらせる
        const r = await economyApi.collection(onlineServerUrl, playerName);
        if (!r.ok) return;
        const next = serverEquippedToLocal(data, r.equipped);
        savePatch(next);
      } catch {
        // つながらないときは、端末の値のまま
      }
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

    recallLocalMatchXp: (won) => {
      // 今の戦績にはこの試合がもう入っているので、入れる前の戦績に戻してから、recordMatchResult と同じ式で出す
      const st = get().stats;
      const before = { matchesPlayed: Math.max(0, st.matchesPlayed - 1), wins: Math.max(0, st.wins - (won ? 1 : 0)) };
      set({ lastLocalMatchXp: localMatchXp(get().data?.progression ?? DEFAULT_PROGRESSION, before, won) });
    },

    recordMatchResult: (won, cardsPlayed) => {
      const st = get().stats;
      // 端末保存の人の経験値：記録する前の戦績からの増え方を、この時点で取っておく
      set({ lastLocalMatchXp: localMatchXp(get().data?.progression ?? DEFAULT_PROGRESSION, st, won) });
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
      set({ serverRecord: { matches: w.matches, wins: w.wins } });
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
        void get().syncEquipmentToServer();
        void get().refreshProgress();
        void get().loadPeriodMissions();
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
        // 別のアカウントになった：動いている同期を取り消し、同期の記録を消す（控えは残す）。このあと取り込みから
        deckSyncer.reset();
        savePatch({ walletMode: 'server', rankedSummary: null, ...(r.name ? { playerName: r.name } : {}) });
        await get().refreshWallet();
        void get().syncDecks('start');
        await get().loadEquipmentFromServer();
        return { ok: true };
      } catch (e) {
        return { ok: false, reason: e instanceof Error ? e.message : String(e) };
      }
    },

    disableServerWallet: () => {
      // 端末のお財布に戻す（今の写しから続ける。サーバーの値はそのまま残る）
      deckSyncer.cancel();
      savePatch({ walletMode: 'local', serverProgress: null });
      set({ periodMissions: null, levelRewards: [], serverRecord: null });
    },

    forgetServerAccount: () => {
      deckSyncer.reset();
      clearIdentity();
      savePatch({ walletMode: 'local', rankedSummary: null, friendRequestCount: 0, serverProgress: null });
      set({ periodMissions: null, levelRewards: [], serverRecord: null });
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
      void get().loadPeriodMissions();
      void get().refreshProgress();
    },

    refreshProgress: () => {
      if (get().walletMode !== 'server') return Promise.resolve();
      // 読み直しは同時に1本だけ。実行中に頼まれたら、終わってからもう1回（最新の値を取る）
      if (progressInflight) {
        progressAgain = true;
        return progressInflight;
      }
      progressInflight = (async () => {
        try {
          do {
            progressAgain = false;
            const seq = ++progressSeq;
            const { onlineServerUrl, playerName } = get();
            const r = await progressApi.get(onlineServerUrl, playerName);
            // 受け取りや、もっと新しい読み直しが先に済んでいたら、この古い返事は捨てる
            if (r.ok && seq === progressSeq && get().walletMode === 'server') applyServerProgress(r);
          } while (progressAgain);
        } catch {
          // つながらないときは、前の値のまま
        } finally {
          progressInflight = null;
        }
      })();
      return progressInflight;
    },

    claimLevelRewards: async () => {
      if (get().walletMode !== 'server') return { ok: false, reason: 'サーバー保存のときだけ受け取れます' };
      if (get().claimingLevel) return { ok: false, reason: '受け取り中です' };
      set({ claimingLevel: true });
      const { onlineServerUrl, playerName } = get();
      try {
        const r = await progressApi.claim(onlineServerUrl, playerName);
        progressSeq += 1; // 受け取り前に出ていた読み直しの返事は捨てる
        if (!r.ok) {
          set({ walletMessage: r.reason });
          void get().refreshProgress();
          return { ok: false, reason: r.reason };
        }
        soundManager.play('coin');
        get().setServerCoins(r.coins);
        applyServerProgress(r);
        return { ok: true, coinsGained: r.coinsGained };
      } catch (e) {
        const reason = e instanceof Error ? e.message : String(e);
        set({ walletMessage: reason });
        return { ok: false, reason };
      } finally {
        set({ claimingLevel: false });
      }
    },

    loadPeriodMissions: async () => {
      if (get().walletMode !== 'server') return { ok: false };
      const { onlineServerUrl, playerName } = get();
      set({ periodMissionsStatus: 'loading' });
      const fail = (reason: string) => {
        set({ periodMissionsStatus: 'error', periodMissionsError: reason });
        return { ok: false, reason };
      };
      try {
        const r = await economyApi.missions(onlineServerUrl, playerName);
        if (!r.ok) return fail(r.reason);
        if (get().walletMode === 'server') set({ periodMissions: { daily: r.daily, weekly: r.weekly, season: r.season } });
        set({ periodMissionsStatus: 'idle', periodMissionsError: null });
        return { ok: true };
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e));
      }
    },

    setPeriodMissions: (periodMissions) => set({ periodMissions }),

    setServerCoins: (coins) => savePatch({ coins }),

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
          void get().refreshProgress();
        })
        .catch(() => set({ walletMessage: 'サーバーにつながらず、報酬を受け取れませんでした' }));
    },

    setWalletMessage: (walletMessage) => set({ walletMessage }),

    syncDecks: (trigger = 'start') => deckSyncer.sync(trigger),
    deckStorageChanged: (key) => deckSyncer.storageChanged(key, STORAGE_KEY),
    flushDecksOnHide: () => deckSyncer.flushOnHide(),
    resumeDecksOnShow: () => deckSyncer.resumeAfterShow(),
    removeUnknownCards: () => {
      const known = get().data?.cards || {};
      const idx = get().activeCustomSlot;
      const slot = get().customDecks[idx];
      if (!slot) return;
      const cards = Object.fromEntries(Object.entries(slot.cards || {}).filter(([k]) => Object.prototype.hasOwnProperty.call(known, k)));
      if (Object.keys(cards).length === Object.keys(slot.cards || {}).length) return;
      soundManager.play('tap');
      const nextSlots = get().customDecks.map((s, i) => (i === idx ? edited(s, { cards }) : s));
      saveDecks({ customDecks: nextSlots, customDeck: { ...cards } });
    },
    listDeckBackups: () => deckSyncer.listBackups(),
    restoreDeckBackup: (key) => {
      const taken = deckSyncer.takeBackup(key);
      if (!taken.ok) return taken.reason;
      const decks = taken.decks;
      soundManager.play('tap');
      saveDecks({
        customDecks: decks.slots,
        activeCustomSlot: decks.active,
        customDeck: { ...(decks.slots[decks.active]?.cards || {}) },
        selectedDeckId: 'custom',
      });
      return 'ok';
    },
  };
});
