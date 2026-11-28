//! ガチャ（data/gacha.json の banners.standard のとおりに引く）。
//! 抽選は rng を引数に取る純粋な関数にしてあり、確率や救済をテストで確かめられる。

use std::collections::HashMap;
use std::path::Path;

use castlefield_core::rng::Mulberry32;
use serde_json::Value;

use crate::ShopItem;

/// レアリティの並び（低い順）。rarities.json のキーの並びと同じ
pub const RARITY_ORDER: [&str; 5] = ["common", "uncommon", "rare", "epic", "legendary"];

pub fn rarity_rank(r: &str) -> usize {
    RARITY_ORDER.iter().position(|x| *x == r).unwrap_or(0)
}

#[derive(Debug, Clone)]
pub struct GachaConfig {
    pub cost_single: i64,
    pub cost_ten: i64,
    pub rates: HashMap<String, f64>,
    pub epic_at: u32,
    pub ten_guarantee: String,
    pub duplicate_points: HashMap<String, i64>,
}

impl Default for GachaConfig {
    /// gacha.json が読めないときの簡易値（前の固定値）
    fn default() -> Self {
        GachaConfig {
            cost_single: 100,
            cost_ten: 900,
            rates: RARITY_ORDER.iter().map(|r| (r.to_string(), 1.0)).collect(),
            epic_at: 40,
            ten_guarantee: "rare".into(),
            duplicate_points: RARITY_ORDER.iter().map(|r| (r.to_string(), 25)).collect(),
        }
    }
}

/// 読めない・形が違うときは None（呼ぶ側が既定値にする）
pub fn load_gacha_config(data_dir: &Path) -> Option<GachaConfig> {
    let text = std::fs::read_to_string(data_dir.join("gacha.json")).ok()?;
    let v: Value = serde_json::from_str(&text).ok()?;
    let b = v.get("banners")?.get("standard")?;
    let mut rates = HashMap::new();
    for (k, x) in b.get("rates")?.as_object()? {
        rates.insert(k.clone(), x.as_f64()?.max(0.0));
    }
    let mut duplicate_points = HashMap::new();
    for (k, x) in v.get("duplicatePoints")?.as_object()? {
        duplicate_points.insert(k.clone(), x.as_i64()?.max(0));
    }
    let pity = b.get("pity")?;
    Some(GachaConfig {
        cost_single: b.get("costSingle")?.as_i64()?,
        cost_ten: b.get("costTen")?.as_i64()?,
        rates,
        epic_at: pity.get("epicAt")?.as_u64()? as u32,
        ten_guarantee: pity.get("tenGuaranteeRarity")?.as_str()?.to_string(),
        duplicate_points,
    })
}

/// 1回ぶんの抽選。`min_rarity` 以上だけから、レアリティを rates の重みで選び、その中から景品を一様に選ぶ。
/// 景品のあるレアリティだけで重みを取り直す。条件に合う景品が1つもなければ全景品から選ぶ。
/// 景品が空なら None
pub fn pick_item<'a>(cfg: &GachaConfig, items: &'a [ShopItem], rng: &mut Mulberry32, min_rarity: Option<&str>) -> Option<&'a ShopItem> {
    let min = min_rarity.map(rarity_rank).unwrap_or(0);
    let mut pool: Vec<&ShopItem> = items.iter().filter(|i| rarity_rank(&i.2) >= min).collect();
    if pool.is_empty() {
        pool = items.iter().collect();
    }
    if pool.is_empty() {
        return None;
    }
    // 景品のあるレアリティだけで重みを取り直す
    let present: Vec<&str> = RARITY_ORDER.iter().copied().filter(|r| pool.iter().any(|i| i.2 == *r)).collect();
    let weights: Vec<f64> = present.iter().map(|r| cfg.rates.get(*r).copied().unwrap_or(0.0)).collect();
    let total: f64 = weights.iter().sum();
    let rarity = if present.is_empty() {
        // 知らないレアリティの景品だけのとき
        None
    } else if total <= 0.0 {
        Some(present[rng.next_usize(present.len())])
    } else {
        let mut x = rng.next_f64() * total;
        let mut chosen = present[present.len() - 1];
        for (r, w) in present.iter().zip(&weights) {
            if x < *w {
                chosen = r;
                break;
            }
            x -= w;
        }
        Some(chosen)
    };
    let cands: Vec<&ShopItem> = match rarity {
        Some(r) => pool.iter().copied().filter(|i| i.2 == r).collect(),
        None => pool,
    };
    Some(cands[rng.next_usize(cands.len())])
}

/// `count` 回引く。救済のカウント（pity）は引くたびに1増え、`epic_at` に達した回は epic 以上を保証して0に戻す。
/// epic 以上が出たときも0に戻す。10連の10回目は ten_guarantee 以上を保証する。
/// 返り値は引いた景品と、引いたあとの pity
pub fn roll_many<'a>(cfg: &GachaConfig, items: &'a [ShopItem], rng: &mut Mulberry32, pity: u32, count: u32) -> (Vec<&'a ShopItem>, u32) {
    let mut pity = pity;
    let mut out = Vec::new();
    for i in 0..count {
        pity += 1;
        let min = if cfg.epic_at > 0 && pity >= cfg.epic_at {
            Some("epic")
        } else if count == 10 && i == 9 {
            Some(cfg.ten_guarantee.as_str())
        } else {
            None
        };
        let Some(item) = pick_item(cfg, items, rng, min) else { break };
        if rarity_rank(&item.2) >= rarity_rank("epic") {
            pity = 0;
        }
        out.push(item);
    }
    (out, pity)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn items() -> Vec<ShopItem> {
        let mut v = Vec::new();
        for r in RARITY_ORDER {
            for n in 0..3 {
                v.push((format!("{r}_{n}"), r.to_string(), r.to_string(), 100));
            }
        }
        v
    }

    fn real_cfg() -> GachaConfig {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../data");
        load_gacha_config(&dir).expect("gacha.json")
    }

    #[test]
    fn config_reads_gacha_json() {
        let c = real_cfg();
        assert_eq!((c.cost_single, c.cost_ten, c.epic_at), (100, 900, 40));
        assert_eq!(c.ten_guarantee, "rare");
        assert_eq!(c.duplicate_points["legendary"], 150);
    }

    #[test]
    fn pity_guarantees_epic_at_epic_at() {
        let c = real_cfg();
        let it = items();
        for seed in 0..50 {
            let mut rng = Mulberry32::new(seed);
            let (r, p) = roll_many(&c, &it, &mut rng, c.epic_at - 1, 1);
            assert!(rarity_rank(&r[0].2) >= rarity_rank("epic"), "seed {seed}");
            assert_eq!(p, 0);
        }
    }

    #[test]
    fn ten_pull_has_rare_or_better() {
        let c = real_cfg();
        let it = items();
        for seed in 0..200 {
            let mut rng = Mulberry32::new(seed);
            let (r, _) = roll_many(&c, &it, &mut rng, 0, 10);
            assert_eq!(r.len(), 10);
            assert!(r.iter().any(|i| rarity_rank(&i.2) >= rarity_rank("rare")), "seed {seed}");
        }
    }

    #[test]
    fn rates_roughly_follow_weights_and_empty_rarity_is_skipped() {
        let c = real_cfg();
        let mut rng = Mulberry32::new(1);
        let it = items();
        let n = 20000;
        let commons = (0..n).filter(|_| pick_item(&c, &it, &mut rng, None).unwrap().2 == "common").count();
        let f = commons as f64 / n as f64;
        assert!((f - 0.60).abs() < 0.03, "common {f}");
        // common が景品にないとき、残りの重みで取り直す（必ず何か出る）
        let no_common: Vec<ShopItem> = items().into_iter().filter(|i| i.2 != "common").collect();
        for _ in 0..500 {
            assert!(pick_item(&c, &no_common, &mut rng, None).is_some());
        }
    }
}
