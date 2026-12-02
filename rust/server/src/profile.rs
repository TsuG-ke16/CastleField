//! プロフィールと公開設定（docs/accounts.md「プロフィールと公開設定」。旧 Node 版の server/accounts/progress.js の profile / updateProfile を移した）。
//!
//! 公開設定は stats（戦績）・history（対戦履歴）・decks（使用デッキ）・ranking（ランキングの名前）ごとに public / friends / private。
//! 既定と使える値は data/profile.json（defaultPrivacy・privacyLevels）。
//! 他人のプロフィールは、本人・公開・（フレンドだけ）ならフレンド、の範囲だけ見せる。ブロックしている・されている相手には見せない（見つからない）。
//! この版のサーバーは対戦履歴と使用デッキを記録していない（画面の端末にだけある）ので、history・deck はいつも null。
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::atomic::Ordering;
use std::sync::Arc;

use axum::extract::State;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::ranked::{self, Account, ACCOUNTS_TABLE};
use crate::AppState;

/// 公開設定の項目（旧 Node 版と同じ）
pub const PRIVACY_KEYS: [&str; 4] = ["stats", "history", "decks", "ranking"];

/// data/profile.json の公開設定の部分
#[derive(Debug, Clone)]
pub struct ProfileConfig {
    pub default_privacy: BTreeMap<String, String>,
    pub levels: Vec<String>,
}

impl Default for ProfileConfig {
    /// data/profile.json がないときの既定（旧 Node 版の DEFAULT_PROFILE と同じ）
    fn default() -> Self {
        let default_privacy = [
            ("stats", "public"),
            ("history", "private"),
            ("decks", "private"),
            ("ranking", "public"),
        ]
        .into_iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect();
        Self {
            default_privacy,
            levels: vec!["public".into(), "friends".into(), "private".into()],
        }
    }
}

/// data/profile.json を読む（なければ既定。値がおかしいときは起動を止める）
pub fn load_profile_config(data_dir: &Path) -> Result<ProfileConfig, String> {
    let path = data_dir.join("profile.json");
    let Ok(text) = std::fs::read_to_string(&path) else {
        return Ok(ProfileConfig::default());
    };
    let v: Value =
        serde_json::from_str(&text).map_err(|e| format!("profile.json が読めません: {e}"))?;
    let mut cfg = ProfileConfig::default();
    if let Some(levels) = v.get("privacyLevels").and_then(|x| x.as_array()) {
        cfg.levels = levels
            .iter()
            .filter_map(|x| x.as_str().map(String::from))
            .collect();
    }
    if let Some(d) = v.get("defaultPrivacy").and_then(|x| x.as_object()) {
        for (k, x) in d {
            let Some(level) = x.as_str() else { continue };
            if !cfg.levels.iter().any(|l| l == level) {
                return Err(format!(
                    "profile.json の defaultPrivacy.{k} は {} のどれかにしてください",
                    cfg.levels.join(" / ")
                ));
            }
            cfg.default_privacy.insert(k.clone(), level.to_string());
        }
    }
    Ok(cfg)
}

/// その人の公開設定（既定に、保存した正しい値を重ねる）
pub fn privacy_of(state: &AppState, acc: &Account) -> BTreeMap<String, String> {
    let cfg = &state.profile_cfg;
    let mut out = cfg.default_privacy.clone();
    if let Some(saved) = &acc.privacy {
        for (k, v) in saved {
            if out.contains_key(k) && cfg.levels.iter().any(|l| l == v) {
                out.insert(k.clone(), v.clone());
            }
        }
    }
    out
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsReq {
    user_id: String,
    secret: String,
    /// 変えたい項目だけ（例 { "stats": "friends" }）
    #[serde(default)]
    privacy: Option<Value>,
}

fn reply(code: StatusCode, v: Value) -> (StatusCode, Json<Value>) {
    (code, Json(v))
}

/// 公開設定を変える
pub async fn api_profile_settings(
    State(state): State<Arc<AppState>>,
    Json(req): Json<SettingsReq>,
) -> impl IntoResponse {
    state.requests_total.fetch_add(1, Ordering::Relaxed);
    let mut acc = match ranked::authenticate(&state, &req.user_id, &req.secret) {
        Ok(a) => a,
        Err(e) => return e,
    };
    let mut next = privacy_of(&state, &acc);
    if let Some(p) = &req.privacy {
        let Some(obj) = p.as_object() else {
            return reply(
                StatusCode::OK,
                json!({ "ok": false, "reason": "公開設定が正しくありません" }),
            );
        };
        for (k, v) in obj {
            let ok = PRIVACY_KEYS.contains(&k.as_str())
                && v.as_str()
                    .is_some_and(|l| state.profile_cfg.levels.iter().any(|x| x == l));
            if !ok {
                return reply(
                    StatusCode::OK,
                    json!({ "ok": false, "reason": "公開設定が正しくありません" }),
                );
            }
            next.insert(k.clone(), v.as_str().unwrap().to_string());
        }
    }
    acc.privacy = Some(next.clone());
    {
        let db = state.db.lock().unwrap_or_else(|e| e.into_inner());
        if let Err(e) = ranked::write_json(&db, ACCOUNTS_TABLE, &acc.user_id, &acc) {
            return reply(
                StatusCode::INTERNAL_SERVER_ERROR,
                json!({ "ok": false, "reason": e }),
            );
        }
    }
    reply(StatusCode::OK, json!({ "ok": true, "privacy": next }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ViewReq {
    user_id: String,
    secret: String,
    /// 見たい人。省略すると自分
    #[serde(default)]
    target_id: Option<String>,
}

/// プロフィールを見る（本人なら全部と公開設定、他人なら公開設定の範囲だけ）
pub async fn api_profile_view(
    State(state): State<Arc<AppState>>,
    Json(req): Json<ViewReq>,
) -> impl IntoResponse {
    state.requests_total.fetch_add(1, Ordering::Relaxed);
    let me = match ranked::authenticate(&state, &req.user_id, &req.secret) {
        Ok(a) => a,
        Err(e) => return e,
    };
    let not_found = || {
        reply(
            StatusCode::NOT_FOUND,
            json!({ "ok": false, "reason": "見つかりません" }),
        )
    };
    let target_id = req
        .target_id
        .clone()
        .filter(|t| !t.is_empty())
        .unwrap_or_else(|| me.user_id.clone());
    if target_id.chars().count() > 64 {
        return not_found();
    }
    let me_is_target = target_id == me.user_id;
    let target: Option<Account> = {
        let db = state.db.lock().unwrap_or_else(|e| e.into_inner());
        ranked::read_json(&db, ACCOUNTS_TABLE, &target_id)
    };
    let Some(target) = target else {
        return not_found();
    };
    let (is_friend, blocked) = if me_is_target {
        (false, false)
    } else {
        match crate::friends::relation(&state, &me.user_id, &target_id) {
            Ok(r) => r,
            Err(e) => {
                return reply(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    json!({ "ok": false, "reason": e }),
                )
            }
        }
    };
    // ブロックしている・されている相手には見せない（いるかどうかも分からないように、同じ「見つかりません」）
    if blocked {
        return not_found();
    }
    let privacy = privacy_of(&state, &target);
    let can = |k: &str| match privacy.get(k).map(String::as_str) {
        _ if me_is_target => true,
        Some("public") => true,
        Some("friends") => is_friend,
        _ => false,
    };
    let base = ranked::public_profile(&state, &target_id);
    let stats = if can("stats") {
        let p = {
            let db = state.db.lock().unwrap_or_else(|e| e.into_inner());
            crate::load_profile(&db, &target_id)
        };
        json!({ "matches": p.matches, "wins": p.wins })
    } else {
        Value::Null
    };
    let mut out = json!({
        "userId": target_id,
        "name": base["name"],
        "avatar": base["avatar"],
        "iconFrame": base["iconFrame"],
        "rank": base["rank"],
        "self": me_is_target,
        "isFriend": is_friend,
        "stats": stats,
        // この版のサーバーは対戦履歴・使用デッキを記録していない（端末にだけある）
        "history": Value::Null,
        "deck": Value::Null,
    });
    if me_is_target {
        out["privacy"] = json!(privacy);
    }
    reply(StatusCode::OK, json!({ "ok": true, "profile": out }))
}
