//! 所持品と装備（docs/accounts.md の `GET /api/collection`・`POST /api/collection/equip`。旧 Node 版の economy.js の equippedOf / equip を移した）。
//!
//! - 枠（slot）は shop.json の `slots` のキー。キャラ・魔法のスキンは対象ごとに1つ（`charSkin:<対象>`・`spellSkin:<対象>`）
//! - 付けられるのは、持っている品で、品の `slot`（と `target`）が枠と同じで、`world` がショップの世界か `"all"` のものだけ
//! - 持っていない・なくなった品は、読むときに外す（標準の見た目にもどる）
//! - `iconFrame` の枠は、アカウントのアイコンフレーム（フレンド・ランキング・プロフィールに出るもの）と同じにする
use std::collections::BTreeMap;
use std::sync::atomic::Ordering;
use std::sync::Arc;

use axum::extract::State;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::Json;
use serde::Deserialize;
use serde_json::json;

use crate::ranked::{self, ACCOUNTS_TABLE};
use crate::{AppState, EconomyProfile};

/// 持っている品だけにした装備（なくなった品は外す）
fn equipped_of(state: &AppState, p: &EconomyProfile) -> BTreeMap<String, String> {
    let items = state.shop_json.get("items");
    p.equipped
        .iter()
        .filter(|(_, id)| {
            p.owned_skins.contains(id) && items.and_then(|m| m.get(id.as_str())).is_some()
        })
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CollectionReq {
    user_id: String,
    secret: String,
    #[serde(default)]
    slot: Option<String>,
    /// null（か省略）なら外す
    #[serde(default)]
    item_id: Option<String>,
}

/// 所持品と装備
pub async fn api_collection(
    State(state): State<Arc<AppState>>,
    Json(req): Json<CollectionReq>,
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
    (
        StatusCode::OK,
        Json(json!({ "ok": true, "owned": p.owned_skins, "equipped": equipped_of(&state, &p) })),
    )
}

/// 装備する・外す
pub async fn api_collection_equip(
    State(state): State<Arc<AppState>>,
    Json(req): Json<CollectionReq>,
) -> impl IntoResponse {
    state.requests_total.fetch_add(1, Ordering::Relaxed);
    let mut acc = match ranked::authenticate(&state, &req.user_id, &req.secret) {
        Ok(a) => a,
        Err(e) => return e,
    };
    let no = |r: &str| (StatusCode::OK, Json(json!({ "ok": false, "reason": r })));
    let Some(slot) = req.slot.clone().filter(|s| s.chars().count() <= 64) else {
        return no("そこには装備できません");
    };
    let (base, target) = match slot.split_once(':') {
        Some((b, t)) => (b.to_string(), Some(t.to_string())),
        None => (slot.clone(), None),
    };
    let known_slot = state
        .shop_json
        .get("slots")
        .and_then(|s| s.as_object())
        .is_some_and(|s| s.contains_key(&base));
    if !known_slot {
        return no("そこには装備できません");
    }
    let db = state.db.lock().unwrap_or_else(|e| e.into_inner());
    let mut p = crate::load_profile(&db, &acc.user_id);
    match &req.item_id {
        None => {
            p.equipped.remove(&slot);
        }
        Some(id) => {
            let world = state
                .shop_json
                .get("world")
                .and_then(|w| w.as_str())
                .unwrap_or("kingdom");
            let Some(it) = state
                .shop_json
                .get("items")
                .and_then(|m| m.get(id.as_str()))
            else {
                return no("そこには装備できません");
            };
            let s = |k: &str| it.get(k).and_then(|x| x.as_str());
            let fits = s("slot") == Some(base.as_str())
                && s("target").map(String::from) == target
                && (s("world") == Some(world) || s("world") == Some("all"));
            if !fits {
                return no("そこには装備できません");
            }
            if !p.owned_skins.contains(id) {
                return no("持っていないアイテムです");
            }
            p.equipped.insert(slot.clone(), id.clone());
        }
    }
    if let Err(e) = crate::save_profile(&db, &p) {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "ok": false, "reason": e })),
        );
    }
    // アイコンフレームは、アカウントの icon_frame（ほかの人に見えるもの）と同じにする
    if slot == "iconFrame" {
        acc.icon_frame = req.item_id.clone();
        if let Err(e) = ranked::write_json(&db, ACCOUNTS_TABLE, &acc.user_id, &acc) {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "ok": false, "reason": e })),
            );
        }
    }
    (
        StatusCode::OK,
        Json(json!({ "ok": true, "equipped": equipped_of(&state, &p) })),
    )
}

/// 対戦の相手にも見せる装備（旧 Node 版の cosmeticsOf：アイコン・アイコンフレーム・称号は除く。見た目だけの品）
pub(crate) fn cosmetics_of(state: &AppState, user_id: &str) -> BTreeMap<String, String> {
    let p = {
        let db = state.db.lock().unwrap_or_else(|e| e.into_inner());
        crate::load_profile(&db, user_id)
    };
    let mut e = equipped_of(state, &p);
    for k in ["icon", "iconFrame", "title"] {
        e.remove(k);
    }
    e
}

/// 部屋の、本人確認つきの席の装備（席 → { 枠: 品 }）。試合が始まったときに全員に流す（seatCosmetics）
pub(crate) fn room_cosmetics(state: &AppState, room: &crate::Room) -> serde_json::Value {
    let mut users: BTreeMap<String, String> = room
        .users
        .iter()
        .map(|(s, u)| (s.clone(), u.clone()))
        .collect();
    if let Some(m) = &room.ranked {
        for (s, u) in &m.users {
            users.insert(s.clone(), u.clone());
        }
    }
    let out: serde_json::Map<String, serde_json::Value> = users
        .iter()
        .map(|(seat, uid)| (seat.clone(), json!(cosmetics_of(state, uid))))
        .collect();
    serde_json::Value::Object(out)
}

/// 試合が始まったとき：席の装備を全員に流す
pub(crate) fn push_room_cosmetics(state: &AppState, room: &mut crate::Room) {
    let seats = room_cosmetics(state, room);
    room.cosmetics = Some(seats.clone());
    room.push_raw(json!({ "type": "seatCosmetics", "seats": seats }));
}
