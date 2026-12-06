//! 試合中の部屋の保存（src/live.rs）：サーバーを作り直して（同じ redb）再起動を模し、
//! 同じ席の鍵でつなぎ直すと、同じ盤面から続けられること。経験値・ランクの反映が二重にならないこと。
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Arc;

use axum::body::Body;
use axum::http::{Request, StatusCode};
use castlefield_server::{build_router, create_state_with_clock};
use http_body_util::BodyExt;
use redb::ReadableTable;
use serde_json::{json, Value};
use tower::ServiceExt;

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .to_path_buf()
}

struct Env {
    app: Option<axum::Router>,
    clock: Arc<AtomicI64>,
    db: PathBuf,
}

impl Drop for Env {
    fn drop(&mut self) {
        self.app = None;
        let _ = std::fs::remove_file(&self.db);
    }
}

fn open(db: &std::path::Path, clock: &Arc<AtomicI64>) -> axum::Router {
    let c2 = clock.clone();
    let state = create_state_with_clock(
        &repo_root().join("data"),
        db,
        Arc::new(move || c2.load(Ordering::SeqCst)),
    )
    .unwrap();
    build_router(state, None)
}

fn env(name: &str) -> Env {
    let db = std::env::temp_dir().join(format!("cf_live_{name}_{}.redb", std::process::id()));
    let _ = std::fs::remove_file(&db);
    // シーズン1の途中（data/seasons.json の起点 2026-11-01 から10日後）
    let clock = Arc::new(AtomicI64::new(1_793_491_200_000 + 10 * 86_400_000));
    let app = open(&db, &clock);
    Env {
        app: Some(app),
        clock,
        db,
    }
}

impl Env {
    /// 再起動：サーバー（redb を開いている AppState）を捨てて、同じ redb で作り直す
    fn restart(&mut self) {
        self.app = None;
        self.app = Some(open(&self.db, &self.clock));
    }

    /// サーバーを止めたまま、redb を直に触る（記録を壊すテスト）
    fn with_db_stopped(&mut self, f: impl FnOnce(&redb::Database)) {
        self.app = None;
        {
            let db = redb::Database::create(&self.db).unwrap();
            f(&db);
        }
        self.app = Some(open(&self.db, &self.clock));
    }

    fn tick(&self, ms: i64) {
        self.clock.fetch_add(ms, Ordering::SeqCst);
    }
}

async fn req(e: &Env, uri: &str, body: &Value) -> (StatusCode, Value) {
    let r = Request::builder()
        .method("POST")
        .uri(uri)
        .header("content-type", "application/json")
        .body(Body::from(body.to_string()))
        .unwrap();
    let resp = e.app.clone().unwrap().oneshot(r).await.unwrap();
    let status = resp.status();
    let bytes = resp.into_body().collect().await.unwrap().to_bytes();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

async fn post(e: &Env, uri: &str, body: &Value) -> Value {
    let (st, v) = req(e, uri, body).await;
    assert_eq!(st, StatusCode::OK, "{uri}: {v}");
    v
}

async fn act(e: &Env, token: &str, method: &str, args: Value) -> Value {
    // チャットの間隔（0.6秒）などに引っかからないよう、操作のたびに時計を少し進める
    e.tick(1_000);
    post(
        e,
        "/api/action",
        &json!({ "token": token, "method": method, "args": args }),
    )
    .await
}

async fn guest(e: &Env, name: &str) -> Value {
    let g = post(e, "/api/account/guest", &json!({ "name": name })).await;
    json!({ "userId": g["userId"], "secret": g["secret"] })
}

async fn xp_of(e: &Env, u: &Value) -> u64 {
    post(e, "/api/progress", u).await["xp"].as_u64().unwrap()
}

/// 席の鍵ごとの、今の盤面・出せるカード・強化・seq（再起動の前とあとで比べる）
async fn snapshot(e: &Env, tokens: &[&str]) -> Vec<Value> {
    let mut out = Vec::new();
    for t in tokens {
        let r = post(
            e,
            "/api/action",
            &json!({ "token": t, "method": "getState" }),
        )
        .await;
        assert_eq!(r["result"]["ok"], true, "{r}");
        out.push(json!({ "state": r["state"], "playable": r["playable"], "upgrades": r["upgrades"], "seq": r["seq"] }));
    }
    out
}

/// 再起動の前とあとで、盤面・出せるカード・強化が同じ。seq は大きく進んでいる（戻らない。live.rs の RESTORE_SEQ_GAP）。
/// チャットだけで進んだ seq は SOFT_SAVE_MS ごとにしか書かないので、保存済みの seq ＋ RESTORE_SEQ_GAP から数えて、少し手前のこともある
fn same_board(before: &[Value], after: &[Value]) {
    assert_eq!(before.len(), after.len());
    for (b, a) in before.iter().zip(after) {
        for k in ["state", "playable", "upgrades"] {
            assert_eq!(b[k], a[k], "{k}");
        }
        assert!(
            a["seq"].as_u64().unwrap() >= b["seq"].as_u64().unwrap() + 10_000 - 100,
            "{} → {}",
            b["seq"],
            a["seq"]
        );
    }
}

/// 人の席を1歩進める（マリガンはそのまま・防御は受ける・捨てる場面は先頭から捨てる・
/// メインは出せるカードを1枚出す。1手番に2枚まで出したら、ターンを終える）。決着していれば false
async fn step(e: &Env, seats: &BTreeMap<String, String>, plays: &mut u32) -> bool {
    let any = seats.values().next().unwrap();
    let st = act(e, any, "getState", json!([])).await["state"].clone();
    match st["phase"].as_str().unwrap() {
        "gameOver" => return false,
        "mulligan" => {
            for p in st["mulligan"]["pending"].as_array().unwrap() {
                if let Some(t) = seats.get(p.as_str().unwrap()) {
                    let r = act(e, t, "mulligan", json!([[]])).await;
                    assert_eq!(r["result"]["ok"], true, "{r}");
                }
            }
        }
        "defend" => {
            let d = st["defense"]["defenderId"].as_str().unwrap();
            let r = act(e, &seats[d], "passDefense", json!([])).await;
            assert_eq!(r["result"]["ok"], true, "{r}");
        }
        "discard" => {
            let cur = st["currentPlayer"].as_str().unwrap();
            let mine = act(e, &seats[cur], "getState", json!([])).await["state"].clone();
            let me = &mine["players"][cur];
            let hand = me["hand"].as_array().unwrap();
            let need = hand.len() - me["maxHand"].as_u64().unwrap() as usize;
            let ids: Vec<Value> = hand[..need].iter().map(|c| c["cardId"].clone()).collect();
            let r = act(e, &seats[cur], "discard", json!([ids])).await;
            assert_eq!(r["result"]["ok"], true, "{r}");
        }
        _ => {
            let cur = st["currentPlayer"].as_str().unwrap();
            let t = &seats[cur];
            let r = act(e, t, "getState", json!([])).await;
            let card = r["playable"]
                .as_array()
                .unwrap()
                .iter()
                .find(|p| p["ok"] == true)
                .cloned();
            match card {
                Some(c) if *plays < 2 => {
                    *plays += 1;
                    let args = if c["needsTarget"] == true {
                        json!([c["cardId"], c["targets"][0]])
                    } else {
                        json!([c["cardId"]])
                    };
                    let r = act(e, t, "playCard", args).await;
                    if r["result"]["ok"] != true {
                        *plays = 2;
                    }
                }
                _ => {
                    *plays = 0;
                    let r = act(e, t, "endTurn", json!([])).await;
                    // 手札が多すぎると、捨てる場面になる（次の1歩で捨てる）
                    assert!(
                        r["result"]["ok"] == true || r["state"]["phase"] == "discard",
                        "{r}"
                    );
                }
            }
        }
    }
    true
}

async fn steps(e: &Env, seats: &BTreeMap<String, String>, n: usize) {
    let mut plays = 0;
    for _ in 0..n {
        if !step(e, seats, &mut plays).await {
            return;
        }
    }
}

/// 決着するまで進める（長すぎたら、手番の人が降参する）
async fn finish(e: &Env, seats: &BTreeMap<String, String>) -> Value {
    let mut plays = 0;
    for _ in 0..600 {
        if !step(e, seats, &mut plays).await {
            break;
        }
    }
    let any = seats.values().next().unwrap();
    let st = act(e, any, "getState", json!([])).await["state"].clone();
    if st["phase"] != "gameOver" {
        let cur = st["currentPlayer"].as_str().unwrap();
        let r = act(e, &seats[cur], "surrender", json!([])).await;
        assert_eq!(r["result"]["ok"], true, "{r}");
    }
    let st = act(e, any, "getState", json!([])).await["state"].clone();
    assert_eq!(st["phase"], "gameOver");
    st
}

async fn join2(e: &Env, pass: &str, a: &Value, b: &Value) -> BTreeMap<String, String> {
    let mut seats = BTreeMap::new();
    for (u, name) in [(a, "Alice"), (b, "Bob")] {
        let j = post(e, "/api/join", &json!({ "passphrase": pass, "name": name, "userId": u["userId"], "secret": u["secret"] })).await;
        assert_eq!(j["ok"], true, "{j}");
        seats.insert(
            j["playerId"].as_str().unwrap().to_string(),
            j["token"].as_str().unwrap().to_string(),
        );
    }
    seats
}

fn toks(seats: &BTreeMap<String, String>) -> Vec<&str> {
    seats.values().map(|s| s.as_str()).collect()
}

/// 1. 合言葉の部屋で2人が数手進める → 再起動 → 同じ鍵で同じ盤面 → 続けて決着 → 経験値は1回だけ
#[tokio::test]
async fn passphrase_room_survives_restart_and_rewards_once() {
    let mut e = env("pass");
    let a = guest(&e, "Alice").await;
    let b = guest(&e, "Bob").await;
    let seats = join2(&e, "live-pass", &a, &b).await;
    steps(&e, &seats, 14).await;
    let chat = act(&e, &seats["p1"], "chat", json!(["またね"])).await;
    assert_eq!(chat["result"]["ok"], true);
    let before = snapshot(&e, &toks(&seats)).await;
    assert_ne!(before[0]["state"]["phase"], "mulligan", "数手進んでいる");
    let turn_before = before[0]["state"]["turn"].as_u64().unwrap();
    assert!(turn_before >= 2, "{turn_before}");

    e.restart();
    let after = snapshot(&e, &toks(&seats)).await;
    same_board(&before, &after);

    // 続けて操作できて、決着する
    let st = finish(&e, &seats).await;
    assert!(st["turn"].as_u64().unwrap() > turn_before);
    let (xa, xb) = (xp_of(&e, &a).await, xp_of(&e, &b).await);
    assert!(xa > 0 && xb > 0, "{xa} {xb}");
    let mission_a = post(&e, "/api/missions", &a).await;

    // 決着したあとにもう一度再起動しても、経験値・ミッションは増えない
    e.restart();
    let _ = act(&e, &seats["p1"], "getState", json!([])).await;
    let _ = act(&e, &seats["p2"], "surrender", json!([])).await;
    assert_eq!(
        (xp_of(&e, &a).await, xp_of(&e, &b).await),
        (xa, xb),
        "二重に入らない"
    );
    assert_eq!(post(&e, "/api/missions", &a).await, mission_a);
}

/// 2. CPU 対戦：CPU が動いたあとに再起動 → 同じ盤面 → 続けて CPU も動く
#[tokio::test]
async fn cpu_room_survives_restart_and_cpu_keeps_playing() {
    let mut e = env("cpu");
    let a = guest(&e, "Alice").await;
    let j = post(&e, "/api/join", &json!({ "passphrase": "live-cpu", "name": "Alice", "cpu": true, "cpuLevel": "normal", "userId": a["userId"], "secret": a["secret"] })).await;
    assert_eq!(j["started"], true);
    let me = j["playerId"].as_str().unwrap().to_string();
    let t = j["token"].as_str().unwrap().to_string();
    let seats: BTreeMap<String, String> = [(me.clone(), t.clone())].into_iter().collect();
    // 人の番を何回か終える（そのたびに CPU が動く）
    for _ in 0..12 {
        steps(&e, &seats, 1).await;
    }
    let before = snapshot(&e, &[&t]).await;
    let turn_before = before[0]["state"]["turn"].as_u64().unwrap();
    assert!(turn_before >= 3, "CPU も動いた: {turn_before}");
    assert_eq!(before[0]["state"]["currentPlayer"], me.as_str());

    e.restart();
    let after = snapshot(&e, &[&t]).await;
    same_board(&before, &after);

    // 人がターンを終えると、CPU が動いて、また人の番になる
    let mut turned = false;
    for _ in 0..20 {
        let st = act(&e, &t, "getState", json!([])).await["state"].clone();
        if st["phase"] == "main" && st["currentPlayer"] == me.as_str() {
            let r = act(&e, &t, "endTurn", json!([])).await;
            assert_eq!(r["result"]["ok"], true, "{r}");
            let st = &r["state"];
            if st["phase"] == "gameOver" {
                turned = true;
                break;
            }
            // CPU の番が来て動いた：ターンを終えて人の番に戻ったか、人の城を攻めて防御を聞いている
            let t2 = st["turn"].as_u64().unwrap();
            assert!(
                t2 >= turn_before + 2
                    || (t2 == turn_before + 1
                        && st["phase"] == "defend"
                        && st["defense"]["attackerId"] != me.as_str()),
                "{st}"
            );
            assert!(r["seq"].as_u64() > before[0]["seq"].as_u64());
            turned = true;
            break;
        }
        steps(&e, &seats, 1).await;
    }
    assert!(turned);
    // 決着まで続けられる。経験値は1回だけ
    finish(&e, &seats).await;
    let x = xp_of(&e, &a).await;
    assert!(x > 0);
    e.restart();
    let _ = act(&e, &t, "getState", json!([])).await;
    assert_eq!(xp_of(&e, &a).await, x);
}

async fn match_ranked(e: &Env, a: &Value, b: &Value) -> BTreeMap<String, String> {
    let qa = post(e, "/api/ranked/queue", a).await;
    assert_eq!(qa["state"], "queued");
    let qb = post(e, "/api/ranked/queue", b).await;
    assert_eq!(qb["state"], "matched", "{qb}");
    let sa = post(e, "/api/ranked/status", a).await;
    let mut seats = BTreeMap::new();
    for s in [&sa, &qb] {
        seats.insert(
            s["playerId"].as_str().unwrap().to_string(),
            s["token"].as_str().unwrap().to_string(),
        );
    }
    assert_eq!(seats.len(), 2);
    seats
}

/// 3. ランクマッチ：再起動 → 続けて決着 → ランクの反映は1回だけ。4. 決着したあとの再起動でも、もう反映しない
#[tokio::test]
async fn ranked_room_survives_restart_and_settles_once() {
    let mut e = env("ranked");
    let a = guest(&e, "Alice").await;
    let b = guest(&e, "Bob").await;
    let seats = match_ranked(&e, &a, &b).await;
    steps(&e, &seats, 10).await;
    let before = snapshot(&e, &toks(&seats)).await;
    let status_before = post(&e, "/api/ranked/status", &a).await;

    e.tick(5 * 60_000);
    e.restart();
    same_board(&before, &snapshot(&e, &toks(&seats)).await);
    // 待合室でも、同じ試合（同じ鍵）を聞き直せる（ページを読み直した人がつなぎ直す）
    let status_after = post(&e, "/api/ranked/status", &a).await;
    assert_eq!(status_after["state"], "matched", "{status_after}");
    assert_eq!(status_after["token"], status_before["token"]);
    // 止まっていたあいだは「放置」に数えない（再起動の直後に勝ちを申し出られない）
    let waiting = {
        let st = &before[0]["state"];
        let acting = if st["phase"] == "defend" {
            st["defense"]["defenderId"].as_str().unwrap()
        } else {
            st["currentPlayer"].as_str().unwrap()
        };
        seats.iter().find(|(s, _)| *s != acting).unwrap().1.clone()
    };
    let c = post(&e, "/api/ranked/claimIdle", &json!({ "token": waiting })).await;
    assert_eq!(c["ok"], false, "{c}");
    assert!(c["reason"].as_str().unwrap().contains("秒待つと"), "{c}");

    // 続けて決着する（降参）
    let st = finish(&e, &seats).await;
    let winner = st["winner"].as_str().unwrap().to_string();
    let sa = post(&e, "/api/ranked/summary", &a).await;
    let sb = post(&e, "/api/ranked/summary", &b).await;
    assert_eq!(
        (sa["matches"].clone(), sb["matches"].clone()),
        (json!(1), json!(1))
    );
    let wa = post(&e, "/api/economy/wallet", &a).await["coins"].clone();
    let wb = post(&e, "/api/economy/wallet", &b).await["coins"].clone();
    let xa = xp_of(&e, &a).await;

    // 4. 決着したあと（反映済み）に再起動しても、もう一度反映されない
    e.restart();
    for t in toks(&seats) {
        let r = act(&e, t, "getState", json!([])).await;
        assert_eq!(r["state"]["phase"], "gameOver");
        assert_eq!(r["state"]["winner"], winner.as_str());
        let _ = act(&e, t, "surrender", json!([])).await;
    }
    let sa2 = post(&e, "/api/ranked/summary", &a).await;
    let sb2 = post(&e, "/api/ranked/summary", &b).await;
    assert_eq!(
        (sa2["matches"].clone(), sb2["matches"].clone()),
        (json!(1), json!(1))
    );
    assert_eq!(sa2["rp"], sa["rp"]);
    assert_eq!(post(&e, "/api/economy/wallet", &a).await["coins"], wa);
    assert_eq!(post(&e, "/api/economy/wallet", &b).await["coins"], wb);
    assert_eq!(xp_of(&e, &a).await, xa);
}

/// 5. 「もう1回」：片方が押す → 再起動 → もう片方が押すと新しい試合 → 再起動 → 新しい試合の盤面で続く
#[tokio::test]
async fn rematch_survives_restart() {
    let mut e = env("rematch");
    let a = guest(&e, "Alice").await;
    let b = guest(&e, "Bob").await;
    let seats = join2(&e, "live-rematch", &a, &b).await;
    steps(&e, &seats, 8).await;
    let r = act(&e, &seats["p1"], "surrender", json!([])).await;
    assert_eq!(r["state"]["phase"], "gameOver");
    let xa = xp_of(&e, &a).await;
    let v = act(&e, &seats["p1"], "rematch", json!([])).await;
    assert_eq!(v["result"]["started"], false);

    e.restart();
    // 押した印も残っている：もう片方が押すと始まる
    let v = act(&e, &seats["p2"], "rematch", json!([])).await;
    assert_eq!(v["result"]["started"], true, "{v}");
    assert_eq!(v["state"]["phase"], "mulligan");
    steps(&e, &seats, 6).await;
    let before = snapshot(&e, &toks(&seats)).await;
    assert_eq!(before[0]["state"]["winner"], Value::Null);

    e.restart();
    // 新しい試合の盤面
    same_board(&before, &snapshot(&e, &toks(&seats)).await);
    steps(&e, &seats, 4).await;
    finish(&e, &seats).await;
    // 新しい試合の経験値は入る（前の試合のぶんは二重にならない）
    let xa2 = xp_of(&e, &a).await;
    assert!(xa2 >= xa);
    e.restart();
    let _ = act(&e, &seats["p1"], "getState", json!([])).await;
    assert_eq!(xp_of(&e, &a).await, xa2);
}

const ROOMS: redb::TableDefinition<&str, &str> = redb::TableDefinition::new("live_rooms");
const OPS: redb::TableDefinition<(&str, u64), &str> = redb::TableDefinition::new("live_room_ops");

/// 部屋の今の試合の ID（操作の記録のキー）
fn game_id(txn: &redb::WriteTransaction, key: &str) -> String {
    let rooms = txn.open_table(ROOMS).unwrap();
    let meta = rooms.get(key).unwrap().unwrap().value().to_string();
    let m: Value = serde_json::from_str(&meta).unwrap();
    m["gameId"].as_str().unwrap().to_string()
}

/// その部屋の操作の記録の行の数
fn ops_rows(db: &redb::Database, key: &str) -> usize {
    let txn = db.begin_write().unwrap();
    let gid = game_id(&txn, key);
    let ops = txn.open_table(OPS).unwrap();
    let n = ops
        .range((gid.as_str(), 0u64)..=(gid.as_str(), u64::MAX))
        .unwrap()
        .count();
    drop(ops);
    txn.abort().unwrap();
    n
}

/// 6. 記録が壊れている部屋は捨てられ、ほかの部屋は作り直される。全員が出た部屋・古すぎる部屋も作り直さない
#[tokio::test]
async fn broken_or_stale_rooms_are_dropped_others_restored() {
    let mut e = env("broken");
    let a = guest(&e, "Alice").await;
    let b = guest(&e, "Bob").await;
    let good = join2(&e, "live-good", &a, &b).await;
    let bad_op = join2(&e, "live-bad-op", &a, &b).await;
    let bad_board = join2(&e, "live-bad-board", &a, &b).await;
    let bad_json = join2(&e, "live-bad-json", &a, &b).await;
    let bad_len = join2(&e, "live-bad-len", &a, &b).await;
    let huge_len = join2(&e, "live-huge-len", &a, &b).await;
    let gone = join2(&e, "live-gone", &a, &b).await;
    for s in [
        &good, &bad_op, &bad_board, &bad_json, &bad_len, &huge_len, &gone,
    ] {
        steps(&e, s, 6).await;
    }
    // 全員が出た部屋は、記録を消す
    finish(&e, &gone).await;
    for t in toks(&gone) {
        let r = act(&e, t, "leave", json!([])).await;
        assert_eq!(r["result"]["ok"], true);
    }
    let before = snapshot(&e, &toks(&good)).await;

    e.with_db_stopped(|db| {
        let txn = db.begin_write().unwrap();
        {
            let rooms = txn.open_table(ROOMS).unwrap();
            let keys: Vec<String> = rooms
                .iter()
                .unwrap()
                .map(|r| r.unwrap().0.value().to_string())
                .collect();
            assert!(!keys.contains(&"live-gone".to_string()), "{keys:?}");
            assert_eq!(keys.len(), 6, "{keys:?}");
        }
        let edit = |key: &str, f: &dyn Fn(&mut Value)| {
            let mut rooms = txn.open_table(ROOMS).unwrap();
            let meta = rooms.get(key).unwrap().unwrap().value().to_string();
            let mut m: Value = serde_json::from_str(&meta).unwrap();
            f(&mut m);
            rooms.insert(key, m.to_string().as_str()).unwrap();
        };
        // 当て直した盤面が、保存したときと違う（データが変わったのと同じ）
        edit("live-bad-board", &|m| {
            m["digest"] = json!("0000000000000000")
        });
        // 操作の数が、実際の行の数と合わない
        edit("live-bad-len", &|m| {
            m["opsLen"] = json!(m["opsLen"].as_u64().unwrap() + 1)
        });
        // 操作の数がとても大きい（そのまま確保すると落ちる）
        edit("live-huge-len", &|m| {
            m["opsLen"] = json!(1_000_000_000_000_000u64)
        });
        {
            let gid = game_id(&txn, "live-bad-op");
            let mut ops = txn.open_table(OPS).unwrap();
            // 操作の JSON が壊れている
            ops.insert((gid.as_str(), 1u64), "{ broken").unwrap();
            // どの部屋にも属さない操作の記録（起動のときに消える）
            ops.insert(("g_orphan", 0u64), "{}").unwrap();
        }
        {
            let mut rooms = txn.open_table(ROOMS).unwrap();
            // 部屋の情報が読めない
            rooms.insert("live-bad-json", "not json").unwrap();
        }
        txn.commit().unwrap();
    });

    // 作り直した部屋は、同じ盤面で続けられる
    same_board(&before, &snapshot(&e, &toks(&good)).await);
    steps(&e, &good, 4).await;
    // 捨てた部屋・全員が出た部屋の鍵は、もう使えない
    for s in [&bad_op, &bad_board, &bad_json, &bad_len, &huge_len, &gone] {
        for t in toks(s) {
            let (st, r) = req(
                &e,
                "/api/action",
                &json!({ "token": t, "method": "getState" }),
            )
            .await;
            assert_eq!(st, StatusCode::FORBIDDEN, "{r}");
        }
    }
    // 捨てた部屋の記録は消えている。同じ合言葉で入ると、新しい部屋になる
    let j = post(
        &e,
        "/api/join",
        &json!({ "passphrase": "live-bad-op", "name": "C" }),
    )
    .await;
    assert_eq!(j["ok"], true);
    assert_eq!(j["playerId"], "p1");

    // 古すぎる部屋（30分だれもいない）は、再起動のときに作り直さない
    e.tick(31 * 60_000);
    e.restart();
    for t in toks(&good) {
        let (st, _) = req(
            &e,
            "/api/action",
            &json!({ "token": t, "method": "getState" }),
        )
        .await;
        assert_eq!(st, StatusCode::FORBIDDEN);
    }
    e.with_db_stopped(|db| {
        let txn = db.begin_read().unwrap();
        let rooms = txn.open_table(ROOMS).unwrap();
        assert_eq!(rooms.iter().unwrap().count(), 0, "古い部屋の記録も消える");
        let ops = txn.open_table(OPS).unwrap();
        assert_eq!(ops.iter().unwrap().count(), 0, "操作の記録も消える");
    });
}

/// 断られた操作・何も変えない操作（getState）は記録しない。何度送っても、操作の記録は増えない
#[tokio::test]
async fn refused_actions_do_not_grow_the_record() {
    let mut e = env("refused");
    let j = post(
        &e,
        "/api/join",
        &json!({ "passphrase": "live-refused", "name": "A", "cpu": true }),
    )
    .await;
    let t = j["token"].as_str().unwrap().to_string();
    let r = act(&e, &t, "mulligan", json!([[]])).await;
    assert_eq!(r["result"]["ok"], true);
    let mut rows0 = 0;
    e.with_db_stopped(|db| rows0 = ops_rows(db, "live-refused"));
    for _ in 0..300 {
        let r = act(&e, &t, "mulligan", json!([[]])).await;
        assert_eq!(r["result"]["ok"], false);
        let r = act(&e, &t, "start", json!([])).await;
        assert_eq!(r["result"]["ok"], true);
        let _ = act(&e, &t, "getState", json!([])).await;
    }
    let mut rows1 = 0;
    e.with_db_stopped(|db| rows1 = ops_rows(db, "live-refused"));
    assert_eq!(
        rows0, rows1,
        "断られた操作・始まったあとの start は増えない"
    );
    assert!(rows0 > 0);
    let r = act(&e, &t, "getState", json!([])).await;
    assert_eq!(r["result"]["ok"], true, "作り直せる");
}

/// 決着したランクの試合（鍵が残っている）と、同じ人の次の試合があるとき、再起動のあとの「対戦が決まった」は次の試合
#[tokio::test]
async fn ranked_restore_points_to_the_unfinished_match() {
    let mut e = env("ranked2");
    let a = guest(&e, "Alice").await;
    let b = guest(&e, "Bob").await;
    // 部屋のキーの並び（rm_9・rm_10）で古い試合が後になるように、番号を進める
    for i in 0..8 {
        let j = post(
            &e,
            "/api/join",
            &json!({ "passphrase": format!("pad{i}"), "name": "x" }),
        )
        .await;
        assert_eq!(j["ok"], true);
    }
    let s1 = match_ranked(&e, &a, &b).await;
    let first = s1.values().next().unwrap().clone();
    let r = act(&e, &first, "surrender", json!([])).await;
    assert_eq!(r["state"]["phase"], "gameOver");
    // 画面が leave を送らずに待合室へ戻った → 次の試合
    let s2 = match_ranked(&e, &a, &b).await;
    steps(&e, &s2, 6).await;
    let st = post(&e, "/api/ranked/status", &a).await;
    assert_eq!(st["finished"], false);
    e.restart();
    for u in [&a, &b] {
        let st2 = post(&e, "/api/ranked/status", u).await;
        assert_eq!(st2["state"], "matched", "{st2}");
        assert_eq!(st2["finished"], false, "{st2}");
        assert!(s2.values().any(|t| st2["token"] == t.as_str()), "{st2}");
    }
    let q = post(&e, "/api/ranked/queue", &a).await;
    assert_eq!(q["state"], "matched", "試合中なのに待ち行列に入らない");
}

/// getState は何も変えないので、操作に数えない（ランクマッチの放置の時計を戻さない）
#[tokio::test]
async fn get_state_does_not_reset_the_idle_clock() {
    let e = env("idle");
    let a = guest(&e, "Alice").await;
    let b = guest(&e, "Bob").await;
    let seats = match_ranked(&e, &a, &b).await;
    steps(&e, &seats, 2).await;
    // 対戦の種は毎回変わるので、2手のあとに防御の場面のこともある。main になるまで1手ずつ進める
    let mut st = act(&e, &seats["p1"], "getState", json!([])).await["state"].clone();
    for _ in 0..50 {
        if st["phase"] == "main" {
            break;
        }
        steps(&e, &seats, 1).await;
        st = act(&e, &seats["p1"], "getState", json!([])).await["state"].clone();
    }
    assert_eq!(st["phase"], "main");
    let cur = st["currentPlayer"].as_str().unwrap().to_string();
    let other = seats.iter().find(|(s, _)| **s != cur).unwrap().1.clone();
    // 手番の人が、操作せずに getState だけを送り続ける
    for _ in 0..200 {
        let _ = act(&e, &seats[&cur], "getState", json!([])).await;
    }
    let c = post(&e, "/api/ranked/claimIdle", &json!({ "token": other })).await;
    assert_eq!(c["ok"], true, "{c}");
}

/// 決着していて反映の印がない部屋（印を保存できなかった・落ちた）は、作り直したときに反映する（次の操作を待たない）。そのあとは二重にしない
#[tokio::test]
async fn pending_rewards_are_applied_when_the_room_is_rebuilt() {
    let mut e = env("pending");
    let a = guest(&e, "Alice").await;
    let b = guest(&e, "Bob").await;
    let seats = join2(&e, "live-pending", &a, &b).await;
    finish(&e, &seats).await;
    let xa = xp_of(&e, &a).await;
    assert!(xa > 0);
    // 印だけが保存されていない状態にする
    e.with_db_stopped(|db| {
        let txn = db.begin_write().unwrap();
        {
            let mut rooms = txn.open_table(ROOMS).unwrap();
            let meta = rooms
                .get("live-pending")
                .unwrap()
                .unwrap()
                .value()
                .to_string();
            let mut m: Value = serde_json::from_str(&meta).unwrap();
            assert_eq!(m["progressRecorded"], true);
            m["progressRecorded"] = json!(false);
            rooms
                .insert("live-pending", m.to_string().as_str())
                .unwrap();
        }
        txn.commit().unwrap();
    });
    // 作り直したときに反映される（だれも操作していない）
    assert_eq!(xp_of(&e, &a).await, xa * 2);
    e.restart();
    let _ = act(&e, &seats["p1"], "getState", json!([])).await;
    assert_eq!(xp_of(&e, &a).await, xa * 2, "もう反映しない");
}

/// チャット・スタンプは試合を進めないので、放置の時計を戻さない（放置している人が送り続けても、相手は勝ちを申し出られる）
#[tokio::test]
async fn chat_and_stamps_do_not_reset_the_idle_clock() {
    let e = env("idlechat");
    let a = guest(&e, "Alice").await;
    let b = guest(&e, "Bob").await;
    let seats = match_ranked(&e, &a, &b).await;
    steps(&e, &seats, 2).await;
    // 対戦の種は毎回変わるので、main になるまで1手ずつ進める
    let mut st = act(&e, &seats["p1"], "getState", json!([])).await["state"].clone();
    for _ in 0..50 {
        if st["phase"] == "main" {
            break;
        }
        steps(&e, &seats, 1).await;
        st = act(&e, &seats["p1"], "getState", json!([])).await["state"].clone();
    }
    assert_eq!(st["phase"], "main");
    let cur = st["currentPlayer"].as_str().unwrap().to_string();
    let other = seats.iter().find(|(s, _)| **s != cur).unwrap().1.clone();
    let stamp: Value = serde_json::from_str(
        &std::fs::read_to_string(repo_root().join("data").join("stamps.json")).unwrap(),
    )
    .unwrap();
    let stamp_id = stamp[0]["id"].as_str().unwrap().to_string();
    // 手番の人が、手を打たずにチャットとスタンプだけを送り続ける（act は1回ごとに1秒進める）
    for i in 0..200 {
        let r = if i % 2 == 0 {
            act(&e, &seats[&cur], "chat", json!([format!("まだ{i}")])).await
        } else {
            act(&e, &seats[&cur], "stamp", json!([stamp_id])).await
        };
        assert_eq!(r["result"]["ok"], true, "{r}");
    }
    let c = post(&e, "/api/ranked/claimIdle", &json!({ "token": other })).await;
    assert_eq!(c["ok"], true, "{c}");
    assert_eq!(c["state"]["phase"], "gameOver");
}
