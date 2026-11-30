#![forbid(unsafe_code)]

pub mod account;
pub mod collection;
pub mod decks;
pub mod friends;
pub mod gacha;
pub mod home;
pub mod missions;
pub mod profile;
pub mod progress;
pub mod ranked;
pub mod ratelimit;
pub mod util;
pub mod wallet;

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{DefaultBodyLimit, Query, State};
use axum::http::StatusCode;
use axum::response::sse::{Event as SseEvent, KeepAlive, Sse};
use axum::response::{IntoResponse, Json};
use axum::routing::{get, post};
use axum::Router;
use futures_util::StreamExt;
use redb::{Database, TableDefinition};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::broadcast;
use tower_http::cors::CorsLayer;
use tower_http::services::ServeDir;

use castlefield_core::ai::{run_cpu_turn, CpuStrategy};
use castlefield_core::data::{
    parse_map_str, CardDef, CastleDef, DeckDef, GameConfig, GameSetup, MonsterDef, RarityDef,
    RulesDef, StageDef, UpgradeDef, WeatherDef,
};
use castlefield_core::events::GameEvent;
use castlefield_core::game::Game;
use castlefield_core::json::parse_json;
use castlefield_core::model::{GameStateView, PlayTarget};
use castlefield_core::rng::Mulberry32;

pub(crate) const PROFILES_TABLE: TableDefinition<&str, &str> = TableDefinition::new("profiles");
const RING_CAP: usize = 200;

fn state_to_value(view: &GameStateView) -> Value {
    serde_json::from_str(&view.to_json_string()).unwrap_or(Value::Null)
}

/// コイントス：先攻を p1・p2 のどちらにするか（合言葉の部屋。ランクマッチは席を入れかえて決める）
fn coin_toss_first() -> &'static str {
    if gacha::random_seed() & 1 == 1 {
        "p2"
    } else {
        "p1"
    }
}

/// その席の手札の各カードを今出せるか・出せる対象（旧サーバーの state の `playable` と同じ形）。
/// 画面はこれで、押す前に出せない理由を出し、光らせる場所を決める（推測しないで済む）
/// `[{ cardId, ok, reason?, needsTarget?, targets: [PlayTarget] }]`
pub fn playable_for(game: &Game, seat: &str) -> Value {
    let st = state_to_value(&game.get_state(Some(seat)));
    let hand = st["players"][seat]["hand"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    let phase = game.phase().to_string();
    let defender = st["defense"]["defenderId"]
        .as_str()
        .unwrap_or("")
        .to_string();
    let targets_json = |ts: Vec<PlayTarget>| -> Value {
        Value::Array(
            ts.iter()
                .map(|t| serde_json::from_str(&t.to_json().to_json_string()).unwrap_or(Value::Null))
                .collect(),
        )
    };
    let out: Vec<Value> = hand
        .iter()
        .filter_map(|c| c["cardId"].as_str().map(|s| s.to_string()))
        .map(|card_id| {
            let (mut v, targets) = if phase == "defend" {
                if defender == seat {
                    (
                        action_to_value(game.can_defend(&card_id, None)),
                        targets_json(game.get_defense_targets(&card_id)),
                    )
                } else {
                    (
                        json!({ "ok": false, "reason": "相手が防御を選んでいます" }),
                        json!([]),
                    )
                }
            } else if phase == "main" && game.current_player_id() == seat {
                (
                    action_to_value(game.can_play_card(&card_id, None)),
                    targets_json(game.get_targets(&card_id)),
                )
            } else if phase == "gameOver" {
                (
                    json!({ "ok": false, "reason": "試合は終わりました" }),
                    json!([]),
                )
            } else {
                (
                    json!({ "ok": false, "reason": "あなたの番ではありません" }),
                    json!([]),
                )
            };
            // コアは「対象を選んでください」を ok:false で返すが、出せるカードなので約束（CLAUDE.md の canPlayCard）どおり
            // { ok: true, needsTarget: true } にそろえる
            if v["needsTarget"] == true {
                v["ok"] = json!(true);
                if let Some(o) = v.as_object_mut() {
                    o.remove("reason");
                }
            }
            v["cardId"] = json!(card_id);
            v["targets"] = targets;
            v
        })
        .collect();
    Value::Array(out)
}

/// その席が今買える強化（`{ upgradeId: { ok, reason? } }`。旧サーバーの state の `upgrades` と同じ形）。
/// 自分のメインの場面でなければ、全部 ok:false
pub fn upgrades_for(game: &Game, seat: &str) -> Value {
    let mut m = serde_json::Map::new();
    let my_main = game.phase() == "main" && game.current_player_id() == seat;
    if let Some(ups) = game.config.upgrades.as_ref() {
        for id in ups.keys() {
            let v = if my_main {
                action_to_value(game.can_buy_upgrade(id))
            } else {
                json!({ "ok": false, "reason": "あなたの番ではありません" })
            };
            m.insert(id.clone(), v);
        }
    }
    Value::Object(m)
}

fn event_to_value(ev: &GameEvent) -> Value {
    serde_json::from_str(&ev.to_json().to_json_string()).unwrap_or(Value::Null)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SequencedMsg {
    pub seq: u64,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub event: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub state: Option<Value>,
    /// state と一緒に送る、その席の手札の各カードを今出せるか（`playable_for`）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub playable: Option<Value>,
    /// state と一緒に送る、その席が今買える強化（`upgrades_for`）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub upgrades: Option<Value>,
}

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

/// ランクマッチの部屋の情報（ふつうの部屋は None）
pub struct RankedMeta {
    pub match_id: String,
    /// 席 → userId
    pub users: [(String, String); 2],
    /// 反映した結果（席 → 変化）。反映前は None。試合ごとに1回だけ反映する
    pub applied: Option<HashMap<String, Value>>,
}

pub struct Room {
    pub game: Game,
    pub seats: HashMap<String, String>,
    pub cpu_seats: Vec<String>,
    pub seq: u64,
    pub ring: VecDeque<SequencedMsg>,
    pub tx: broadcast::Sender<SequencedMsg>,
    pub ai_rng: Mulberry32,
    /// CPU の強さ（"easy" / "normal" / "hard"。CpuStrategy::from_level で戦い方に直す）
    pub cpu_level: String,
    pub ranked: Option<RankedMeta>,
    /// 最後に操作があった時刻（ミリ秒。ランクマッチの放置の判定に使う）
    pub last_action_at: i64,
    /// 合言葉の部屋で、本人確認つきで入った人（席 → userId）。フレンドの「対戦中」に使う
    pub users: HashMap<String, String>,
    /// 席ごとの、つないでいる WebSocket の数（0 になったら「接続が切れた」と知らせる）
    pub connections: HashMap<String, u32>,
    /// 合言葉の部屋で「もう1回」を押した席（人が全員押したら、同じ部屋・同じ席で新しい試合）
    pub rematch_votes: std::collections::BTreeSet<String>,
    /// この試合の経験値をもう記録したか（progress::record_match。新しい試合で false に戻す）
    pub progress_recorded: bool,
    /// この試合で席ごとに数えたもの（合成の回数・魔物のとどめ）。ミッションの進み具合に使う。新しい試合で空に戻す
    pub match_stats: HashMap<String, missions::MatchStats>,
    /// 最後に人の気配があった時刻（入った・操作した・WebSocket がつながった／切れた。ミリ秒）。部屋の後片付けに使う
    pub last_seen_at: i64,
    /// 試合のあとに自分から部屋を出た席（`leave`。もう戻れない。いると「もう1回」はできず、同じ合言葉で入ると新しい部屋になる）
    pub left: std::collections::BTreeSet<String>,
    /// 席ごとの、最後に文字のチャットを送った時刻（つづけて送れるのは 0.6 秒ごと）
    pub last_chat_at: HashMap<String, i64>,
}

impl Room {
    pub fn new(game: Game, seq: u32) -> Self {
        let (tx, _) = broadcast::channel(64);
        Self {
            game,
            seats: HashMap::new(),
            cpu_seats: Vec::new(),
            seq: 0,
            ring: VecDeque::with_capacity(RING_CAP),
            tx,
            ai_rng: Mulberry32::new(777 ^ seq),
            cpu_level: "hard".into(),
            ranked: None,
            last_action_at: 0,
            users: HashMap::new(),
            connections: HashMap::new(),
            rematch_votes: std::collections::BTreeSet::new(),
            progress_recorded: false,
            match_stats: HashMap::new(),
            last_seen_at: 0,
            left: std::collections::BTreeSet::new(),
            last_chat_at: HashMap::new(),
        }
    }

    pub fn touch(&mut self, now_ms: i64) {
        self.last_action_at = now_ms;
    }

    /// 人の気配があった（後片付けの時計を戻す）
    pub fn seen(&mut self, now_ms: i64) {
        self.last_seen_at = self.last_seen_at.max(now_ms);
    }

    /// だれも WebSocket でつないでいない時間（だれかつないでいれば 0）
    pub fn idle_for(&self, now_ms: i64) -> i64 {
        if self.connections.values().any(|n| *n > 0) {
            0
        } else {
            (now_ms - self.last_seen_at).max(0)
        }
    }

    /// 盤面が変わったことを、つないでいる全員に知らせる。受け取った接続は、その席向けの state を作って送る
    /// （state は席ごとに手札を隠すので、ここでは作らない）。リングには入れない（つなぎ直しは毎回 state を送る）
    pub fn push_sync(&mut self) {
        let _ = self.tx.send(SequencedMsg {
            seq: self.seq,
            kind: "sync".into(),
            event: None,
            state: None,
            playable: None,
            upgrades: None,
        });
    }

    /// CPU の番なら、CPU を動かす（人の番になるか、決着するまで。最大4手番）
    pub fn run_cpus(&mut self) {
        // マリガン：CPU の席は、まだ選んでいなければすぐ選ぶ（兵士のない手札なら全部戻す。JS の mulliganChoice）
        if self.game.phase() == "mulligan" {
            for seat in self.cpu_seats.clone() {
                let ids = castlefield_core::ai::mulligan_choice(&self.game, &seat);
                let _ = self.game.mulligan(&seat, &ids);
                let evs = self.game.drain_events();
                self.push_events(evs);
            }
        }
        for _ in 0..8 {
            if self.game.phase() == "gameOver" || self.game.phase() == "mulligan" {
                break;
            }
            // 攻撃を受けて防御を選ぶのが CPU なら、その CPU を動かす（CPU は防御しないで受ける）
            let defender = state_to_value(&self.game.get_state(None))["defense"]["defenderId"]
                .as_str()
                .map(|s| s.to_string());
            let cur = match defender {
                Some(d) if self.game.phase() == "defend" => d,
                _ => self.game.current_player_id().to_string(),
            };
            if !self.cpu_seats.contains(&cur) {
                break;
            }
            let mut rng = self.ai_rng.clone();
            run_cpu_turn(
                &mut self.game,
                &cur,
                CpuStrategy::from_level(&self.cpu_level),
                &mut rng,
            );
            self.ai_rng = rng;
            let evs = self.game.drain_events();
            self.push_events(evs);
        }
    }

    /// その席向けの今の盤面（手札の各カードを今出せるかも添える）
    pub fn state_msg(&self, seat: &str) -> SequencedMsg {
        SequencedMsg {
            seq: self.seq,
            kind: "state".into(),
            event: None,
            state: Some(state_to_value(&self.game.get_state(Some(seat)))),
            playable: Some(playable_for(&self.game, seat)),
            upgrades: Some(upgrades_for(&self.game, seat)),
        }
    }

    /// 席の WebSocket がつながった。0 → 1 になったら、全員に `seatConnection`（connected: true）を流す
    pub fn seat_connected(&mut self, seat: &str) {
        let n = self.connections.entry(seat.to_string()).or_insert(0);
        *n += 1;
        if *n == 1 {
            self.push_raw(json!({ "type": "seatConnection", "playerId": seat, "connected": true }));
        }
    }

    /// 席の WebSocket が切れた。1 → 0 になったら、全員に `seatConnection`（connected: false）を流す
    pub fn seat_disconnected(&mut self, seat: &str) {
        let Some(n) = self.connections.get_mut(seat) else {
            return;
        };
        *n = n.saturating_sub(1);
        if *n == 0 {
            self.push_raw(
                json!({ "type": "seatConnection", "playerId": seat, "connected": false }),
            );
        }
    }

    /// 今つながっている席（CPU はいつもつながっている）
    pub fn connection_snapshot(&self) -> Value {
        let mut m = serde_json::Map::new();
        for seat in self.seats.keys() {
            let on = self.cpu_seats.contains(seat)
                || self.connections.get(seat).copied().unwrap_or(0) > 0;
            m.insert(seat.clone(), json!(on));
        }
        Value::Object(m)
    }

    /// ゲームのイベントではない知らせ（スタンプ・ランクの結果）を流す
    pub fn push_raw(&mut self, event: Value) {
        self.seq += 1;
        let msg = SequencedMsg {
            seq: self.seq,
            kind: "event".into(),
            event: Some(event),
            state: None,
            playable: None,
            upgrades: None,
        };
        if self.ring.len() >= RING_CAP {
            self.ring.pop_front();
        }
        self.ring.push_back(msg.clone());
        let _ = self.tx.send(msg);
    }

    fn push_event(&mut self, event: GameEvent) {
        self.seq += 1;
        let value = event_to_value(&event);
        missions::count_event(&mut self.match_stats, &value);
        let msg = SequencedMsg {
            seq: self.seq,
            kind: "event".into(),
            event: Some(value),
            state: None,
            playable: None,
            upgrades: None,
        };
        if self.ring.len() >= RING_CAP {
            self.ring.pop_front();
        }
        self.ring.push_back(msg.clone());
        let _ = self.tx.send(msg);
    }

    fn push_events(&mut self, events: Vec<GameEvent>) {
        for e in events {
            self.push_event(e);
        }
    }
}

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

/// 受け取る人（席）に送ってよい形にする。何を隠すかは js/game/visibility.js と同じ。
/// 送らないときは None
pub fn filter_event_for(ev: &Value, seat: &str) -> Option<Value> {
    let ty = ev.get("type").and_then(|v| v.as_str()).unwrap_or("");
    let pid = ev.get("playerId").and_then(|v| v.as_str()).unwrap_or("");
    // 忍者（見えない兵士）のイベントは、同じ陣地の人にしか送らない（Rust の試合はチーム戦がないので、陣地＝席）
    if let Some(side) = ev.get("stealth").and_then(|v| v.as_str()) {
        if side != seat {
            return None;
        }
    }
    match ty {
        "cardDrawn" => {
            let count = ev
                .get("cardIds")
                .and_then(|v| v.as_array())
                .map(|a| a.len())
                .unwrap_or(0);
            if pid == seat {
                let mut e = ev.clone();
                e["count"] = json!(count);
                Some(e)
            } else {
                Some(json!({ "type": "cardDrawn", "playerId": pid, "count": count }))
            }
        }
        "mulliganDone" if pid != seat => Some(
            json!({ "type": "mulliganDone", "playerId": pid, "count": ev.get("count").cloned().unwrap_or(json!(0)) }),
        ),
        "cardsFused" if pid != seat => Some(json!({ "type": "cardsFused", "playerId": pid })),
        _ => Some(ev.clone()),
    }
}

fn filter_msg_for(msg: &SequencedMsg, seat: &str) -> Option<SequencedMsg> {
    match &msg.event {
        Some(ev) => filter_event_for(ev, seat).map(|e| SequencedMsg {
            event: Some(e),
            ..msg.clone()
        }),
        None => Some(msg.clone()),
    }
}

/// ランクマッチが決着していたら、結果を1回だけ反映して、両方の席に知らせる
pub fn settle_ranked(state: &AppState, room: &mut Room) {
    if room.game.phase() != "gameOver" {
        return;
    }
    let Some(meta) = room.ranked.as_ref() else {
        return;
    };
    if meta.applied.is_some() {
        return;
    }
    let winner = room.game.get_state(None).winner.unwrap_or_default();
    let users = [
        (meta.users[0].1.as_str(), meta.users[0].0 == winner),
        (meta.users[1].1.as_str(), meta.users[1].0 == winner),
    ];
    let by_user = ranked::apply_match(state, users, &meta.match_id);
    let mut by_seat = HashMap::new();
    for (seat, uid) in meta.users.iter() {
        if let Some(c) = by_user.get(uid) {
            by_seat.insert(seat.clone(), c.clone());
        }
    }
    let payload = json!({ "type": "rankedResult", "changes": by_seat });
    if let Some(m) = room.ranked.as_mut() {
        m.applied = Some(by_seat);
    }
    room.push_raw(payload);
}

/// ショップの品（id, 名前, レアリティ, 値段）。値段が -1 の品は売り物でない（ガチャ限定など）。
/// ランク報酬（`rankReward`）の品はここに入れない（買えず、ガチャにも出ない。シーズン報酬だけでもらえる）
pub type ShopItem = (String, String, String, i32);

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
    Ok(Arc::new(AppState {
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
    }))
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

pub fn build_router(state: Arc<AppState>, repo_root: Option<PathBuf>) -> Router {
    let mut router = Router::new()
        .route("/healthz", get(healthz))
        .route("/readyz", get(readyz))
        .route("/metrics", get(metrics))
        .route("/api/join", post(api_join))
        .route("/api/action", post(api_action))
        .route("/api/stream", get(api_stream))
        .route("/api/ws", get(api_ws))
        .route("/api/economy/profile", post(api_economy_profile))
        .route("/api/economy/gacha", post(api_economy_gacha))
        .route("/api/economy/buy", post(api_economy_buy))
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
        .layer(CorsLayer::permissive())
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

/// `/metrics` を読んでよいか（docs/accounts.md「運用」：`CF_METRICS_TOKEN` があれば `Authorization: Bearer`、なければ同じ端末（localhost）からだけ）。
/// プロキシの後ろ（`CF_TRUST_PROXY=1`）で X-Forwarded-For が付いた要求は、外から来たものとして扱う（プロキシは localhost からつなぐため）
pub fn metrics_allowed(
    req: &axum::extract::Request,
    token: Option<&str>,
    trust_proxy: bool,
) -> bool {
    if let Some(t) = token.filter(|t| !t.is_empty()) {
        let want = format!("Bearer {t}");
        let got = req
            .headers()
            .get(axum::http::header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        // 長さと中身を、途中で抜けずに比べる
        return got.len() == want.len()
            && got
                .bytes()
                .zip(want.bytes())
                .fold(0u8, |acc, (a, b)| acc | (a ^ b))
                == 0;
    }
    if trust_proxy && req.headers().contains_key("x-forwarded-for") {
        return false;
    }
    req.extensions()
        .get::<axum::extract::ConnectInfo<std::net::SocketAddr>>()
        .is_some_and(|c| c.0.ip().is_loopback())
}

async fn metrics(
    State(state): State<Arc<AppState>>,
    req: axum::extract::Request,
) -> axum::response::Response {
    let token = std::env::var("CF_METRICS_TOKEN").ok();
    if !metrics_allowed(&req, token.as_deref(), state.trust_proxy) {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({ "ok": false, "reason": "許可されていません" })),
        )
            .into_response();
    }
    let rooms: Vec<Arc<Mutex<Room>>> = state.rooms.read().unwrap().values().cloned().collect();
    let connections: u32 = rooms
        .iter()
        .map(|r| {
            r.lock()
                .map(|r| r.connections.values().sum::<u32>())
                .unwrap_or(0)
        })
        .sum();
    let reqs = state.requests_total.load(Ordering::Relaxed);
    let queue = state.matchmaker.lock().map(|m| m.queue.len()).unwrap_or(0);
    let uptime = state.started_at.elapsed().as_secs();
    let body = format!(
        "castlefield_rooms {}\ncastlefield_connections {connections}\ncastlefield_ranked_queue {queue}\ncastlefield_requests_total {reqs}\ncastlefield_uptime_seconds {uptime}\n",
        rooms.len()
    );
    (
        [
            (
                axum::http::header::CONTENT_TYPE,
                "text/plain; version=0.0.4; charset=utf-8",
            ),
            (axum::http::header::CACHE_CONTROL, "no-store"),
        ],
        body,
    )
        .into_response()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct JoinReq {
    passphrase: String,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    cpu: Option<bool>,
    /// CPU の強さ（cpu: true のときだけ使う）。"easy"（よわい＝守り優先）/ "normal"（ふつう＝攻め重視）/ "hard"（つよい）。
    /// 省略すると "hard"（前からの動き。今の画面は送っていない）
    #[serde(default)]
    cpu_level: Option<String>,
    /// 省略できる。ゲストの本人確認（フレンドに「対戦中」と見せるため）。合わなければ、記録しないだけで入れる
    #[serde(default)]
    user_id: Option<String>,
    #[serde(default)]
    secret: Option<String>,
}

/// 部屋の CPU の強さ（CLAUDE.md「ひとりで遊ぶ」：よわい＝defensive・ふつう＝rush・つよい＝smart）
pub const CPU_LEVELS: [&str; 3] = ["easy", "normal", "hard"];

/// 操作がこれだけないと、対戦中とみなさない（放置された部屋がずっと「対戦中」にならないように）
pub const BUSY_IDLE_MS: i64 = 10 * 60_000;

/// いま対戦中（始まっていて、終わっていなくて、最近操作がある部屋にいる）の userId
pub fn busy_users(state: &AppState) -> std::collections::HashSet<String> {
    let now = (state.clock)();
    let rooms: Vec<Arc<Mutex<Room>>> = state.rooms.read().unwrap().values().cloned().collect();
    let mut out = std::collections::HashSet::new();
    for r in rooms {
        let room = r.lock().unwrap();
        let phase = room.game.phase();
        if phase == "ready" || phase == "gameOver" || now - room.last_action_at > BUSY_IDLE_MS {
            continue;
        }
        out.extend(room.users.values().cloned());
        if let Some(m) = &room.ranked {
            out.extend(m.users.iter().map(|(_, u)| u.clone()));
        }
    }
    out
}

/// チャット（文字・スタンプ）をつづけて送れる間隔（CLAUDE.md「チャットとスタンプ」：0.6秒ごと）
pub const CHAT_INTERVAL_MS: i64 = 600;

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
/// 始まる前・決着したあとの部屋で、だれもつないでいない時間がこれを超えたら、同じ合言葉で入った人のために作り直す（30秒）
pub const ROOM_RECREATE_MS: i64 = 30 * 1000;

/// 部屋の後片付け（rooms の書き込みの鍵を持ったまま呼ぶ）。消した部屋の席の鍵も消す
/// （残すと、同じ合言葉で作り直した部屋の席を古い鍵で操作できてしまう）。
/// `joining` は今入ろうとしている合言葉：その部屋が始まる前か決着したあとで、30秒だれもいなければ作り直すために消す
pub fn sweep_rooms(
    state: &AppState,
    rooms: &mut HashMap<String, Arc<Mutex<Room>>>,
    now: i64,
    joining: Option<&str>,
) -> Vec<String> {
    let removed: Vec<String> = rooms
        .iter()
        .filter(|(key, r)| {
            let Ok(room) = r.lock() else { return false };
            let idle = room.idle_for(now);
            if idle >= ROOM_EXPIRE_MS {
                return true;
            }
            joining == Some(key.as_str())
                && room.ranked.is_none()
                && (!room.left.is_empty()
                    || (idle >= ROOM_RECREATE_MS
                        && matches!(room.game.phase(), "ready" | "gameOver")))
        })
        .map(|(k, _)| k.clone())
        .collect();
    if removed.is_empty() {
        return removed;
    }
    for k in &removed {
        rooms.remove(k);
    }
    state
        .tokens
        .write()
        .unwrap()
        .retain(|_, (pass, _)| !removed.contains(pass));
    removed
}

async fn api_join(
    State(state): State<Arc<AppState>>,
    Json(req): Json<JoinReq>,
) -> impl IntoResponse {
    state.requests_total.fetch_add(1, Ordering::Relaxed);
    let pass = req.passphrase.trim().to_string();
    if pass.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "reason": "合言葉を入力してください" })),
        );
    }
    // 合言葉は1〜32文字（CLAUDE.md STEP 4）。制御文字は入れられない
    if pass.chars().count() > MAX_PASSPHRASE_LEN || pass.chars().any(char::is_control) {
        return (
            StatusCode::BAD_REQUEST,
            Json(
                json!({ "ok": false, "reason": "合言葉は1〜32文字にしてください（改行などは使えません）" }),
            ),
        );
    }

    let cpu_level = req.cpu_level.clone().unwrap_or_else(|| "hard".into());
    if !CPU_LEVELS.contains(&cpu_level.as_str()) {
        return (
            StatusCode::OK,
            Json(
                json!({ "ok": false, "reason": "CPU の強さは easy / normal / hard のどれかにしてください" }),
            ),
        );
    }

    // 本人確認（任意）。部屋の鍵を持つ前に済ませる
    let joined_user = match (req.user_id.as_deref(), req.secret.as_deref()) {
        (Some(u), Some(sec)) if !u.is_empty() => {
            ranked::authenticate(&state, u, sec).ok().map(|a| a.user_id)
        }
        _ => None,
    };

    let now = (state.clock)();
    let room_arc = {
        let mut rooms = state.rooms.write().unwrap();
        // 後片付け：30分だれもつないでいない部屋を消す。始まる前・決着したあとの部屋は、30秒だれもいなければ作り直す
        sweep_rooms(&state, &mut rooms, now, Some(&pass));
        if let Some(existing) = rooms.get(&pass) {
            if existing.lock().unwrap().ranked.is_some() {
                return (
                    StatusCode::OK,
                    Json(json!({ "ok": false, "reason": "その合言葉は使えません" })),
                );
            }
            existing.clone()
        } else if rooms.len() >= MAX_ROOMS {
            return (
                StatusCode::OK,
                Json(
                    json!({ "ok": false, "reason": "部屋がいっぱいです。少し待ってから入ってください" }),
                ),
            );
        } else if pass.starts_with("ranked:") {
            return (
                StatusCode::OK,
                Json(json!({ "ok": false, "reason": "その合言葉は使えません" })),
            );
        } else {
            let mut cfg = state.base_config.clone();
            let seq = state.next_token_seq.load(Ordering::Relaxed) as u32;
            cfg.seed = cfg.seed.wrapping_add(seq.wrapping_mul(97));
            cfg.rules.deck_mode = "cost".into();
            // 先攻はコイントスで決める（CLAUDE.md「コイントス・後攻の補正」：オンラインはサーバーが部屋の乱数で）
            if let Some(setup) = cfg.setup.as_mut() {
                setup.first_player = Some(coin_toss_first().into());
            }
            let game = match Game::new(cfg) {
                Ok(g) => g,
                Err(e) => {
                    return (
                        StatusCode::INTERNAL_SERVER_ERROR,
                        Json(json!({ "ok": false, "reason": e })),
                    )
                }
            };
            let mut room = Room::new(game, seq);
            room.seen(now);
            let r = Arc::new(Mutex::new(room));
            rooms.insert(pass.clone(), r.clone());
            r
        }
    };

    let (seat_id, view_val, started, playable) = {
        let mut room = room_arc.lock().unwrap();
        let seat_id = if !room.seats.contains_key("p1") {
            "p1".to_string()
        } else if !room.seats.contains_key("p2") {
            "p2".to_string()
        } else {
            return (
                StatusCode::OK,
                Json(json!({ "ok": false, "reason": "部屋が満員です" })),
            );
        };
        room.seen(now);
        // 表示名は1〜16文字（CLAUDE.md STEP 4）。長い名前は断らずに16文字で切る（画面の入力欄は18文字まで打てるため）。空なら「プレイヤーN」
        let pname = Some(ranked::trim_name(req.name.as_deref()))
            .filter(|n| !n.is_empty())
            .unwrap_or_else(|| format!("プレイヤー{}", &seat_id[1..]));
        room.seats.insert(seat_id.clone(), pname);

        if req.cpu.unwrap_or(false) && !room.seats.contains_key("p2") {
            room.seats.insert("p2".into(), "CPU".into());
            room.cpu_seats.push("p2".into());
            room.cpu_level = cpu_level.clone();
        }

        if let Some(u) = &joined_user {
            room.users.insert(seat_id.clone(), u.clone());
        }

        let mut started = false;
        if room.seats.len() >= 2 && room.game.phase() == "ready" {
            room.touch((state.clock)());
            let evs = room.game.start();
            room.push_events(evs);
            collection::push_room_cosmetics(&state, &mut room);
            // コイントスで CPU が先攻なら、すぐ動かす（動かさないと、人の番が来ずに止まる）
            room.run_cpus();
            // 先に入って待っている人にも、始まったあとの盤面を送る（送らないと「対戦相手を待っています」のまま）
            room.push_sync();
            started = true;
        }
        let view = state_to_value(&room.game.get_state(Some(&seat_id)));
        let playable = json!({ "playable": playable_for(&room.game, &seat_id), "upgrades": upgrades_for(&room.game, &seat_id) });
        (seat_id, view, started, playable)
    };

    state.next_token_seq.fetch_add(1, Ordering::Relaxed);
    // 席の鍵は推測できない値にする（連番だと、ほかの人の席で操作できてしまう）
    let token = format!("cf_tok_{}", util::random_hex(16));
    state
        .tokens
        .write()
        .unwrap()
        .insert(token.clone(), (pass, seat_id.clone()));

    (
        StatusCode::OK,
        Json(json!({
            "ok": true,
            "token": token,
            "playerId": seat_id,
            "started": started,
            "state": view_val,
            "playable": playable["playable"],
            "upgrades": playable["upgrades"],
        })),
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ActionReq {
    token: String,
    method: String,
    #[serde(default)]
    args: Vec<Value>,
}

fn action_to_value(r: castlefield_core::model::ActionResult) -> Value {
    serde_json::from_str(&r.to_json_string()).unwrap_or(json!({ "ok": false }))
}

/// 手番の人が相手の手札のカードを出そうとしたとき、コアは「あなたの番ではありません」と答える（ひとりで遊ぶ・同じ端末向け。JS の Game.js と同じ）。
/// オンラインでは、文の違いから相手の手札が分からないように「そのカードは手札にありません」にそろえる（CLAUDE.md STEP 4）。
/// 手番でない人の操作は、コアを呼ぶ前に断っているので、ここに来るのは手番の人だけ
fn hide_other_hands(mut v: Value) -> Value {
    if v["ok"] == false && v["reason"] == "あなたの番ではありません" {
        v["reason"] = json!("そのカードは手札にありません");
    }
    v
}

fn parse_target_opt(v: Option<&Value>) -> Option<PlayTarget> {
    v.and_then(|x| PlayTarget::from_json_str(&x.to_string()))
}

async fn api_action(
    State(state): State<Arc<AppState>>,
    Json(req): Json<ActionReq>,
) -> impl IntoResponse {
    state.requests_total.fetch_add(1, Ordering::Relaxed);
    let Some((pass, seat_id)) = state.tokens.read().unwrap().get(&req.token).cloned() else {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({ "ok": false, "reason": "部屋に入っていません" })),
        );
    };
    let Some(room_arc) = state.rooms.read().unwrap().get(&pass).cloned() else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "ok": false, "reason": "部屋が見つかりません" })),
        );
    };
    room_arc.lock().unwrap().seen((state.clock)());

    let mut room = room_arc.lock().unwrap();
    // 防御は、攻撃を受けている人だけが送れる
    if req.method == "defend" || req.method == "passDefense" {
        let st = state_to_value(&room.game.get_state(None));
        if st["phase"] != "defend" || st["defense"]["defenderId"].as_str() != Some(seat_id.as_str())
        {
            return (
                StatusCode::OK,
                Json(json!({ "ok": false, "reason": "いまは防御できません" })),
            );
        }
    }
    // ランクマッチの部屋では、試合をやり直す操作は受けない
    if room.ranked.is_some() && req.method == "start" {
        return (
            StatusCode::OK,
            Json(json!({ "ok": false, "reason": "ランクマッチでは使えません" })),
        );
    }
    let result = match req.method.as_str() {
        // 2人そろっていなければ始めない（相手のいないまま始まり、2人目が入ったときの開始の処理も飛ばされるため）
        "start" if room.seats.len() < 2 => {
            json!({ "ok": false, "reason": "対戦相手を待っています" })
        }
        "start" => {
            let evs = room.game.start();
            room.push_events(evs);
            collection::push_room_cosmetics(&state, &mut room);
            json!({ "ok": true })
        }
        "playCard" => {
            if room.game.current_player_id() != seat_id {
                return (
                    StatusCode::OK,
                    Json(json!({ "ok": false, "reason": "あなたの番ではありません" })),
                );
            }
            let cid = req.args.first().and_then(|v| v.as_str()).unwrap_or("");
            let tgt = parse_target_opt(req.args.get(1));
            let r = room.game.play_card(cid, tgt.as_ref());
            let evs = room.game.drain_events();
            room.push_events(evs);
            hide_other_hands(action_to_value(r))
        }
        "defend" => {
            let cid = req.args.first().and_then(|v| v.as_str()).unwrap_or("");
            let tgt = parse_target_opt(req.args.get(1));
            let r = room.game.defend(cid, tgt.as_ref());
            let evs = room.game.drain_events();
            room.push_events(evs);
            action_to_value(r)
        }
        "passDefense" => {
            let r = room.game.pass_defense();
            let evs = room.game.drain_events();
            room.push_events(evs);
            action_to_value(r)
        }
        "fuse" => {
            if room.game.current_player_id() != seat_id {
                return (
                    StatusCode::OK,
                    Json(json!({ "ok": false, "reason": "あなたの番ではありません" })),
                );
            }
            let a = req.args.first().and_then(|v| v.as_str()).unwrap_or("");
            let b = req.args.get(1).and_then(|v| v.as_str()).unwrap_or("");
            let r = room.game.fuse(a, b);
            let evs = room.game.drain_events();
            room.push_events(evs);
            action_to_value(r)
        }
        "buyUpgrade" => {
            if room.game.current_player_id() != seat_id {
                return (
                    StatusCode::OK,
                    Json(json!({ "ok": false, "reason": "あなたの番ではありません" })),
                );
            }
            let uid = req.args.first().and_then(|v| v.as_str()).unwrap_or("");
            let r = room.game.buy_upgrade(uid);
            let evs = room.game.drain_events();
            room.push_events(evs);
            action_to_value(r)
        }
        "discard" => {
            if room.game.current_player_id() != seat_id {
                return (
                    StatusCode::OK,
                    Json(json!({ "ok": false, "reason": "あなたの番ではありません" })),
                );
            }
            let ids: Vec<String> = req
                .args
                .first()
                .and_then(|v| serde_json::from_value(v.clone()).ok())
                .unwrap_or_default();
            let r = room.game.discard(&ids);
            let evs = room.game.drain_events();
            room.push_events(evs);
            action_to_value(r)
        }
        "endTurn" => {
            if room.game.current_player_id() != seat_id {
                return (
                    StatusCode::OK,
                    Json(json!({ "ok": false, "reason": "あなたの番ではありません" })),
                );
            }
            let r = room.game.end_turn();
            let evs = room.game.drain_events();
            room.push_events(evs);
            action_to_value(r)
        }
        // マリガン（最初の手札の引き直し）：自分の席だけ。自分の番でなくても送れる。
        // args は [cardIds]（CLAUDE.md）か、画面の [playerId, cardIds]（playerId は見ない。いつも自分の席）
        "mulligan" => {
            let ids: Option<Vec<String>> = req.args.iter().find_map(|v| v.as_array()).map(|a| {
                a.iter()
                    .filter_map(|x| x.as_str().map(String::from))
                    .collect()
            });
            match ids {
                Some(ids) if ids.len() <= 16 => {
                    let r = room.game.mulligan(&seat_id, &ids);
                    let evs = room.game.drain_events();
                    room.push_events(evs);
                    action_to_value(r)
                }
                _ => json!({ "ok": false, "reason": "引き直すカードのIDを配列で渡してください" }),
            }
        }
        // 部屋を出る（CLAUDE.md STEP 4 の leave）。もう戻れない（席の鍵を消す）。ランクマッチで試合中に出るのは降参と同じ
        "leave" => {
            if room.ranked.is_some() && room.game.phase() != "gameOver" {
                let _ = room.game.surrender(&seat_id);
                let evs = room.game.drain_events();
                room.push_events(evs);
            }
            if room.game.phase() == "ready" {
                // 始まる前：席ごと消える（次に入った人がこの席に座る）
                room.seats.remove(&seat_id);
            } else {
                room.left.insert(seat_id.clone());
                room.rematch_votes.remove(&seat_id);
                room.push_raw(json!({ "type": "seatLeft", "playerId": seat_id }));
            }
            room.users.remove(&seat_id);
            state.tokens.write().unwrap().remove(&req.token);
            json!({ "ok": true })
        }
        "surrender" => {
            let r = room.game.surrender(&seat_id);
            let evs = room.game.drain_events();
            room.push_events(evs);
            action_to_value(r)
        }
        // もう1回：試合が終わったあと、人の席が全員押したら、同じ部屋・同じ席・同じ設定で新しい試合を始める
        // （CLAUDE.md の STEP 4 の rematch。CPU は押さない。ランクマッチは待合室で次の相手を探す）
        "rematch" if !room.left.is_empty() => {
            json!({ "ok": false, "reason": "部屋を出た人がいるので、もう1回はできません（同じ合言葉で入ると新しい部屋になります）" })
        }
        "rematch" => {
            if room.ranked.is_some() {
                return (
                    StatusCode::OK,
                    Json(json!({ "ok": false, "reason": "ランクマッチでは使えません" })),
                );
            }
            if room.game.phase() != "gameOver" {
                return (
                    StatusCode::OK,
                    Json(json!({ "ok": false, "reason": "試合が終わってから押してください" })),
                );
            }
            room.rematch_votes.insert(seat_id.clone());
            let humans: Vec<String> = room
                .seats
                .keys()
                .filter(|s| !room.cpu_seats.contains(s))
                .cloned()
                .collect();
            if humans.iter().all(|h| room.rematch_votes.contains(h)) {
                let mut cfg = state.base_config.clone();
                cfg.seed = gacha::random_seed() | 1;
                cfg.rules.deck_mode = "cost".into();
                if let Some(setup) = cfg.setup.as_mut() {
                    setup.first_player = Some(coin_toss_first().into());
                }
                match Game::new(cfg) {
                    Ok(g) => {
                        room.game = g;
                        room.rematch_votes.clear();
                        room.progress_recorded = false;
                        room.match_stats.clear();
                        room.touch((state.clock)());
                        let evs = room.game.start();
                        room.push_events(evs);
                        collection::push_room_cosmetics(&state, &mut room);
                        room.run_cpus();
                        room.push_sync();
                        json!({ "ok": true, "started": true })
                    }
                    Err(e) => json!({ "ok": false, "reason": e }),
                }
            } else {
                let votes: Vec<String> = room.rematch_votes.iter().cloned().collect();
                room.push_raw(json!({ "type": "rematchVotes", "votes": votes }));
                json!({ "ok": true, "started": false })
            }
        }
        // 何も変えずに、今の盤面と seq を返す（つなぎ直すとき、席の鍵がまだ使えるかを確かめる）
        "getState" => json!({ "ok": true }),
        // 文字のチャット（CLAUDE.md の「チャットとスタンプ」：制御文字は空白・前後を取って1〜40文字・0.6秒ごと）
        "chat" => {
            let raw = req
                .args
                .first()
                .map(|v| {
                    v.get("text")
                        .and_then(|t| t.as_str())
                        .or_else(|| v.as_str())
                        .unwrap_or("")
                })
                .unwrap_or("");
            let text: String = raw
                .chars()
                .map(|c| if c.is_control() { ' ' } else { c })
                .collect::<String>()
                .trim()
                .to_string();
            let n = text.chars().count();
            let now = (state.clock)();
            if n == 0 || n > 40 {
                json!({ "ok": false, "reason": "1〜40文字で入れてください" })
            } else if room
                .last_chat_at
                .get(&seat_id)
                .is_some_and(|&t| now - t < CHAT_INTERVAL_MS)
            {
                json!({ "ok": false, "reason": "少し待ってから送ってください" })
            } else {
                room.last_chat_at.insert(seat_id.clone(), now);
                room.push_raw(json!({ "type": "chatSent", "playerId": seat_id, "text": text }));
                json!({ "ok": true })
            }
        }
        // スタンプ：data/stamps.json にあるものだけ（画面は知らない ID を文字として出すので、チャットの決まりを素通りさせない）。
        // 文字のチャットと同じく 0.6 秒ごと
        "stamp" => {
            let sid = req.args.first().and_then(|v| v.as_str()).unwrap_or("");
            let now = (state.clock)();
            if !state.stamp_ids.iter().any(|s| s == sid) {
                json!({ "ok": false, "reason": "そのスタンプはありません" })
            } else if room
                .last_chat_at
                .get(&seat_id)
                .is_some_and(|&t| now - t < CHAT_INTERVAL_MS)
            {
                json!({ "ok": false, "reason": "少し待ってから送ってください" })
            } else {
                room.last_chat_at.insert(seat_id.clone(), now);
                room.push_raw(json!({ "type": "stampSent", "playerId": seat_id, "stampId": sid }));
                json!({ "ok": true })
            }
        }
        _ => json!({ "ok": false, "reason": "未対応の操作です" }),
    };

    room.run_cpus();

    if result.get("ok").and_then(|v| v.as_bool()).unwrap_or(false) {
        room.touch((state.clock)());
    }
    settle_ranked(&state, &mut room);
    progress::record_match(&state, &mut room);
    room.push_sync();

    let state_view = state_to_value(&room.game.get_state(Some(&seat_id)));
    let playable = playable_for(&room.game, &seat_id);
    let upgrades = upgrades_for(&room.game, &seat_id);
    (
        StatusCode::OK,
        Json(
            json!({ "result": result, "state": state_view, "seq": room.seq, "playable": playable, "upgrades": upgrades }),
        ),
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StreamQuery {
    token: String,
    #[serde(default)]
    last_seq: u64,
}

async fn api_stream(
    State(state): State<Arc<AppState>>,
    Query(q): Query<StreamQuery>,
) -> impl IntoResponse {
    let Some((pass, seat_id)) = state.tokens.read().unwrap().get(&q.token).cloned() else {
        return (StatusCode::FORBIDDEN, "invalid token").into_response();
    };
    let Some(room_arc) = state.rooms.read().unwrap().get(&pass).cloned() else {
        return (StatusCode::NOT_FOUND, "room missing").into_response();
    };

    let (init_view, mut rx) = {
        let room = room_arc.lock().unwrap();
        (
            state_to_value(&room.game.get_state(Some(&seat_id))),
            room.tx.subscribe(),
        )
    };

    let stream = async_stream_sse(init_view, &mut rx, seat_id, room_arc);
    Sse::new(stream)
        .keep_alive(
            KeepAlive::new()
                .interval(Duration::from_secs(15))
                .text("ping"),
        )
        .into_response()
}

fn async_stream_sse(
    init_view: Value,
    rx: &mut broadcast::Receiver<SequencedMsg>,
    seat_id: String,
    room_arc: Arc<Mutex<Room>>,
) -> impl futures_util::Stream<Item = Result<SseEvent, std::convert::Infallible>> {
    let rx_owned = rx.resubscribe();
    let init_payload = json!({ "kind": "state", "state": init_view }).to_string();
    futures_util::stream::once(async move { Ok(SseEvent::default().data(init_payload)) }).chain(
        futures_util::stream::unfold(
            (rx_owned, seat_id, room_arc),
            |(mut r, seat, room)| async move {
                loop {
                    let msg = match r.recv().await {
                        Ok(m) if m.kind == "sync" => snapshot_for(&room, &seat),
                        Ok(m) => match filter_msg_for(&m, &seat) {
                            Some(f) => f,
                            None => continue,
                        },
                        Err(broadcast::error::RecvError::Lagged(_)) => snapshot_for(&room, &seat),
                        Err(_) => return None,
                    };
                    let data = serde_json::to_string(&msg).unwrap_or_default();
                    return Some((Ok(SseEvent::default().data(data)), (r, seat, room)));
                }
            },
        ),
    )
}

async fn api_ws(
    ws: WebSocketUpgrade,
    State(state): State<Arc<AppState>>,
    Query(q): Query<StreamQuery>,
) -> impl IntoResponse {
    let Some((pass, seat_id)) = state.tokens.read().unwrap().get(&q.token).cloned() else {
        return (StatusCode::FORBIDDEN, "invalid token").into_response();
    };
    let Some(room_arc) = state.rooms.read().unwrap().get(&pass).cloned() else {
        return (StatusCode::NOT_FOUND, "room missing").into_response();
    };
    let clock = state.clock.clone();
    ws.on_upgrade(move |socket| handle_ws(socket, room_arc, seat_id, q.last_seq, clock))
}

/// その席向けの今の盤面
fn snapshot_for(room_arc: &Arc<Mutex<Room>>, seat_id: &str) -> SequencedMsg {
    let room = room_arc.lock().unwrap();
    room.state_msg(seat_id)
}

/// WebSocket が終わったら（どの抜け方でも）、席の接続の数を戻す
struct SeatGuard {
    room: Arc<Mutex<Room>>,
    seat: String,
    clock: Arc<dyn Fn() -> i64 + Send + Sync>,
}
impl Drop for SeatGuard {
    fn drop(&mut self) {
        if let Ok(mut room) = self.room.lock() {
            room.seat_disconnected(&self.seat);
            room.seen((self.clock)());
        }
    }
}

async fn handle_ws(
    mut socket: WebSocket,
    room_arc: Arc<Mutex<Room>>,
    seat_id: String,
    last_seq: u64,
    clock: Arc<dyn Fn() -> i64 + Send + Sync>,
) {
    let (missed, snapshot_msg, mut rx) = {
        let room = room_arc.lock().unwrap();
        let oldest_seq = room.ring.front().map(|m| m.seq).unwrap_or(room.seq + 1);
        let missed: Vec<SequencedMsg> = if last_seq > 0 && last_seq + 1 >= oldest_seq {
            room.ring
                .iter()
                .filter(|m| m.seq > last_seq)
                .filter_map(|m| filter_msg_for(m, &seat_id))
                .collect()
        } else {
            Vec::new()
        };
        let snap = room.state_msg(&seat_id);
        (missed, snap, room.tx.subscribe())
    };
    // この席がつながったことを数え、ほかの席に知らせる。切れたら（どの抜け方でも）guard が数を戻す
    let conn_msg = {
        let mut room = room_arc.lock().unwrap();
        room.seat_connected(&seat_id);
        room.seen(clock());
        SequencedMsg {
            seq: room.seq,
            kind: "event".into(),
            event: Some(json!({ "type": "seatConnections", "seats": room.connection_snapshot() })),
            state: None,
            playable: None,
            upgrades: None,
        }
    };
    let _guard = SeatGuard {
        room: room_arc.clone(),
        seat: seat_id.clone(),
        clock,
    };

    // 取りこぼしたイベントを送ってから、今の盤面を送る（つなぎ直したあとも盤面が必ずそろう）
    for m in missed {
        let txt = serde_json::to_string(&m).unwrap_or_default();
        if socket.send(Message::Text(txt.into())).await.is_err() {
            return;
        }
    }
    for m in [&snapshot_msg, &conn_msg] {
        let txt = serde_json::to_string(m).unwrap_or_default();
        if socket.send(Message::Text(txt.into())).await.is_err() {
            return;
        }
    }

    let mut ping_iv = tokio::time::interval(Duration::from_secs(15));
    loop {
        tokio::select! {
            _ = ping_iv.tick() => {
                if socket.send(Message::Ping(vec![1, 2, 3].into())).await.is_err() {
                    break;
                }
            }
            recv = rx.recv() => {
                match recv {
                    Ok(msg) if msg.kind == "sync" => {
                        let snap = snapshot_for(&room_arc, &seat_id);
                        let txt = serde_json::to_string(&snap).unwrap_or_default();
                        if socket.send(Message::Text(txt.into())).await.is_err() {
                            break;
                        }
                    }
                    Ok(msg) => {
                        let Some(msg) = filter_msg_for(&msg, &seat_id) else { continue };
                        let txt = serde_json::to_string(&msg).unwrap_or_default();
                        if socket.send(Message::Text(txt.into())).await.is_err() {
                            break;
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        let snap = {
                            let room = room_arc.lock().unwrap();
                            room.state_msg(&seat_id)
                        };
                        let txt = serde_json::to_string(&snap).unwrap_or_default();
                        if socket.send(Message::Text(txt.into())).await.is_err() {
                            break;
                        }
                    }
                    Err(_) => break,
                }
            }
            incoming = socket.next() => {
                match incoming {
                    Some(Ok(Message::Close(_))) | None => break,
                    Some(Ok(Message::Pong(_))) => {}
                    Some(Ok(_)) => {}
                    Some(Err(_)) => break,
                }
            }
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
struct EconomyAuth {
    user_id: String,
    secret: String,
}

async fn api_economy_profile(
    State(state): State<Arc<AppState>>,
    Json(req): Json<EconomyAuth>,
) -> impl IntoResponse {
    let acc = match ranked::authenticate(&state, &req.user_id, &req.secret) {
        Ok(a) => a,
        Err(e) => return e,
    };
    let db = state.db.lock().unwrap();
    let prof = load_profile(&db, &acc.user_id);
    (
        StatusCode::OK,
        Json(json!({ "ok": true, "wallet": wallet::wallet_value(&state, &prof), "profile": prof })),
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GachaReq {
    user_id: String,
    secret: String,
    count: u32,
}

async fn api_economy_gacha(
    State(state): State<Arc<AppState>>,
    Json(req): Json<GachaReq>,
) -> impl IntoResponse {
    let acc = match ranked::authenticate(&state, &req.user_id, &req.secret) {
        Ok(a) => a,
        Err(e) => return e,
    };
    let count = if req.count == 10 { 10 } else { 1 };
    let db = state.db.lock().unwrap();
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
struct BuyReq {
    user_id: String,
    secret: String,
    item_id: String,
    #[serde(default)]
    use_points: bool,
}

async fn api_economy_buy(
    State(state): State<Arc<AppState>>,
    Json(req): Json<BuyReq>,
) -> impl IntoResponse {
    let acc = match ranked::authenticate(&state, &req.user_id, &req.secret) {
        Ok(a) => a,
        Err(e) => return e,
    };
    let db = state.db.lock().unwrap();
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

#[cfg(test)]
mod gacha_state_tests {
    use super::*;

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
