//! 対戦部屋（合言葉・CPU・ランク戦）の状態管理と `/api/join`・`/api/action` ハンドラ。

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};

use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Json};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::broadcast;

use castlefield_core::ai::{run_cpu_turn, CpuStrategy};
use castlefield_core::events::GameEvent;
use castlefield_core::game::Game;
use castlefield_core::model::{GameStateView, PlayTarget};
use castlefield_core::rng::Mulberry32;

use crate::live::GameRecipe;
use crate::{
    collection, gacha, missions, progress, ranked, util, AppState, MAX_PASSPHRASE_LEN, MAX_ROOMS,
    ROOM_EXPIRE_MS,
};

const RING_CAP: usize = 200;

pub(crate) fn state_to_value(view: &GameStateView) -> Value {
    serde_json::from_str(&view.to_json_string()).unwrap_or(Value::Null)
}

/// コイントス：先攻を p1・p2 のどちらにするか（合言葉の部屋。ランクマッチは席を入れかえて決める）
pub(crate) fn coin_toss_first() -> &'static str {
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
    /// 最新の席の装備（seatCosmetics の seats）。試合が始まるたびに置き換え、接続のたびに送る
    pub cosmetics: Option<serde_json::Value>,
    /// 部屋のキー（合言葉、ランクマッチは `ranked:…`）。保存に使う。空なら保存しない
    pub key: String,
    /// 今の試合の作り方（live.rs。再起動のあとに Game を作り直す）。None なら保存しない
    pub recipe: Option<crate::live::GameRecipe>,
    /// 今の試合で Game に呼んだ操作（人も CPU も。LoggedAction の JSON）。保存して、再起動のあとに当て直す
    pub ops: Vec<String>,
    /// ops のうち、もう保存したものの数
    pub saved_ops: usize,
    /// 今の試合の ID（保存の `live_room_ops` のキー。「もう1回」で変わる）
    pub game_id: String,
    /// 前の試合の ID（「もう1回」のあと。次の保存で、その操作の記録を消す）
    pub stale_game_ids: Vec<String>,
    /// 後片付けで消した部屋（まだ持っているリクエストがあっても、もう保存しない）
    pub removed: bool,
    /// 保存をやめた部屋（操作が多すぎる・記録が途中で切れた）
    pub persist_off: bool,
    /// 前に保存した部屋の情報（seq・時刻を除く）・盤面の指紋・seq・最後に人がいた時刻・書いた時刻（変わっていなければ書かないため）
    pub saved_meta: String,
    pub saved_digest: String,
    pub saved_seq: u64,
    pub saved_seen: i64,
    pub saved_at: i64,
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
            cosmetics: None,
            key: String::new(),
            recipe: None,
            ops: Vec::new(),
            saved_ops: 0,
            game_id: String::new(),
            stale_game_ids: Vec::new(),
            removed: false,
            persist_off: false,
            saved_meta: String::new(),
            saved_digest: String::new(),
            saved_seq: 0,
            saved_seen: 0,
            saved_at: 0,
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

    /// 最新の seatCosmetics を、つなぐ席に送る形にしたもの（seq は今の値のまま。リングには入れない）
    pub fn cosmetics_msg(&self) -> Option<SequencedMsg> {
        let seats = self.cosmetics.clone()?;
        Some(SequencedMsg {
            seq: self.seq,
            kind: "event".into(),
            event: Some(json!({ "type": "seatCosmetics", "seats": seats })),
            state: None,
            playable: None,
            upgrades: None,
        })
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

    pub(crate) fn push_events(&mut self, events: Vec<GameEvent>) {
        for e in events {
            self.push_event(e);
        }
    }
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

pub(crate) fn filter_msg_for(msg: &SequencedMsg, seat: &str) -> Option<SequencedMsg> {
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
    let Some(meta) = room.ranked.as_mut() else {
        return;
    };
    if meta.applied.is_some() {
        return;
    }
    let seats = meta.users.clone();
    let match_id = meta.match_id.clone();
    // 反映する前に「反映した」印を保存する（反映のあとで落ちても、再起動のあとに二重に反映しない。落ちたら反映されないほうを選ぶ）。
    // 印を保存できなければ反映しない（印を戻して、次の操作のときにもう一度試す）
    meta.applied = Some(HashMap::new());
    if room.persist(state).is_err() {
        if let Some(m) = room.ranked.as_mut() {
            m.applied = None;
        }
        return;
    }
    let winner = room.game.get_state(None).winner.unwrap_or_default();
    let users = [
        (seats[0].1.as_str(), seats[0].0 == winner),
        (seats[1].1.as_str(), seats[1].0 == winner),
    ];
    let by_user = ranked::apply_match(state, users, &match_id);
    let mut by_seat = HashMap::new();
    for (seat, uid) in seats.iter() {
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

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct JoinReq {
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

/// 試合を進める操作（うまくいったら、放置の時計 last_action_at を進める）
pub const GAME_METHODS: [&str; 10] = [
    "start",
    "playCard",
    "defend",
    "passDefense",
    "fuse",
    "buyUpgrade",
    "discard",
    "endTurn",
    "surrender",
    "mulligan",
];

/// いま対戦中（始まっていて、終わっていなくて、最近操作がある部屋にいる）の userId
pub fn busy_users(state: &AppState) -> std::collections::HashSet<String> {
    let now = (state.clock)();
    let rooms: Vec<Arc<Mutex<Room>>> = state
        .rooms
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .values()
        .cloned()
        .collect();
    let mut out = std::collections::HashSet::new();
    for r in rooms {
        let room = r.lock().unwrap_or_else(|e| e.into_inner());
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

pub const ROOM_RECREATE_MS: i64 = 30 * 1000;

/// 部屋の後片付け（rooms の書き込みの鍵を持ったまま呼ぶ）。消した部屋の席の鍵も消す。
/// 返り値は、消した部屋の保存の記録（部屋のキー, 試合の ID）：rooms の鍵を離してから `live::delete_swept` で消す
/// （残すと、同じ合言葉で作り直した部屋の席を古い鍵で操作できてしまう）。
/// `joining` は今入ろうとしている合言葉：その部屋が始まる前か決着したあとで、30秒だれもいなければ作り直すために消す
pub fn sweep_rooms(
    state: &AppState,
    rooms: &mut HashMap<String, Arc<Mutex<Room>>>,
    now: i64,
    joining: Option<&str>,
) -> Vec<(String, String)> {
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
        return Vec::new();
    }
    let mut records = Vec::new();
    for k in &removed {
        if let Some(r) = rooms.remove(k) {
            // まだこの部屋を持っているリクエストがあっても、もう保存しない（同じ合言葉の新しい部屋の記録を上書きしないように）
            let mut room = r.lock().unwrap_or_else(|e| e.into_inner());
            room.removed = true;
            if !room.game_id.is_empty() {
                records.push((k.clone(), room.game_id.clone()));
            }
            for g in &room.stale_game_ids {
                records.push((k.clone(), g.clone()));
            }
        }
    }
    state
        .tokens
        .write()
        .unwrap()
        .retain(|_, (pass, _)| !removed.contains(pass));
    records
}

pub(crate) async fn api_join(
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
    // 後片付け：30分だれもつないでいない部屋を消す。始まる前・決着したあとの部屋は、30秒だれもいなければ作り直す。
    // 保存の記録は、rooms の鍵を離してから消す（消すのに時間がかかっても、ほかの部屋を止めないように）
    let swept = {
        let mut rooms = state.rooms.write().unwrap_or_else(|e| e.into_inner());
        sweep_rooms(&state, &mut rooms, now, Some(&pass))
    };
    crate::live::delete_swept(&state, &swept);
    let room_arc = {
        let mut rooms = state.rooms.write().unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = rooms.get(&pass) {
            if existing
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .ranked
                .is_some()
            {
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
            let seq = state.next_token_seq.load(Ordering::Relaxed) as u32;
            // 先攻はコイントスで決める（CLAUDE.md「コイントス・後攻の補正」：オンラインはサーバーが部屋の乱数で）
            let recipe = GameRecipe {
                seed: state.base_config.seed.wrapping_add(seq.wrapping_mul(97)),
                deck_mode: "cost".into(),
                first_player: Some(coin_toss_first().into()),
                setup_decks: None,
                extra_decks: Vec::new(),
            };
            let game = match recipe.build(&state.base_config) {
                Ok(g) => g,
                Err(e) => {
                    return (
                        StatusCode::INTERNAL_SERVER_ERROR,
                        Json(json!({ "ok": false, "reason": e })),
                    )
                }
            };
            let mut room = Room::new(game, seq);
            room.start_saving(pass.clone(), recipe);
            room.seen(now);
            let r = Arc::new(Mutex::new(room));
            rooms.insert(pass.clone(), r.clone());
            r
        }
    };

    let (seat_id, view_val, started, playable) = {
        let mut room = room_arc.lock().unwrap_or_else(|e| e.into_inner());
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
    // 席の鍵ができてから保存する（鍵のない部屋の記録は消す決まりなので）
    let _ = room_arc
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .persist(&state);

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
pub(crate) struct ActionReq {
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

pub(crate) async fn api_action(
    State(state): State<Arc<AppState>>,
    Json(req): Json<ActionReq>,
) -> impl IntoResponse {
    state.requests_total.fetch_add(1, Ordering::Relaxed);
    let Some((pass, seat_id)) = state
        .tokens
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .get(&req.token)
        .cloned()
    else {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({ "ok": false, "reason": "部屋に入っていません" })),
        );
    };
    let Some(room_arc) = state
        .rooms
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .get(&pass)
        .cloned()
    else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "ok": false, "reason": "部屋が見つかりません" })),
        );
    };
    room_arc
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .seen((state.clock)());

    let mut room = room_arc.lock().unwrap_or_else(|e| e.into_inner());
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
            state
                .tokens
                .write()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&req.token);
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
                let recipe = GameRecipe {
                    seed: gacha::random_seed() | 1,
                    deck_mode: "cost".into(),
                    first_player: Some(coin_toss_first().into()),
                    setup_decks: None,
                    extra_decks: Vec::new(),
                };
                match recipe.build(&state.base_config) {
                    Ok(g) => {
                        room.replace_game(recipe, g);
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

    // 放置の時計（last_action_at）を進めるのは、試合を進める操作がうまくいったときだけ。
    // chat・stamp・getState・もう1回の投票・leave は数えない（放置している人がチャットやスタンプを送り続けても、
    // ランクマッチの「勝ちの申し出」の時計を戻さない）。部屋の後片付けは last_seen_at（seen）で見るので、話しているだけの部屋は消えない
    if GAME_METHODS.contains(&req.method.as_str())
        && result.get("ok").and_then(|v| v.as_bool()).unwrap_or(false)
    {
        room.touch((state.clock)());
    }
    settle_ranked(&state, &mut room);
    progress::record_match(&state, &mut room);
    room.push_sync();
    // 操作のたびに保存する（再起動しても、同じ盤面から続けられるように。何も変わっていなければ書かない。live.rs）
    let _ = room.persist(&state);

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
