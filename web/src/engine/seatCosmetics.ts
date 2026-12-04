// 対戦中に見せる相手の装備（サーバーの seatCosmetics）を、盤面で使うスキン指定に直す純粋な関数たち。
// サーバーは試合が始まるたびに { type: 'seatCosmetics', seats: { p1: { castle: 'castle_crimson', … }, p2: {} } } を流す。
import { getShopItemMap } from './skinUtils.ts';
import type { LoadedGameData } from './types';

export type SeatId = 'p1' | 'p2';
/** 枠 → 品の id（例 { castle: 'castle_crimson', unit: 'unit_gold' }） */
export type CosmeticsBySlot = Record<string, string>;
export type SeatCosmeticsMap = Partial<Record<SeatId, CosmeticsBySlot>>;

/** 盤面の相手側に当てる CSS filter（無ければ既定の見た目） */
export interface BoardSkinFilters {
  castleFilter?: string;
  soldierFilter?: string;
}

/** サーバーのイベントが seatCosmetics なら席ごとの装備を返す。違う・壊れているなら null */
export function parseSeatCosmetics(ev: unknown): SeatCosmeticsMap | null {
  if (!ev || typeof ev !== 'object') return null;
  const e = ev as { type?: unknown; seats?: unknown };
  if (e.type !== 'seatCosmetics' || !e.seats || typeof e.seats !== 'object') return null;
  const out: SeatCosmeticsMap = {};
  for (const seat of ['p1', 'p2'] as const) {
    const raw = (e.seats as Record<string, unknown>)[seat];
    const slots: CosmeticsBySlot = {};
    if (raw && typeof raw === 'object') {
      for (const [slot, id] of Object.entries(raw as Record<string, unknown>)) {
        if (typeof id === 'string' && id) slots[slot] = id;
      }
    }
    out[seat] = slots;
  }
  return out;
}

/** 自分以外の席の装備（seats に相手の席がなければ空） */
export function opponentCosmetics(seats: SeatCosmeticsMap | null | undefined, mySeat: string): CosmeticsBySlot {
  if (!seats) return {};
  const opp: SeatId = mySeat === 'p2' ? 'p1' : 'p2';
  return seats[opp] ?? {};
}

/**
 * 相手の装備を盤面用の filter にする。相手の席の色（p1 青・p2 橙）の filter を使う。
 * 端末の shop.json に無い品・枠ちがいの品は無視（既定の見た目）。
 */
export function cosmeticsToBoardFilters(
  data: LoadedGameData | null,
  equipped: CosmeticsBySlot | null | undefined,
  seat: SeatId
): BoardSkinFilters {
  if (!equipped) return {};
  const map = getShopItemMap(data);
  const side = seat === 'p2' ? 'orange' : 'blue';
  const pick = (slot: string): string | undefined => {
    const id = equipped[slot];
    const item = id ? map[id] : undefined;
    if (!item || item.slot !== slot) return undefined;
    const f = item.filters?.[side];
    return typeof f === 'string' && f.trim() ? f : undefined;
  };
  return { castleFilter: pick('castle'), soldierFilter: pick('unit') };
}

export interface LocalEquipment {
  selectedCastleSkin?: string | null;
  selectedSoldierSkin?: string | null;
  selectedBackSkin?: string | null;
  selectedIconFrame?: string | null;
}

/** 画面の装備の種類 → サーバーの枠 */
export const EQUIP_KIND_TO_SLOT = { castle: 'castle', soldier: 'unit', back: 'cardBack', frame: 'iconFrame' } as const;

/** 端末の既定の見た目（shop.json に無い品）。サーバーの装備に無い枠は、これに戻す */
export const DEFAULT_LOCAL_EQUIPMENT = {
  selectedCastleSkin: 'castle-blue',
  selectedSoldierSkin: 'infantry-blue',
  selectedBackSkin: 'card-back',
  selectedIconFrame: null as string | null,
};

/** 枠に付けられる、shop.json の品ならその id。既定の品（shop.json に無い・枠ちがい）は null（= サーバーでは外す） */
export function serverItemFor(data: LoadedGameData | null, slot: string, itemId: string | null | undefined): string | null {
  if (!itemId) return null;
  const item = getShopItemMap(data)[itemId];
  return item && item.slot === slot ? itemId : null;
}

/** 端末の今の装備を、サーバーに送る (枠, 品) の並びにする。既定の品は itemId:null（外す）。フレームは付けているときだけ */
export function localEquipmentToServerSlots(
  eq: LocalEquipment,
  data: LoadedGameData | null
): Array<{ slot: string; itemId: string | null }> {
  const out: Array<{ slot: string; itemId: string | null }> = [
    { slot: EQUIP_KIND_TO_SLOT.castle, itemId: serverItemFor(data, 'castle', eq.selectedCastleSkin) },
    { slot: EQUIP_KIND_TO_SLOT.soldier, itemId: serverItemFor(data, 'unit', eq.selectedSoldierSkin) },
    { slot: EQUIP_KIND_TO_SLOT.back, itemId: serverItemFor(data, 'cardBack', eq.selectedBackSkin) },
  ];
  if (eq.selectedIconFrame) out.push({ slot: EQUIP_KIND_TO_SLOT.frame, itemId: serverItemFor(data, 'iconFrame', eq.selectedIconFrame) });
  return out;
}

/** サーバーの装備（枠 → 品）を端末の装備にする。サーバーに無い枠・端末の shop.json に無い品は既定 */
export function serverEquippedToLocal(data: LoadedGameData | null, equipped: CosmeticsBySlot | null | undefined) {
  const e = equipped ?? {};
  return {
    selectedCastleSkin: serverItemFor(data, 'castle', e.castle) ?? DEFAULT_LOCAL_EQUIPMENT.selectedCastleSkin,
    selectedSoldierSkin: serverItemFor(data, 'unit', e.unit) ?? DEFAULT_LOCAL_EQUIPMENT.selectedSoldierSkin,
    selectedBackSkin: serverItemFor(data, 'cardBack', e.cardBack) ?? DEFAULT_LOCAL_EQUIPMENT.selectedBackSkin,
    selectedIconFrame: serverItemFor(data, 'iconFrame', e.iconFrame),
  };
}
