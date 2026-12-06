// 表示名の長さ（サーバー rust/server/src/ranked.rs の trim_name と同じ：制御文字は空白・前後を取る・16文字で切る）。
// サーバーの 16 はコードに直接書いてあり data/ の JSON にはないので、ここに置く。数え方は char（コードポイント）。
export const PLAYER_NAME_MAX = 16;

export function trimPlayerName(name: string): string {
  return Array.from(name.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim())
    .slice(0, PLAYER_NAME_MAX)
    .join('');
}
