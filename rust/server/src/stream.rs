//! 対戦のリアルタイム配信（SSE `/api/stream` と WebSocket `/api/ws`）。

use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::sse::{Event as SseEvent, KeepAlive, Sse};
use axum::response::IntoResponse;
use futures_util::StreamExt;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::broadcast;

use crate::room::{filter_msg_for, state_to_value};
use crate::{AppState, Room, SequencedMsg};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StreamQuery {
    token: String,
    #[serde(default)]
    last_seq: u64,
}

pub(crate) async fn api_stream(
    State(state): State<Arc<AppState>>,
    Query(q): Query<StreamQuery>,
) -> impl IntoResponse {
    let Some((pass, seat_id)) = state
        .tokens
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .get(&q.token)
        .cloned()
    else {
        return (StatusCode::FORBIDDEN, "invalid token").into_response();
    };
    let Some(room_arc) = state
        .rooms
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .get(&pass)
        .cloned()
    else {
        return (StatusCode::NOT_FOUND, "room missing").into_response();
    };

    let (init_view, mut rx) = {
        let room = room_arc.lock().unwrap_or_else(|e| e.into_inner());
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

pub(crate) async fn api_ws(
    ws: WebSocketUpgrade,
    State(state): State<Arc<AppState>>,
    Query(q): Query<StreamQuery>,
) -> impl IntoResponse {
    let Some((pass, seat_id)) = state
        .tokens
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .get(&q.token)
        .cloned()
    else {
        return (StatusCode::FORBIDDEN, "invalid token").into_response();
    };
    let Some(room_arc) = state
        .rooms
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .get(&pass)
        .cloned()
    else {
        return (StatusCode::NOT_FOUND, "room missing").into_response();
    };
    let clock = state.clock.clone();
    ws.on_upgrade(move |socket| handle_ws(socket, room_arc, seat_id, q.last_seq, clock))
}

/// その席向けの今の盤面
fn snapshot_for(room_arc: &Arc<Mutex<Room>>, seat_id: &str) -> SequencedMsg {
    let room = room_arc.lock().unwrap_or_else(|e| e.into_inner());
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
        let room = room_arc.lock().unwrap_or_else(|e| e.into_inner());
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
        // 席の装備（seatCosmetics）は、試合が始まったときに1回だけ流れる。あとからつないだ席（2人目・ランクマッチ）にも
        // 届くよう、取りこぼしの再送に入っていなければ、リングに残っている最後のものを足す
        let mut missed = missed;
        let latest_cosmetics = room
            .ring
            .iter()
            .rev()
            .find(|m| {
                m.event
                    .as_ref()
                    .and_then(|e| e.get("type"))
                    .and_then(|t| t.as_str())
                    == Some("seatCosmetics")
            })
            .cloned();
        // 初めてつなぐとき（last_seq が 0）だけ。つなぎ直しは取りこぼしの再送で足りる（順番も崩さない）
        if let (0, Some(c)) = (last_seq, latest_cosmetics) {
            missed.insert(0, c);
        }
        (missed, snap, room.tx.subscribe())
    };
    // この席がつながったことを数え、ほかの席に知らせる。切れたら（どの抜け方でも）guard が数を戻す
    let conn_msg = {
        let mut room = room_arc.lock().unwrap_or_else(|e| e.into_inner());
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
                            let room = room_arc.lock().unwrap_or_else(|e| e.into_inner());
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
