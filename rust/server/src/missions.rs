//! 期間つきのミッション（docs/accounts.md「Phase 6：ミッション」。旧 Node 版の server/accounts/missions.js を移した）。
//!
//! - 種類：**デイリー**（プールから日付で決まる `pickDaily` 個。全員同じ）・**ウィークリー**・**シーズン**。区切りは日本時間
//!   （デイリーは毎日 0:00、ウィークリーは月曜 0:00、シーズンは `seasons.json`）。数値は `data/missions.json`
//! - **進み具合はサーバーが数える**：サーバーが勝敗を確定した試合（progress::record_match が経験値を数える席と同じ）と、
//!   その試合でサーバーが見たゲームのイベント（`cardsFused`・`monsterDefeated`）から。画面が「達成した」と送る口はない
//! - 報酬（`/api/missions/claim`）：今の期間の、達成済みで未受け取りのものだけ。コインと「受け取った」の記録は同じ保存で入る
//!   （お財布はデータベースの鍵を持ったまま読み書きするので、同時に押しても1回だけ）。期間が終わると受け取れない
//! - v2 の画面の「1回きりのミッション」（`data/v2/economy.json`・`/api/economy/mission`）とは別のもの
//!
//! デイリーの選び方は旧版（sha256 の並び）と違い、FNV-1a の並び（どちらも日付と ID だけで決まる。サーバーは Rust 版だけなので、
//! 全員が同じものを見ることは変わらない）
use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::sync::atomic::Ordering;
use std::sync::Arc;

use axum::extract::State;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::Json;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::{ranked, AppState, EconomyProfile};

const DAY_MS: i64 = 24 * 3600 * 1000;
const JST_MS: i64 = 9 * 3600 * 1000;
/// 数えられるもの
pub const METRICS: [&str; 6] = [
    "matches",
    "wins",
    "fuses",
    "monsters",
    "rankedMatches",
    "rankedWins",
];
pub const KINDS: [&str; 3] = ["daily", "weekly", "season"];

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct MissionDef {
    pub id: String,
    pub name: String,
    pub metric: String,
    pub target: u32,
    pub coins: i32,
}

#[derive(Debug, Clone, Deserialize)]
pub struct MissionsConfig {
    #[serde(rename = "pickDaily", default = "default_pick")]
    pub pick_daily: usize,
    pub daily: Vec<MissionDef>,
    pub weekly: Vec<MissionDef>,
    pub season: Vec<MissionDef>,
}

fn default_pick() -> usize {
    3
}

impl MissionsConfig {
    fn list(&self, kind: &str) -> &[MissionDef] {
        match kind {
            "daily" => &self.daily,
            "weekly" => &self.weekly,
            _ => &self.season,
        }
    }
}

/// data/missions.json を読む。おかしければ起動を止める
pub fn load_missions_config(data_dir: &Path) -> Result<MissionsConfig, String> {
    let path = data_dir.join("missions.json");
    let text = fs::read_to_string(&path).map_err(|e| format!("missions.json: {e}"))?;
    let cfg: MissionsConfig =
        serde_json::from_str(&text).map_err(|e| format!("missions.json: {e}"))?;
    validate(&cfg)?;
    Ok(cfg)
}

pub fn validate(cfg: &MissionsConfig) -> Result<(), String> {
    let mut seen = std::collections::HashSet::new();
    for kind in KINDS {
        for m in cfg.list(kind) {
            if !seen.insert(m.id.as_str()) {
                return Err(format!("missions.json: id「{}」が重なっています", m.id));
            }
            if !METRICS.contains(&m.metric.as_str()) {
                return Err(format!(
                    "missions.json: {} の metric「{}」は使えません",
                    m.id, m.metric
                ));
            }
            if m.target == 0 || m.coins < 0 {
                return Err(format!(
                    "missions.json: {} の target は1以上、coins は0以上にしてください",
                    m.id
                ));
            }
        }
    }
    if cfg.pick_daily == 0 {
        return Err("missions.json: pickDaily は1以上にしてください".into());
    }
    Ok(())
}

/// お財布に残す、1つのミッションの1つの期間の進み具合
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MissionProgress {
    pub id: String,
    /// 期間の鍵（デイリー "2026-11-30"・ウィークリー "w2026-11-30"（月曜の日付）・シーズン "s1"）
    pub period: String,
    pub progress: u32,
    #[serde(default)]
    pub completed_at: Option<i64>,
    #[serde(default)]
    pub claimed_at: Option<i64>,
}

/// 1試合で席ごとに数えたもの（Room がイベントから数える）
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
pub struct MatchStats {
    pub fuses: u32,
    pub monsters: u32,
}

/// 部屋に流すゲームのイベントから、合成と魔物のとどめを数える
pub fn count_event(stats: &mut HashMap<String, MatchStats>, ev: &Value) {
    let kind = ev.get("type").and_then(|v| v.as_str()).unwrap_or("");
    let Some(pid) = ev.get("playerId").and_then(|v| v.as_str()) else {
        return;
    };
    match kind {
        "cardsFused" => stats.entry(pid.to_string()).or_default().fuses += 1,
        "monsterDefeated" => stats.entry(pid.to_string()).or_default().monsters += 1,
        _ => {}
    }
}

/// 1970-01-01 からの日数 → "YYYY-MM-DD"（グレゴリオ暦）
fn civil_date(days: i64) -> String {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02}")
}

/// 期間の鍵と、次に切り替わる時刻
#[derive(Debug, Clone, PartialEq)]
pub struct Period {
    pub key: String,
    pub resets_at: i64,
}

/// 今のデイリー・ウィークリー・シーズンの期間（日本時間）
pub fn periods(state: &AppState, t: i64) -> [Period; 3] {
    let day = (t + JST_MS).div_euclid(DAY_MS);
    // 1970-01-01 は木曜。月曜を0にする
    let dow = (day + 3).rem_euclid(7);
    let week = day - dow;
    let (season, _, ends) = state.ranked.seasons.season_at(t);
    [
        Period {
            key: civil_date(day),
            resets_at: (day + 1) * DAY_MS - JST_MS,
        },
        Period {
            key: format!("w{}", civil_date(week)),
            resets_at: (week + 7) * DAY_MS - JST_MS,
        },
        Period {
            key: format!("s{season}"),
            resets_at: ends,
        },
    ]
}

fn fnv1a(s: &str) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in s.bytes() {
        h ^= u64::from(b);
        h = h.wrapping_mul(0x0100_0000_01b3);
    }
    h
}

/// その日のデイリー（プールから、日付だけで決まる pickDaily 個。全員同じ）
pub fn daily_list<'a>(cfg: &'a MissionsConfig, key: &str) -> Vec<&'a MissionDef> {
    let mut pool: Vec<&MissionDef> = cfg.daily.iter().collect();
    pool.sort_by_key(|m| (fnv1a(&format!("{key}:{}", m.id)), m.id.clone()));
    pool.truncate(cfg.pick_daily);
    pool
}

/// 今の期間に出ているミッション（種類ごとに、期間とミッションの一覧）
pub fn active(state: &AppState, t: i64) -> Vec<(&'static str, Period, Vec<&MissionDef>)> {
    let cfg = &state.missions_cfg;
    let ps = periods(state, t);
    KINDS
        .iter()
        .zip(ps)
        .map(|(kind, p)| {
            let list = if *kind == "daily" {
                daily_list(cfg, &p.key)
            } else {
                cfg.list(kind).iter().collect()
            };
            (*kind, p, list)
        })
        .collect()
}

/// 終わったデイリー・ウィークリーの記録を消す（シーズンの記録は残す。受け取らなかった日・週のものは受け取れなくなる）
fn purge(p: &mut EconomyProfile, ps: &[Period; 3]) {
    p.mission_progress
        .retain(|m| m.period.starts_with('s') || m.period == ps[0].key || m.period == ps[1].key);
}

/// 1人ぶんの試合の結果
#[derive(Debug, Clone, Copy, Default)]
pub struct MatchDelta {
    pub won: bool,
    pub ranked: bool,
    pub stats: MatchStats,
}

impl MatchDelta {
    fn of(&self, metric: &str) -> u32 {
        match metric {
            "matches" => 1,
            "wins" => u32::from(self.won),
            "fuses" => self.stats.fuses,
            "monsters" => self.stats.monsters,
            "rankedMatches" => u32::from(self.ranked),
            "rankedWins" => u32::from(self.ranked && self.won),
            _ => 0,
        }
    }
}

/// 確定した試合の結果を、そのお財布のミッションに足す。新しく達成したミッションの ID を返す（保存は呼ぶ側）
pub fn apply_match(
    state: &AppState,
    p: &mut EconomyProfile,
    d: &MatchDelta,
    t: i64,
) -> Vec<String> {
    let act = active(state, t);
    let ps = periods(state, t);
    purge(p, &ps);
    let mut done = Vec::new();
    for (_, period, list) in &act {
        for m in list {
            let add = d.of(&m.metric);
            if add == 0 {
                continue;
            }
            let idx = match p
                .mission_progress
                .iter()
                .position(|e| e.id == m.id && e.period == period.key)
            {
                Some(i) => i,
                None => {
                    p.mission_progress.push(MissionProgress {
                        id: m.id.clone(),
                        period: period.key.clone(),
                        ..Default::default()
                    });
                    p.mission_progress.len() - 1
                }
            };
            let e = &mut p.mission_progress[idx];
            e.progress = (e.progress + add).min(m.target);
            if e.progress >= m.target && e.completed_at.is_none() {
                e.completed_at = Some(t);
                done.push(m.id.clone());
            }
        }
    }
    done
}

/// 画面に返す一覧
pub fn view(state: &AppState, p: &EconomyProfile, t: i64) -> Value {
    let mut out = serde_json::Map::new();
    for (kind, period, list) in active(state, t) {
        let missions: Vec<Value> = list
            .iter()
            .map(|m| {
                let e = p
                    .mission_progress
                    .iter()
                    .find(|e| e.id == m.id && e.period == period.key);
                json!({
                    "id": m.id, "name": m.name, "metric": m.metric, "target": m.target, "coins": m.coins,
                    "progress": e.map_or(0, |e| e.progress),
                    "completed": e.is_some_and(|e| e.completed_at.is_some()),
                    "claimed": e.is_some_and(|e| e.claimed_at.is_some()),
                })
            })
            .collect();
        out.insert(
            kind.to_string(),
            json!({ "key": period.key, "resetsAt": period.resets_at, "missions": missions }),
        );
    }
    Value::Object(out)
}

/// 今の期間で、達成していてまだ受け取っていないミッションの数（ホームの札に使う）
pub fn claimable_count(state: &AppState, p: &EconomyProfile, t: i64) -> usize {
    active(state, t)
        .iter()
        .map(|(_, period, list)| {
            list.iter()
                .filter(|m| {
                    p.mission_progress.iter().any(|e| {
                        e.id == m.id
                            && e.period == period.key
                            && e.completed_at.is_some()
                            && e.claimed_at.is_none()
                    })
                })
                .count()
        })
        .sum()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MissionsReq {
    user_id: String,
    secret: String,
    #[serde(default)]
    mission_id: Option<String>,
}

fn reply(code: StatusCode, v: Value) -> (StatusCode, Json<Value>) {
    (code, Json(v))
}

/// 今のミッションと進み具合
pub async fn api_missions(
    State(state): State<Arc<AppState>>,
    Json(req): Json<MissionsReq>,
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
    let mut v = view(&state, &p, (state.clock)());
    v["ok"] = json!(true);
    reply(StatusCode::OK, v)
}

/// 報酬を受け取る（今の期間の、達成済みで未受け取りのものだけ）
pub async fn api_missions_claim(
    State(state): State<Arc<AppState>>,
    Json(req): Json<MissionsReq>,
) -> impl IntoResponse {
    state.requests_total.fetch_add(1, Ordering::Relaxed);
    let acc = match ranked::authenticate(&state, &req.user_id, &req.secret) {
        Ok(a) => a,
        Err(e) => return e,
    };
    let fail = |reason: &str| reply(StatusCode::OK, json!({ "ok": false, "reason": reason }));
    let Some(mid) = req.mission_id.as_deref() else {
        return fail("ミッションを選んでください");
    };
    let t = (state.clock)();
    let cfg = &state.missions_cfg;
    if !KINDS
        .iter()
        .any(|k| cfg.list(k).iter().any(|m| m.id == mid))
    {
        return fail("そのミッションはありません");
    }
    let found = active(&state, t).into_iter().find_map(|(_, period, list)| {
        list.iter()
            .find(|m| m.id == mid)
            .map(|m| ((*m).clone(), period.key))
    });
    let Some((m, key)) = found else {
        return fail("そのミッションは、いまはありません");
    };
    let db = state.db.lock().unwrap_or_else(|e| e.into_inner());
    let mut p = crate::load_profile(&db, &acc.user_id);
    purge(&mut p, &periods(&state, t));
    let Some(e) = p
        .mission_progress
        .iter_mut()
        .find(|e| e.id == m.id && e.period == key)
    else {
        return fail("まだ達成していません");
    };
    if e.completed_at.is_none() {
        return fail("まだ達成していません");
    }
    if e.claimed_at.is_some() {
        return fail("もう受け取っています");
    }
    e.claimed_at = Some(t);
    p.add_coins(m.coins, "mission", t);
    if let Err(err) = crate::save_profile(&db, &p) {
        return reply(
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({ "ok": false, "reason": err }),
        );
    }
    drop(db);
    let mut v = view(&state, &p, t);
    v["ok"] = json!(true);
    v["missionId"] = json!(m.id);
    v["granted"] = json!(m.coins);
    v["coins"] = json!(p.coins);
    reply(StatusCode::OK, v)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn civil_dates() {
        assert_eq!(civil_date(0), "1970-01-01");
        assert_eq!(civil_date(-1), "1969-12-31");
        assert_eq!(civil_date(20_454), "2026-01-01");
        assert_eq!(civil_date(11_016), "2000-02-29");
    }

    #[test]
    fn real_missions_json_loads() {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../data");
        let cfg = load_missions_config(&dir).unwrap();
        assert!(!cfg.daily.is_empty() && !cfg.weekly.is_empty() && !cfg.season.is_empty());
        let a = daily_list(&cfg, "2026-11-30");
        assert_eq!(a.len(), cfg.pick_daily.min(cfg.daily.len()));
        let b = daily_list(&cfg, "2026-11-30");
        assert_eq!(
            a.iter().map(|m| &m.id).collect::<Vec<_>>(),
            b.iter().map(|m| &m.id).collect::<Vec<_>>()
        );
    }

    #[test]
    fn bad_metric_or_duplicate_id_is_rejected() {
        let m = |id: &str, metric: &str| MissionDef {
            id: id.into(),
            name: "x".into(),
            metric: metric.into(),
            target: 1,
            coins: 1,
        };
        let mut cfg = MissionsConfig {
            pick_daily: 1,
            daily: vec![m("a", "matches")],
            weekly: vec![m("a", "wins")],
            season: vec![],
        };
        assert!(validate(&cfg).unwrap_err().contains("重なって"));
        cfg.weekly = vec![m("b", "claims")];
        assert!(validate(&cfg).unwrap_err().contains("metric"));
    }

    #[test]
    fn count_event_counts_fuses_and_monster_kills() {
        let mut s = HashMap::new();
        count_event(&mut s, &json!({ "type": "cardsFused", "playerId": "p1" }));
        count_event(&mut s, &json!({ "type": "cardsFused", "playerId": "p1" }));
        count_event(
            &mut s,
            &json!({ "type": "monsterDefeated", "playerId": "p2", "monsterId": "m01" }),
        );
        count_event(&mut s, &json!({ "type": "cardPlayed", "playerId": "p1" }));
        assert_eq!(
            s["p1"],
            MatchStats {
                fuses: 2,
                monsters: 0
            }
        );
        assert_eq!(
            s["p2"],
            MatchStats {
                fuses: 0,
                monsters: 1
            }
        );
    }
}
