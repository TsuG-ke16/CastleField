import { track } from "./animation.js";
export const sample = (keys, t) => track(keys, t);
export function validateConfig(x) {
  if (
    !x ||
    x.version !== 1 ||
    !["knight", "archer", "mage"].includes(x.character) ||
    typeof x.motion !== "string" ||
    !Number.isFinite(x.speed) ||
    x.speed < 0.1 ||
    x.speed > 2 ||
    !Array.isArray(x.effects) ||
    x.effects.length > 8 ||
    !x.effects.every((v) => Number.isInteger(v) && v >= 0 && v < 16) ||
    !Number.isFinite(x.target) ||
    x.target < 0.5 ||
    x.target > 0.9 ||
    !["ruins", "night", "paper"].includes(x.background) ||
    !["low", "high"].includes(x.quality) ||
    typeof x.loop !== "boolean"
  )
    throw Error("設定JSONの形式が正しくありません");
  return x;
}
