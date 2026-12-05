#![forbid(unsafe_code)]

pub mod account;
pub mod collection;
pub mod decks;
pub mod economy;
pub mod friends;
pub mod gacha;
pub mod home;
pub mod live;
pub mod missions;
pub mod profile;
pub mod progress;
pub mod ranked;
pub mod ratelimit;
pub mod room;
pub mod stream;
pub mod util;
pub mod wallet;

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::Instant;

use axum::extract::{DefaultBodyLimit, State};
use axum::http::{header, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Json};
use axum::routing::{get, post};
use axum::Router;
use redb::{Database, TableDefinition};
use serde_json::{json, Value};
use tower_http::cors::{AllowOrigin, Any, CorsLayer};
use tower_http::services::ServeDir;

use castlefield_core::data::{
    parse_map_str, CardDef, CastleDef, DeckDef, GameConfig, GameSetup, MonsterDef, RarityDef,
    RulesDef, StageDef, UpgradeDef, WeatherDef,
};
use castlefield_core::json::parse_json;

pub(crate) use economy::{load_profile, save_profile};
pub use economy::{
    EconomyProfile, GachaLog, LedgerEntry, DEFAULT_SKINS, GACHA_HISTORY_MAX, LEDGER_MAX,
};
pub use live::{ExtraDeck, GameRecipe};
pub(crate) use room::state_to_value;
pub use room::{
    busy_users, filter_event_for, playable_for, settle_ranked, sweep_rooms, upgrades_for,
    RankedMeta, Room, SequencedMsg, ShopItem, BUSY_IDLE_MS, CPU_LEVELS, ROOM_RECREATE_MS,
};

pub(crate) const PROFILES_TABLE: TableDefinition<&str, &str> = TableDefinition::new("profiles");

pub struct AppState {
    pub started_at: Instant,
    pub base_config: GameConfig,
    pub shop_items: Vec<ShopItem>,
    pub gacha: gacha::GachaConfig,
    /// ガチャの景品（shop.json の品を gacha.json の world・includePriced で絞ったもの）
    pub gacha_pool: Vec<ShopItem>,
    /// shop.json の中身（装備の枠・品の slot・target・world を見る）
    pub shop_json: Value,
    /// 送れるスタンプの ID（data/stamps.json。画面とサーバーが同じ一覧を読む）
    pub stamp_ids: Vec<String>,
    pub rooms: RwLock<HashMap<String, Arc<Mutex<Room>>>>,
    pub tokens: RwLock<HashMap<String, (String, String)>>,
    pub db: Mutex<Database>,
    pub next_token_seq: AtomicU64,
    pub requests_total: AtomicU64,
    pub ranked: ranked::RankedConfig,
    pub matchmaker: Mutex<ranked::Matchmaker>,
    /// IP ごとの回数の制限（ratelimit.rs）
    pub ip_limits: Mutex<ratelimit::IpLimiter>,
    /// `CF_TRUST_PROXY=1`：リバースプロキシの後ろ。X-Forwarded-For を信じる
    pub trust_proxy: bool,
    /// 今の時刻（ミリ秒）。テストで差しかえる
    pub clock: Arc<dyn Fn() -> i64 + Send + Sync>,
    /// フレンドの名前検索の索引（userId → 小文字にした表示名。userId の順）。検索のたびに全アカウントを読まないため
    pub name_index: Mutex<std::collections::BTreeMap<String, String>>,
    /// data/profile.json の公開設定（既定と使える値）
    pub profile_cfg: profile::ProfileConfig,
    /// data/progression.json（プレイヤーレベル）
    pub progress_cfg: progress::ProgressConfig,
    /// 期間つきのミッション（data/missions.json）
    pub missions_cfg: missions::MissionsConfig,
    /// クラウドのデッキを保存できるモード（data/modes.json の available）
    pub deck_modes: Vec<String>,
    /// コスト制のデッキの決まりを確かめる data（ランクマッチでクラウドのデッキを使えるか）
    pub cost_deck_data: decks::CostDeckData,
    pub economy: wallet::EconomyConfig,
    pub default_skins: Vec<String>,
    /// フレンドの検索・申請の回数制限
    pub friend_limits: Mutex<friends::RateLimits>,
    /// フレンドのオンライン状態と招待
    pub friend_live: Mutex<friends::Live>,
}

pub fn load_config_from_dir(data_dir: &Path) -> Result<(GameConfig, Vec<ShopItem>), String> {
    let read = |f: &str| fs::read_to_string(data_dir.join(f)).map_err(|e| format!("{f}: {e}"));
    let cards = parse_map_str(&read("cards.json")?, CardDef::from_json)?;
    let rules_json = parse_json(&read("rules.json")?)?;
    // マリガン（CLAUDE.md「コイントス・後攻の補正・マリガン」）は rules.json のまま。オンラインは method の mulligan で選ぶ
    let rules = RulesDef::from_json(&rules_json);
    let monsters = parse_map_str(&read("monsters.json")?, MonsterDef::from_json)?;
    let upgrades = parse_map_str(&read("upgrades.json")?, UpgradeDef::from_json)?;
    let castles = parse_map_str(&read("castles.json")?, CastleDef::from_json)?;
    let decks = parse_map_str(&read("decks.json")?, DeckDef::from_json)?;
    let rarities = parse_map_str(&read("rarities.json")?, RarityDef::from_json)?;
    let stages = parse_map_str(&read("stages.json")?, StageDef::from_json)?;
    let weather = parse_map_str(&read("weather.json")?, WeatherDef::from_json)?;

    let shop_val: Value = serde_json::from_str(&read("shop.json")?).unwrap_or(json!({}));
    let mut shop_items = Vec::new();
    if let Some(map) = shop_val.get("items").and_then(|v| v.as_object()) {
        for (id, item) in map {
            if item
                .get("rankReward")
                .map(|v| !v.is_null())
                .unwrap_or(false)
            {
                continue;
            }
            let name = item
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or(id)
                .to_string();
            let rarity = item
                .get("rarity")
                .and_then(|v| v.as_str())
                .unwrap_or("common")
                .to_string();
            // 値段が null の品は売り物でない（以前は 300 として買えてしまった）
            let price = match item.get("price") {
                Some(Value::Null) => -1,
                Some(v) => v.as_i64().unwrap_or(300) as i32,
                None => 300,
            };
            shop_items.push((id.clone(), name, rarity, price));
        }
    }

    let cfg = GameConfig {
        cards,
        rules,
        monsters: Some(monsters),
        upgrades: Some(upgrades),
        castles: Some(castles),
        decks: Some(decks),
        rarities: Some(rarities),
        stages: Some(stages),
        weather: Some(weather),
        setup: Some(GameSetup {
            stage: Some("meadow".into()),
            first_player: Some("p1".into()),
            castles: Some(vec!["standard".into(), "standard".into()]),
            decks: Some(vec!["costBalance".into(), "costAssault".into()]),
        }),
        seed: 20261127,
    };
    Ok((cfg, shop_items))
}

pub fn create_state(data_dir: &Path, db_path: &Path) -> Result<Arc<AppState>, String> {
    create_state_with_clock(data_dir, db_path, Arc::new(ranked::system_now_ms))
}

pub fn create_state_with_clock(
    data_dir: &Path,
    db_path: &Path,
    clock: Arc<dyn Fn() -> i64 + Send + Sync>,
) -> Result<Arc<AppState>, String> {
    if let Some(parent) = db_path.parent().filter(|p| !p.as_os_str().is_empty()) {
        fs::create_dir_all(parent)
            .map_err(|e| format!("failed to create db dir {}: {e}", parent.display()))?;
    }
    let db = Database::create(db_path).map_err(|e| format!("redb open failed: {e}"))?;
    {
        let write_txn = db.begin_write().map_err(|e| e.to_string())?;
        {
            let _ = write_txn
                .open_table(PROFILES_TABLE)
                .map_err(|e| e.to_string())?;
            let _ = write_txn
                .open_table(ranked::ACCOUNTS_TABLE)
                .map_err(|e| e.to_string())?;
            let _ = write_txn
                .open_table(ranked::RANKED_TABLE)
                .map_err(|e| e.to_string())?;
            let _ = write_txn
                .open_table(ranked::TRANSFER_TABLE)
                .map_err(|e| e.to_string())?;
            let _ = write_txn
                .open_table(live::LIVE_ROOMS_TABLE)
                .map_err(|e| e.to_string())?;
            let _ = write_txn
                .open_table(live::LIVE_OPS_TABLE)
                .map_err(|e| e.to_string())?;
        }
        write_txn.commit().map_err(|e| e.to_string())?;
    }
    // フレンドの名前検索の索引（userId → 小文字にした表示名）。起動時に全アカウントから作り、名前を書くたびに直す
    let name_index = ranked::build_name_index(&db)?;
    let (base_config, shop_items) = load_config_from_dir(data_dir)?;
    let ranked_cfg = ranked::load_ranked_config(data_dir)?;
    let economy = wallet::load_economy_config(data_dir)?;
    let profile_cfg = profile::load_profile_config(data_dir)?;
    let progress_cfg = progress::load_progress_config(data_dir)?;
    let missions_cfg = missions::load_missions_config(data_dir)?;
    let deck_modes = decks::load_deck_modes(data_dir);
    let cost_deck_data = decks::load_cost_deck_data(data_dir)?;
    let gacha = gacha::load_gacha_config(data_dir)?;
    let shop_json: Value = std::fs::read_to_string(data_dir.join("shop.json"))
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or(Value::Null);
    let gacha_pool = gacha::gacha_pool(&gacha, &shop_items, &shop_json);
    let stamp_ids = load_stamp_ids(data_dir)?;
    let state = AppState {
        started_at: Instant::now(),
        base_config,
        shop_items,
        gacha,
        gacha_pool,
        shop_json,
        stamp_ids,
        rooms: RwLock::new(HashMap::new()),
        tokens: RwLock::new(HashMap::new()),
        db: Mutex::new(db),
        next_token_seq: AtomicU64::new(1),
        requests_total: AtomicU64::new(0),
        ranked: ranked_cfg,
        matchmaker: Mutex::new(ranked::Matchmaker::default()),
        ip_limits: Mutex::new(ratelimit::IpLimiter::default()),
        trust_proxy: std::env::var("CF_TRUST_PROXY").is_ok_and(|v| v == "1"),
        clock,
        economy,
        default_skins: DEFAULT_SKINS.iter().map(|s| s.to_string()).collect(),
        friend_limits: Mutex::new(friends::RateLimits::default()),
        friend_live: Mutex::new(friends::Live::default()),
        name_index: Mutex::new(name_index),
        profile_cfg,
        progress_cfg,
        missions_cfg,
        deck_modes,
        cost_deck_data,
    };
    // 再起動の前に試合中だった部屋を、保存した記録から作り直す（live.rs）
    live::restore_rooms(&state);
    Ok(Arc::new(state))
}

/// API の本文の上限（CLAUDE.md STEP 4「大きすぎる本文（16KB 超）は 413」）
pub const BODY_LIMIT: usize = 16 * 1024;
/// デッキの保存・取り込みだけは大きめ（4枠ぶんのカードの一覧を送るため）
pub const DECK_BODY_LIMIT: usize = 64 * 1024;

/// 本文が読めなかったときの返事（axum の文字だけの返事）を `{ ok: false, reason }` にそろえる。
/// 大きすぎる本文は 413、壊れた JSON・形の違う本文・Content-Type がないものは 400（CLAUDE.md STEP 4）。
/// API が自分で返した JSON の返事はそのまま
async fn json_rejections(res: axum::response::Response) -> axum::response::Response {
    let status = res.status();
    let is_json = res
        .headers()
        .get(axum::http::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.starts_with("application/json"));
    if is_json {
        return res;
    }
    match status {
        StatusCode::PAYLOAD_TOO_LARGE => (
            StatusCode::PAYLOAD_TOO_LARGE,
            Json(json!({ "ok": false, "reason": "送る内容が大きすぎます" })),
        )
            .into_response(),
        StatusCode::BAD_REQUEST
        | StatusCode::UNPROCESSABLE_ENTITY
        | StatusCode::UNSUPPORTED_MEDIA_TYPE => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "reason": "送る内容の形が違います" })),
        )
            .into_response(),
        _ => res,
    }
}

/// CORS 設定を環境変数 `CF_CORS_ORIGIN` から組み立てる。
/// - 未設定・空：クロスオリジンを許可しない（同一オリジンの配信画面はそのまま動作）
/// - `*`：明示指定時のみ全オリジン許可（ローカル開発など）
/// - カンマ区切り URL（例: `https://a.example,https://b.example`）：指定オリジンのみ許可
pub fn build_cors_layer_from(raw: Option<&str>) -> CorsLayer {
    let base = CorsLayer::new()
        .allow_methods([Method::GET, Method::POST, Method::OPTIONS])
        .allow_headers([header::CONTENT_TYPE]);
    let trimmed = raw.map(str::trim).unwrap_or("");
    if trimmed.is_empty() {
        return base;
    }
    if trimmed == "*" {
        return base.allow_origin(Any);
    }
    let origins: Vec<HeaderValue> = trimmed
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .filter_map(|s| HeaderValue::from_str(s).ok())
        .collect();
    if origins.is_empty() {
        base
    } else {
        base.allow_origin(AllowOrigin::list(origins))
    }
}

pub fn build_router(state: Arc<AppState>, repo_root: Option<PathBuf>) -> Router {
    let mut router = Router::new()
        .route("/healthz", get(healthz))
        .route("/readyz", get(readyz))
        .route("/metrics", get(metrics))
        .route("/api/join", post(room::api_join))
        .route("/api/action", post(room::api_action))
        .route("/api/stream", get(stream::api_stream))
        .route("/api/ws", get(stream::api_ws))
        .route("/api/economy/profile", post(economy::api_economy_profile))
        .route("/api/economy/gacha", post(economy::api_economy_gacha))
        .route("/api/economy/buy", post(economy::api_economy_buy))
        .route("/api/economy/wallet", post(wallet::api_wallet))
        .route("/api/economy/gachaHistory", post(wallet::api_gacha_history))
        .route("/api/economy/migrate", post(wallet::api_migrate))
        .route("/api/economy/matchReward", post(wallet::api_match_reward))
        .route("/api/economy/mission", post(wallet::api_mission))
        .route("/api/account/guest", post(ranked::api_account_guest))
        .route("/api/account/profile", post(ranked::api_account_profile))
        .route("/api/profile/view", post(profile::api_profile_view))
        .route("/api/profile/settings", post(profile::api_profile_settings))
        .route("/api/progress", post(progress::api_progress))
        .route("/api/home", post(home::api_home))
        .route("/api/collection", post(collection::api_collection))
        .route(
            "/api/collection/equip",
            post(collection::api_collection_equip),
        )
        .route("/api/account/export", post(account::api_account_export))
        .route("/api/decks/get", post(decks::api_decks_get))
        .route(
            "/api/decks/put",
            post(decks::api_decks_put).layer(DefaultBodyLimit::max(DECK_BODY_LIMIT)),
        )
        .route(
            "/api/decks/import",
            post(decks::api_decks_import).layer(DefaultBodyLimit::max(DECK_BODY_LIMIT)),
        )
        .route("/api/account/delete", post(account::api_account_delete))
        .route("/api/progress/claim", post(progress::api_progress_claim))
        .route("/api/missions", post(missions::api_missions))
        .route("/api/missions/claim", post(missions::api_missions_claim))
        .route("/api/account/transferCode", post(ranked::api_transfer_code))
        .route("/api/account/redeem", post(ranked::api_transfer_redeem))
        .route("/api/friends/code", post(friends::api_code))
        .route("/api/friends/search", post(friends::api_search))
        .route("/api/friends/request", post(friends::api_request))
        .route("/api/friends/respond", post(friends::api_respond))
        .route("/api/friends/cancel", post(friends::api_cancel))
        .route("/api/friends/remove", post(friends::api_remove))
        .route("/api/friends/list", post(friends::api_list))
        .route("/api/friends/block", post(friends::api_block))
        .route("/api/friends/unblock", post(friends::api_unblock))
        .route("/api/friends/settings", post(friends::api_settings))
        .route("/api/friends/invite", post(friends::api_invite))
        .route("/api/friends/invites", post(friends::api_invites))
        .route(
            "/api/friends/inviteRespond",
            post(friends::api_invite_respond),
        )
        .route("/api/ranked/queue", post(ranked::api_ranked_queue))
        .route("/api/ranked/status", post(ranked::api_ranked_status))
        .route("/api/ranked/leave", post(ranked::api_ranked_leave))
        .route("/api/ranked/summary", post(ranked::api_ranked_summary))
        .route(
            "/api/ranked/leaderboard",
            get(ranked::api_ranked_leaderboard),
        )
        .route("/api/ranked/claimIdle", post(ranked::api_ranked_claim_idle))
        .route(
            "/api/ranked/seasonRewards",
            post(ranked::api_ranked_season_rewards),
        )
        .route(
            "/api/ranked/claimSeason",
            post(ranked::api_ranked_claim_season),
        )
        // 本文は16KBまで（CLAUDE.md STEP 4）。読めなかった本文への返事も { ok: false, reason } にそろえる
        .layer(DefaultBodyLimit::max(BODY_LIMIT))
        .layer(axum::middleware::map_response(json_rejections))
        .layer(axum::middleware::from_fn_with_state(
            state.clone(),
            ratelimit::rate_limit,
        ))
        .layer(build_cors_layer_from(
            std::env::var("CF_CORS_ORIGIN").ok().as_deref(),
        ))
        .with_state(state);

    if let Some(root) = repo_root {
        let data_dir = root.join("data");
        let assets_dir = root.join("assets");
        let dist_dir = root.join("web").join("dist");
        if dist_dir.exists() {
            // web/dist を先に配る（Vite の出力 /assets/index-*.js と、ビルド時にコピーした data・assets が入っている）。
            // dist にないものだけリポジトリから配る（/assets をリポジトリだけに割り当てると、画面の JS が 404 になる）
            // リポジトリ全体は配らない（.git やソースが見えてしまう）。/assets と /data だけ
            router = router
                .nest_service(
                    "/assets",
                    ServeDir::new(dist_dir.join("assets")).fallback(ServeDir::new(assets_dir)),
                )
                .nest_service(
                    "/data",
                    ServeDir::new(dist_dir.join("data")).fallback(ServeDir::new(data_dir)),
                )
                .fallback_service(ServeDir::new(dist_dir));
        } else {
            if data_dir.exists() {
                router = router.nest_service("/data", ServeDir::new(data_dir));
            }
            if assets_dir.exists() {
                router = router.nest_service("/assets", ServeDir::new(assets_dir));
            }
        }
    }
    router
}

async fn healthz(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    state.requests_total.fetch_add(1, Ordering::Relaxed);
    Json(json!({ "ok": true, "uptimeSec": state.started_at.elapsed().as_secs() }))
}

async fn readyz(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    state.requests_total.fetch_add(1, Ordering::Relaxed);
    let db_ok = state
        .db
        .lock()
        .map(|db| db.begin_read().is_ok())
        .unwrap_or(false);
    let status = if db_ok {
        StatusCode::OK
    } else {
        StatusCode::SERVICE_UNAVAILABLE
    };
    (status, Json(json!({ "ok": db_ok })))
}

async fn metrics(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let rooms_count = state.rooms.read().map(|r| r.len()).unwrap_or(0);
    let reqs = state.requests_total.load(Ordering::Relaxed);
    format!("castlefield_rooms {rooms_count}\ncastlefield_requests_total {reqs}\n")
}

/// data/stamps.json の ID の一覧（読めない・形が違う・ID が重なるときは起動を止める）
fn load_stamp_ids(data_dir: &Path) -> Result<Vec<String>, String> {
    let text = std::fs::read_to_string(data_dir.join("stamps.json"))
        .map_err(|e| format!("stamps.json: {e}"))?;
    let v: Value = serde_json::from_str(&text).map_err(|e| format!("stamps.json: {e}"))?;
    let mut ids: Vec<String> = Vec::new();
    for s in v.as_array().ok_or("stamps.json: 配列にしてください")? {
        let id = s
            .get("id")
            .and_then(|x| x.as_str())
            .filter(|x| !x.is_empty())
            .ok_or("stamps.json: id のないスタンプがあります")?;
        if ids.iter().any(|x| x == id) {
            return Err(format!("stamps.json: id「{id}」が重なっています"));
        }
        ids.push(id.to_string());
    }
    Ok(ids)
}

/// 合言葉の長さの上限（CLAUDE.md STEP 4）
pub const MAX_PASSPHRASE_LEN: usize = 32;

/// 部屋は全部でこの数まで（CLAUDE.md STEP 4）
pub const MAX_ROOMS: usize = 1000;
/// だれもつないでいない時間がこれを超えた部屋は消す（30分）
pub const ROOM_EXPIRE_MS: i64 = 30 * 60 * 1000;
#[cfg(test)]
mod gacha_state_tests {
    use super::*;
    use crate::economy::{api_economy_buy, gacha_pull, BuyReq};
    use castlefield_core::game::Game;
    use castlefield_core::model::PlayTarget;
    use castlefield_core::rng::Mulberry32;

    fn state(name: &str) -> (Arc<AppState>, PathBuf) {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .parent()
            .unwrap()
            .to_path_buf();
        let db =
            std::env::temp_dir().join(format!("cf_gacha_unit_{name}_{}.redb", std::process::id()));
        let _ = fs::remove_file(&db);
        (create_state(&root.join("data"), &db).unwrap(), db)
    }

    #[test]
    fn gacha_pool_with_real_data_is_every_shop_item() {
        // 今の data/gacha.json（includePriced: true・world: kingdom）と shop.json（全品 kingdom）では、景品は今までどおり全品
        let (st, dbp) = state("pool");
        assert!(!st.gacha_pool.is_empty());
        assert_eq!(st.gacha_pool, st.shop_items);
        drop(st);
        let _ = fs::remove_file(dbp);
    }

    #[test]
    fn pity_39_gives_epic_and_resets_and_persists_across_requests() {
        let (st, dbp) = state("pity");
        let mut prof = EconomyProfile {
            user_id: "u1".into(),
            pity_count: 39,
            coins: 1000,
            ..Default::default()
        };
        let mut rng = Mulberry32::new(9);
        let r = gacha_pull(&st, &mut prof, 1, &mut rng).unwrap();
        assert!(["epic", "legendary"].contains(&r[0]["rarity"].as_str().unwrap()));
        assert_eq!(prof.pity_count, 0);
        {
            let db = st.db.lock().unwrap();
            save_profile(&db, &prof).unwrap();
            let again = load_profile(&db, "u1");
            assert_eq!(again.pity_count, 0);
            assert_eq!(again.coins, 900);
        }
        // 次のリクエストは保存された値から続く
        let mut prof2 = {
            let db = st.db.lock().unwrap();
            load_profile(&db, "u1")
        };
        gacha_pull(&st, &mut prof2, 1, &mut rng).unwrap();
        assert!(prof2.pity_count <= 1);
        drop(st);
        let _ = fs::remove_file(dbp);
    }

    #[test]
    fn duplicate_always_pays_points_by_rarity() {
        let (st, dbp) = state("dup");
        // 全景品を持っている → 引いたものはすべて重複
        let owned: Vec<String> = st.shop_items.iter().map(|i| i.0.clone()).collect();
        let mut prof = EconomyProfile {
            user_id: "u2".into(),
            coins: 5000,
            owned_skins: owned,
            points: 0,
            ..Default::default()
        };
        let mut rng = Mulberry32::new(5);
        let r = gacha_pull(&st, &mut prof, 10, &mut rng).unwrap();
        let want: i32 = r
            .iter()
            .map(|x| st.gacha.duplicate_points[x["rarity"].as_str().unwrap()])
            .sum();
        assert!(r.iter().all(|x| x["isNew"] == false));
        assert_eq!(prof.points, want);
        drop(st);
        let _ = fs::remove_file(dbp);
    }

    #[test]
    fn empty_shop_is_refused_without_charging() {
        let (mut st, dbp) = state("empty");
        Arc::get_mut(&mut st).unwrap().gacha_pool.clear();
        let mut prof = EconomyProfile {
            user_id: "u3".into(),
            coins: 1000,
            ..Default::default()
        };
        let mut rng = Mulberry32::new(1);
        let e = gacha_pull(&st, &mut prof, 1, &mut rng).unwrap_err();
        assert_eq!(e, "ガチャの景品がありません");
        assert_eq!(prof.coins, 1000);
        drop(st);
        let _ = fs::remove_file(dbp);
    }

    #[test]
    fn broken_gacha_json_stops_startup() {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .parent()
            .unwrap()
            .to_path_buf();
        let tmp = std::env::temp_dir().join(format!("cf_gacha_data_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fn copy(a: &Path, b: &Path) {
            fs::create_dir_all(b).unwrap();
            for e in fs::read_dir(a).unwrap() {
                let e = e.unwrap();
                let t = b.join(e.file_name());
                if e.path().is_dir() {
                    copy(&e.path(), &t)
                } else {
                    fs::copy(e.path(), &t).unwrap();
                }
            }
        }
        copy(&root.join("data"), &tmp);
        let db =
            std::env::temp_dir().join(format!("cf_gacha_unit_broken_{}.redb", std::process::id()));
        for body in ["{ broken", "{}"] {
            fs::write(tmp.join("gacha.json"), body).unwrap();
            let _ = fs::remove_file(&db);
            assert!(create_state(&tmp, &db).is_err(), "{body}");
        }
        fs::remove_file(tmp.join("gacha.json")).unwrap();
        let _ = fs::remove_file(&db);
        assert!(create_state(&tmp, &db).is_err(), "欠けている");
        // スタンプの一覧も、壊れている・ID が重なるときは起動を止める
        copy(&root.join("data"), &tmp);
        for body in [
            "{ broken",
            "[{\"id\":\"a\"},{\"id\":\"a\"}]",
            "[{\"icon\":\"x\"}]",
        ] {
            fs::write(tmp.join("stamps.json"), body).unwrap();
            let _ = fs::remove_file(&db);
            assert!(create_state(&tmp, &db).is_err(), "{body}");
        }
        let _ = fs::remove_dir_all(&tmp);
        let _ = fs::remove_file(db);
    }

    async fn body_json(r: impl IntoResponse) -> Value {
        use http_body_util::BodyExt;
        let bytes = r
            .into_response()
            .into_body()
            .collect()
            .await
            .unwrap()
            .to_bytes();
        serde_json::from_slice(&bytes).unwrap()
    }

    /// ポイントの交換は gacha.json の exchangeCost（レアリティごと）。値段のない品（ガチャ限定）も交換できる。コインでは買えない
    #[tokio::test]
    async fn points_exchange_uses_exchange_cost_by_rarity() {
        let (st, dbp) = state("exchange");
        let g = body_json(
            ranked::api_account_guest(
                State(st.clone()),
                Json(serde_json::from_value(json!({ "name": "X" })).unwrap()),
            )
            .await,
        )
        .await;
        let (uid, secret) = (
            g["userId"].as_str().unwrap().to_string(),
            g["secret"].as_str().unwrap().to_string(),
        );
        // ガチャ限定（値段なし）のレジェンドと、値段のあるコモン
        let gacha_only = st
            .shop_items
            .iter()
            .find(|i| i.3 < 0 && i.2 == "legendary")
            .cloned()
            .expect("値段のないレジェンド");
        let priced = st
            .shop_items
            .iter()
            .find(|i| i.3 >= 0 && i.2 == "common")
            .cloned()
            .expect("値段のあるコモン");
        {
            let db = st.db.lock().unwrap();
            let mut prof = load_profile(&db, &uid);
            prof.points = 820;
            save_profile(&db, &prof).unwrap();
        }
        let buy = |item: &str, use_points: bool| {
            serde_json::from_value::<BuyReq>(
                json!({ "userId": uid, "secret": secret, "itemId": item, "usePoints": use_points }),
            )
            .unwrap()
        };
        let r =
            body_json(api_economy_buy(State(st.clone()), Json(buy(&gacha_only.0, false))).await)
                .await;
        assert_eq!(r["reason"], "この品はショップでは買えません");
        let r = body_json(api_economy_buy(State(st.clone()), Json(buy(&gacha_only.0, true))).await)
            .await;
        assert_eq!(r["ok"], true, "{r}");
        assert_eq!(
            r["wallet"]["points"],
            820 - st.gacha.exchange_cost["legendary"]
        );
        let left = 820 - st.gacha.exchange_cost["legendary"];
        let r =
            body_json(api_economy_buy(State(st.clone()), Json(buy(&priced.0, true))).await).await;
        assert_eq!(r["ok"], true, "{r}");
        assert_eq!(
            r["wallet"]["points"],
            left - st.gacha.exchange_cost["common"]
        );
        drop(st);
        let _ = fs::remove_file(dbp);
    }

    /// 人が CPU の城を魔法で攻めて、CPU が防御を選ぶ番（defend）になっても、run_cpus が CPU を動かして止まらない
    #[test]
    fn cpu_defender_does_not_stall_the_room() {
        use castlefield_core::data::DeckDef;
        let (st, dbp) = state("cpudef");
        let mut cfg = st.base_config.clone();
        let decks = cfg.decks.get_or_insert_with(Default::default);
        decks.insert(
            "allFire".into(),
            DeckDef {
                name: "f".into(),
                cards: [("fireball".to_string(), 20u32)].into_iter().collect(),
                cost_deck: false,
            },
        );
        decks.insert(
            "allReflect".into(),
            DeckDef {
                name: "r".into(),
                cards: [("reflect".to_string(), 20u32)].into_iter().collect(),
                cost_deck: false,
            },
        );
        cfg.rules.deck_mode = "own".into();
        cfg.rules.defense_reaction = true;
        // このテストは防御だけを見る（マリガンは別のテスト）
        cfg.rules.mulligan = false;
        if let Some(setup) = cfg.setup.as_mut() {
            setup.first_player = Some("p1".into());
            setup.decks = Some(vec!["allFire".into(), "allReflect".into()]);
        }
        let mut room = Room::new(Game::new(cfg).unwrap(), 1);
        room.seats.insert("p1".into(), "人".into());
        room.seats.insert("p2".into(), "CPU".into());
        room.cpu_seats.push("p2".into());
        let evs = room.game.start();
        room.push_events(evs);
        let hand = state_to_value(&room.game.get_state(Some("p1")))["players"]["p1"]["hand"][0]
            ["cardId"]
            .as_str()
            .unwrap()
            .to_string();
        let target = PlayTarget {
            player_id: Some("p2".into()),
            road_id: None,
            soldier_id: None,
            monster_id: None,
        };
        assert!(room.game.play_card(&hand, Some(&target)).ok);
        assert_eq!(room.game.phase(), "defend", "p2 も防御を聞かれる");
        room.run_cpus();
        assert_ne!(
            room.game.phase(),
            "defend",
            "CPU が防御を選んで、止まらない"
        );
        drop(st);
        let _ = fs::remove_file(dbp);
    }
}
