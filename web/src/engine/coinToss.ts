// コイントス（CLAUDE.md「コイントス・後攻の補正・マリガン」）：ひとりで遊ぶ・同じ端末は、試合の乱数の種から先攻を決める。
// 同じ種なら同じ結果（?seed= で試合を固定したときも同じ）。ほかのファイルを import しない（node --test から読むため）
export function coinTossFirst(seed: number): 'p1' | 'p2' {
  // 種をそのまま使うとステージの選び方（seed % ステージ数）と偏りが重なるので、混ぜてから1ビット取る
  let x = (seed >>> 0) ^ 0x9e3779b9;
  x = Math.imul(x ^ (x >>> 16), 0x85ebca6b) >>> 0;
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35) >>> 0;
  return ((x ^ (x >>> 16)) & 1) === 1 ? 'p2' : 'p1';
}
