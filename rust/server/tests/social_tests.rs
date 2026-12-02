use std::path::PathBuf;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Arc;

use axum::body::Body;
use axum::http::Request;
use castlefield_server::{build_router, create_state_with_clock};
use http_body_util::BodyExt;
use serde_json::{json, Value};
use tower::ServiceExt;

const T0: i64 = 1_793_491_200_000;

struct Env {
    app: axum::Router,
    db: PathBuf,
    clock: Arc<AtomicI64>,
}
impl Drop for Env {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.db);
    }
}

fn env(name: &str) -> Env {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).parent().unwrap().parent().unwrap().to_path_buf();
    let db = std::env::temp_dir().join(format!("cf_social_{name}_{}.redb", std::process::id()));
    let _ = std::fs::remove_file(&db);
    let clock = Arc::new(AtomicI64::new(T0));
    let c = clock.clone();
    let state = create_state_with_clock(&root.join("data"), &db, Arc::new(move || c.load(Ordering::SeqCst))).unwrap();
    Env { app: build_router(state, None), db, clock }
}

async fn post(e: &Env, uri: &str, body: Value) -> Value {
    let r = Request::builder().method("POST").uri(uri).header("content-type", "application/json").body(Body::from(body.to_string())).unwrap();
    let resp = e.app.clone().oneshot(r).await.unwrap();
    let bytes = resp.into_body().collect().await.unwrap().to_bytes();
    serde_json::from_slice(&bytes).unwrap_or(Value::Null)
}

async fn guest(e: &Env, name: &str) -> Value {
    let g = post(e, "/api/account/guest", json!({ "name": name })).await;
    json!({ "userId": g["userId"], "secret": g["secret"] })
}

fn with(base: &Value, extra: Value) -> Value {
    let mut v = base.clone();
    for (k, x) in extra.as_object().unwrap() {
        v[k] = x.clone();
    }
    v
}

async fn call(e: &Env, uri: &str, who: &Value, extra: Value) -> Value {
    post(e, uri, with(who, extra)).await
}

async fn befriend(e: &Env, a: &Value, b: &Value) {
    let r = call(e, "/api/friends/request", a, json!({ "targetId": b["userId"] })).await;
    assert_eq!(r["ok"], true, "{r}");
    let r = call(e, "/api/friends/respond", b, json!({ "targetId": a["userId"], "accept": true })).await;
    assert_eq!(r["ok"], true, "{r}");
}

/// 2人をフレンドにして、招待→受諾まで進める。(招いた人, 受けた人, 招いた人の鍵, 受けた人の鍵)
async fn started_match(e: &Env) -> (Value, Value, String, String) {
    let a = guest(e, "アリス").await;
    let b = guest(e, "ボブ").await;
    befriend(e, &a, &b).await;
    let s = call(e, "/api/invite/send", &a, json!({ "targetId": b["userId"] })).await;
    assert_eq!(s["ok"], true, "{s}");
    assert_eq!(s["started"], false);
    let l = call(e, "/api/invite/list", &b, json!({})).await;
    let id = l["invites"][0]["inviteId"].as_str().unwrap().to_string();
    let acc = call(e, "/api/invite/accept", &b, json!({ "inviteId": id })).await;
    assert_eq!(acc["ok"], true, "{acc}");
    assert_eq!(acc["started"], true);
    (a, b, s["token"].as_str().unwrap().to_string(), acc["token"].as_str().unwrap().to_string())
}

#[tokio::test]
async fn invite_send_list_accept_starts_the_match() {
    let e = env("flow");
    let a = guest(&e, "アリス").await;
    let b = guest(&e, "ボブ").await;
    befriend(&e, &a, &b).await;
    let s = call(&e, "/api/invite/send", &a, json!({ "targetId": b["userId"] })).await;
    assert_eq!(s["playerId"], "p1");
    assert!(s["token"].as_str().unwrap().starts_with("cf_tok_"));

    let l = call(&e, "/api/invite/list", &b, json!({})).await;
    assert_eq!(l["invites"].as_array().unwrap().len(), 1);
    assert_eq!(l["invites"][0]["fromName"], "アリス");
    assert_eq!(l["invites"][0]["fromId"], a["userId"]);
    // 送った本人には届かない
    assert_eq!(call(&e, "/api/invite/list", &a, json!({})).await["invites"].as_array().unwrap().len(), 0);

    // 関係ない人は受けられない
    let c = guest(&e, "キャロル").await;
    let id = l["invites"][0]["inviteId"].clone();
    assert_eq!(call(&e, "/api/invite/accept", &c, json!({ "inviteId": id })).await["ok"], false);

    let acc = call(&e, "/api/invite/accept", &b, json!({ "inviteId": id })).await;
    assert_eq!(acc["ok"], true, "{acc}");
    assert_eq!(acc["playerId"], "p2");
    assert_ne!(acc["state"]["phase"], "ready", "試合が始まっている");
    // 受けた招待は消える・二度は受けられない
    assert_eq!(call(&e, "/api/invite/list", &b, json!({})).await["invites"].as_array().unwrap().len(), 0);
    assert_eq!(call(&e, "/api/invite/accept", &b, json!({ "inviteId": id })).await["ok"], false);
}

#[tokio::test]
async fn invite_needs_friends_and_respects_blocks() {
    let e = env("rules");
    let a = guest(&e, "アリス").await;
    let b = guest(&e, "ボブ").await;
    // フレンドでない・自分・存在しない相手・相手なし
    let not_friend = call(&e, "/api/invite/send", &a, json!({ "targetId": b["userId"] })).await;
    assert_eq!(not_friend["ok"], false);
    let msg = not_friend["reason"].clone();
    assert_eq!(call(&e, "/api/invite/send", &a, json!({ "targetId": a["userId"] })).await["reason"], msg);
    assert_eq!(call(&e, "/api/invite/send", &a, json!({ "targetId": "nobody" })).await["reason"], msg);
    assert_eq!(call(&e, "/api/invite/send", &a, json!({})).await["ok"], false);
    assert_eq!(call(&e, "/api/invite/send", &a, json!({ "targetId": "x".repeat(65) })).await["ok"], false);
    // 本人確認が違う
    let bad = json!({ "userId": a["userId"], "secret": "wrong", "targetId": b["userId"] });
    assert_ne!(post(&e, "/api/invite/send", bad).await["ok"], true);

    befriend(&e, &a, &b).await;
    // ブロックされていると、ブロックされたと分からない同じ文で断る
    call(&e, "/api/friends/block", &b, json!({ "targetId": a["userId"] })).await;
    assert_eq!(call(&e, "/api/invite/send", &a, json!({ "targetId": b["userId"] })).await["reason"], msg);
}

#[tokio::test]
async fn invite_expires_replaces_and_can_be_declined_or_cancelled() {
    let e = env("life");
    let a = guest(&e, "アリス").await;
    let b = guest(&e, "ボブ").await;
    let c = guest(&e, "キャロル").await;
    befriend(&e, &a, &b).await;
    befriend(&e, &a, &c).await;

    // 送り直すと前の招待は閉じる（同時に1件）
    let s1 = call(&e, "/api/invite/send", &a, json!({ "targetId": b["userId"] })).await;
    let s2 = call(&e, "/api/invite/send", &a, json!({ "targetId": c["userId"] })).await;
    assert_eq!(call(&e, "/api/invite/list", &b, json!({})).await["invites"].as_array().unwrap().len(), 0);
    assert_eq!(call(&e, "/api/invite/list", &c, json!({})).await["invites"].as_array().unwrap().len(), 1);
    // 閉じた部屋の鍵では、もうつなげない
    let r = Request::builder().uri(format!("/api/stream?token={}", s1["token"].as_str().unwrap())).body(Body::empty()).unwrap();
    assert_eq!(e.app.clone().oneshot(r).await.unwrap().status(), 403);

    // 断る
    let id = call(&e, "/api/invite/list", &c, json!({})).await["invites"][0]["inviteId"].clone();
    assert_eq!(call(&e, "/api/invite/cancel", &c, json!({ "inviteId": id })).await["ok"], false, "受けた側は取り消せない");
    assert_eq!(call(&e, "/api/invite/decline", &a, json!({ "inviteId": id })).await["ok"], false, "送った側は断れない");
    assert_eq!(call(&e, "/api/invite/decline", &c, json!({ "inviteId": id })).await["ok"], true);
    assert_eq!(call(&e, "/api/invite/accept", &c, json!({ "inviteId": id })).await["ok"], false);
    let _ = s2;

    // 取り消す
    call(&e, "/api/invite/send", &a, json!({ "targetId": b["userId"] })).await;
    let id = call(&e, "/api/invite/list", &b, json!({})).await["invites"][0]["inviteId"].clone();
    assert_eq!(call(&e, "/api/invite/cancel", &a, json!({ "inviteId": id })).await["ok"], true);
    assert_eq!(call(&e, "/api/invite/list", &b, json!({})).await["invites"].as_array().unwrap().len(), 0);

    // 5分で消える
    call(&e, "/api/invite/send", &a, json!({ "targetId": b["userId"] })).await;
    let id = call(&e, "/api/invite/list", &b, json!({})).await["invites"][0]["inviteId"].clone();
    e.clock.store(T0 + 5 * 60 * 1000 + 1, Ordering::SeqCst);
    assert_eq!(call(&e, "/api/invite/list", &b, json!({})).await["invites"].as_array().unwrap().len(), 0);
    assert_eq!(call(&e, "/api/invite/accept", &b, json!({ "inviteId": id })).await["ok"], false);
}

#[tokio::test]
async fn accept_is_refused_after_a_block() {
    let e = env("blockafter");
    let a = guest(&e, "アリス").await;
    let b = guest(&e, "ボブ").await;
    befriend(&e, &a, &b).await;
    call(&e, "/api/invite/send", &a, json!({ "targetId": b["userId"] })).await;
    let id = call(&e, "/api/invite/list", &b, json!({})).await["invites"][0]["inviteId"].clone();
    call(&e, "/api/friends/block", &a, json!({ "targetId": b["userId"] })).await;
    assert_eq!(call(&e, "/api/invite/accept", &b, json!({ "inviteId": id })).await["ok"], false);
}

#[tokio::test]
async fn friends_can_spectate_but_not_play_and_cannot_see_hands() {
    let e = env("spectate");
    let (a, b, _ta, _tb) = started_match(&e).await;
    let w = guest(&e, "ウェンディ").await;
    let stranger = guest(&e, "しらない人").await;
    befriend(&e, &w, &a).await;

    // 見られる試合の一覧：フレンドだけ（ボブとはフレンドでない）
    let l = call(&e, "/api/spectate/list", &w, json!({})).await;
    let m = l["matches"].as_array().unwrap();
    assert_eq!(m.len(), 1, "{l}");
    assert_eq!(m[0]["targetId"], a["userId"]);
    assert_eq!(m[0]["players"], json!(["アリス", "ボブ"]));
    assert!(m[0].get("roomId").is_none() && !l.to_string().contains("friend:"), "合言葉を返さない");
    assert_eq!(call(&e, "/api/spectate/list", &stranger, json!({})).await["matches"].as_array().unwrap().len(), 0);

    // フレンドでない人・ブロック中は観られない（同じ文）
    let none = call(&e, "/api/spectate/join", &stranger, json!({ "targetId": a["userId"] })).await;
    assert_eq!(none["ok"], false);
    assert_eq!(call(&e, "/api/spectate/join", &w, json!({ "targetId": b["userId"] })).await["reason"], none["reason"]);
    call(&e, "/api/friends/block", &a, json!({ "targetId": w["userId"] })).await;
    assert_eq!(call(&e, "/api/spectate/join", &w, json!({ "targetId": a["userId"] })).await["reason"], none["reason"]);
    call(&e, "/api/friends/unblock", &a, json!({ "targetId": w["userId"] })).await;
    befriend(&e, &w, &a).await;

    let j = call(&e, "/api/spectate/join", &w, json!({ "targetId": a["userId"] })).await;
    assert_eq!(j["ok"], true, "{j}");
    assert_eq!(j["playerId"], "spectator");
    let st = &j["state"]["players"];
    assert!(st["p1"]["hand"].is_null() && st["p2"]["hand"].is_null(), "どちらの手札も見えない");
    assert!(st["p1"]["handCount"].as_u64().unwrap() > 0);

    // 観戦の鍵では、何も操作できない
    let tok = j["token"].clone();
    for method in ["endTurn", "start", "surrender", "playCard", "leave"] {
        let r = post(&e, "/api/action", json!({ "token": tok, "method": method, "args": [] })).await;
        assert_eq!(r["ok"], false, "{method}: {r}");
        assert_eq!(r["reason"], "観戦中は操作できません", "{method}");
    }
    // 席は進んでいない
    let again = call(&e, "/api/spectate/list", &w, json!({})).await;
    assert_eq!(again["matches"][0]["spectators"], 1);

    // やめる：自分の鍵だけ
    assert_eq!(call(&e, "/api/spectate/leave", &stranger, json!({ "token": tok })).await["ok"], false);
    assert_eq!(call(&e, "/api/spectate/leave", &w, json!({ "token": tok })).await["ok"], true);
    assert_eq!(call(&e, "/api/spectate/list", &w, json!({})).await["matches"][0]["spectators"], 0);
    let r = Request::builder().uri(format!("/api/stream?token={}", tok.as_str().unwrap())).body(Body::empty()).unwrap();
    assert_eq!(e.app.clone().oneshot(r).await.unwrap().status(), 403, "閉じた鍵ではつなげない");
}

#[tokio::test]
async fn spectator_seats_are_capped_and_reentry_reuses_the_seat() {
    let e = env("cap");
    let (a, _b, _ta, _tb) = started_match(&e).await;
    let mut watchers = Vec::new();
    for i in 0..8 {
        let w = guest(&e, &format!("観客{i}")).await;
        befriend(&e, &w, &a).await;
        let j = call(&e, "/api/spectate/join", &w, json!({ "targetId": a["userId"] })).await;
        assert_eq!(j["ok"], true, "{i}: {j}");
        watchers.push(w);
    }
    let late = guest(&e, "遅れた人").await;
    befriend(&e, &late, &a).await;
    let full = call(&e, "/api/spectate/join", &late, json!({ "targetId": a["userId"] })).await;
    assert_eq!(full["ok"], false);
    assert_eq!(full["reason"], "観戦の席がいっぱいです");
    // すでに観ている人が入り直しても、席は増えない
    let again = call(&e, "/api/spectate/join", &watchers[0], json!({ "targetId": a["userId"] })).await;
    assert_eq!(again["ok"], true, "{again}");
}

#[tokio::test]
async fn friend_rooms_cannot_be_joined_by_passphrase() {
    let e = env("pass");
    let r = post(&e, "/api/join", json!({ "passphrase": "friend:abc", "name": "x" })).await;
    assert_eq!(r["ok"], false);
}

#[tokio::test]
async fn spectate_list_only_shows_started_unfinished_matches() {
    let e = env("phase");
    let a = guest(&e, "アリス").await;
    let b = guest(&e, "ボブ").await;
    befriend(&e, &a, &b).await;
    call(&e, "/api/invite/send", &a, json!({ "targetId": b["userId"] })).await;
    // 招待中（まだ始まっていない）は観られない
    assert_eq!(call(&e, "/api/spectate/list", &b, json!({})).await["matches"].as_array().unwrap().len(), 0);
    assert_eq!(call(&e, "/api/spectate/join", &b, json!({ "targetId": a["userId"] })).await["ok"], false);
}
