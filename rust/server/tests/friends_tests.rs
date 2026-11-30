use std::path::PathBuf;
use std::sync::atomic::AtomicI64;
use std::sync::atomic::Ordering;
use std::sync::Arc;

use axum::body::Body;
use axum::http::Request;
use castlefield_server::{build_router, create_state_with_clock};
use http_body_util::BodyExt;
use serde_json::{json, Value};
use tower::ServiceExt;

struct Env {
    app: axum::Router,
    db: PathBuf,
    clock: Arc<AtomicI64>,
}
impl Env {
    fn advance(&self, ms: i64) {
        self.clock.fetch_add(ms, Ordering::SeqCst);
    }
}
impl Drop for Env {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.db);
    }
}

fn env(name: &str) -> Env {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .to_path_buf();
    let db = std::env::temp_dir().join(format!("cf_friends_{name}_{}.redb", std::process::id()));
    let _ = std::fs::remove_file(&db);
    let clock = Arc::new(AtomicI64::new(1_793_491_200_000));
    let c = clock.clone();
    let state = create_state_with_clock(
        &root.join("data"),
        &db,
        Arc::new(move || c.load(Ordering::SeqCst)),
    )
    .unwrap();
    Env {
        app: build_router(state, None),
        db,
        clock,
    }
}

async fn post(e: &Env, uri: &str, body: Value) -> Value {
    let r = Request::builder()
        .method("POST")
        .uri(uri)
        .header("content-type", "application/json")
        .body(Body::from(body.to_string()))
        .unwrap();
    let resp = e.app.clone().oneshot(r).await.unwrap();
    let bytes = resp.into_body().collect().await.unwrap().to_bytes();
    serde_json::from_slice(&bytes).unwrap_or(Value::Null)
}

/// ゲスト登録して、本人確認の { userId, secret } を返す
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

async fn f(e: &Env, who: &Value, action: &str, extra: Value) -> Value {
    post(e, &format!("/api/friends/{action}"), with(who, extra)).await
}

async fn list(e: &Env, who: &Value) -> Value {
    f(e, who, "list", json!({})).await
}

fn ids(v: &Value) -> Vec<String> {
    v.as_array()
        .unwrap()
        .iter()
        .map(|x| x["userId"].as_str().unwrap().to_string())
        .collect()
}

#[tokio::test]
async fn code_search_request_accept_and_remove() {
    let e = env("flow");
    let a = guest(&e, "アリス").await;
    let b = guest(&e, "ボブ").await;
    let code = f(&e, &b, "code", json!({})).await;
    assert_eq!(code["ok"], true, "{code}");
    let code_s = code["code"].as_str().unwrap().to_string();
    assert_eq!(code_s.len(), 10);
    assert!(
        code_s
            .chars()
            .all(|c| "ABCDEFGHJKLMNPQRSTUVWXYZ23456789".contains(c)),
        "紛らわしい文字を使わない: {code_s}"
    );
    assert_eq!(
        f(&e, &b, "code", json!({})).await["code"],
        code_s,
        "再発行しても同じ"
    );
    let code_a = f(&e, &a, "code", json!({})).await["code"].clone();
    assert_ne!(code_a, json!(code_s), "アカウントごとに別");

    // 名前（部分一致・大文字小文字なし）とコード（小文字・ハイフン混じりでも）で探せる
    let r = f(&e, &a, "search", json!({ "q": "ボ" })).await;
    assert_eq!(
        ids(&r["results"]),
        vec![b["userId"].as_str().unwrap().to_string()],
        "{r}"
    );
    assert_eq!(r["results"][0]["isFriend"], false);
    assert_eq!(r["results"][0]["request"], "none");
    let r = f(&e, &a, "search", json!({ "q": code_s.to_lowercase() })).await;
    assert_eq!(r["results"][0]["name"], "ボブ");
    // 自分は出ない
    assert_eq!(
        f(&e, &a, "search", json!({ "q": "アリス" })).await["results"]
            .as_array()
            .unwrap()
            .len(),
        0
    );

    let r = f(&e, &a, "request", json!({ "targetId": b["userId"] })).await;
    assert_eq!(
        (r["ok"].clone(), r["state"].clone()),
        (json!(true), json!("pending")),
        "{r}"
    );
    assert_eq!(
        f(&e, &a, "search", json!({ "q": "ボブ" })).await["results"][0]["request"],
        "outgoing"
    );
    assert_eq!(
        f(&e, &b, "search", json!({ "q": "アリス" })).await["results"][0]["request"],
        "incoming"
    );
    let (la, lb) = (list(&e, &a).await, list(&e, &b).await);
    assert_eq!(ids(&la["outgoing"]), vec![b["userId"].as_str().unwrap()]);
    assert_eq!(ids(&lb["incoming"]), vec![a["userId"].as_str().unwrap()]);
    assert_eq!(lb["incoming"][0]["name"], "アリス");

    let r = f(
        &e,
        &b,
        "respond",
        json!({ "targetId": a["userId"], "accept": true }),
    )
    .await;
    assert_eq!(r["state"], "accepted", "{r}");
    let (la, lb) = (list(&e, &a).await, list(&e, &b).await);
    assert_eq!(ids(&la["friends"]), vec![b["userId"].as_str().unwrap()]);
    assert_eq!(ids(&lb["friends"]), vec![a["userId"].as_str().unwrap()]);
    assert!(la["friends"][0]["addedAt"].is_i64());
    assert_eq!(la["outgoing"].as_array().unwrap().len(), 0);
    assert_eq!(lb["incoming"].as_array().unwrap().len(), 0);
    assert_eq!(
        f(&e, &a, "search", json!({ "q": "ボブ" })).await["results"][0]["isFriend"],
        true
    );

    // 解除は双方向。解除したことのない相手・もう解除した相手は断る
    let r = f(&e, &a, "remove", json!({ "targetId": b["userId"] })).await;
    assert_eq!(r["ok"], true, "{r}");
    assert_eq!(list(&e, &a).await["friends"].as_array().unwrap().len(), 0);
    assert_eq!(list(&e, &b).await["friends"].as_array().unwrap().len(), 0);
    assert_eq!(
        f(&e, &b, "remove", json!({ "targetId": a["userId"] })).await["ok"],
        false
    );
}

#[tokio::test]
async fn code_can_be_used_to_request_and_mutual_request_becomes_friends() {
    let e = env("mutual");
    let a = guest(&e, "A").await;
    let b = guest(&e, "B").await;
    let code_b = f(&e, &b, "code", json!({})).await["code"].clone();
    let r = f(&e, &a, "request", json!({ "code": code_b })).await;
    assert_eq!(r["state"], "pending", "{r}");
    // 相手も申請した → 即成立
    let r = f(&e, &b, "request", json!({ "targetId": a["userId"] })).await;
    assert_eq!(r["state"], "accepted", "{r}");
    assert_eq!(
        ids(&list(&e, &a).await["friends"]),
        vec![b["userId"].as_str().unwrap()]
    );
    assert_eq!(list(&e, &a).await["outgoing"].as_array().unwrap().len(), 0);
    assert_eq!(list(&e, &b).await["incoming"].as_array().unwrap().len(), 0);
    let r = f(&e, &a, "request", json!({ "code": "ZZZZZZZZZZ" })).await;
    assert_eq!(r["ok"], false);
}

#[tokio::test]
async fn rejects_self_duplicate_unknown_and_bad_secret() {
    let e = env("bad");
    let a = guest(&e, "A").await;
    let b = guest(&e, "B").await;
    assert_eq!(
        f(&e, &a, "request", json!({ "targetId": a["userId"] })).await["ok"],
        false
    );
    assert_eq!(
        f(&e, &a, "request", json!({ "targetId": "g_none" })).await["ok"],
        false
    );
    assert_eq!(f(&e, &a, "request", json!({})).await["ok"], false);
    assert_eq!(
        f(&e, &a, "request", json!({ "targetId": b["userId"] })).await["ok"],
        true
    );
    let dup = f(&e, &a, "request", json!({ "targetId": b["userId"] })).await;
    assert_eq!(
        (dup["ok"].clone(), dup["reason"].clone()),
        (json!(false), json!("すでに申請中です"))
    );
    // 空・長すぎる検索語
    assert_eq!(f(&e, &a, "search", json!({ "q": "  " })).await["ok"], false);
    assert_eq!(
        f(&e, &a, "search", json!({ "q": "あ".repeat(17) })).await["ok"],
        false
    );
    // 誤った secret は、どの API も断る（本人確認のエラーのまま）
    let bad = json!({ "userId": a["userId"], "secret": "wrong" });
    for act in [
        "code", "search", "request", "respond", "cancel", "remove", "list", "block", "unblock",
    ] {
        let r = f(
            &e,
            &bad,
            act,
            json!({ "targetId": b["userId"], "q": "B", "accept": true }),
        )
        .await;
        assert_eq!(r["ok"], false, "{act}");
        assert!(
            r["reason"].as_str().unwrap().contains("本人確認"),
            "{act}: {r}"
        );
    }
    assert_eq!(
        list(&e, &b).await["incoming"].as_array().unwrap().len(),
        1,
        "不正な操作で状態が変わらない"
    );
    // 承認済みの相手にさらに申請 → すでにフレンド
    f(
        &e,
        &b,
        "respond",
        json!({ "targetId": a["userId"], "accept": true }),
    )
    .await;
    let r = f(&e, &a, "request", json!({ "targetId": b["userId"] })).await;
    assert_eq!(r["reason"], "すでにフレンドです");
    // 存在しない申請への返事・取り消し
    assert_eq!(
        f(
            &e,
            &a,
            "respond",
            json!({ "targetId": b["userId"], "accept": true })
        )
        .await["ok"],
        false
    );
    assert_eq!(
        f(&e, &a, "cancel", json!({ "targetId": b["userId"] })).await["ok"],
        false
    );
}

#[tokio::test]
async fn decline_and_cancel_remove_the_request_on_both_sides() {
    let e = env("decline");
    let a = guest(&e, "A").await;
    let b = guest(&e, "B").await;
    let c = guest(&e, "C").await;
    f(&e, &a, "request", json!({ "targetId": b["userId"] })).await;
    let r = f(
        &e,
        &b,
        "respond",
        json!({ "targetId": a["userId"], "accept": false }),
    )
    .await;
    assert_eq!(r["state"], "declined", "{r}");
    assert_eq!(list(&e, &a).await["outgoing"].as_array().unwrap().len(), 0);
    assert_eq!(list(&e, &b).await["incoming"].as_array().unwrap().len(), 0);
    assert_eq!(list(&e, &b).await["friends"].as_array().unwrap().len(), 0);
    // 断られたあとは、また申請できる
    assert_eq!(
        f(&e, &a, "request", json!({ "targetId": b["userId"] })).await["ok"],
        true
    );
    // 取り消し
    assert_eq!(
        f(&e, &a, "cancel", json!({ "targetId": b["userId"] })).await["ok"],
        true
    );
    assert_eq!(list(&e, &a).await["outgoing"].as_array().unwrap().len(), 0);
    assert_eq!(list(&e, &b).await["incoming"].as_array().unwrap().len(), 0);
    // 他人の申請は取り消せない（C が A→B を cancel しても何も起きない）
    f(&e, &a, "request", json!({ "targetId": b["userId"] })).await;
    assert_eq!(
        f(&e, &c, "cancel", json!({ "targetId": b["userId"] })).await["ok"],
        false
    );
    assert_eq!(list(&e, &b).await["incoming"].as_array().unwrap().len(), 1);
    // accept の指定なしは断る
    assert_eq!(
        f(&e, &b, "respond", json!({ "targetId": a["userId"] })).await["ok"],
        false
    );
}

#[tokio::test]
async fn friend_limit_is_fifty_and_failed_accept_changes_nothing() {
    let e = env("limit");
    let me = guest(&e, "Me").await;
    let x = guest(&e, "X").await;
    f(&e, &x, "request", json!({ "targetId": me["userId"] })).await; // 先に届いている申請
    let mut others = Vec::new();
    for i in 0..51 {
        others.push(guest(&e, &format!("P{i}")).await);
    }
    for o in &others[..49] {
        f(&e, o, "request", json!({ "targetId": me["userId"] })).await;
    }
    // 受信待ちは50件まで（X + 49人）：次の人は届かない
    let r = f(
        &e,
        &others[49],
        "request",
        json!({ "targetId": me["userId"] }),
    )
    .await;
    assert_eq!(
        r["reason"], "申請を送れませんでした",
        "受信待ちが50件で埋まっている"
    );
    for o in &others[..49] {
        let r = f(
            &e,
            &me,
            "respond",
            json!({ "targetId": o["userId"], "accept": true }),
        )
        .await;
        assert_eq!(r["ok"], true, "{r}");
    }
    // 50人目
    f(
        &e,
        &others[49],
        "request",
        json!({ "targetId": me["userId"] }),
    )
    .await;
    f(
        &e,
        &me,
        "respond",
        json!({ "targetId": others[49]["userId"], "accept": true }),
    )
    .await;
    assert_eq!(list(&e, &me).await["friends"].as_array().unwrap().len(), 50);
    // 上限で承認できない：理由を返し、X の申請は残る
    let r = f(
        &e,
        &me,
        "respond",
        json!({ "targetId": x["userId"], "accept": true }),
    )
    .await;
    assert_eq!(r["reason"], "フレンドは50人までです");
    let l = list(&e, &me).await;
    assert_eq!(ids(&l["incoming"]), vec![x["userId"].as_str().unwrap()]);
    assert_eq!(
        ids(&list(&e, &x).await["outgoing"]),
        vec![me["userId"].as_str().unwrap()]
    );
    // 自分が上限：申請できない
    let r = f(
        &e,
        &me,
        "request",
        json!({ "targetId": others[50]["userId"] }),
    )
    .await;
    assert_eq!(r["reason"], "フレンドは50人までです");
    // 相手が上限：申請を送れない（上限だと明かさない）
    let r = f(
        &e,
        &others[50],
        "request",
        json!({ "targetId": me["userId"] }),
    )
    .await;
    assert_eq!(r["reason"], "申請を送れませんでした");
    // 解除して空きができれば承認できる
    f(
        &e,
        &me,
        "remove",
        json!({ "targetId": others[0]["userId"] }),
    )
    .await;
    assert_eq!(
        f(
            &e,
            &me,
            "respond",
            json!({ "targetId": x["userId"], "accept": true })
        )
        .await["ok"],
        true
    );
}

#[tokio::test]
async fn outgoing_limit_is_twenty() {
    let e = env("outgoing");
    let me = guest(&e, "Me").await;
    for i in 0..21 {
        if i % 10 == 0 {
            e.advance(3_600_000); // 1時間に10件の制限にかからないように
        }
        let o = guest(&e, &format!("O{i}")).await;
        let r = f(&e, &me, "request", json!({ "targetId": o["userId"] })).await;
        assert_eq!(r["ok"], i < 20, "{i}: {r}");
    }
    assert_eq!(
        list(&e, &me).await["outgoing"].as_array().unwrap().len(),
        20
    );
}

#[tokio::test]
async fn block_hides_search_refuses_requests_and_removes_friendship() {
    let e = env("block");
    let a = guest(&e, "Alice").await;
    let b = guest(&e, "Bob").await;
    let c = guest(&e, "Carol").await;
    // A-B はフレンド、C→A は申請中
    f(&e, &a, "request", json!({ "targetId": b["userId"] })).await;
    f(
        &e,
        &b,
        "respond",
        json!({ "targetId": a["userId"], "accept": true }),
    )
    .await;
    f(&e, &c, "request", json!({ "targetId": a["userId"] })).await;

    assert_eq!(
        f(&e, &a, "block", json!({ "targetId": b["userId"] })).await["ok"],
        true
    );
    assert_eq!(
        f(&e, &a, "block", json!({ "targetId": c["userId"] })).await["ok"],
        true
    );
    assert_eq!(
        f(&e, &a, "block", json!({ "targetId": b["userId"] })).await["ok"],
        true,
        "2回目も問題なし"
    );
    // フレンド・申請は消える（B 側からも）
    let (la, lb, lc) = (list(&e, &a).await, list(&e, &b).await, list(&e, &c).await);
    assert_eq!(la["friends"].as_array().unwrap().len(), 0);
    assert_eq!(la["incoming"].as_array().unwrap().len(), 0);
    assert_eq!(lb["friends"].as_array().unwrap().len(), 0);
    assert_eq!(lc["outgoing"].as_array().unwrap().len(), 0);
    assert_eq!(ids(&la["blocked"]).len(), 2);
    assert_eq!(
        lb["blocked"].as_array().unwrap().len(),
        0,
        "ブロックされた側の一覧には出ない"
    );
    // 検索から消えるのは、自分がブロックした相手だけ。ブロックされた側の検索には出る
    assert_eq!(
        f(&e, &a, "search", json!({ "q": "Bob" })).await["results"]
            .as_array()
            .unwrap()
            .len(),
        0
    );
    assert_eq!(
        f(&e, &b, "search", json!({ "q": "Alice" })).await["results"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    let code_a = f(&e, &a, "code", json!({})).await["code"].clone();
    assert_eq!(
        f(&e, &b, "search", json!({ "q": code_a })).await["results"]
            .as_array()
            .unwrap()
            .len(),
        1,
        "コードでも出る"
    );
    // 申請は断る：ブロックされた側とした側で同じ文
    let r1 = f(&e, &b, "request", json!({ "targetId": a["userId"] })).await;
    let r2 = f(&e, &a, "request", json!({ "targetId": b["userId"] })).await;
    let r3 = f(&e, &b, "request", json!({ "code": code_a })).await;
    assert_eq!(r1["ok"], false);
    assert_eq!(r1["reason"], "申請を送れませんでした");
    assert_eq!(r2["reason"], r1["reason"]);
    assert_eq!(r3["reason"], r1["reason"]);
    assert_eq!(list(&e, &a).await["incoming"].as_array().unwrap().len(), 0);
    // 解除すると、また検索・申請できる
    assert_eq!(
        f(&e, &a, "unblock", json!({ "targetId": b["userId"] })).await["ok"],
        true
    );
    assert_eq!(
        f(&e, &a, "unblock", json!({ "targetId": b["userId"] })).await["ok"],
        false,
        "ブロックしていない"
    );
    assert_eq!(
        f(&e, &a, "search", json!({ "q": "Bob" })).await["results"]
            .as_array()
            .unwrap()
            .len(),
        1,
        "解除すると出る"
    );
    assert_eq!(
        f(&e, &b, "request", json!({ "targetId": a["userId"] })).await["ok"],
        true
    );
    // 自分・存在しない相手はブロックできない
    assert_eq!(
        f(&e, &a, "block", json!({ "targetId": a["userId"] })).await["ok"],
        false
    );
    assert_eq!(
        f(&e, &a, "block", json!({ "targetId": "g_none" })).await["ok"],
        false
    );
}

#[tokio::test]
async fn search_is_capped_at_twenty() {
    let e = env("search");
    let me = guest(&e, "me").await;
    for i in 0..25 {
        guest(&e, &format!("player{i}")).await;
    }
    let r = f(&e, &me, "search", json!({ "q": "PLAYER" })).await;
    assert_eq!(
        r["results"].as_array().unwrap().len(),
        20,
        "大文字小文字は区別せず、最大20件"
    );
}

#[tokio::test]
async fn mutual_request_with_full_other_side_is_refused_and_keeps_requests() {
    let e = env("mutual_full");
    let a = guest(&e, "A").await;
    let b = guest(&e, "B").await;
    f(&e, &b, "request", json!({ "targetId": a["userId"] })).await;
    for i in 0..50 {
        let o = guest(&e, &format!("O{i}")).await;
        f(&e, &o, "request", json!({ "targetId": b["userId"] })).await;
        assert_eq!(
            f(
                &e,
                &b,
                "respond",
                json!({ "targetId": o["userId"], "accept": true })
            )
            .await["ok"],
            true
        );
    }
    let r = f(&e, &a, "request", json!({ "targetId": b["userId"] })).await;
    assert_eq!(
        (r["ok"].clone(), r["reason"].clone()),
        (json!(false), json!("申請を送れませんでした")),
        "{r}"
    );
    assert_eq!(
        ids(&list(&e, &a).await["incoming"]),
        vec![b["userId"].as_str().unwrap()],
        "届いていた申請は残る"
    );
    assert_eq!(
        ids(&list(&e, &b).await["outgoing"]),
        vec![a["userId"].as_str().unwrap()]
    );
    assert_eq!(list(&e, &a).await["friends"].as_array().unwrap().len(), 0);
}

#[tokio::test]
async fn accept_when_requester_is_full_does_not_reveal_and_keeps_request() {
    let e = env("accept_full");
    let a = guest(&e, "A").await;
    let x = guest(&e, "X").await;
    f(&e, &x, "request", json!({ "targetId": a["userId"] })).await;
    for i in 0..50 {
        let o = guest(&e, &format!("O{i}")).await;
        f(&e, &o, "request", json!({ "targetId": x["userId"] })).await;
        f(
            &e,
            &x,
            "respond",
            json!({ "targetId": o["userId"], "accept": true }),
        )
        .await;
    }
    let r = f(
        &e,
        &a,
        "respond",
        json!({ "targetId": x["userId"], "accept": true }),
    )
    .await;
    assert_eq!(
        (r["ok"].clone(), r["reason"].clone()),
        (json!(false), json!("承認できませんでした")),
        "{r}"
    );
    assert_eq!(list(&e, &a).await["incoming"].as_array().unwrap().len(), 1);
    assert_eq!(list(&e, &a).await["friends"].as_array().unwrap().len(), 0);
}

#[tokio::test]
async fn block_limit_is_two_hundred() {
    let e = env("block_limit");
    let me = guest(&e, "Me").await;
    for i in 0..201 {
        let o = guest(&e, &format!("B{i}")).await;
        let r = f(&e, &me, "block", json!({ "targetId": o["userId"] })).await;
        assert_eq!(r["ok"], i < 200, "{i}: {r}");
        if i == 200 {
            assert_eq!(r["reason"], "ブロックは200人までです");
        }
    }
    assert_eq!(
        list(&e, &me).await["blocked"].as_array().unwrap().len(),
        200
    );
}

#[tokio::test]
async fn blocking_the_receiver_clears_my_outgoing_request() {
    let e = env("block_out");
    let a = guest(&e, "A").await;
    let b = guest(&e, "B").await;
    f(&e, &b, "request", json!({ "targetId": a["userId"] })).await;
    assert_eq!(
        f(&e, &b, "block", json!({ "targetId": a["userId"] })).await["ok"],
        true
    );
    assert_eq!(list(&e, &b).await["outgoing"].as_array().unwrap().len(), 0);
    assert_eq!(list(&e, &a).await["incoming"].as_array().unwrap().len(), 0);
}

#[tokio::test]
async fn search_results_expose_only_public_fields() {
    let e = env("keys");
    let a = guest(&e, "Alice").await;
    let b = guest(&e, "Bobby").await;
    let r = f(&e, &a, "search", json!({ "q": "Bobby" })).await;
    let mut keys: Vec<&String> = r["results"][0].as_object().unwrap().keys().collect();
    keys.sort();
    assert_eq!(
        keys,
        [
            "avatar",
            "iconFrame",
            "isFriend",
            "name",
            "request",
            "userId"
        ]
    );
    let text = r.to_string();
    assert!(
        !text.contains(b["secret"].as_str().unwrap())
            && !text.contains(a["secret"].as_str().unwrap())
    );
}

#[tokio::test]
async fn unknown_target_reason_and_long_inputs_are_refused() {
    let e = env("inputs");
    let a = guest(&e, "A").await;
    let r = f(&e, &a, "request", json!({ "targetId": "g_none" })).await;
    assert_eq!(r["reason"], "相手が見つかりません");
    let long = "x".repeat(65);
    for act in ["request", "respond", "cancel", "remove", "block", "unblock"] {
        let r = f(&e, &a, act, json!({ "targetId": long, "accept": true })).await;
        assert_eq!(
            (r["ok"].clone(), r["reason"].clone()),
            (json!(false), json!("入力が長すぎます")),
            "{act}"
        );
    }
    let r = f(&e, &a, "request", json!({ "code": "A".repeat(33) })).await;
    assert_eq!(r["reason"], "入力が長すぎます");
    // q は先頭64文字で切ってから数える（16文字を超えるので断る）
    let r = f(&e, &a, "search", json!({ "q": "a".repeat(100_000) })).await;
    assert_eq!(r["ok"], false);
}

#[tokio::test]
async fn requests_are_limited_to_ten_per_hour() {
    let e = env("reqrate");
    let me = guest(&e, "Me").await;
    let mut others = Vec::new();
    for i in 0..12 {
        others.push(guest(&e, &format!("R{i}")).await);
    }
    for (i, o) in others.iter().take(10).enumerate() {
        assert_eq!(
            f(&e, &me, "request", json!({ "targetId": o["userId"] })).await["ok"],
            true,
            "{i}"
        );
    }
    let r = f(
        &e,
        &me,
        "request",
        json!({ "targetId": others[10]["userId"] }),
    )
    .await;
    assert_eq!(r["ok"], false);
    assert_eq!(
        r["reason"],
        "申請が多すぎます。しばらくしてから送ってください"
    );
    // 断られた申請は数えない・相手からの申請の即成立は制限にかからない
    f(
        &e,
        &others[11],
        "request",
        json!({ "targetId": me["userId"] }),
    )
    .await;
    assert_eq!(
        f(
            &e,
            &me,
            "request",
            json!({ "targetId": others[11]["userId"] })
        )
        .await["state"],
        "accepted"
    );
    // 1時間たてばまた送れる
    e.advance(3_600_000);
    assert_eq!(
        f(
            &e,
            &me,
            "request",
            json!({ "targetId": others[10]["userId"] })
        )
        .await["ok"],
        true
    );
}

#[tokio::test]
async fn search_is_limited_to_twenty_per_minute() {
    let e = env("searchrate");
    let me = guest(&e, "Me").await;
    for i in 0..20 {
        assert_eq!(
            f(&e, &me, "search", json!({ "q": "x" })).await["ok"],
            true,
            "{i}"
        );
    }
    let r = f(&e, &me, "search", json!({ "q": "x" })).await;
    assert_eq!(r["reason"], "検索が多すぎます。少し待ってください");
    // 入力の間違いは数えない
    e.advance(60_000);
    assert_eq!(f(&e, &me, "search", json!({ "q": "" })).await["ok"], false);
    assert_eq!(f(&e, &me, "search", json!({ "q": "x" })).await["ok"], true);
}

#[tokio::test]
async fn list_shows_avatar_and_frame() {
    let e = env("avatar");
    let a = guest(&e, "Alice").await;
    let b = guest(&e, "Bob").await;
    let p = post(
        &e,
        "/api/account/profile",
        with(&b, json!({ "name": "Bob", "avatar": "knight" })),
    )
    .await;
    assert_eq!(p["ok"], true, "{p}");
    f(&e, &b, "request", json!({ "targetId": a["userId"] })).await;
    let l = list(&e, &a).await;
    assert_eq!(l["incoming"][0]["avatar"], "knight");
    assert!(l["incoming"][0]["iconFrame"].is_null());
    assert!(l["incoming"][0]["requestedAt"].is_number());
}

#[tokio::test]
async fn settings_refuse_requests_and_hide_from_name_search() {
    let e = env("settings");
    let a = guest(&e, "Alice").await;
    let b = guest(&e, "Bobby").await;
    let c = guest(&e, "Carol").await;
    // 初期値はどちらも true。settings を省略すると読むだけ
    let s = f(&e, &a, "settings", json!({})).await;
    let all_on = json!({ "acceptRequests": true, "searchable": true, "acceptInvites": true, "showOnline": true });
    assert_eq!(s["settings"], all_on);
    assert_eq!(list(&e, &a).await["settings"], all_on);
    // 知らないキー・真偽値でない値は断る（何も変えない）
    assert_eq!(
        f(
            &e,
            &a,
            "settings",
            json!({ "settings": { "unknown": false } })
        )
        .await["reason"],
        "設定が正しくありません"
    );
    assert_eq!(
        f(
            &e,
            &a,
            "settings",
            json!({ "settings": { "searchable": "no" } })
        )
        .await["ok"],
        false
    );
    assert_eq!(list(&e, &a).await["settings"]["searchable"], true);

    let s = f(
        &e,
        &a,
        "settings",
        json!({ "settings": { "acceptRequests": false, "searchable": false } }),
    )
    .await;
    assert_eq!(
        s["settings"],
        json!({ "acceptRequests": false, "searchable": false, "acceptInvites": true, "showOnline": true })
    );
    // 名前検索には出ない。コードでは見つかる
    assert_eq!(
        f(&e, &b, "search", json!({ "q": "Alice" })).await["results"]
            .as_array()
            .unwrap()
            .len(),
        0
    );
    let code = f(&e, &a, "code", json!({})).await["code"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(
        f(&e, &b, "search", json!({ "q": code })).await["results"][0]["userId"],
        a["userId"]
    );
    // 申請はブロックと同じ文で断る
    let r = f(&e, &b, "request", json!({ "targetId": a["userId"] })).await;
    assert_eq!(r["reason"], "申請を送れませんでした");
    assert_eq!(
        f(&e, &b, "request", json!({ "code": code })).await["reason"],
        "申請を送れませんでした"
    );
    // 自分から申請した相手からの申請は、承認と同じなので成立する
    assert_eq!(
        f(&e, &a, "request", json!({ "targetId": c["userId"] })).await["state"],
        "pending"
    );
    assert_eq!(
        f(&e, &c, "request", json!({ "targetId": a["userId"] })).await["state"],
        "accepted"
    );
    // 戻せばまた受けられる
    f(
        &e,
        &a,
        "settings",
        json!({ "settings": { "acceptRequests": true } }),
    )
    .await;
    assert_eq!(list(&e, &a).await["settings"]["searchable"], false);
    assert_eq!(
        f(&e, &b, "request", json!({ "targetId": a["userId"] })).await["state"],
        "pending"
    );
}

async fn befriend(e: &Env, a: &Value, b: &Value) {
    f(e, a, "request", json!({ "targetId": b["userId"] })).await;
    assert_eq!(
        f(
            e,
            b,
            "respond",
            json!({ "targetId": a["userId"], "accept": true })
        )
        .await["state"],
        "accepted"
    );
}

#[tokio::test]
async fn online_status_follows_list_calls_and_setting() {
    let e = env("presence");
    let a = guest(&e, "Alice").await;
    let b = guest(&e, "Bob").await;
    befriend(&e, &a, &b).await;
    // B はまだ一覧を読んでいない
    assert_eq!(list(&e, &a).await["friends"][0]["status"], "offline");
    list(&e, &b).await;
    assert_eq!(list(&e, &a).await["friends"][0]["status"], "online");
    // 75秒たつとオフライン
    e.advance(75_001);
    assert_eq!(list(&e, &a).await["friends"][0]["status"], "offline");
    // 招待の確認でもオンラインになる
    f(&e, &b, "invites", json!({})).await;
    assert_eq!(list(&e, &a).await["friends"][0]["status"], "online");
    // 見せない設定なら hidden
    f(
        &e,
        &b,
        "settings",
        json!({ "settings": { "showOnline": false } }),
    )
    .await;
    assert_eq!(list(&e, &a).await["friends"][0]["status"], "hidden");
}

#[tokio::test]
async fn invite_accept_gives_the_same_passphrase() {
    let e = env("invite");
    let a = guest(&e, "Alice").await;
    let b = guest(&e, "Bob").await;
    let c = guest(&e, "Carol").await;
    // フレンドでない相手は招待できない
    assert_eq!(
        f(&e, &a, "invite", json!({ "targetId": c["userId"] })).await["reason"],
        "このフレンドは招待できません"
    );
    // 届いている申請の数も返す
    f(&e, &c, "request", json!({ "targetId": b["userId"] })).await;
    assert_eq!(f(&e, &b, "invites", json!({})).await["incomingRequests"], 1);
    f(
        &e,
        &b,
        "respond",
        json!({ "targetId": c["userId"], "accept": false }),
    )
    .await;
    befriend(&e, &a, &b).await;
    let inv = f(&e, &a, "invite", json!({ "targetId": b["userId"] })).await;
    assert_eq!(inv["ok"], true, "{inv}");
    let pass = inv["passphrase"].as_str().unwrap().to_string();
    assert!(pass.starts_with("f-") && pass.len() == 22);
    let got = f(&e, &b, "invites", json!({})).await;
    assert_eq!(got["invites"].as_array().unwrap().len(), 1);
    assert_eq!(got["incomingRequests"], 0);
    assert_eq!(got["invites"][0]["name"], "Alice");
    assert_eq!(got["invites"][0]["inviteId"], inv["inviteId"]);
    // 合言葉は承認するまで招かれた側に見せない
    assert!(!got.to_string().contains(&pass));
    // 他人は返事できない
    assert_eq!(
        f(
            &e,
            &c,
            "inviteRespond",
            json!({ "inviteId": inv["inviteId"], "accept": true })
        )
        .await["reason"],
        "その招待はもうありません"
    );
    let r = f(
        &e,
        &b,
        "inviteRespond",
        json!({ "inviteId": inv["inviteId"], "accept": true }),
    )
    .await;
    assert_eq!(r["passphrase"], pass.as_str());
    // 1回きり
    assert_eq!(
        f(
            &e,
            &b,
            "inviteRespond",
            json!({ "inviteId": inv["inviteId"], "accept": true })
        )
        .await["ok"],
        false
    );
    assert_eq!(
        f(&e, &b, "invites", json!({})).await["invites"]
            .as_array()
            .unwrap()
            .len(),
        0
    );
}

#[tokio::test]
async fn invite_expires_is_replaced_declined_and_respects_settings() {
    let e = env("invite2");
    let a = guest(&e, "Alice").await;
    let b = guest(&e, "Bob").await;
    befriend(&e, &a, &b).await;
    // 同じ相手への招待は置きかえ
    f(&e, &a, "invite", json!({ "targetId": b["userId"] })).await;
    let second = f(&e, &a, "invite", json!({ "targetId": b["userId"] })).await;
    let got = f(&e, &b, "invites", json!({})).await;
    assert_eq!(got["invites"].as_array().unwrap().len(), 1);
    assert_eq!(got["invites"][0]["inviteId"], second["inviteId"]);
    // 断る
    assert_eq!(
        f(
            &e,
            &b,
            "inviteRespond",
            json!({ "inviteId": second["inviteId"], "accept": false })
        )
        .await["state"],
        "declined"
    );
    // 2分で消える
    f(&e, &a, "invite", json!({ "targetId": b["userId"] })).await;
    e.advance(120_001);
    assert_eq!(
        f(&e, &b, "invites", json!({})).await["invites"]
            .as_array()
            .unwrap()
            .len(),
        0
    );
    // 招待を受けない設定
    f(
        &e,
        &b,
        "settings",
        json!({ "settings": { "acceptInvites": false } }),
    )
    .await;
    assert_eq!(
        f(&e, &a, "invite", json!({ "targetId": b["userId"] })).await["reason"],
        "このフレンドは招待できません"
    );
    f(
        &e,
        &b,
        "settings",
        json!({ "settings": { "acceptInvites": true } }),
    )
    .await;
    // 解除したら、届いていた招待は出ない・承認もできない
    let inv = f(&e, &a, "invite", json!({ "targetId": b["userId"] })).await;
    f(&e, &a, "remove", json!({ "targetId": b["userId"] })).await;
    assert_eq!(
        f(&e, &b, "invites", json!({})).await["invites"]
            .as_array()
            .unwrap()
            .len(),
        0
    );
    assert_eq!(
        f(
            &e,
            &b,
            "inviteRespond",
            json!({ "inviteId": inv["inviteId"], "accept": true })
        )
        .await["ok"],
        false
    );
}

#[tokio::test]
async fn invites_are_limited_to_six_per_minute() {
    let e = env("inviterate");
    let a = guest(&e, "Alice").await;
    let b = guest(&e, "Bob").await;
    befriend(&e, &a, &b).await;
    for i in 0..6 {
        assert_eq!(
            f(&e, &a, "invite", json!({ "targetId": b["userId"] })).await["ok"],
            true,
            "{i}"
        );
    }
    assert_eq!(
        f(&e, &a, "invite", json!({ "targetId": b["userId"] })).await["reason"],
        "招待が多すぎます。少し待ってください"
    );
    e.advance(60_000);
    assert_eq!(
        f(&e, &a, "invite", json!({ "targetId": b["userId"] })).await["ok"],
        true
    );
}

#[tokio::test]
async fn friend_in_a_started_room_is_in_match() {
    let e = env("inmatch");
    let a = guest(&e, "Alice").await;
    let b = guest(&e, "Bob").await;
    befriend(&e, &a, &b).await;
    // B は本人確認つきで入る。まだ相手がいない（始まっていない）うちは対戦中ではない
    let j = post(
        &e,
        "/api/join",
        with(&b, json!({ "passphrase": "friend-room", "name": "Bob" })),
    )
    .await;
    assert_eq!(j["ok"], true, "{j}");
    list(&e, &b).await;
    assert_eq!(list(&e, &a).await["friends"][0]["status"], "online");
    // 本人確認のない人・鍵の違う人も入れる（記録しないだけ）
    let j2 = post(&e, "/api/join", json!({ "passphrase": "friend-room", "name": "X", "userId": a["userId"], "secret": "wrong" })).await;
    assert_eq!(j2["started"], true, "{j2}");
    assert_eq!(list(&e, &a).await["friends"][0]["status"], "in_match");
    assert_eq!(
        list(&e, &b).await["friends"][0]["status"],
        "online",
        "鍵の違う A は対戦中にしない"
    );
    // 見せない設定なら hidden のまま
    f(
        &e,
        &b,
        "settings",
        json!({ "settings": { "showOnline": false } }),
    )
    .await;
    assert_eq!(list(&e, &a).await["friends"][0]["status"], "hidden");
    f(
        &e,
        &b,
        "settings",
        json!({ "settings": { "showOnline": true } }),
    )
    .await;
    // 10分操作がなければ、対戦中とみなさない
    e.advance(10 * 60_000 + 1);
    assert_eq!(list(&e, &a).await["friends"][0]["status"], "offline");
}

#[tokio::test]
async fn name_search_follows_renames_and_survives_restart() {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .to_path_buf();
    let db = std::env::temp_dir().join(format!("cf_friends_nameindex_{}.redb", std::process::id()));
    let _ = std::fs::remove_file(&db);
    let clock = Arc::new(AtomicI64::new(1_793_491_200_000));
    let make = |clock: Arc<AtomicI64>| Env {
        app: build_router(
            create_state_with_clock(
                &root.join("data"),
                &db,
                Arc::new(move || clock.load(Ordering::SeqCst)),
            )
            .unwrap(),
            None,
        ),
        db: std::env::temp_dir().join("cf_friends_nameindex_unused.redb"),
        clock: Arc::new(AtomicI64::new(0)),
    };
    let found = |r: &Value| ids(&r["results"]);

    let e = make(clock.clone());
    let me = guest(&e, "me").await;
    let other = guest(&e, "OldKnight").await;
    let oid = other["userId"].as_str().unwrap().to_string();
    assert_eq!(
        found(&f(&e, &me, "search", json!({ "q": "oldknight" })).await),
        vec![oid.clone()]
    );

    // 名前を変えると、新しい名前で見つかり、古い名前では見つからない
    let r = post(
        &e,
        "/api/account/profile",
        with(&other, json!({ "name": "NewPaladin" })),
    )
    .await;
    assert_eq!(r["ok"], true, "{r}");
    assert!(found(&f(&e, &me, "search", json!({ "q": "oldknight" })).await).is_empty());
    assert_eq!(
        found(&f(&e, &me, "search", json!({ "q": "paladin" })).await),
        vec![oid.clone()]
    );

    // サーバーを起動し直しても（索引は記録から作り直す）見つかる
    drop(e);
    let e2 = make(clock.clone());
    assert_eq!(
        found(&f(&e2, &me, "search", json!({ "q": "NEWPAL" })).await),
        vec![oid]
    );
    drop(e2);
    let _ = std::fs::remove_file(&db);
}

#[tokio::test]
async fn profile_shows_only_what_privacy_allows() {
    let e = env("profileprivacy");
    let owner = guest(&e, "Owner").await;
    let friend = guest(&e, "Friend").await;
    let stranger = guest(&e, "Stranger").await;
    befriend(&e, &owner, &friend).await;
    let view = |who: &Value| {
        post(
            &e,
            "/api/profile/view",
            with(who, json!({ "targetId": owner["userId"] })),
        )
    };

    // 既定：戦績は公開、履歴・デッキは非公開（この版のサーバーは記録していないので、いつも null）
    let v = view(&stranger).await;
    assert_eq!(v["ok"], true, "{v}");
    assert_eq!(v["profile"]["name"], "Owner");
    assert_eq!(v["profile"]["stats"]["matches"], 0);
    assert_eq!(v["profile"]["history"], Value::Null);
    assert!(
        v["profile"].get("privacy").is_none(),
        "他人には公開設定を見せない"
    );
    assert!(v["profile"].get("secret").is_none());

    // 本人は全部と公開設定
    let me = post(&e, "/api/profile/view", with(&owner, json!({}))).await;
    assert_eq!(me["profile"]["self"], true);
    assert_eq!(me["profile"]["privacy"]["stats"], "public");
    assert_eq!(me["profile"]["privacy"]["history"], "private");

    // 戦績を「フレンドだけ」に：フレンドには見え、ほかの人には見えない
    let s = post(
        &e,
        "/api/profile/settings",
        with(&owner, json!({ "privacy": { "stats": "friends" } })),
    )
    .await;
    assert_eq!(s["ok"], true, "{s}");
    assert_eq!(s["privacy"]["stats"], "friends");
    assert_eq!(
        s["privacy"]["ranking"], "public",
        "書かなかった項目は変わらない"
    );
    assert!(view(&friend).await["profile"]["stats"].is_object());
    assert_eq!(view(&stranger).await["profile"]["stats"], Value::Null);
    assert_eq!(view(&friend).await["profile"]["isFriend"], true);

    // 「非公開」なら、フレンドにも見えない（本人には見える）
    post(
        &e,
        "/api/profile/settings",
        with(&owner, json!({ "privacy": { "stats": "private" } })),
    )
    .await;
    assert_eq!(view(&friend).await["profile"]["stats"], Value::Null);
    assert!(
        post(&e, "/api/profile/view", with(&owner, json!({}))).await["profile"]["stats"]
            .is_object()
    );

    // 正しくない設定は断る（変わらない）
    for bad in [
        json!({ "stats": "everyone" }),
        json!({ "level": "public" }),
        json!("public"),
        json!({ "stats": 1 }),
    ] {
        let r = post(
            &e,
            "/api/profile/settings",
            with(&owner, json!({ "privacy": bad })),
        )
        .await;
        assert_eq!(r["ok"], false, "{bad}");
        assert_eq!(r["reason"], "公開設定が正しくありません");
    }
    assert_eq!(
        post(&e, "/api/profile/view", with(&owner, json!({}))).await["profile"]["privacy"]["stats"],
        "private"
    );

    // ブロックしている・されている相手には見せない（どちら向きでも「見つかりません」）
    f(
        &e,
        &owner,
        "block",
        json!({ "targetId": stranger["userId"] }),
    )
    .await;
    let blocked = view(&stranger).await;
    assert_eq!(blocked["ok"], false);
    assert_eq!(blocked["reason"], "見つかりません");
    let other_way = post(
        &e,
        "/api/profile/view",
        with(&owner, json!({ "targetId": stranger["userId"] })),
    )
    .await;
    assert_eq!(other_way["reason"], "見つかりません");

    // いない人
    let none = post(
        &e,
        "/api/profile/view",
        with(&friend, json!({ "targetId": "g_nobody" })),
    )
    .await;
    assert_eq!(none["reason"], "見つかりません");
    // 本人確認が要る
    let anon = post(
        &e,
        "/api/profile/view",
        json!({ "userId": owner["userId"], "secret": "wrong", "targetId": owner["userId"] }),
    )
    .await;
    assert_eq!(anon["ok"], false);
}

#[tokio::test]
async fn export_has_no_secrets_and_is_rate_limited() {
    let e = env("export");
    let me = guest(&e, "Exporter").await;
    let pal = guest(&e, "Pal").await;
    befriend(&e, &me, &pal).await;
    let x = post(&e, "/api/account/export", me.clone()).await;
    assert_eq!(x["ok"], true, "{x}");
    assert_eq!(x["account"]["name"], "Exporter");
    assert_eq!(x["social"]["friends"][0]["name"], "Pal");
    let text = x.to_string();
    assert!(
        !text.contains(me["secret"].as_str().unwrap()),
        "ログイン用の鍵を出さない"
    );
    assert!(
        !text.contains(pal["userId"].as_str().unwrap()),
        "他人の userId を出さない"
    );
    assert!(!text.contains("mmr"), "MMR を出さない");
    for _ in 0..2 {
        assert_eq!(
            post(&e, "/api/account/export", me.clone()).await["ok"],
            true
        );
    }
    let fourth = post(&e, "/api/account/export", me.clone()).await;
    assert_eq!(fourth["ok"], false);
    e.advance(3_600_001);
    assert_eq!(
        post(&e, "/api/account/export", me.clone()).await["ok"],
        true,
        "1時間たてばまた書き出せる"
    );
}

#[tokio::test]
async fn delete_removes_the_account_everywhere() {
    let e = env("delete");
    let gone = guest(&e, "GoneSoon").await;
    let pal = guest(&e, "Pal").await;
    let blocker = guest(&e, "Blocker").await;
    let waiting = guest(&e, "Waiting").await;
    befriend(&e, &gone, &pal).await;
    f(&e, &blocker, "block", json!({ "targetId": gone["userId"] })).await;
    f(
        &e,
        &gone,
        "request",
        json!({ "targetId": waiting["userId"] }),
    )
    .await;
    let code = post(&e, "/api/account/transferCode", gone.clone()).await;
    assert_eq!(code["ok"], true, "{code}");

    // 確認の文字が要る
    let no = post(&e, "/api/account/delete", gone.clone()).await;
    assert_eq!(no["ok"], false);
    assert_eq!(
        post(
            &e,
            "/api/account/delete",
            with(&gone, json!({ "confirm": "delete" }))
        )
        .await["ok"],
        true
    );

    // もう本人確認できない
    assert_eq!(post(&e, "/api/progress", gone.clone()).await["ok"], false);
    // ほかの人の記録からも外れる
    assert!(list(&e, &pal).await["friends"]
        .as_array()
        .unwrap()
        .is_empty());
    assert!(list(&e, &blocker).await["blocked"]
        .as_array()
        .unwrap()
        .is_empty());
    assert!(list(&e, &waiting).await["incoming"]
        .as_array()
        .unwrap()
        .is_empty());
    // 名前でも見つからない・プロフィールも見つからない
    assert!(
        f(&e, &pal, "search", json!({ "q": "GoneSoon" })).await["results"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    let pv = post(
        &e,
        "/api/profile/view",
        with(&pal, json!({ "targetId": gone["userId"] })),
    )
    .await;
    assert_eq!(pv["reason"], "見つかりません");
    // 引き継ぎコードも使えない
    let r = post(&e, "/api/account/redeem", json!({ "code": code["code"] })).await;
    assert_eq!(r["ok"], false, "{r}");
}

fn deck(name: &str, list: Value) -> Value {
    json!({ "name": name, "list": list })
}

#[tokio::test]
async fn cloud_decks_save_conflict_and_import() {
    let e = env("decks");
    let me = guest(&e, "DeckUser").await;
    let get = |who: &Value| post(&e, "/api/decks/get", who.clone());

    // 最初は空の4枠
    let d0 = get(&me).await;
    assert_eq!(d0["ok"], true, "{d0}");
    assert_eq!(d0["slots"], json!([null, null, null, null]));
    assert_eq!(d0["revision"], 0);

    // 保存（名前の前後の空白は取る・active は中身のある枠に）
    let a = deck("  攻め  ", json!({ "infantry": 10, "knight": 5 }));
    let r = post(
        &e,
        "/api/decks/put",
        with(
            &me,
            json!({ "active": 3, "slots": [null, a], "baseRevision": 0 }),
        ),
    )
    .await;
    assert_eq!(r["ok"], true, "{r}");
    assert_eq!(r["revision"], 1);
    assert_eq!(r["active"], 1, "空の枠は active にならない");
    assert_eq!(r["slots"][1]["name"], "攻め");

    // ほかの端末が先に変えていたら断る（上書きしない）
    let stale = post(
        &e,
        "/api/decks/put",
        with(
            &me,
            json!({ "slots": [deck("x", json!({ "infantry": 1 }))], "baseRevision": 0 }),
        ),
    )
    .await;
    assert_eq!(stale["ok"], false);
    assert_eq!(stale["conflict"], true);
    assert_eq!(stale["revision"], 1);
    assert_eq!(get(&me).await["slots"][1]["name"], "攻め");

    // 正しくないデッキは断る
    for bad in [
        json!({ "slots": [deck("a", json!({ "noSuchCard": 1 }))] }),
        json!({ "slots": [deck("a", json!({ "infantry": 0 }))] }),
        json!({ "slots": [deck("a", json!({ "infantry": 100 }))] }),
        json!({ "slots": [deck("   ", json!({ "infantry": 1 }))] }),
        json!({ "slots": [null, null, null, null, null] }),
        json!({ "slots": "deck" }),
    ] {
        let r = post(&e, "/api/decks/put", with(&me, bad.clone())).await;
        assert_eq!(r["ok"], false, "{bad}");
    }
    // 使えないモード
    assert_eq!(
        post(
            &e,
            "/api/decks/get",
            with(&me, json!({ "mode": "classic" }))
        )
        .await["reason"],
        "そのモードは使えません"
    );

    // 取り込み：持っているデッキは消さず、同じものは飛ばし、ないものを空き枠へ。何度送っても同じ
    let b = deck("守り", json!({ "wall": 4, "heal": 2 }));
    let imp = json!({ "active": 1, "slots": [deck("攻め", json!({ "infantry": 10, "knight": 5 })), b.clone()] });
    let i1 = post(&e, "/api/decks/import", with(&me, imp.clone())).await;
    assert_eq!(i1["imported"], true, "{i1}");
    assert_eq!(i1["slots"][0]["name"], "守り");
    assert_eq!(i1["slots"][1]["name"], "攻め");
    assert_eq!(i1["active"], 1, "もとからあったので active は変えない");
    let rev = i1["revision"].clone();
    let i2 = post(&e, "/api/decks/import", with(&me, imp)).await;
    assert_eq!(i2["imported"], false);
    assert_eq!(i2["revision"], rev, "何度送っても同じ");

    // 書き出しに入り、アカウントを消すとデッキも消える
    let x = post(&e, "/api/account/export", me.clone()).await;
    assert_eq!(x["decks"]["kingdom"]["slots"][1]["name"], "攻め");
    assert_eq!(
        post(
            &e,
            "/api/account/delete",
            with(&me, json!({ "confirm": "delete" }))
        )
        .await["ok"],
        true
    );
    let me2 = guest(&e, "Other").await;
    assert_eq!(get(&me2).await["slots"], json!([null, null, null, null]));
}
