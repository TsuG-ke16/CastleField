import type { LoadedGameData, ShopItem } from './types';

const shopMapCache = new WeakMap<LoadedGameData, Record<string, ShopItem>>();

export function getShopItemMap(data: LoadedGameData | null): Record<string, ShopItem> {
  if (!data?.shop) return {};
  const cached = shopMapCache.get(data);
  if (cached) return cached;
  const raw = data.shop;
  let out: Record<string, ShopItem>;
  if (Array.isArray(raw)) {
    out = {};
    for (const it of raw) out[it.id] = it;
  } else if (Array.isArray(raw.items)) {
    out = {};
    for (const it of raw.items) out[it.id] = it;
  } else {
    out = {};
    for (const [id, v] of Object.entries(raw.items || {})) {
      out[id] = { id, ...v };
    }
  }
  shopMapCache.set(data, out);
  return out;
}

export function getSkinFilter(
  data: LoadedGameData | null,
  skinId: string,
  side: 'blue' | 'orange' = 'blue'
): string | undefined {
  const map = getShopItemMap(data);
  const f = map[skinId]?.filters?.[side];
  return typeof f === 'string' && f.trim().length > 0 ? f : undefined;
}

export function getSkinPreviewImage(slotOrId: string): string {
  if (slotOrId === 'castle' || slotOrId.startsWith('castle')) {
    return '/assets/v2/renders/castle-blue-v2.webp';
  }
  if (slotOrId === 'cardBack' || slotOrId === 'back' || slotOrId.includes('back') || slotOrId.includes('cardBack')) {
    return '/assets/v2/ui/frames/card-back-v2.webp';
  }
  if (slotOrId === 'spellSkin' || slotOrId.startsWith('spell')) {
    return '/assets/cards/card-fireball.png';
  }
  return '/assets/cards/card-infantry.png';
}
