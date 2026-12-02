//! ホーム用のまとめ（docs/accounts.md の `GET /api/home`。旧 Node 版の progress.js の home を移した）。
//! レベル・称号・コイン・ポイント・使用中のデッキ・戦績・受け取れるレベル報酬の数・ランクとシーズンを1回で返す。
use std::sync::atomic::Ordering;
use std::sync::Arc;

use axum::extract::State;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::{ranked, AppState};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HomeReq {
    user_id: String,
    secret: String,
}

pub async fn api_home(
    State(state): State<Arc<AppState>>,
    Json(req): Json<HomeReq>,
) -> impl IntoResponse {
    state.requests_total.fetch_add(1, Ordering::Relaxed);
    let acc = match ranked::authenticate(&state, &req.user_id, &req.secret) {
        Ok(a) => a,
        Err(e) => return e,
    };
    let p = {
        let db = state.db.lock().unwrap_or_else(|e| e.into_inner());
        crate::load_profile(&db, &acc.user_id)
    };
    let cfg = &state.progress_cfg;
    let lv = cfg.level_info(p.xp);
    let rewards = (2..=lv.level)
        .filter(|l| !p.level_rewards.contains(l))
        .count();
    let deck = crate::decks::active_deck_name(&state, &acc.user_id);
    let rank = ranked::summary_value(&state, &ranked::record_of(&state, &acc));
    (
        StatusCode::OK,
        Json(json!({
            "ok": true,
            "user": { "name": acc.name, "avatar": acc.avatar, "iconFrame": acc.icon_frame },
            "title": cfg.title_for(lv.level),
            "level": { "level": lv.level, "xp": lv.xp, "xpIntoLevel": lv.xp_into_level, "xpForNext": lv.xp_for_next, "maxed": lv.maxed },
            "coins": p.coins,
            "points": p.points,
            "deck": deck,
            "stats": { "matches": p.matches, "wins": p.wins },
            "rewardsAvailable": rewards,
            "missionsClaimable": crate::missions::claimable_count(&state, &p, (state.clock)()),
            "rank": rank.get("rank").cloned().unwrap_or(Value::Null),
            "season": { "season": rank["season"], "startsAt": rank["seasonStartsAt"], "endsAt": rank["seasonEndsAt"] },
        })),
    )
}
