//! 経済プロフィール（コイン・ポイント・ガチャ・ショップ購入）の永続化と API ハンドラ。

use std::collections::BTreeMap;
use std::sync::Arc;

use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Json};
use redb::Database;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use castlefield_core::rng::Mulberry32;

use crate::{gacha, missions, ranked, wallet, AppState, PROFILES_TABLE};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EconomyProfile {
    pub user_id: String,
    pub coins: i32,
    pub points: i32,
    pub pity_count: u32,
    pub owned_skins: Vec<String>,
    /// 端末の所持品をもう移したか（1回だけ）
    #[serde(default)]
    pub migrated: bool,
    /// サーバーで数えた試合数・勝利数・ガチャ回数（ミッションの確認に使う）
    #[serde(default)]
    pub matches: u32,
    #[serde(default)]
    pub wins: u32,
    #[serde(default)]
    pub gacha_rolls: u32,
    /// CPU対戦などの報酬を受け取った日（UTC の通算日）と回数
    #[serde(default)]
    pub match_reward_day: i64,
    #[serde(default)]
    pub match_reward_count: u32,
    #[serde(default)]
    pub claimed_missions: Vec<String>,
    /// プレイヤーレベルの経験値（サーバーが勝敗を確定した試合だけで増える。progress.rs）
    #[serde(default)]
    pub xp: u64,
    /// 受け取ったレベル報酬のレベル
    #[serde(default)]
    pub level_rewards: Vec<u32>,
    /// 装備（枠 → 品の id。キャラ・魔法のスキンは「枠:対象」。collection.rs）
    #[serde(default)]
    pub equipped: BTreeMap<String, String>,
    /// ガチャの履歴（古い順。直近 GACHA_HISTORY_MAX 件だけ残す）
    #[serde(default)]
    pub gacha_history: Vec<GachaLog>,
    /// コイン・ポイントの出入り（古い順。直近 LEDGER_MAX 件だけ残す）
    #[serde(default)]
    pub ledger: Vec<LedgerEntry>,
    /// 期間つきのミッションの進み具合（今のデイリー・ウィークリーと、シーズン。missions.rs）
    #[serde(default)]
    pub mission_progress: Vec<missions::MissionProgress>,
}

/// お財布の出入りの記録に残す件数
pub const LEDGER_MAX: usize = 50;

/// お財布の出入り1件（旧 Node 版の coin_ledger と同じ中身）
#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LedgerEntry {
    /// "coins" か "points"
    pub currency: String,
    pub delta: i32,
    /// gacha / duplicate / shop / exchange / match / ranked / mission / levelReward
    pub reason: String,
    pub balance_after: i32,
    pub at: i64,
}

impl EconomyProfile {
    /// コインを増減して、出入りを記録する（delta が0なら記録しない）
    pub fn add_coins(&mut self, delta: i32, reason: &str, at: i64) {
        self.coins += delta;
        self.note("coins", delta, reason, at);
    }

    /// ポイントを増減して、出入りを記録する（delta が0なら記録しない）
    pub fn add_points(&mut self, delta: i32, reason: &str, at: i64) {
        self.points += delta;
        self.note("points", delta, reason, at);
    }

    fn note(&mut self, currency: &str, delta: i32, reason: &str, at: i64) {
        if delta == 0 {
            return;
        }
        let balance_after = if currency == "coins" {
            self.coins
        } else {
            self.points
        };
        self.ledger.push(LedgerEntry {
            currency: currency.into(),
            delta,
            reason: reason.into(),
            balance_after,
            at,
        });
        let over = self.ledger.len().saturating_sub(LEDGER_MAX);
        self.ledger.drain(..over);
    }
}

/// ガチャの履歴に残す件数（旧 Node 版の /api/gacha/history が返す最大と同じ）
pub const GACHA_HISTORY_MAX: usize = 100;

/// ガチャ1回ぶんの記録（旧 Node 版の gacha_pulls と同じ中身）
#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GachaLog {
    /// 同じ1回・10連で引いたものは同じ番号（その人の何回目のガチャから始まったか）
    pub group: u32,
    pub item_id: String,
    pub rarity: String,
    pub duplicate: bool,
    pub points_gained: i32,
    pub at: i64,
}

/// 最初から持っている見た目の品（ショップにはない）
pub const DEFAULT_SKINS: [&str; 3] = ["castle-blue", "infantry-blue", "card-back"];

impl Default for EconomyProfile {
    fn default() -> Self {
        Self {
            user_id: "guest".into(),
            coins: 2400,
            points: 350,
            pity_count: 0,
            owned_skins: DEFAULT_SKINS.iter().map(|s| s.to_string()).collect(),
            migrated: false,
            matches: 0,
            wins: 0,
            gacha_rolls: 0,
            match_reward_day: 0,
            match_reward_count: 0,
            claimed_missions: Vec::new(),
            xp: 0,
            level_rewards: Vec::new(),
            gacha_history: Vec::new(),
            ledger: Vec::new(),
            equipped: BTreeMap::new(),
            mission_progress: Vec::new(),
        }
    }
}

pub(crate) fn load_profile(db: &Database, user_id: &str) -> EconomyProfile {
    let Ok(read_txn) = db.begin_read() else {
        return EconomyProfile {
            user_id: user_id.into(),
            ..Default::default()
        };
    };
    let Ok(table) = read_txn.open_table(PROFILES_TABLE) else {
        return EconomyProfile {
            user_id: user_id.into(),
            ..Default::default()
        };
    };
    if let Ok(Some(val)) = table.get(user_id) {
        if let Ok(p) = serde_json::from_str::<EconomyProfile>(val.value()) {
            return p;
        }
    }
    EconomyProfile {
        user_id: user_id.into(),
        ..Default::default()
    }
}

pub(crate) fn save_profile(db: &Database, profile: &EconomyProfile) -> Result<(), String> {
    let write_txn = db.begin_write().map_err(|e| e.to_string())?;
    {
        let mut table = write_txn
            .open_table(PROFILES_TABLE)
            .map_err(|e| e.to_string())?;
        let json_str = serde_json::to_string(profile).map_err(|e| e.to_string())?;
        table
            .insert(profile.user_id.as_str(), json_str.as_str())
            .map_err(|e| e.to_string())?;
    }
    write_txn.commit().map_err(|e| e.to_string())?;
    Ok(())
}

/// ガチャ・ショップは、ゲストの本人確認（POST /api/account/guest で発行）を通した人のものだけ動かす。
/// 以前は送られてきた `user` をそのまま信じていたので、ほかの人のコインを使えてしまった
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct EconomyAuth {
    user_id: String,
    secret: String,
}

pub(crate) async fn api_economy_profile(
    State(state): State<Arc<AppState>>,
    Json(req): Json<EconomyAuth>,
) -> impl IntoResponse {
    let acc = match ranked::authenticate(&state, &req.user_id, &req.secret) {
        Ok(a) => a,
        Err(e) => return e,
    };
    let db = state.db.lock().unwrap_or_else(|e| e.into_inner());
    let prof = load_profile(&db, &acc.user_id);
    (
        StatusCode::OK,
        Json(json!({ "ok": true, "wallet": wallet::wallet_value(&state, &prof), "profile": prof })),
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GachaReq {
    user_id: String,
    secret: String,
    count: u32,
}

pub(crate) async fn api_economy_gacha(
    State(state): State<Arc<AppState>>,
    Json(req): Json<GachaReq>,
) -> impl IntoResponse {
    let acc = match ranked::authenticate(&state, &req.user_id, &req.secret) {
        Ok(a) => a,
        Err(e) => return e,
    };
    let count = if req.count == 10 { 10 } else { 1 };
    let db = state.db.lock().unwrap_or_else(|e| e.into_inner());
    let mut prof = load_profile(&db, &acc.user_id);
    // 時刻に左右されない OS 由来の種（毎回違う）。抽選そのものは gacha::roll_many（rng を渡す純粋関数）
    let mut rng = Mulberry32::new(gacha::random_seed() ^ prof.gacha_rolls.wrapping_mul(2654435761));
    let results = match gacha_pull(&state, &mut prof, count, &mut rng) {
        Ok(r) => r,
        Err(reason) => {
            return (
                StatusCode::OK,
                Json(json!({ "ok": false, "reason": reason })),
            )
        }
    };
    if let Err(e) = save_profile(&db, &prof) {
        eprintln!("save_profile failed: {e}");
        return (
            StatusCode::OK,
            Json(json!({ "ok": false, "reason": "保存に失敗しました" })),
        );
    }
    (
        StatusCode::OK,
        Json(
            json!({ "ok": true, "results": results, "wallet": wallet::wallet_value(&state, &prof), "profile": prof }),
        ),
    )
}

/// ガチャ1回ぶんの処理（プロフィールを書きかえるだけ。保存は呼ぶ側）。
/// 景品がなければ、コインを減らす前に断る
pub(crate) fn gacha_pull(
    state: &AppState,
    prof: &mut EconomyProfile,
    count: u32,
    rng: &mut Mulberry32,
) -> Result<Vec<Value>, String> {
    if state.gacha_pool.is_empty() {
        return Err("ガチャの景品がありません".into());
    }
    let cost = if count == 10 {
        state.gacha.cost_ten
    } else {
        state.gacha.cost_single
    };
    if prof.coins < cost {
        return Err("コインが足りません".into());
    }
    let now = (state.clock)();
    prof.add_coins(-cost, "gacha", now);
    let (picks, pity) =
        gacha::roll_many(&state.gacha, &state.gacha_pool, rng, prof.pity_count, count);
    prof.pity_count = pity;
    let mut results = Vec::new();
    let group = prof.gacha_rolls + 1;
    for picked in picks {
        prof.gacha_rolls += 1;
        let is_new = !prof.owned_skins.contains(&picked.0);
        let mut gained = 0;
        if is_new {
            prof.owned_skins.push(picked.0.clone());
        } else {
            gained = state
                .gacha
                .duplicate_points
                .get(&picked.2)
                .copied()
                .unwrap_or(0);
            prof.add_points(gained, "duplicate", now);
        }
        prof.gacha_history.push(GachaLog {
            group,
            item_id: picked.0.clone(),
            rarity: picked.2.clone(),
            duplicate: !is_new,
            points_gained: gained,
            at: now,
        });
        results
            .push(json!({ "id": picked.0, "name": picked.1, "rarity": picked.2, "isNew": is_new }));
    }
    let over = prof.gacha_history.len().saturating_sub(GACHA_HISTORY_MAX);
    prof.gacha_history.drain(..over);
    Ok(results)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BuyReq {
    user_id: String,
    secret: String,
    item_id: String,
    #[serde(default)]
    use_points: bool,
}

pub(crate) async fn api_economy_buy(
    State(state): State<Arc<AppState>>,
    Json(req): Json<BuyReq>,
) -> impl IntoResponse {
    let acc = match ranked::authenticate(&state, &req.user_id, &req.secret) {
        Ok(a) => a,
        Err(e) => return e,
    };
    let db = state.db.lock().unwrap_or_else(|e| e.into_inner());
    let mut prof = load_profile(&db, &acc.user_id);
    if prof.owned_skins.contains(&req.item_id) {
        return (
            StatusCode::OK,
            Json(json!({ "ok": false, "reason": "すでに所持しています" })),
        );
    }
    let Some((_, _, rarity, base_price)) = state.shop_items.iter().find(|x| x.0 == req.item_id)
    else {
        return (
            StatusCode::OK,
            Json(json!({ "ok": false, "reason": "商品が見つかりません" })),
        );
    };
    // コインで買えるのは値段のある品だけ。ポイントの交換は、ガチャの景品（ランク報酬以外の全品）を
    // gacha.json の exchangeCost（レアリティごと）で（docs/accounts.md の「交換」）
    if !req.use_points && *base_price < 0 {
        return (
            StatusCode::OK,
            Json(json!({ "ok": false, "reason": "この品はショップでは買えません" })),
        );
    }
    if req.use_points {
        let Some(&pt_price) = state.gacha.exchange_cost.get(rarity.as_str()) else {
            return (
                StatusCode::OK,
                Json(json!({ "ok": false, "reason": "この品は交換できません" })),
            );
        };
        if prof.points < pt_price {
            return (
                StatusCode::OK,
                Json(json!({ "ok": false, "reason": "ポイントが足りません" })),
            );
        }
        prof.add_points(-pt_price, "exchange", (state.clock)());
    } else {
        if prof.coins < *base_price {
            return (
                StatusCode::OK,
                Json(json!({ "ok": false, "reason": "コインが足りません" })),
            );
        }
        prof.add_coins(-*base_price, "shop", (state.clock)());
    }
    prof.owned_skins.push(req.item_id);
    if let Err(e) = save_profile(&db, &prof) {
        eprintln!("save_profile failed: {e}");
        return (
            StatusCode::OK,
            Json(json!({ "ok": false, "reason": "保存に失敗しました" })),
        );
    }
    (
        StatusCode::OK,
        Json(json!({ "ok": true, "wallet": wallet::wallet_value(&state, &prof), "profile": prof })),
    )
}
