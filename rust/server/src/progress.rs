//! プレイヤーレベル（docs/accounts.md「Phase 2：プレイヤーレベル」・data/progression.json。旧 Node 版の server/accounts/progress.js を移した）。
//!
//! - 経験値は、**サーバーが勝敗を確定した試合だけ**（合言葉の部屋・ランクマッチで、本人確認つきで入った席）。
//!   ひとりで遊ぶ・同じ端末はサーバーを通らないので対象外（クライアントの申告を信じない）
//! - 1試合 match.base ＋ 勝ち match.win。相手の席に本人確認つきの人がいなければ（CPU だけなら）match.cpuMultiplier 倍（四捨五入）
//! - 数えない：同じアカウントが2つ以上の席にいる試合。0：match.minTurns 手番未満で終わった試合
//! - 次のレベルまで xpToNext.base ＋ xpToNext.growth × (レベル − 1)。最大 maxLevel。称号は titles。レベルはカードの性能を変えない
//! - レベル報酬：レベル2以上で、1レベルにつき1回、コイン（levelReward.coins、milestones のレベルはその値）。サーバーのお財布に入る
//! - 対戦のコイン（progression.json の matchCoins）は、まだ入れていない（v2 は /api/economy/matchReward でお財布に入れている）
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

use crate::{ranked, AppState, Room};

#[derive(Debug, Clone)]
pub struct ProgressConfig {
    pub max_level: u32,
    pub xp_base: u64,
    pub xp_growth: u64,
    pub match_base: f64,
    pub match_win: f64,
    pub min_turns: u32,
    pub cpu_multiplier: f64,
    pub reward_coins: i32,
    pub milestones: BTreeMap<u32, i32>,
    /// (レベル, 称号) の低い順
    pub titles: Vec<(u32, String)>,
}

impl Default for ProgressConfig {
    /// progression.json がないときの既定（旧 Node 版の DEFAULT_PROGRESSION と同じ）
    fn default() -> Self {
        Self {
            max_level: 100,
            xp_base: 60,
            xp_growth: 20,
            match_base: 20.0,
            match_win: 15.0,
            min_turns: 4,
            cpu_multiplier: 0.5,
            reward_coins: 20,
            milestones: BTreeMap::new(),
            titles: vec![(1, "見習い兵".into())],
        }
    }
}

/// data/progression.json を読む（なければ既定。値がおかしいときは起動を止める）
pub fn load_progress_config(data_dir: &Path) -> Result<ProgressConfig, String> {
    let Ok(text) = std::fs::read_to_string(data_dir.join("progression.json")) else {
        return Ok(ProgressConfig::default());
    };
    let v: Value =
        serde_json::from_str(&text).map_err(|e| format!("progression.json が読めません: {e}"))?;
    let bad = |k: &str| format!("progression.json の {k} がおかしいです");
    let mut c = ProgressConfig::default();
    let num = |x: Option<&Value>| x.and_then(|y| y.as_f64());
    if let Some(n) = v.get("maxLevel").and_then(|x| x.as_u64()) {
        c.max_level = u32::try_from(n)
            .ok()
            .filter(|n| *n >= 1)
            .ok_or_else(|| bad("maxLevel"))?;
    }
    if let Some(x) = v.get("xpToNext") {
        c.xp_base = x
            .get("base")
            .and_then(|n| n.as_u64())
            .filter(|n| *n >= 1)
            .ok_or_else(|| bad("xpToNext.base"))?;
        c.xp_growth = x
            .get("growth")
            .and_then(|n| n.as_u64())
            .ok_or_else(|| bad("xpToNext.growth"))?;
    }
    if let Some(m) = v.get("match") {
        c.match_base = num(m.get("base"))
            .filter(|n| *n >= 0.0)
            .ok_or_else(|| bad("match.base"))?;
        c.match_win = num(m.get("win"))
            .filter(|n| *n >= 0.0)
            .ok_or_else(|| bad("match.win"))?;
        c.min_turns = m
            .get("minTurns")
            .and_then(|n| n.as_u64())
            .map(|n| n as u32)
            .ok_or_else(|| bad("match.minTurns"))?;
        c.cpu_multiplier = num(m.get("cpuMultiplier"))
            .filter(|n| *n >= 0.0)
            .ok_or_else(|| bad("match.cpuMultiplier"))?;
    }
    if let Some(r) = v.get("levelReward") {
        c.reward_coins = r
            .get("coins")
            .and_then(|n| n.as_i64())
            .and_then(|n| i32::try_from(n).ok())
            .filter(|n| *n >= 0)
            .ok_or_else(|| bad("levelReward.coins"))?;
        if let Some(ms) = r.get("milestones").and_then(|x| x.as_object()) {
            for (k, x) in ms {
                let lv: u32 = k.parse().map_err(|_| bad("levelReward.milestones"))?;
                let coins = x
                    .as_i64()
                    .and_then(|n| i32::try_from(n).ok())
                    .filter(|n| *n >= 0)
                    .ok_or_else(|| bad("levelReward.milestones"))?;
                c.milestones.insert(lv, coins);
            }
        }
    }
    if let Some(ts) = v.get("titles").and_then(|x| x.as_array()) {
        let mut titles = Vec::new();
        for t in ts {
            let lv = t
                .get("level")
                .and_then(|n| n.as_u64())
                .ok_or_else(|| bad("titles"))? as u32;
            let name = t
                .get("name")
                .and_then(|n| n.as_str())
                .ok_or_else(|| bad("titles"))?;
            titles.push((lv, name.to_string()));
        }
        titles.sort_by_key(|t| t.0);
        if !titles.is_empty() {
            c.titles = titles;
        }
    }
    Ok(c)
}

/// 経験値からレベル（JS の levelInfo と同じ）
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LevelInfo {
    pub level: u32,
    pub xp: u64,
    pub xp_into_level: u64,
    pub xp_for_next: u64,
    pub maxed: bool,
}

impl ProgressConfig {
    fn xp_to_next(&self, level: u32) -> u64 {
        self.xp_base + self.xp_growth * u64::from(level - 1)
    }

    pub fn level_info(&self, xp: u64) -> LevelInfo {
        let mut level = 1;
        let mut start = 0u64;
        while level < self.max_level && xp >= start + self.xp_to_next(level) {
            start += self.xp_to_next(level);
            level += 1;
        }
        let maxed = level >= self.max_level;
        LevelInfo {
            level,
            xp,
            xp_into_level: if maxed { 0 } else { xp - start },
            xp_for_next: if maxed { 0 } else { self.xp_to_next(level) },
            maxed,
        }
    }

    pub fn title_for(&self, level: u32) -> String {
        let mut name = self.titles.first().map(|t| t.1.clone()).unwrap_or_default();
        for (lv, n) in &self.titles {
            if level >= *lv {
                name = n.clone();
            }
        }
        name
    }

    pub fn reward_coins(&self, level: u32) -> i32 {
        self.milestones
            .get(&level)
            .copied()
            .unwrap_or(self.reward_coins)
    }
}

/// 試合が決着していたら、経験値を1回だけ記録して、その席に知らせる（progressResult）
pub fn record_match(state: &AppState, room: &mut Room) {
    if room.game.phase() != "gameOver" || room.progress_recorded {
        return;
    }
    room.progress_recorded = true;
    // 経験値を書く前に「記録した」印を保存する（書いたあとで落ちても、再起動のあとに二重に入らない。落ちたら入らないほうを選ぶ）。
    // 印を保存できなければ書かない（印を戻して、次の操作のときにもう一度試す）
    if room.persist(state).is_err() {
        room.progress_recorded = false;
        return;
    }
    let st = room.game.get_state(None);
    let winner = st.winner.clone().unwrap_or_default();
    let turns = st.turn;
    // 席 → userId（合言葉の部屋は本人確認つきで入った席、ランクマッチは両方の席）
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
    let seats: Vec<String> = {
        let mut v: Vec<String> = room.seats.keys().cloned().collect();
        v.sort();
        v
    };
    let cfg = &state.progress_cfg;
    let mut changes = serde_json::Map::new();
    for seat in &seats {
        let Some(uid) = users.get(seat) else { continue };
        let same_account = users.values().filter(|u| *u == uid).count();
        let others = seats.iter().any(|o| o != seat && users.get(o) != Some(uid));
        if same_account != 1 || !others {
            continue;
        }
        let won = *seat == winner;
        let xp = if turns < cfg.min_turns {
            0
        } else {
            let humans = seats
                .iter()
                .filter(|o| *o != seat && users.contains_key(*o))
                .count();
            let raw = cfg.match_base + if won { cfg.match_win } else { 0.0 };
            (if humans > 0 {
                raw
            } else {
                raw * cfg.cpu_multiplier
            })
            .round()
            .max(0.0) as u64
        };
        // ミッション（missions.rs）：経験値と同じ席を数える（すぐ終わった試合でも数える。旧 Node 版と同じ）
        let delta = crate::missions::MatchDelta {
            won,
            ranked: room.ranked.is_some(),
            stats: room.match_stats.get(seat).copied().unwrap_or_default(),
        };
        let (before, after, completed) = {
            let db = state.db.lock().unwrap_or_else(|e| e.into_inner());
            let mut p = crate::load_profile(&db, uid);
            let before = cfg.level_info(p.xp).level;
            p.xp += xp;
            let after = cfg.level_info(p.xp).level;
            let missions_before = p.mission_progress.clone();
            let completed = crate::missions::apply_match(state, &mut p, &delta, (state.clock)());
            let changed = xp > 0 || p.mission_progress != missions_before;
            if changed && crate::save_profile(&db, &p).is_err() {
                continue;
            }
            (before, after, completed)
        };
        changes.insert(
            seat.clone(),
            json!({ "won": won, "xpGained": xp, "levelBefore": before, "levelAfter": after, "leveledUp": after > before, "missionsCompleted": completed }),
        );
    }
    if !changes.is_empty() {
        room.push_raw(json!({ "type": "progressResult", "changes": changes }));
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProgressReq {
    user_id: String,
    secret: String,
    #[serde(default)]
    level: Option<u32>,
}

fn summary(state: &AppState, p: &crate::EconomyProfile) -> Value {
    let cfg = &state.progress_cfg;
    let lv = cfg.level_info(p.xp);
    let rewards: Vec<Value> = (2..=lv.level)
        .filter(|l| !p.level_rewards.contains(l))
        .map(|l| json!({ "level": l, "coins": cfg.reward_coins(l) }))
        .collect();
    json!({
        "xp": lv.xp, "level": lv.level, "xpIntoLevel": lv.xp_into_level, "xpForNext": lv.xp_for_next, "maxed": lv.maxed,
        "title": cfg.title_for(lv.level), "rewards": rewards, "coins": p.coins,
    })
}

/// 自分のレベル・経験値・称号・受け取れるレベル報酬
pub async fn api_progress(
    State(state): State<Arc<AppState>>,
    Json(req): Json<ProgressReq>,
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
    let mut v = summary(&state, &p);
    v["ok"] = json!(true);
    (StatusCode::OK, Json(v))
}

/// レベル報酬を受け取る（level を省略すると、受け取れるものを全部）。同じレベルは1回だけ
pub async fn api_progress_claim(
    State(state): State<Arc<AppState>>,
    Json(req): Json<ProgressReq>,
) -> impl IntoResponse {
    state.requests_total.fetch_add(1, Ordering::Relaxed);
    let acc = match ranked::authenticate(&state, &req.user_id, &req.secret) {
        Ok(a) => a,
        Err(e) => return e,
    };
    let cfg = &state.progress_cfg;
    let db = state.db.lock().unwrap_or_else(|e| e.into_inner());
    let mut p = crate::load_profile(&db, &acc.user_id);
    let level = cfg.level_info(p.xp).level;
    let want: Vec<u32> = match req.level {
        Some(l) => {
            if l < 2 || l > level {
                return (
                    StatusCode::OK,
                    Json(json!({ "ok": false, "reason": "まだ受け取れません" })),
                );
            }
            if p.level_rewards.contains(&l) {
                return (
                    StatusCode::OK,
                    Json(json!({ "ok": false, "reason": "もう受け取っています" })),
                );
            }
            vec![l]
        }
        None => (2..=level)
            .filter(|l| !p.level_rewards.contains(l))
            .collect(),
    };
    if want.is_empty() {
        return (
            StatusCode::OK,
            Json(json!({ "ok": false, "reason": "受け取れる報酬がありません" })),
        );
    }
    let coins: i32 = want.iter().map(|l| cfg.reward_coins(*l)).sum();
    p.add_coins(coins, "levelReward", (state.clock)());
    p.level_rewards.extend(want.iter().copied());
    p.level_rewards.sort_unstable();
    if let Err(e) = crate::save_profile(&db, &p) {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "ok": false, "reason": e })),
        );
    }
    let mut v = summary(&state, &p);
    v["ok"] = json!(true);
    v["claimed"] = json!(want);
    v["coinsGained"] = json!(coins);
    (StatusCode::OK, Json(v))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn levels_follow_the_formula() {
        let c = ProgressConfig::default();
        // 60, 80, 100, …
        assert_eq!(c.level_info(0).level, 1);
        assert_eq!(c.level_info(59).level, 1);
        assert_eq!(
            c.level_info(60),
            LevelInfo {
                level: 2,
                xp: 60,
                xp_into_level: 0,
                xp_for_next: 80,
                maxed: false
            }
        );
        assert_eq!(c.level_info(139).level, 2);
        assert_eq!(c.level_info(140).level, 3);
        assert!(c.level_info(u64::MAX / 4).maxed);
        assert_eq!(c.level_info(u64::MAX / 4).level, 100);
    }

    #[test]
    fn real_progression_json_loads() {
        let root = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .parent()
            .unwrap()
            .to_path_buf();
        let c = load_progress_config(&root.join("data")).unwrap();
        assert_eq!(c.reward_coins(5), 100);
        assert_eq!(c.reward_coins(6), c.reward_coins);
        assert_eq!(c.title_for(1), "見習い兵");
        assert_eq!(c.title_for(12), "一人前の騎士");
    }

    /// JS（web/tests/progression.test.mjs）と同じ表：経験値 → レベル・称号、レベル → 報酬コイン
    #[test]
    fn matches_the_golden_table_shared_with_the_web() {
        let golden: Value = serde_json::from_str(include_str!(
            "../../../web/tests/fixtures/progression_golden.json"
        ))
        .unwrap();
        let root = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .parent()
            .unwrap()
            .to_path_buf();
        let cases = [
            ("default", ProgressConfig::default()),
            ("real", load_progress_config(&root.join("data")).unwrap()),
        ];
        for (name, cfg) in cases {
            let g = &golden[name];
            let rows = g["expect"].as_array().unwrap();
            assert!(rows.len() > 100, "{name}");
            for r in rows {
                let xp = r["xp"].as_u64().unwrap();
                let lv = cfg.level_info(xp);
                let at = format!("{name} xp={xp}");
                assert_eq!(u64::from(lv.level), r["level"].as_u64().unwrap(), "{at}");
                assert_eq!(lv.xp_into_level, r["xpIntoLevel"].as_u64().unwrap(), "{at}");
                assert_eq!(lv.xp_for_next, r["xpForNext"].as_u64().unwrap(), "{at}");
                assert_eq!(lv.maxed, r["maxed"].as_bool().unwrap(), "{at}");
                assert_eq!(
                    cfg.title_for(lv.level),
                    r["title"].as_str().unwrap(),
                    "{at}"
                );
            }
            let coins = g["rewardCoins"].as_array().unwrap();
            assert_eq!(coins.len(), cfg.max_level as usize, "{name}");
            for (i, c) in coins.iter().enumerate() {
                assert_eq!(
                    i64::from(cfg.reward_coins(i as u32 + 1)),
                    c.as_i64().unwrap(),
                    "{name} Lv{}",
                    i + 1
                );
            }
        }
    }
}
