// 文字のチャットの決まり（CLAUDE.md の「チャットとスタンプ」）。サーバー（rust/server の chat）と同じ決まり。
// ほかのファイルを import しない（node --test から直接読むため）。
export const CHAT_MAX = 40;
/** つづけて送れる間隔（ミリ秒） */
export const CHAT_INTERVAL_MS = 600;

/** 制御文字を空白にして前後を取り、1〜40文字か確かめる */
export function sanitizeChat(raw: string): { ok: true; text: string } | { ok: false; reason: string } {
  // eslint-disable-next-line no-control-regex
  const text = String(raw ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim();
  const n = [...text].length;
  if (n === 0 || n > CHAT_MAX) return { ok: false, reason: `1〜${CHAT_MAX}文字で入れてください` };
  return { ok: true, text };
}

/** ひとりで遊ぶとき、CPU が文字に返すスタンプの候補（旧版 js/main.js の CPU_TEXT_REPLY と同じ） */
const CPU_TEXT_REPLY: Array<[RegExp, string[]]> = [
  [/よろしく|はじめまして|こんにちは|こんばんは|おはよ|hello|\bhi\b/i, ['hello']],
  [/ありがと|サンキュー|thx|thanks/i, ['nice', 'thanks']],
  [/ごめん|すまん|すみません|失礼/, ['nice', 'smug']],
  [/すご|ナイス|うまい|上手|強い|つよい|やるな|nice/i, ['thanks', 'smug']],
  [/いい試合|おつかれ|お疲れ|gg/i, ['gg']],
  [/もう1回|もう一回|もういっかい|再戦/, ['again', 'go']],
  [/いくぞ|いけ|負けない|まけない|覚悟|かかってこい/, ['go', 'smug']],
  [/いたい|痛|やられ|くそ|ひどい|ずるい/, ['smug', 'sorry']],
  [/やった|勝った|よし/, ['scared', 'ouch']],
  [/[?？]/, ['think']],
  [/[wｗ笑]$/, ['smug', 'yay']],
];

/** 文字に合うスタンプの候補（合うものがなければ think・smug・go） */
export function cpuReplyStamps(text: string): string[] {
  const hit = CPU_TEXT_REPLY.find(([re]) => re.test(text));
  return hit ? hit[1] : ['think', 'smug', 'go'];
}
