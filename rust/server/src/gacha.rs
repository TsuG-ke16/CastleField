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
    pub cost_single: i32,
    pub cost_ten: i32,
    pub rates: HashMap<String, f64>,
    pub epic_at: u32,
    pub ten_guarantee: String,
    pub duplicate_points: HashMap<String, i32>,
    /// ポイントで景品を交換するときの値段（レアリティごと。docs/accounts.md の「交換」）
    pub exchange_cost: HashMap<String, i32>,
    /// 景品にする品の世界（shop.json の world がこれか "all" の品だけ）。書かなければ絞らない
    pub world: Option<String>,
    /// 値段のある品も景品にするか（false ならガチャ限定 gacha: true の品だけ。旧 Node 版の pool と同じ）
    pub include_priced: bool,
}

impl Default for GachaConfig {
    /// テスト用の値（今の data/gacha.json と同じ）。本番の起動は gacha.json が読めなければ止まる
    fn default() -> Self {
        let rates = [
            ("common", 60.0),
            ("uncommon", 25.0),
            ("rare", 11.0),
            ("epic", 3.5),
            ("legendary", 0.5),
        ];
        let dup = [
            ("common", 3),
            ("uncommon", 8),
            ("rare", 20),
            ("epic", 60),
            ("legendary", 150),
        ];
        let exch = [
            ("common", 20),
            ("uncommon", 50),
            ("rare", 120),
            ("epic", 350),
            ("legendary", 800),
        ];
        GachaConfig {
            cost_single: 100,
            cost_ten: 900,
            rates: rates.iter().map(|(k, v)| (k.to_string(), *v)).collect(),
            epic_at: 40,
            ten_guarantee: "rare".into(),
            duplicate_points: dup.iter().map(|(k, v)| (k.to_string(), *v)).collect(),
            exchange_cost: exch.iter().map(|(k, v)| (k.to_string(), *v)).collect(),
            world: Some("kingdom".into()),
            include_priced: true,
        }
    }
}

fn check_rarity(what: &str, k: &str) -> Result<(), String> {
    if RARITY_ORDER.contains(&k) {
        Ok(())
    } else {
        Err(format!(
            "gacha.json: {what}「{k}」は使えません（{}のどれか）",
            RARITY_ORDER.join("・")
        ))
    }
}

/// gacha.json を読んで検証する。読めない・形が違う・値がおかしいときはエラー（起動を止める）
pub fn load_gacha_config(data_dir: &Path) -> Result<GachaConfig, String> {
    let text = std::fs::read_to_string(data_dir.join("gacha.json"))
        .map_err(|e| format!("gacha.json: {e}"))?;
    let v: Value = serde_json::from_str(&text).map_err(|e| format!("gacha.json: {e}"))?;
    parse_gacha_config(&v)
}

pub fn parse_gacha_config(v: &Value) -> Result<GachaConfig, String> {
    let bad = |what: &str| format!("gacha.json: {what} がありません・形が違います");
    let b = v
        .get("banners")
        .and_then(|x| x.get("standard"))
        .ok_or_else(|| bad("banners.standard"))?;
    let cost = |key: &str| -> Result<i32, String> {
        let n = b
            .get(key)
            .and_then(|x| x.as_i64())
            .ok_or_else(|| bad(key))?;
        i32::try_from(n)
            .ok()
            .filter(|n| *n >= 1)
            .ok_or_else(|| format!("gacha.json: {key} は1以上の整数にしてください"))
    };
    let mut rates = HashMap::new();
    for (k, x) in b
        .get("rates")
        .and_then(|x| x.as_object())
        .ok_or_else(|| bad("rates"))?
    {
        check_rarity("rates のキー", k)?;
        let f = x
            .as_f64()
            .filter(|f| f.is_finite() && *f >= 0.0)
            .ok_or_else(|| format!("gacha.json: rates.{k} は0以上の数にしてください"))?;
        rates.insert(k.clone(), f);
    }
    if rates.values().sum::<f64>() <= 0.0 {
        return Err("gacha.json: rates の合計は0より大きくしてください".into());
    }
    let mut duplicate_points = HashMap::new();
    for (k, x) in v
        .get("duplicatePoints")
        .and_then(|x| x.as_object())
        .ok_or_else(|| bad("duplicatePoints"))?
    {
        check_rarity("duplicatePoints のキー", k)?;
        let n = x
            .as_i64()
            .and_then(|n| i32::try_from(n).ok())
            .filter(|n| *n >= 0)
            .ok_or_else(|| {
                format!("gacha.json: duplicatePoints.{k} は0以上の整数（i32の範囲）にしてください")
            })?;
        duplicate_points.insert(k.clone(), n);
    }
    let mut exchange_cost = HashMap::new();
    for (k, x) in v
        .get("exchangeCost")
        .and_then(|x| x.as_object())
        .ok_or_else(|| bad("exchangeCost"))?
    {
        check_rarity("exchangeCost のキー", k)?;
        let n = x
            .as_i64()
            .and_then(|n| i32::try_from(n).ok())
            .filter(|n| *n >= 1)
            .ok_or_else(|| {
                format!("gacha.json: exchangeCost.{k} は1以上の整数（i32の範囲）にしてください")
            })?;
        exchange_cost.insert(k.clone(), n);
    }
    for r in RARITY_ORDER {
        if !exchange_cost.contains_key(r) {
            return Err(format!("gacha.json: exchangeCost.{r} がありません"));
        }
    }
    let pity = b.get("pity").ok_or_else(|| bad("pity"))?;
    let epic_at = pity
        .get("epicAt")
        .and_then(|x| x.as_u64())
        .and_then(|n| u32::try_from(n).ok())
        .ok_or_else(|| {
            "gacha.json: pity.epicAt は0以上の整数（u32の範囲）にしてください".to_string()
        })?;
    let ten_guarantee = pity
        .get("tenGuaranteeRarity")
        .and_then(|x| x.as_str())
        .ok_or_else(|| bad("pity.tenGuaranteeRarity"))?
        .to_string();
    check_rarity("pity.tenGuaranteeRarity", &ten_guarantee)?;
    Ok(GachaConfig {
        cost_single: cost("costSingle")?,
        cost_ten: cost("costTen")?,
        rates,
        epic_at,
        ten_guarantee,
        duplicate_points,
        exchange_cost,
        world: b.get("world").and_then(|x| x.as_str()).map(String::from),
        include_priced: b
            .get("includePriced")
            .and_then(|x| x.as_bool())
            .unwrap_or(false),
    })
}

/// ガチャの景品の一覧（旧 Node 版の economy.js の pool と同じ決まり）：
/// ガチャ限定（gacha: true）か、includePriced なら値段のある品も。そのうち world がバナーの世界か "all" の品だけ。
/// items は shop.json から読んだ品（ランク報酬は除いてある）。shop は shop.json の中身（gacha・world を見る）
pub fn gacha_pool(cfg: &GachaConfig, items: &[ShopItem], shop: &Value) -> Vec<ShopItem> {
    let raw = shop.get("items");
    items
        .iter()
        .filter(|(id, ..)| {
            let it = raw.and_then(|m| m.get(id.as_str()));
            let is_gacha = it
                .and_then(|x| x.get("gacha"))
                .and_then(|x| x.as_bool())
                .unwrap_or(false);
            let world = it.and_then(|x| x.get("world")).and_then(|x| x.as_str());
            (is_gacha || cfg.include_priced)
                && match &cfg.world {
                    None => true,
                    Some(w) => world == Some(w.as_str()) || world == Some("all"),
                }
        })
        .cloned()
        .collect()
}

/// 乱数の種。標準ライブラリの RandomState（OS の乱数で初期化される）から取る。依存は増やさない
pub fn random_seed() -> u32 {
    use std::hash::{BuildHasher, Hasher};
    let mut h = std::collections::hash_map::RandomState::new().build_hasher();
    h.write_u8(1);
    let x = h.finish();
    (x as u32) ^ ((x >> 32) as u32)
}

/// 1回ぶんの抽選。`min_rarity` 以上だけから、レアリティを rates の重みで選び、その中から景品を一様に選ぶ。
/// 景品のあるレアリティだけで重みを取り直す。条件に合う景品が1つもなければ全景品から選ぶ。
/// 景品が空なら None
pub fn pick_item<'a>(
    cfg: &GachaConfig,
    items: &'a [ShopItem],
    rng: &mut Mulberry32,
    min_rarity: Option<&str>,
) -> Option<&'a ShopItem> {
    let min = min_rarity.map(rarity_rank).unwrap_or(0);
    let mut pool: Vec<&ShopItem> = items.iter().filter(|i| rarity_rank(&i.2) >= min).collect();
    if pool.is_empty() {
        pool = items.iter().collect();
    }
    if pool.is_empty() {
        return None;
    }
    // 景品のあるレアリティだけで重みを取り直す
    let present: Vec<&str> = RARITY_ORDER
        .iter()
        .copied()
        .filter(|r| pool.iter().any(|i| i.2 == *r))
        .collect();
    let weights: Vec<f64> = present
        .iter()
        .map(|r| cfg.rates.get(*r).copied().unwrap_or(0.0))
        .collect();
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
/// epic 以上が出たときも0に戻す。10連は、1〜9回目に ten_guarantee 以上が1つもなかったときだけ10回目で保証する。
/// 返り値は引いた景品と、引いたあとの pity
pub fn roll_many<'a>(
    cfg: &GachaConfig,
    items: &'a [ShopItem],
    rng: &mut Mulberry32,
    pity: u32,
    count: u32,
) -> (Vec<&'a ShopItem>, u32) {
    let mut pity = pity;
    let mut out = Vec::new();
    for i in 0..count {
        pity += 1;
        let min = if cfg.epic_at > 0 && pity >= cfg.epic_at {
            Some("epic")
        } else if count == 10
            && i == 9
            && !out
                .iter()
                .any(|x: &&ShopItem| rarity_rank(&x.2) >= rarity_rank(&cfg.ten_guarantee))
        {
            // 1〜9回目に保証のレアリティ以上が出ていなかったときだけ、10回目で保証する
            Some(cfg.ten_guarantee.as_str())
        } else {
            None
        };
        let Some(item) = pick_item(cfg, items, rng, min) else {
            break;
        };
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

    fn item(id: &str) -> ShopItem {
        (id.to_string(), id.to_string(), "common".to_string(), 100)
    }

    #[test]
    fn pool_follows_include_priced_and_world() {
        let shop = serde_json::json!({ "items": {
            "a": { "gacha": true, "world": "kingdom" },
            "b": { "price": 100, "world": "kingdom" },
            "c": { "gacha": true, "world": "japan" },
            "d": { "price": 100, "world": "all" },
        } });
        let items: Vec<ShopItem> = ["a", "b", "c", "d"].iter().map(|x| item(x)).collect();
        let ids = |cfg: &GachaConfig| -> Vec<String> {
            gacha_pool(cfg, &items, &shop)
                .into_iter()
                .map(|i| i.0)
                .collect()
        };
        let mut cfg = GachaConfig::default();
        // 値段のある品も・王国と "all" だけ
        assert_eq!(ids(&cfg), vec!["a", "b", "d"]);
        // ガチャ限定だけ
        cfg.include_priced = false;
        assert_eq!(ids(&cfg), vec!["a"]);
        // 世界を書かなければ絞らない
        cfg.world = None;
        assert_eq!(ids(&cfg), vec!["a", "c"]);
    }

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
            assert!(
                r.iter().any(|i| rarity_rank(&i.2) >= rarity_rank("rare")),
                "seed {seed}"
            );
        }
    }

    #[test]
    fn rates_roughly_follow_weights_and_empty_rarity_is_skipped() {
        let c = real_cfg();
        let mut rng = Mulberry32::new(1);
        let it = items();
        let n = 20000;
        let commons = (0..n)
            .filter(|_| pick_item(&c, &it, &mut rng, None).unwrap().2 == "common")
            .count();
        let f = commons as f64 / n as f64;
        assert!((f - 0.60).abs() < 0.03, "common {f}");
        // common が景品にないとき、残りの重みで取り直す（必ず何か出る）
        let no_common: Vec<ShopItem> = items().into_iter().filter(|i| i.2 != "common").collect();
        for _ in 0..500 {
            assert!(pick_item(&c, &no_common, &mut rng, None).is_some());
        }
    }

    #[test]
    fn ten_pull_guarantee_only_when_first_nine_have_no_rare() {
        // common 以外の重みを 0 にしても、景品に rare があれば 10回目だけが保証で rare になる
        let mut c = real_cfg();
        c.rates = [("common", 1.0), ("rare", 0.0)]
            .iter()
            .map(|(k, v)| (k.to_string(), *v))
            .collect();
        let it = items();
        let mut rng = Mulberry32::new(3);
        let (r, _) = roll_many(&c, &it, &mut rng, 0, 10);
        assert!(r[..9].iter().all(|i| i.2 == "common"));
        assert!(
            rarity_rank(&r[9].2) >= rarity_rank("rare"),
            "10回目は rare 以上（重みが0なら一様）"
        );
        // rare が先に出た分布（rare の重みだけ）では、10回目は保証されず rare のまま普通に引く
        c.rates = [("rare", 1.0), ("common", 1.0)]
            .iter()
            .map(|(k, v)| (k.to_string(), *v))
            .collect();
        let mut commons_at_10 = 0;
        for seed in 0..400 {
            let mut rng = Mulberry32::new(seed);
            let (r, _) = roll_many(&c, &it, &mut rng, 0, 10);
            if r[..9].iter().any(|i| i.2 == "rare") && r[9].2 == "common" {
                commons_at_10 += 1;
            }
        }
        assert!(
            commons_at_10 > 0,
            "先に rare が出ていれば10回目は common もありうる"
        );
    }

    #[test]
    fn pity_35_ten_pull_hits_epic_within_five_rolls() {
        let c = real_cfg();
        let it = items();
        for seed in 0..50 {
            let mut rng = Mulberry32::new(seed);
            let (r, _) = roll_many(&c, &it, &mut rng, 35, 10);
            // 5回目で保証（それ以前に出ていれば pity は戻っている）
            assert!(
                r[..5]
                    .iter()
                    .any(|i| rarity_rank(&i.2) >= rarity_rank("epic")),
                "seed {seed}"
            );
        }
    }

    #[test]
    fn pity_falls_back_when_no_epic_items() {
        let c = real_cfg();
        let it: Vec<ShopItem> = items()
            .into_iter()
            .filter(|i| rarity_rank(&i.2) < rarity_rank("epic"))
            .collect();
        let mut rng = Mulberry32::new(1);
        let (r, p) = roll_many(&c, &it, &mut rng, 39, 1);
        assert_eq!(r.len(), 1);
        assert_eq!(p, 40, "epic が出ていないので pity は戻らない");
    }

    #[test]
    fn config_validation_rejects_bad_values() {
        let good: Value = serde_json::from_str(
            &std::fs::read_to_string(
                Path::new(env!("CARGO_MANIFEST_DIR")).join("../../data/gacha.json"),
            )
            .unwrap(),
        )
        .unwrap();
        assert!(parse_gacha_config(&good).is_ok());
        let cases: [(&str, Value); 8] = [
            ("/banners/standard/costSingle", serde_json::json!(0)),
            (
                "/banners/standard/costTen",
                serde_json::json!(3_000_000_000i64),
            ),
            (
                "/banners/standard/pity/epicAt",
                serde_json::json!(5_000_000_000i64),
            ),
            (
                "/banners/standard/pity/tenGuaranteeRarity",
                serde_json::json!("mythic"),
            ),
            (
                "/banners/standard/rates",
                serde_json::json!({ "mythic": 1 }),
            ),
            (
                "/banners/standard/rates",
                serde_json::json!({ "common": 0 }),
            ),
            (
                "/duplicatePoints/common",
                serde_json::json!(3_000_000_000i64),
            ),
            ("/duplicatePoints", serde_json::json!({ "x": 1 })),
        ];
        for (ptr, val) in cases {
            let mut v = good.clone();
            *v.pointer_mut(ptr).unwrap() = val;
            assert!(parse_gacha_config(&v).is_err(), "{ptr}");
        }
        assert!(parse_gacha_config(&serde_json::json!({})).is_err());
    }
}
