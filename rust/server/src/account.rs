//! アカウントの削除とデータの書き出し（docs/accounts.md「データの書き出し」「削除」。旧 Node 版の dataexport.js・アカウント削除を移した）。
//!
//! - 書き出し（`/api/account/export`）：自分のアカウント・公開設定・お財布（コイン・ポイント・所持品・戦績・ガチャ回数・ミッション）・
//!   経験値・ランクの記録・フレンド（相手は名前だけ）を JSON で。**ログイン用の鍵（secret）・他人の userId・MMR は含めない**。1時間に3回まで
//! - 削除（`/api/account/delete`、`confirm: "delete"`）：アカウント・お財布・ランク・引き継ぎコード・フレンド（ほかの人の記録からも外す）・
//!   フレンドコードを1つの書き込みトランザクションで消す。名前検索の索引・オンライン状態・招待・ランクの待ち行列からも外す。
//!   この版のサーバーは対戦履歴を記録していないので、「相手の戦績に残る名前を（削除済み）にする」ものはない
use std::sync::atomic::Ordering;
use std::sync::Arc;

use axum::extract::State;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::Json;
use redb::ReadableTable;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::ranked::{self, RankRecord, ACCOUNTS_TABLE, RANKED_TABLE, TRANSFER_TABLE};
use crate::{friends, AppState, PROFILES_TABLE};

/// 書き出しは1時間に3回まで（docs/accounts.md）
pub const EXPORTS_PER_HOUR: usize = 3;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountReq {
    user_id: String,
    secret: String,
    #[serde(default)]
    confirm: Option<String>,
}

fn reply(code: StatusCode, v: Value) -> (StatusCode, Json<Value>) {
    (code, Json(v))
}

/// 自分のデータを JSON で書き出す
pub async fn api_account_export(
    State(state): State<Arc<AppState>>,
    Json(req): Json<AccountReq>,
) -> impl IntoResponse {
    state.requests_total.fetch_add(1, Ordering::Relaxed);
    let acc = match ranked::authenticate(&state, &req.user_id, &req.secret) {
        Ok(a) => a,
        Err(e) => return e,
    };
    if !state
        .friend_limits
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .hit(
            &acc.user_id,
            "export",
            EXPORTS_PER_HOUR,
            3_600_000,
            (state.clock)(),
        )
    {
        return reply(
            StatusCode::OK,
            json!({ "ok": false, "reason": "書き出しは1時間に3回までです。少し待ってください" }),
        );
    }
    let (wallet, rank) = {
        let db = state.db.lock().unwrap_or_else(|e| e.into_inner());
        let p = crate::load_profile(&db, &acc.user_id);
        let r: Option<RankRecord> = ranked::read_json(&db, RANKED_TABLE, &acc.user_id);
        (p, r)
    };
    let social = match friends::export_for(&state, &acc.user_id) {
        Ok(v) => v,
        Err(e) => {
            return reply(
                StatusCode::INTERNAL_SERVER_ERROR,
                json!({ "ok": false, "reason": e }),
            )
        }
    };
    let decks = match crate::decks::export_for(&state, &acc.user_id) {
        Ok(v) => v,
        Err(e) => {
            return reply(
                StatusCode::INTERNAL_SERVER_ERROR,
                json!({ "ok": false, "reason": e }),
            )
        }
    };
    let lv = state.progress_cfg.level_info(wallet.xp);
    // ランク：シーズンごとの RP・試合数など（MMR は入れない）。最近の相手（他人の userId）も入れない
    let ranked_out = rank.map(|r| {
        json!({
            "seasons": r.seasons.iter().map(|e| json!({
                "season": e.season, "rp": e.rp, "peakRp": e.peak_rp, "matches": e.matches, "wins": e.wins, "placementLeft": e.placement_left,
            })).collect::<Vec<_>>(),
            "claimedSeasons": r.claimed_seasons,
        })
    });
    let out = json!({
        "ok": true,
        "exportedAt": (state.clock)(),
        "account": {
            "userId": acc.user_id, "name": acc.name, "createdAt": acc.created_at, "avatar": acc.avatar, "iconFrame": acc.icon_frame,
            "privacy": crate::profile::privacy_of(&state, &acc),
        },
        "wallet": {
            "coins": wallet.coins, "points": wallet.points, "ownedSkins": wallet.owned_skins, "matches": wallet.matches, "wins": wallet.wins,
            "gachaRolls": wallet.gacha_rolls, "pityCount": wallet.pity_count, "claimedMissions": wallet.claimed_missions,
            "gachaHistory": wallet.gacha_history,
            "ledger": wallet.ledger,
            "missionProgress": wallet.mission_progress,
        },
        "progress": { "xp": wallet.xp, "level": lv.level, "levelRewards": wallet.level_rewards },
        "ranked": ranked_out,
        "social": social,
        "decks": decks,
    });
    reply(StatusCode::OK, out)
}

/// アカウントと関連データをすべて消す（`confirm: "delete"` が要る。元に戻せない）
pub async fn api_account_delete(
    State(state): State<Arc<AppState>>,
    Json(req): Json<AccountReq>,
) -> impl IntoResponse {
    state.requests_total.fetch_add(1, Ordering::Relaxed);
    let acc = match ranked::authenticate(&state, &req.user_id, &req.secret) {
        Ok(a) => a,
        Err(e) => return e,
    };
    if req.confirm.as_deref() != Some("delete") {
        return reply(
            StatusCode::OK,
            json!({ "ok": false, "reason": "確認のため confirm に \"delete\" を入れてください" }),
        );
    }
    let uid = acc.user_id.clone();
    let result = {
        let db = state.db.lock().unwrap_or_else(|e| e.into_inner());
        (|| -> Result<(), String> {
            let txn = db.begin_write().map_err(|e| e.to_string())?;
            {
                for def in [ACCOUNTS_TABLE, PROFILES_TABLE, RANKED_TABLE] {
                    let mut t = txn.open_table(def).map_err(|e| e.to_string())?;
                    t.remove(uid.as_str()).map_err(|e| e.to_string())?;
                }
                // 引き継ぎコード（コード → userId）：自分のものを全部
                let mut t = txn.open_table(TRANSFER_TABLE).map_err(|e| e.to_string())?;
                let mine: Vec<String> = t
                    .iter()
                    .map_err(|e| e.to_string())?
                    .filter_map(|r| r.ok())
                    .filter(|(_, v)| {
                        serde_json::from_str::<Value>(v.value())
                            .ok()
                            .and_then(|x| {
                                x.get("userId").and_then(|u| u.as_str()).map(|u| u == uid)
                            })
                            .unwrap_or(false)
                    })
                    .map(|(k, _)| k.value().to_string())
                    .collect();
                for k in mine {
                    t.remove(k.as_str()).map_err(|e| e.to_string())?;
                }
                friends::delete_user(&txn, &uid)?;
                crate::decks::delete_user(&txn, &uid)?;
            }
            txn.commit().map_err(|e| e.to_string())
        })()
    };
    if let Err(e) = result {
        return reply(
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({ "ok": false, "reason": e }),
        );
    }
    // メモリにあるもの：名前検索の索引・オンライン状態と招待・ランクの待ち行列
    state
        .name_index
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&uid);
    state
        .friend_live
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .forget(&uid);
    {
        let mut mm = state.matchmaker.lock().unwrap_or_else(|e| e.into_inner());
        mm.queue.retain(|q| q.user_id != uid);
        mm.results.remove(&uid);
    }
    reply(StatusCode::OK, json!({ "ok": true }))
}
