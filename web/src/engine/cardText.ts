// 図鑑で使う、カードの説明文・短い表示・系統の組み立て（v1 の js/ui/text.js と CardGuide.js を TypeScript に移したもの）。
// カードの数値は data/ の JSON から読む。ここには数値を書かない。
import type { CardDef } from './types';
// @ts-ignore - vanilla JS game data
import { MP_EFFECTS } from '@game/Card.js';

export const KIND_LABEL: Record<string, string> = {
  soldier: '兵士',
  spell: '魔法',
  weapon: '武器',
  defense: '防御',
};

export const ELEMENT_NAME: Record<string, string> = {
  fire: '火',
  water: '水',
  wind: '風',
  earth: '土',
  light: '光',
  dark: '闇',
  ice: '氷',
  thunder: '雷',
  chaos: '混沌',
};

export function elementName(element?: string | null): string {
  return element ? ELEMENT_NAME[element] ?? element : '';
}

// 4属性の輪（通常モード）：その属性が強い相手
const ELEMENT_BEATS: Record<string, string> = { water: 'fire', fire: 'wind', wind: 'earth', earth: 'water' };

type Rules = Record<string, unknown> & { maxMp?: number; mpAllCards?: boolean };
type Rarities = Record<string, { name: string; mpCost?: number; color?: string; special?: boolean; dropRate?: number }>;
export type ElementTable = Record<string, { name?: string; beats?: string[] }>;

/** カードを出すときに使う MP（js/game/Game.js の mpCostOf と同じ順・条件） */
export function mpCostOf(def: CardDef & { monster?: string }, rules: Rules, rarities?: Rarities): number {
  if (!rules.maxMp || rules.maxMp <= 0) return 0;
  if (def.monster !== undefined) return 0;
  const attackDice = def.effect === 'dice' && def.dice === 'attack';
  const mpSpell = def.kind === 'spell' && (MP_EFFECTS.includes(def.effect ?? '') || attackDice);
  if (rules.mpAllCards && !mpSpell && def.effect !== 'dice' && def.effect !== 'gainMp') return def.mpCost ?? 0;
  if (!mpSpell) return 0;
  return def.mpCost ?? rarities?.[def.rarity ?? '']?.mpCost ?? 0;
}

/** その属性が強い相手の属性の名前。表（elements.json）があればその beats、なければ通常モードの4属性の輪 */
export function beatenNames(element: string, elements?: ElementTable | null): string[] {
  const ids = elements ? elements[element]?.beats ?? [] : ELEMENT_BEATS[element] ? [ELEMENT_BEATS[element]] : [];
  return ids.map((id) => elements?.[id]?.name ?? elementName(id));
}

interface DescOpts {
  /** 魔物が出るゲームか（通常モード） */
  monsters?: boolean;
  elements?: ElementTable | null;
}

const EFFECT_TEXT: Record<string, (c: CardDef, rules: Rules, opts: DescOpts) => string> = {
  gainCoins: (c) => `コインを${c.amount}獲得（何枚でも出せる）`,
  gainMp: (c) => `MPを${c.amount}回復（上限を超えたぶんは捨てる。何枚でも出せる）`,
  damageEnemyCastle: (c, rules, opts) =>
    rules.castleSpellHitsFront
      ? `選んだレーンの相手の先頭の兵士に${c.amount}ダメージ（兵士がいなければ相手の城に）`
      : `相手の城に${c.amount}ダメージ${opts.monsters ? '（魔物も狙える）' : ''}`,
  damageEnemySoldiers: (c) => `相手の兵士全員に${c.amount}ダメージ`,
  healOwnCastle: (c) => `自分の城HP+${c.amount}（上限まで）`,
  poisonEnemySoldiers: (c) => `相手の兵士全員に毒（${c.amount}ダメージ×${c.turns}回・盾が効かない）`,
  poisonEnemy: (c, rules) => {
    const term = rules.poisonTurns ? `${rules.poisonTurns}ターン続く毒` : '永続の毒';
    const cap = rules.poisonMax ? `（量は${rules.poisonMax}まで）` : '';
    return `相手の兵士全員と城を、${term}にする（毎ターン${c.amount}ダメージ。重ねがけは足し算${cap}。盾・城壁は効かない。解毒薬で治る）`;
  },
  curePoison: () => '自分の毒状態（兵士・城）をすべて治す。毒にかかっていないと出せない。何枚でも出せる',
  freezeEnemySoldiers: (c) => `相手の兵士全員を${c.turns}回休みにする`,
  chainBlast: (c) => `相手の兵士1体に${c.amount}ダメージ。まわりの兵士にも${Math.ceil((c.amount ?? 0) / 2)}`,
  ignitionBurst: (c) => `自分の城に${(c as CardDef & { selfDamage?: number }).selfDamage}ダメージ。相手の兵士全員と城に${c.amount}ダメージ`,
  armorBlast: () => '自分の城壁の値だけ相手の城にダメージ（城壁は0になる）',
  purifyFlare: (c) => `自分の毒・やけど・凍結を治し、相手の兵士全員に${c.amount}ダメージ`,
  pushBackEnemySoldiers: (c) => `相手の兵士全員を${c.amount}マス押し戻す（城の前より後ろには下がらない）`,
  shieldSoldier: (c) => `自分の兵士に盾${c.amount}（ダメージを先に受ける）`,
  singleDamage: (c) => `相手の兵士1体に${c.amount}ダメージ`,
  weakenAttack: (c) => `相手の兵士1体の攻撃力を${c.amount}下げる（${c.turns}回）`,
  reviveFallen: (c) =>
    `最後に倒れた自分の兵士を、城の前に生き返らせる（HPは倒れたときの最大HPの${Number(c.amount) >= 1 ? 'すべて' : `${Math.round(Number(c.amount) * 100)}%`}）`,
  randomElementDamage: (c) => `ランダムな属性で相手の兵士1体に${c.amount}ダメージ`,
  summonSpirit: (c) => {
    const spirit = (c as CardDef & { spirit?: string }).spirit ?? '';
    const t = c.turns;
    const text: Record<string, string> = {
      fire: `精霊を呼ぶ：${t}ターン、毎ターン相手の城に${c.amount}ダメージ`,
      water: `精霊を呼ぶ：${t}ターン、毎ターン自分の城HP+${c.amount}`,
      wind: `精霊を呼ぶ：${t}ターン、自分の兵士が1ターンに最低${c.amount}マス進む`,
      earth: `精霊を呼ぶ：${t}ターン、自分の城と兵士が受けるダメージ-${c.amount}（最低1）`,
    };
    return `${text[spirit] ?? '精霊を呼ぶ'}。1人1体まで（呼ぶと入れ替わる）`;
  },
  armorCastle: (c, rules) =>
    rules.armorMax
      ? `自分の城を${c.amount}守る（消えずに残る。重ねられて、合計${rules.armorMax}まで）`
      : `自分の城を${c.amount}守る（次の自分のターンまで）`,
  damageCastleAndHeal: (c) => `相手の城に${c.amount}ダメージ。自分の城を${(c as CardDef & { heal?: number }).heal ?? 0}回復`,
};

/** カードの説明文。カードに description があればそれを優先する */
export function cardDescription(def: CardDef, rules: Rules, opts: DescOpts = {}): string {
  if (def.description) return def.description;
  const innate = (def as CardDef & { innateElement?: string }).innateElement;
  let text = '';
  if (def.kind === 'soldier') {
    text =
      def.role === 'archer' || def.role === 'mage'
        ? `HP${def.hp}・攻撃${def.attack}・動かず射程${def.range}マスの兵士・魔物を撃つ。${def.stay}ターンで帰還${def.role === 'mage' ? '。相手がいなければ城を撃つ' : ''}`
        : `HP${def.hp}・攻撃${def.attack}・1ターンに${def.speed}マス進む`;
    if (innate) text += `・${elementName(innate)}属性`;
  } else if (def.kind === 'weapon') {
    const el = elementName(def.element);
    text = `自分の兵士に持たせる：攻撃+${def.attackBonus}`;
    if (el) {
      text += `・${el}属性`;
      const weak = beatenNames(def.element ?? '', opts.elements);
      if (weak.length) text += rules.elementBonus ? `（${weak.join('・')}の相手に+${rules.elementBonus}）` : `（${weak.join('・')}に強い）`;
    }
  } else {
    text = EFFECT_TEXT[def.effect ?? '']?.(def, rules, opts) ?? '';
  }
  if (def.scope === 'lane' && Number(rules.laneCount ?? 1) > 1) text = text.replace('相手の兵士全員', '選んだ1レーンの相手の兵士');
  if (!text) return '効果の詳細は、実際に使って確かめてください。';
  if (def.exhaust) text += '。使い切り';
  return text;
}

/** 一覧で見せる短い数字（[印, 文字]）。v1 の js/ui/text.js の cardShort と同じ内容 */
export function cardShort(def: CardDef): Array<[string, string]> {
  if (def.kind === 'soldier') {
    const third: [string, string] = def.role && def.role !== 'melee' ? ['射', String(def.range ?? '')] : ['速', String(def.speed ?? '')];
    return [['攻', String(def.attack ?? 0)], ['HP', String(def.hp ?? 0)], third];
  }
  if (def.kind === 'weapon') {
    const list: Array<[string, string]> = [['攻', `+${def.attackBonus ?? 0}`]];
    if (def.element) list.push(['', elementName(def.element)]);
    return list;
  }
  const spirit = (def as CardDef & { spirit?: string }).spirit;
  switch (def.effect) {
    case 'summonSpirit': return [[elementName(spirit), `${def.amount}・${def.turns}回`]];
    case 'gainCoins': return [['', `+${def.amount}`]];
    case 'gainMp': return [['', `MP+${def.amount}`]];
    case 'damageEnemyCastle': return [['', `城 -${def.amount}`]];
    case 'damageEnemySoldiers': return [['', `兵士 -${def.amount}`]];
    case 'healOwnCastle': return [['', `城 +${def.amount}`]];
    case 'poisonEnemySoldiers': return [['', `毒 ${def.amount}×${def.turns}`]];
    case 'poisonEnemy': return [['', `毒 ${def.amount}/ターン`]];
    case 'curePoison': return [['', '毒を治す']];
    case 'freezeEnemySoldiers': return [['', `${def.turns}回休み`]];
    case 'chainBlast': return [['', `${def.amount}＋連鎖${Math.ceil((def.amount ?? 0) / 2)}`]];
    case 'ignitionBurst': return [['', `全体 -${def.amount}`], ['', `自城 -${(def as CardDef & { selfDamage?: number }).selfDamage}`]];
    case 'armorBlast': return [['', '城壁ぶん']];
    case 'purifyFlare': return [['', '浄化'], ['', `-${def.amount}`]];
    case 'pushBackEnemySoldiers': return [['', `${def.amount}マス戻す`]];
    case 'shieldSoldier': return [['', `盾 +${def.amount}`]];
    case 'singleDamage': return [['', `単体 -${def.amount}`]];
    case 'weakenAttack': return [['', `弱体 -${def.amount}`]];
    case 'reviveFallen': return [['', '蘇生']];
    case 'randomElementDamage': return [['', `ランダム -${def.amount}`]];
    case 'armorCastle': return [['', `城壁 ${def.amount}`]];
    case 'damageCastleAndHeal': return [['', `城 -${def.amount}`], ['', `回復 +${(def as CardDef & { heal?: number }).heal ?? 0}`]];
    default: return [];
  }
}

/** 兵士の4系統（js/ui/config.js の soldierFamilies と同じ） */
export const SOLDIER_FAMILY_DEFS = [
  { root: 'infantry', name: '普通の兵士', note: '進んで城を攻める。攻撃と打たれ強さの基準。' },
  { root: 'scout', name: '騎兵', note: '速く進んで城へ。打たれ弱いので出す道を選ぼう。' },
  { root: 'apprenticeArcher', name: '弓兵', note: '動かずに近い相手の兵士や魔物を撃つ。射撃の反撃は受けない。' },
  { root: 'apprenticeMage', name: '魔法使い', note: '動かずに撃つ。兵士も魔物もいなければ狙った城を撃つ。' },
];

export interface SoldierFamily {
  root: string;
  name: string;
  note: string;
  types: string[];
}

/** 兵士の系統ごとに、合成でつながるカードを並べる（通常モードだけ） */
export function soldierFamilies(cards: Record<string, CardDef>): SoldierFamily[] {
  return SOLDIER_FAMILY_DEFS.filter((f) => cards[f.root]).map((family) => {
    const types: string[] = [];
    const seen = new Set<string>();
    let type: string | undefined = family.root;
    while (type && cards[type]?.kind === 'soldier' && !seen.has(type)) {
      seen.add(type);
      types.push(type);
      type = cards[type].fuseTo;
    }
    return { ...family, types };
  });
}

/** そのカードを含む合成の流れ（入門 → … → 最上位） */
export function fusionPaths(type: string, cards: Record<string, CardDef>): string[][] {
  const successors = new Set(Object.values(cards).map((c) => c.fuseTo).filter(Boolean) as string[]);
  const paths: string[][] = [];
  for (const root of Object.keys(cards).filter((id) => !successors.has(id))) {
    const path: string[] = [];
    const seen = new Set<string>();
    for (let id: string | undefined = root; id && cards[id] && !seen.has(id); id = cards[id].fuseTo) {
      seen.add(id);
      path.push(id);
    }
    if (path.includes(type)) paths.push(path);
  }
  return paths.length ? paths : [[type]];
}

/** 検索用：全角半角をそろえ、ひらがなをカタカナにする */
export function searchText(value: string): string {
  return value
    .normalize('NFKC')
    .toLocaleLowerCase('ja')
    .replace(/[ぁ-ゖ]/g, (kana) => String.fromCharCode(kana.charCodeAt(0) + 0x60));
}
