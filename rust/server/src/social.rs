//! フレンドの招待と観戦。ゲスト本人確認（ranked::authenticate）を通った人だけが使える。
//!
//! 招待：フレンドに「対戦しよう」を送る。送ると、招いた人が先に座る部屋（`friend:` で始まる合言葉）ができる。
//! 相手が受けると、2人目として座って試合が始まる。招待は5分で消える。招く人は同時に1件まで
//! （送り直すと前の招待と部屋は閉じる）。ブロックされている・フレンドでない相手には送れない
//! （どれも同じ文で断る）。
//!
//! 観戦：フレンドが遊んでいる試合（招待の部屋・ランクマッチ）を、見るだけで入る。観戦の席は
//! `spectator` で、手札はどちらも見えず（`get_state` の viewer に席以外を渡すのと同じ）、
//! 試合の操作は `api_action` が断る。1つの部屋に8人まで。
//!
//! 相手の指定は `targetId`（friends.rs と同じ。自分の userId は本人確認用）。部屋の合言葉は返さない。

use std::sync::atomic::Ordering;
use std::sync::Arc;

use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Json};
use castlefield_core::game::Game;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::{friends, ranked, state_to_value, util, AppState, FriendMeta, Room};

pub const SPECTATOR_SEAT: &str = "spectator";
pub const MAX_SPECTATORS: usize = 8;
/// 招待が有効な時間（ミリ秒）
pub const INVITE_TTL_MS: i64 = 5 * 60 * 1000;
const MAX_ID_LEN: usize = 64;
/// 招待を送れないときはいつも同じ文（ブロックされたと分からないように）
const NOT_INVITED: &str = "招待を送れませんでした";

pub struct Invite {
    pub from: String,
    pub from_name: String,
    pub to: String,
    pub room_key: String,
    pub expires_at: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Req {
    user_id: String,
    secret: String,
    #[serde(default)]
    target_id: Option<String>,
    #[serde(default)]
    invite_id: Option<String>,
    /// 観戦をやめるときの鍵
    #[serde(default)]
    token: Option<String>,
}

type Resp = (StatusCode, Json<Value>);

fn refuse(reason: &str) -> Resp {
    (StatusCode::OK, Json(json!({ "ok": false, "reason": reason })))
}
fn fail(reason: String) -> Resp {
    (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "ok": false, "reason": reason })))
}

/// 本人確認と入力の長さのチェック
fn begin(state: &AppState, req: &Req) -> Result<ranked::Account, Resp> {
    state.requests_total.fetch_add(1, Ordering::Relaxed);
    let acc = ranked::authenticate(state, &req.user_id, &req.secret)?;
    if req.target_id.as_deref().is_some_and(|t| t.chars().count() > MAX_ID_LEN)
        || req.invite_id.as_deref().is_some_and(|t| t.chars().count() > MAX_ID_LEN)
        || req.token.as_deref().is_some_and(|t| t.chars().count() > MAX_ID_LEN)
    {
        return Err(refuse("入力が長すぎます"));
    }
    Ok(acc)
}

fn new_game(state: &AppState) -> Result<Room, String> {
    let mut cfg = state.base_config.clone();
    let seq = state.next_token_seq.fetch_add(1, Ordering::Relaxed) as u32;
    cfg.seed = cfg.seed.wrapping_add(seq.wrapping_mul(97));
    cfg.rules.deck_mode = "cost".into();
    Ok(Room::new(Game::new(cfg)?, seq))
}

fn issue_token(state: &AppState, room_key: &str, seat: &str) -> String {
    let token = format!("cf_tok_{}", util::random_hex(16));
    state.tokens.write().unwrap().insert(token.clone(), (room_key.to_string(), seat.to_string()));
    token
}

/// 招待の部屋を閉じる（まだ始まっていないときだけ。始まっていたら触らない）。座っていた人の鍵も消す
fn close_room(state: &AppState, room_key: &str) {
    let removed = {
        let mut rooms = state.rooms.write().unwrap();
        let unstarted = rooms.get(room_key).is_some_and(|r| r.lock().unwrap().game.phase() == "ready");
        if unstarted {
            rooms.remove(room_key);
        }
        unstarted
    };
    if removed {
        state.tokens.write().unwrap().retain(|_, (k, _)| k != room_key);
    }
}

/// 期限が切れた招待を片づける
fn sweep(state: &AppState) {
    let now = (state.clock)();
    let dead: Vec<(String, String)> = {
        let mut inv = state.invites.lock().unwrap();
        let ids: Vec<String> = inv.iter().filter(|(_, i)| i.expires_at <= now).map(|(id, _)| id.clone()).collect();
        ids.into_iter().filter_map(|id| inv.remove(&id).map(|i| (id, i.room_key))).collect()
    };
    for (_, key) in dead {
        close_room(state, &key);
    }
}

fn target(req: &Req) -> Result<&str, Resp> {
    match req.target_id.as_deref() {
        Some(t) if !t.is_empty() => Ok(t),
        _ => Err(refuse("相手を指定してください")),
    }
}

pub async fn api_invite_send(State(state): State<Arc<AppState>>, Json(req): Json<Req>) -> impl IntoResponse {
    let acc = match begin(&state, &req) {
        Ok(a) => a,
        Err(e) => return e,
    };
    let to = match target(&req) {
        Ok(t) => t.to_string(),
        Err(e) => return e,
    };
    if to == acc.user_id {
        return refuse(NOT_INVITED);
    }
    match friends::can_play_together(&state, &acc.user_id, &to) {
        Ok(true) => {}
        Ok(false) => return refuse(NOT_INVITED),
        Err(e) => return fail(e),
    }
    sweep(&state);
    // 前に送った招待は閉じる（同時に1件まで）
    let old: Vec<(String, String)> = {
        let mut inv = state.invites.lock().unwrap();
        let ids: Vec<String> = inv.iter().filter(|(_, i)| i.from == acc.user_id).map(|(id, _)| id.clone()).collect();
        ids.into_iter().filter_map(|id| inv.remove(&id).map(|i| (id, i.room_key))).collect()
    };
    for (_, key) in old {
        close_room(&state, &key);
    }

    let mut room = match new_game(&state) {
        Ok(r) => r,
        Err(e) => return fail(e),
    };
    room.seats.insert("p1".into(), acc.name.clone());
    room.friend = Some(FriendMeta { users: [("p1".to_string(), acc.user_id.clone())].into_iter().collect() });
    let view = state_to_value(&room.game.get_state(Some("p1")));
    let room_key = format!("friend:{}", util::random_hex(12));
    state.rooms.write().unwrap().insert(room_key.clone(), Arc::new(std::sync::Mutex::new(room)));
    let token = issue_token(&state, &room_key, "p1");
    let invite_id = format!("inv_{}", util::random_hex(8));
    let expires_at = (state.clock)() + INVITE_TTL_MS;
    state.invites.lock().unwrap().insert(
        invite_id.clone(),
        Invite { from: acc.user_id.clone(), from_name: acc.name.clone(), to, room_key, expires_at },
    );
    (
        StatusCode::OK,
        Json(json!({ "ok": true, "inviteId": invite_id, "token": token, "playerId": "p1", "started": false, "expiresAt": expires_at, "state": view })),
    )
}

pub async fn api_invite_list(State(state): State<Arc<AppState>>, Json(req): Json<Req>) -> impl IntoResponse {
    let acc = match begin(&state, &req) {
        Ok(a) => a,
        Err(e) => return e,
    };
    sweep(&state);
    let (_, blocked) = match friends::lists_of(&state, &acc.user_id) {
        Ok(v) => v,
        Err(e) => return fail(e),
    };
    let mut list: Vec<Value> = state
        .invites
        .lock()
        .unwrap()
        .iter()
        .filter(|(_, i)| i.to == acc.user_id && !blocked.contains(&i.from))
        .map(|(id, i)| json!({ "inviteId": id, "fromId": i.from, "fromName": i.from_name, "expiresAt": i.expires_at }))
        .collect();
    list.sort_by_key(|v| v["expiresAt"].as_i64().unwrap_or(0));
    (StatusCode::OK, Json(json!({ "ok": true, "invites": list })))
}

pub async fn api_invite_accept(State(state): State<Arc<AppState>>, Json(req): Json<Req>) -> impl IntoResponse {
    let acc = match begin(&state, &req) {
        Ok(a) => a,
        Err(e) => return e,
    };
    sweep(&state);
    let id = req.invite_id.clone().unwrap_or_default();
    let (from, room_key) = {
        let inv = state.invites.lock().unwrap();
        match inv.get(&id) {
            Some(i) if i.to == acc.user_id => (i.from.clone(), i.room_key.clone()),
            _ => return refuse("その招待は使えません"),
        }
    };
    // 招いたあとにブロックされた・フレンドをやめたときは、受けられない
    match friends::can_play_together(&state, &acc.user_id, &from) {
        Ok(true) => {}
        Ok(false) => return refuse("その招待は使えません"),
        Err(e) => return fail(e),
    }
    // 先に招待を取り除く（同時に2回受けても、座れるのは1回だけ）
    if state.invites.lock().unwrap().remove(&id).is_none() {
        return refuse("その招待は使えません");
    }
    let Some(room_arc) = state.rooms.read().unwrap().get(&room_key).cloned() else {
        return refuse("その招待は使えません");
    };
    let (view, started) = {
        let mut room = room_arc.lock().unwrap();
        if room.seats.contains_key("p2") || room.game.phase() != "ready" {
            return refuse("その招待は使えません");
        }
        room.seats.insert("p2".into(), acc.name.clone());
        if let Some(m) = room.friend.as_mut() {
            m.users.insert("p2".into(), acc.user_id.clone());
        }
        let evs = room.game.start();
        room.push_events(evs);
        (state_to_value(&room.game.get_state(Some("p2"))), true)
    };
    let token = issue_token(&state, &room_key, "p2");
    (StatusCode::OK, Json(json!({ "ok": true, "token": token, "playerId": "p2", "started": started, "state": view })))
}

/// 受けた人が断る
pub async fn api_invite_decline(State(state): State<Arc<AppState>>, Json(req): Json<Req>) -> impl IntoResponse {
    end_invite(&state, &req, true)
}

/// 送った人が取り消す
pub async fn api_invite_cancel(State(state): State<Arc<AppState>>, Json(req): Json<Req>) -> impl IntoResponse {
    end_invite(&state, &req, false)
}

fn end_invite(state: &AppState, req: &Req, by_receiver: bool) -> Resp {
    let acc = match begin(state, req) {
        Ok(a) => a,
        Err(e) => return e,
    };
    let id = req.invite_id.clone().unwrap_or_default();
    let key = {
        let mut inv = state.invites.lock().unwrap();
        let mine = inv.get(&id).is_some_and(|i| if by_receiver { i.to == acc.user_id } else { i.from == acc.user_id });
        if !mine {
            return refuse("その招待は使えません");
        }
        inv.remove(&id).map(|i| i.room_key)
    };
    if let Some(k) = key {
        close_room(state, &k);
    }
    (StatusCode::OK, Json(json!({ "ok": true })))
}

/// 部屋にいる人の userId（席 → userId）。招待の部屋とランクマッチの部屋だけ分かる
fn users_of(room: &Room) -> Vec<(String, String)> {
    if let Some(r) = room.ranked.as_ref() {
        return r.users.iter().map(|(seat, uid)| (seat.clone(), uid.clone())).collect();
    }
    if let Some(f) = room.friend.as_ref() {
        let mut v: Vec<(String, String)> = f.users.iter().map(|(s, u)| (s.clone(), u.clone())).collect();
        v.sort();
        return v;
    }
    Vec::new()
}

/// フレンドが遊んでいる試合（始まっていて、まだ終わっていない）を、フレンドごとに1件
pub async fn api_spectate_list(State(state): State<Arc<AppState>>, Json(req): Json<Req>) -> impl IntoResponse {
    let acc = match begin(&state, &req) {
        Ok(a) => a,
        Err(e) => return e,
    };
    let (friend_ids, _) = match friends::lists_of(&state, &acc.user_id) {
        Ok(v) => v,
        Err(e) => return fail(e),
    };
    let rooms: Vec<_> = state.rooms.read().unwrap().values().cloned().collect();
    let mut out = Vec::new();
    for r in rooms {
        let room = r.lock().unwrap();
        let phase = room.game.phase();
        if phase == "ready" || phase == "gameOver" {
            continue;
        }
        let users = users_of(&room);
        let names: Vec<String> = users.iter().filter_map(|(seat, _)| room.seats.get(seat).cloned()).collect();
        let view = room.game.get_state(None);
        for (_, uid) in users.iter().filter(|(_, u)| friend_ids.contains(u) && *u != acc.user_id) {
            out.push(json!({ "targetId": uid, "players": names, "round": view.round, "spectators": room.spectators.len(), "ranked": room.ranked.is_some() }));
        }
    }
    (StatusCode::OK, Json(json!({ "ok": true, "matches": out })))
}

/// フレンドの試合を観る。部屋の合言葉は返さず、観戦の鍵だけ返す
pub async fn api_spectate_join(State(state): State<Arc<AppState>>, Json(req): Json<Req>) -> impl IntoResponse {
    let acc = match begin(&state, &req) {
        Ok(a) => a,
        Err(e) => return e,
    };
    let who = match target(&req) {
        Ok(t) => t.to_string(),
        Err(e) => return e,
    };
    const NOT_FOUND: &str = "観戦できる試合がありません";
    match friends::can_play_together(&state, &acc.user_id, &who) {
        Ok(true) => {}
        Ok(false) => return refuse(NOT_FOUND),
        Err(e) => return fail(e),
    }
    let found = {
        let rooms = state.rooms.read().unwrap();
        rooms
            .iter()
            .find(|(_, r)| {
                let room = r.lock().unwrap();
                let phase = room.game.phase();
                phase != "ready" && phase != "gameOver" && users_of(&room).iter().any(|(_, u)| *u == who)
            })
            .map(|(k, r)| (k.clone(), r.clone()))
    };
    let Some((key, room_arc)) = found else { return refuse(NOT_FOUND) };
    let view = {
        let mut room = room_arc.lock().unwrap();
        // 同じ人が何度も入っても、1席ぶんしか使わない（前の鍵は閉じる）
        let old: Vec<String> = room.spectators.iter().filter(|(_, u)| *u == acc.user_id).map(|(t, _)| t.clone()).collect();
        room.spectators.retain(|(_, u)| *u != acc.user_id);
        if room.spectators.len() >= MAX_SPECTATORS {
            return refuse("観戦の席がいっぱいです");
        }
        let token = issue_token(&state, &key, SPECTATOR_SEAT);
        room.spectators.push((token.clone(), acc.user_id.clone()));
        if !old.is_empty() {
            let mut t = state.tokens.write().unwrap();
            for o in &old {
                t.remove(o);
            }
        }
        (token, state_to_value(&room.game.get_state(Some(SPECTATOR_SEAT))))
    };
    (StatusCode::OK, Json(json!({ "ok": true, "token": view.0, "playerId": SPECTATOR_SEAT, "state": view.1 })))
}

pub async fn api_spectate_leave(State(state): State<Arc<AppState>>, Json(req): Json<Req>) -> impl IntoResponse {
    let acc = match begin(&state, &req) {
        Ok(a) => a,
        Err(e) => return e,
    };
    let token = req.token.clone().unwrap_or_default();
    let key = state.tokens.read().unwrap().get(&token).filter(|(_, seat)| seat == SPECTATOR_SEAT).map(|(k, _)| k.clone());
    let Some(key) = key else { return (StatusCode::OK, Json(json!({ "ok": true }))) };
    if let Some(r) = state.rooms.read().unwrap().get(&key).cloned() {
        let mut room = r.lock().unwrap();
        // 自分の鍵だけ閉じられる
        if !room.spectators.iter().any(|(t, u)| *t == token && *u == acc.user_id) {
            return refuse("その観戦は閉じられません");
        }
        room.spectators.retain(|(t, _)| *t != token);
    }
    state.tokens.write().unwrap().remove(&token);
    (StatusCode::OK, Json(json!({ "ok": true })))
}
