use std::path::PathBuf;

use axum::body::Body;
use axum::http::{Request, StatusCode};
use castlefield_server::{build_router, create_state, filter_event_for};
use http_body_util::BodyExt;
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

async fn post(app: &axum::Router, uri: &str, body: Value) -> (StatusCode, Value) {
    let req = Request::builder()
        .method("POST")
        .uri(uri)
        .header("content-type", "application/json")
        .body(Body::from(body.to_string()))
        .unwrap();
    let resp = app.clone().oneshot(req).await.unwrap();
    let status = resp.status();
    let bytes = resp.into_body().collect().await.unwrap().to_bytes();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

#[test]
fn hides_opponent_card_ids() {
    let ev = json!({ "type": "cardDrawn", "playerId": "p1", "cardIds": ["c01", "c02"] });
    assert_eq!(
        filter_event_for(&ev, "p2").unwrap(),
        json!({ "type": "cardDrawn", "playerId": "p1", "count": 2 })
    );
    let mine = filter_event_for(&ev, "p1").unwrap();
    assert_eq!(mine["cardIds"], json!(["c01", "c02"]));
    assert_eq!(mine["count"], 2);
    let fused = json!({ "type": "cardsFused", "playerId": "p1", "cardIds": ["a", "b"], "cardId": "c", "from": "x", "to": "y" });
    assert_eq!(
        filter_event_for(&fused, "p2").unwrap(),
        json!({ "type": "cardsFused", "playerId": "p1" })
    );
    let other = json!({ "type": "turnStarted", "playerId": "p1", "turn": 1 });
    assert_eq!(filter_event_for(&other, "p2").unwrap(), other);
}

/// 忍者（stealth 付き）のイベントは、同じ陣地の人にしか送らない（js/game/visibility.js と同じ）
#[test]
fn hides_ninja_events_from_other_seats() {
    let ev = json!({ "type": "soldierMoved", "playerId": "p1", "soldierId": "s01", "roadId": "p1-p2#1", "from": 0, "to": 3, "stealth": "p1" });
    assert_eq!(filter_event_for(&ev, "p2"), None);
    assert_eq!(filter_event_for(&ev, "p1").unwrap(), ev);
    // Game が出す本物のイベント：暗殺者を出すと soldierDeployed に stealth が付く
    let ev = castlefield_core::events::GameEvent::Stealth {
        stealth: "p2".into(),
        event: Box::new(castlefield_core::events::GameEvent::SoldierDestroyed {
            player_id: "p2".into(),
            soldier_id: "s03".into(),
            reason: "killed".into(),
        }),
    };
    let v: Value = serde_json::from_str(&ev.to_json().to_json_string()).unwrap();
    assert_eq!(v["stealth"], "p2");
    assert_eq!(filter_event_for(&v, "p1"), None);
    assert!(filter_event_for(&v, "p2").is_some());
    // 城へのダメージ・カードを出したことは見える
    let castle = json!({ "type": "castleDamaged", "playerId": "p1", "amount": 8, "blocked": 0, "hp": 52, "sourceKind": "soldier" });
    assert!(filter_event_for(&castle, "p2").is_some());
}

#[tokio::test]
async fn tokens_are_unguessable_and_defense_is_defender_only() {
    let db = std::env::temp_dir().join(format!("cf_online_{}.redb", std::process::id()));
    let _ = std::fs::remove_file(&db);
    let app = build_router(create_state(&repo_root().join("data"), &db).unwrap(), None);

    let (_, a) = post(
        &app,
        "/api/join",
        json!({ "passphrase": "fix-room", "name": "A" }),
    )
    .await;
    let (_, b) = post(
        &app,
        "/api/join",
        json!({ "passphrase": "fix-room", "name": "B" }),
    )
    .await;
    let ta = a["token"].as_str().unwrap();
    let tb = b["token"].as_str().unwrap();
    assert_ne!(ta, tb);
    // 連番（cf_tok_1_p1 など）ではなく、32桁の16進
    for t in [ta, tb] {
        let hex = t.strip_prefix("cf_tok_").unwrap();
        assert_eq!(hex.len(), 32, "{t}");
        assert!(hex.chars().all(|c| c.is_ascii_hexdigit()));
    }
    assert!(
        post(
            &app,
            "/api/action",
            json!({ "token": "cf_tok_1_p1", "method": "endTurn" })
        )
        .await
        .0 == StatusCode::FORBIDDEN
    );

    // 攻撃を受けていないときは、だれも防御の操作を送れない
    for t in [ta, tb] {
        let (_, r) = post(
            &app,
            "/api/action",
            json!({ "token": t, "method": "passDefense", "args": [] }),
        )
        .await;
        assert_eq!(r["ok"], false, "{r}");
    }
    let _ = std::fs::remove_file(&db);
}

/// 先に入って待っている人にも、2人目が入って始まったあとの盤面（state）が届く。
/// 届かないと、画面が「対戦相手を待っています」のまま進まない
#[tokio::test]
async fn first_player_receives_started_state_when_second_joins() {
    let db = std::env::temp_dir().join(format!("cf_online_start_{}.redb", std::process::id()));
    let _ = std::fs::remove_file(&db);
    let app = build_router(create_state(&repo_root().join("data"), &db).unwrap(), None);

    let (_, a) = post(
        &app,
        "/api/join",
        json!({ "passphrase": "wait-room", "name": "A" }),
    )
    .await;
    assert_eq!(a["started"], false);
    let ta = a["token"].as_str().unwrap();
    let req = Request::builder()
        .uri(format!("/api/stream?token={ta}"))
        .body(Body::empty())
        .unwrap();
    let mut body = app.clone().oneshot(req).await.unwrap().into_body();

    let (_, b) = post(
        &app,
        "/api/join",
        json!({ "passphrase": "wait-room", "name": "B" }),
    )
    .await;
    assert_eq!(b["started"], true);

    let found = tokio::time::timeout(std::time::Duration::from_secs(5), async {
        let mut buf = String::new();
        while let Some(frame) = body.frame().await {
            if let Ok(data) = frame.unwrap().into_data() {
                buf.push_str(&String::from_utf8_lossy(&data));
            }
            for line in buf.lines() {
                let Some(json) = line.strip_prefix("data:") else {
                    continue;
                };
                let Ok(v) = serde_json::from_str::<Value>(json.trim()) else {
                    continue;
                };
                if v["kind"] == "state"
                    && v["state"]["phase"].as_str().is_some_and(|p| p != "ready")
                {
                    return true;
                }
            }
        }
        false
    })
    .await
    .unwrap_or(false);
    let _ = std::fs::remove_file(&db);
    assert!(found, "started state was not sent to the waiting player");
}

#[tokio::test]
async fn cpu_level_is_chosen_on_join() {
    let db = std::env::temp_dir().join(format!("cf_online_cpulv_{}.redb", std::process::id()));
    let _ = std::fs::remove_file(&db);
    let state = create_state(&repo_root().join("data"), &db).unwrap();
    let app = build_router(state.clone(), None);

    // 知らない強さは断る（部屋は作らない）
    let (_, bad) = post(
        &app,
        "/api/join",
        json!({ "passphrase": "lv-bad", "name": "A", "cpu": true, "cpuLevel": "insane" }),
    )
    .await;
    assert_eq!(bad["ok"], false);
    assert!(!state.rooms.read().unwrap().contains_key("lv-bad"));

    // 選んだ強さが部屋に入る。省略すると前からの "hard"
    for (pass, level, want) in [
        ("lv-easy", Some("easy"), "easy"),
        ("lv-normal", Some("normal"), "normal"),
        ("lv-none", None, "hard"),
    ] {
        let mut body = json!({ "passphrase": pass, "name": "A", "cpu": true });
        if let Some(l) = level {
            body["cpuLevel"] = json!(l);
        }
        let (_, r) = post(&app, "/api/join", body).await;
        assert_eq!(r["ok"], true, "{r}");
        assert_eq!(r["started"], true);
        let room = state.rooms.read().unwrap().get(pass).cloned().unwrap();
        assert_eq!(room.lock().unwrap().cpu_level, want);
    }
    let _ = std::fs::remove_file(&db);
}

async fn guest(app: &axum::Router, name: &str) -> Value {
    let (_, g) = post(app, "/api/account/guest", json!({ "name": name })).await;
    json!({ "userId": g["userId"], "secret": g["secret"] })
}

fn join_body(pass: &str, name: &str, who: Option<&Value>, cpu: bool) -> Value {
    let mut b = json!({ "passphrase": pass, "name": name, "cpu": cpu });
    if let Some(w) = who {
        b["userId"] = w["userId"].clone();
        b["secret"] = w["secret"].clone();
    }
    b
}

/// 手番の人がターンを終えるのを n 回くり返し、そのあと loser の席が降参する
async fn play_and_surrender(
    app: &axum::Router,
    tokens: &std::collections::HashMap<String, String>,
    turns: usize,
    loser: &str,
) {
    // マリガン：全員が引き直さずに始める（マリガンがない・済んだときは断られるだけ）
    for t in tokens.values() {
        post(
            app,
            "/api/action",
            json!({ "token": t, "method": "mulligan", "args": [[]] }),
        )
        .await;
    }
    for _ in 0..turns {
        let any = tokens.values().next().unwrap();
        let (_, st) = post(
            app,
            "/api/action",
            json!({ "token": any, "method": "getState" }),
        )
        .await;
        let cur = st["state"]["currentPlayer"].as_str().unwrap().to_string();
        let Some(t) = tokens.get(&cur) else { break };
        let (_, r) = post(
            app,
            "/api/action",
            json!({ "token": t, "method": "endTurn" }),
        )
        .await;
        assert_eq!(r["result"]["ok"], true, "{r}");
    }
    let (_, r) = post(
        app,
        "/api/action",
        json!({ "token": tokens[loser], "method": "surrender" }),
    )
    .await;
    assert_eq!(r["result"]["ok"], true, "{r}");
}

async fn xp_of(app: &axum::Router, who: &Value) -> Value {
    post(app, "/api/progress", who.clone()).await.1
}

#[tokio::test]
async fn server_decided_matches_give_xp_and_level_rewards() {
    let db = std::env::temp_dir().join(format!("cf_online_xp_{}.redb", std::process::id()));
    let _ = std::fs::remove_file(&db);
    let app = build_router(create_state(&repo_root().join("data"), &db).unwrap(), None);
    let a = guest(&app, "A").await;
    let b = guest(&app, "B").await;

    // 人どうし・4手番以上：勝ち 20+15、負け 20
    let round = |pass: &'static str| {
        let app = app.clone();
        let (a, b) = (a.clone(), b.clone());
        async move {
            let (_, ja) = post(&app, "/api/join", join_body(pass, "A", Some(&a), false)).await;
            let (_, jb) = post(&app, "/api/join", join_body(pass, "B", Some(&b), false)).await;
            let mut tokens = std::collections::HashMap::new();
            tokens.insert(
                ja["playerId"].as_str().unwrap().to_string(),
                ja["token"].as_str().unwrap().to_string(),
            );
            tokens.insert(
                jb["playerId"].as_str().unwrap().to_string(),
                jb["token"].as_str().unwrap().to_string(),
            );
            (tokens, jb["playerId"].as_str().unwrap().to_string())
        }
    };
    let (tokens, seat_b) = round("xp-1").await;
    play_and_surrender(&app, &tokens, 4, &seat_b).await;
    assert_eq!(xp_of(&app, &a).await["xp"], 35);
    assert_eq!(xp_of(&app, &b).await["xp"], 20);

    // すぐ終わった試合（turn が minTurns の4に届かない：2回ターンを終えると turn は3）は0
    let (tokens, seat_b) = round("xp-2").await;
    play_and_surrender(&app, &tokens, 2, &seat_b).await;
    assert_eq!(xp_of(&app, &a).await["xp"], 35);

    // もう1回勝つと 70 でレベル2。レベル報酬を受け取れる（1回だけ）
    let (tokens, seat_b) = round("xp-3").await;
    play_and_surrender(&app, &tokens, 5, &seat_b).await;
    let p = xp_of(&app, &a).await;
    assert_eq!(p["xp"], 70);
    assert_eq!(p["level"], 2);
    assert_eq!(p["title"], "見習い兵");
    assert_eq!(p["rewards"], json!([{ "level": 2, "coins": 20 }]));
    let before = p["coins"].as_i64().unwrap();
    let c = post(&app, "/api/progress/claim", a.clone()).await.1;
    assert_eq!(c["ok"], true, "{c}");
    assert_eq!(c["coinsGained"], 20);
    assert_eq!(c["coins"].as_i64().unwrap(), before + 20);
    let again = post(&app, "/api/progress/claim", with_level(&a, 2)).await.1;
    assert_eq!(again["reason"], "もう受け取っています");
    let early = post(&app, "/api/progress/claim", with_level(&a, 3)).await.1;
    assert_eq!(early["reason"], "まだ受け取れません");

    // CPU が相手：0.5倍（負けて 20×0.5＝10）
    let b_before = xp_of(&app, &b).await["xp"].as_u64().unwrap();
    assert_eq!(b_before, 40, "負け2回（すぐ終わった試合は0）");
    let (_, jc) = post(&app, "/api/join", join_body("xp-cpu", "B", Some(&b), true)).await;
    let mut tokens = std::collections::HashMap::new();
    tokens.insert(
        jc["playerId"].as_str().unwrap().to_string(),
        jc["token"].as_str().unwrap().to_string(),
    );
    let seat = jc["playerId"].as_str().unwrap().to_string();
    post(
        &app,
        "/api/action",
        json!({ "token": tokens[&seat], "method": "mulligan", "args": [[]] }),
    )
    .await;
    // turn が4になるまで進める（CPU の攻撃で防御を聞かれたら受ける）
    for _ in 0..30 {
        let (_, st) = post(
            &app,
            "/api/action",
            json!({ "token": tokens[&seat], "method": "getState" }),
        )
        .await;
        let s = &st["state"];
        if s["phase"] == "gameOver" || s["turn"].as_u64().unwrap() >= 4 {
            break;
        }
        if s["phase"] == "defend" && s["defense"]["defenderId"] == json!(seat) {
            post(
                &app,
                "/api/action",
                json!({ "token": tokens[&seat], "method": "passDefense" }),
            )
            .await;
        } else if s["currentPlayer"] == json!(seat) && s["phase"] == "main" {
            post(
                &app,
                "/api/action",
                json!({ "token": tokens[&seat], "method": "endTurn" }),
            )
            .await;
        }
    }
    let (_, st) = post(
        &app,
        "/api/action",
        json!({ "token": tokens[&seat], "method": "getState" }),
    )
    .await;
    let enough = st["state"]["turn"].as_u64().unwrap() >= 4;
    post(
        &app,
        "/api/action",
        json!({ "token": tokens[&seat], "method": "surrender" }),
    )
    .await;
    let gained = xp_of(&app, &b).await["xp"].as_u64().unwrap() - b_before;
    assert!(
        enough,
        "CPU 戦が4手番まで進んでいない（テストの作りを見直す）"
    );
    assert_eq!(gained, 10, "CPU 相手は 0.5 倍（負けて 20×0.5）");

    // 同じアカウントが2つの席にいる試合は数えない
    let (_, j1) = post(
        &app,
        "/api/join",
        join_body("xp-self", "A", Some(&a), false),
    )
    .await;
    let (_, j2) = post(
        &app,
        "/api/join",
        join_body("xp-self", "A2", Some(&a), false),
    )
    .await;
    let mut tokens = std::collections::HashMap::new();
    tokens.insert(
        j1["playerId"].as_str().unwrap().to_string(),
        j1["token"].as_str().unwrap().to_string(),
    );
    tokens.insert(
        j2["playerId"].as_str().unwrap().to_string(),
        j2["token"].as_str().unwrap().to_string(),
    );
    play_and_surrender(&app, &tokens, 5, j2["playerId"].as_str().unwrap()).await;
    assert_eq!(xp_of(&app, &a).await["xp"], 70);
    let _ = std::fs::remove_file(&db);
}

fn with_level(who: &Value, level: u32) -> Value {
    let mut v = who.clone();
    v["level"] = json!(level);
    v
}

#[tokio::test]
async fn equipped_cosmetics_are_sent_to_the_room_when_the_match_starts() {
    let db = std::env::temp_dir().join(format!("cf_online_cosm_{}.redb", std::process::id()));
    let _ = std::fs::remove_file(&db);
    let state = create_state(&repo_root().join("data"), &db).unwrap();
    let app = build_router(state.clone(), None);
    let a = guest(&app, "A").await;
    let b = guest(&app, "B").await;
    let with = |who: &Value, extra: Value| {
        let mut v = who.clone();
        for (k, x) in extra.as_object().unwrap() {
            v[k] = x.clone();
        }
        v
    };
    assert_eq!(
        post(
            &app,
            "/api/economy/buy",
            with(&a, json!({ "itemId": "castle_crimson" }))
        )
        .await
        .1["ok"],
        true
    );
    assert_eq!(
        post(
            &app,
            "/api/collection/equip",
            with(&a, json!({ "slot": "castle", "itemId": "castle_crimson" }))
        )
        .await
        .1["ok"],
        true
    );

    let (_, ja) = post(
        &app,
        "/api/join",
        join_body("cosm-room", "A", Some(&a), false),
    )
    .await;
    post(
        &app,
        "/api/join",
        join_body("cosm-room", "B", Some(&b), false),
    )
    .await;
    let seat_a = ja["playerId"].as_str().unwrap().to_string();
    let room = state
        .rooms
        .read()
        .unwrap()
        .get("cosm-room")
        .cloned()
        .unwrap();
    let room = room.lock().unwrap();
    let msg = room
        .ring
        .iter()
        .filter_map(|m| m.event.clone())
        .find(|ev| ev["type"] == "seatCosmetics")
        .expect("seatCosmetics が流れていない");
    assert_eq!(msg["seats"][&seat_a], json!({ "castle": "castle_crimson" }));
    let seat_b = if seat_a == "p1" { "p2" } else { "p1" };
    assert_eq!(msg["seats"][seat_b], json!({}), "何も付けていない人は空");
    drop(room);
    let _ = std::fs::remove_file(&db);
}

#[tokio::test]
async fn server_counts_period_missions_and_pays_once() {
    use std::sync::atomic::{AtomicI64, Ordering};
    use std::sync::Arc;
    let db = std::env::temp_dir().join(format!("cf_online_missions_{}.redb", std::process::id()));
    let _ = std::fs::remove_file(&db);
    // 2026-11-30（月曜）12:00 JST
    let clock = Arc::new(AtomicI64::new(1_796_007_600_000));
    let c = clock.clone();
    let state = castlefield_server::create_state_with_clock(
        &repo_root().join("data"),
        &db,
        Arc::new(move || c.load(Ordering::SeqCst)),
    )
    .unwrap();
    let app = build_router(state, None);
    let a = guest(&app, "A").await;
    let b = guest(&app, "B").await;

    let m = post(&app, "/api/missions", a.clone()).await.1;
    assert_eq!(m["ok"], true, "{m}");
    assert_eq!(m["daily"]["key"], "2026-11-30");
    assert_eq!(m["weekly"]["key"], "w2026-11-30");
    assert_eq!(m["daily"]["missions"].as_array().unwrap().len(), 3);
    let w_play = |v: &Value| {
        v["weekly"]["missions"]
            .as_array()
            .unwrap()
            .iter()
            .find(|x| x["id"] == "w_play")
            .cloned()
            .unwrap()
    };
    assert_eq!(w_play(&m)["progress"], 0);

    // 達成していないものは受け取れない・画面からの申告の口はない
    let with = |who: &Value, id: &str| {
        let mut v = who.clone();
        v["missionId"] = json!(id);
        v
    };
    let r = post(&app, "/api/missions/claim", with(&a, "w_play"))
        .await
        .1;
    assert_eq!(r["reason"], "まだ達成していません");
    let r = post(&app, "/api/missions/claim", with(&a, "nope")).await.1;
    assert_eq!(r["reason"], "そのミッションはありません");

    // 合言葉の部屋で5試合（A が勝つ）。すぐ終わった試合でも数える
    for i in 0..5 {
        let pass = format!("mi-{i}");
        let (_, ja) = post(&app, "/api/join", join_body(&pass, "A", Some(&a), false)).await;
        let (_, jb) = post(&app, "/api/join", join_body(&pass, "B", Some(&b), false)).await;
        let mut tokens = std::collections::HashMap::new();
        for j in [&ja, &jb] {
            tokens.insert(
                j["playerId"].as_str().unwrap().to_string(),
                j["token"].as_str().unwrap().to_string(),
            );
        }
        play_and_surrender(&app, &tokens, 1, jb["playerId"].as_str().unwrap()).await;
    }
    let m = post(&app, "/api/missions", a.clone()).await.1;
    assert_eq!(w_play(&m)["progress"], 5);
    assert_eq!(w_play(&m)["completed"], true);
    let w_win = m["weekly"]["missions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|x| x["id"] == "w_win")
        .cloned()
        .unwrap();
    assert_eq!(w_win["progress"], 3, "目標で止まる");
    let mb = post(&app, "/api/missions", b.clone()).await.1;
    assert_eq!(w_play(&mb)["progress"], 5);
    let b_win = mb["weekly"]["missions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|x| x["id"] == "w_win")
        .cloned()
        .unwrap();
    assert_eq!(b_win["progress"], 0, "負けた人の勝利は数えない");

    // ホームの札：達成していて受け取っていない数
    let claimable = ["daily", "weekly", "season"]
        .iter()
        .flat_map(|k| m[*k]["missions"].as_array().unwrap().clone())
        .filter(|x| x["completed"] == true && x["claimed"] == false)
        .count();
    assert!(claimable >= 2, "w_play・w_win は達成している");
    let h = post(&app, "/api/home", a.clone()).await.1;
    assert_eq!(h["missionsClaimable"], json!(claimable));

    // 受け取りは1回だけ
    let r = post(&app, "/api/missions/claim", with(&a, "w_play"))
        .await
        .1;
    assert_eq!(r["ok"], true, "{r}");
    assert_eq!(r["granted"], 120);
    let r2 = post(&app, "/api/missions/claim", with(&a, "w_play"))
        .await
        .1;
    assert_eq!(r2["reason"], "もう受け取っています");
    let h = post(&app, "/api/home", a.clone()).await.1;
    assert_eq!(h["missionsClaimable"], json!(claimable - 1));

    // 次の日：デイリーの鍵が変わり、ウィークリーはそのまま
    clock.fetch_add(24 * 3600 * 1000, Ordering::SeqCst);
    let m = post(&app, "/api/missions", a.clone()).await.1;
    assert_eq!(m["daily"]["key"], "2026-12-01");
    assert_eq!(m["weekly"]["key"], "w2026-11-30");
    assert_eq!(w_play(&m)["claimed"], true);
    // 次の週：ウィークリーは0から
    clock.fetch_add(7 * 24 * 3600 * 1000, Ordering::SeqCst);
    let m = post(&app, "/api/missions", a.clone()).await.1;
    assert_eq!(m["weekly"]["key"], "w2026-12-07");
    assert_eq!(w_play(&m)["progress"], 0);
    let _ = std::fs::remove_file(&db);
}

#[tokio::test]
async fn idle_rooms_are_recreated_or_removed_and_old_tokens_stop_working() {
    use std::sync::atomic::{AtomicI64, Ordering};
    use std::sync::Arc;
    let db = std::env::temp_dir().join(format!("cf_online_cleanup_{}.redb", std::process::id()));
    let _ = std::fs::remove_file(&db);
    let clock = Arc::new(AtomicI64::new(1_796_007_600_000));
    let c = clock.clone();
    let state = castlefield_server::create_state_with_clock(
        &repo_root().join("data"),
        &db,
        Arc::new(move || c.load(Ordering::SeqCst)),
    )
    .unwrap();
    let app = build_router(state.clone(), None);
    let tick = |ms: i64| clock.fetch_add(ms, Ordering::SeqCst);
    let get_state = |tok: &str| json!({ "token": tok, "method": "getState" });

    // 1. 決着した部屋：30秒だれもつないでいなければ、同じ合言葉で新しい部屋になる。古い鍵は使えない
    let (_, ja) = post(&app, "/api/join", join_body("cl-done", "A", None, false)).await;
    let (_, jb) = post(&app, "/api/join", join_body("cl-done", "B", None, false)).await;
    let mut tokens = std::collections::HashMap::new();
    for j in [&ja, &jb] {
        tokens.insert(
            j["playerId"].as_str().unwrap().to_string(),
            j["token"].as_str().unwrap().to_string(),
        );
    }
    play_and_surrender(&app, &tokens, 1, jb["playerId"].as_str().unwrap()).await;
    let full = post(&app, "/api/join", join_body("cl-done", "C", None, false))
        .await
        .1;
    assert_eq!(
        full["reason"], "部屋が満員です",
        "決着してすぐは作り直さない"
    );
    tick(31_000);
    let jc = post(&app, "/api/join", join_body("cl-done", "C", None, false))
        .await
        .1;
    assert_eq!(jc["ok"], true, "{jc}");
    assert_eq!(jc["playerId"], "p1");
    assert_eq!(jc["started"], false);
    let (code, old) = post(
        &app,
        "/api/action",
        get_state(ja["token"].as_str().unwrap()),
    )
    .await;
    assert_eq!(code, StatusCode::FORBIDDEN, "{old}");
    let (_, now) = post(
        &app,
        "/api/action",
        get_state(jc["token"].as_str().unwrap()),
    )
    .await;
    assert!(now["state"].is_object(), "{now}");

    // 2. 試合中の部屋は、30秒だれもいなくても作り直さない（つなぎ直しを待つ）。30分で消える
    let (_, ja) = post(&app, "/api/join", join_body("cl-live", "A", None, false)).await;
    post(&app, "/api/join", join_body("cl-live", "B", None, false)).await;
    tick(60_000);
    let full = post(&app, "/api/join", join_body("cl-live", "C", None, false))
        .await
        .1;
    assert_eq!(full["reason"], "部屋が満員です");
    // 操作すると時計が戻る
    tick(29 * 60_000);
    post(
        &app,
        "/api/action",
        get_state(ja["token"].as_str().unwrap()),
    )
    .await;
    tick(29 * 60_000);
    let full = post(&app, "/api/join", join_body("cl-live", "C", None, false))
        .await
        .1;
    assert_eq!(
        full["reason"], "部屋が満員です",
        "最後の操作から30分たっていない"
    );
    tick(2 * 60_000);
    let jc = post(&app, "/api/join", join_body("cl-live", "C", None, false))
        .await
        .1;
    assert_eq!(jc["ok"], true, "{jc}");
    assert_eq!(jc["playerId"], "p1");
    assert!(
        !state.rooms.read().unwrap().contains_key("cl-done"),
        "30分だれもいない部屋は、ほかの人が入るときに消える"
    );

    // 3. 部屋は1000まで
    let room = state.rooms.read().unwrap().get("cl-live").cloned().unwrap();
    {
        let mut rooms = state.rooms.write().unwrap();
        for i in 0..castlefield_server::MAX_ROOMS {
            rooms.insert(format!("filler-{i}"), room.clone());
        }
    }
    let r = post(&app, "/api/join", join_body("cl-new", "D", None, false))
        .await
        .1;
    assert_eq!(
        r["reason"],
        "部屋がいっぱいです。少し待ってから入ってください"
    );
    let _ = std::fs::remove_file(&db);
}

#[tokio::test]
async fn passphrase_and_name_lengths_follow_the_spec() {
    let db = std::env::temp_dir().join(format!("cf_online_len_{}.redb", std::process::id()));
    let _ = std::fs::remove_file(&db);
    let state = create_state(&repo_root().join("data"), &db).unwrap();
    let app = build_router(state.clone(), None);
    let long = "あ".repeat(33);
    let (code, r) = post(&app, "/api/join", join_body(&long, "A", None, false)).await;
    assert_eq!(code, StatusCode::BAD_REQUEST);
    assert_eq!(
        r["reason"],
        "合言葉は1〜32文字にしてください（改行などは使えません）"
    );
    let (code, _) = post(&app, "/api/join", join_body("a\nb", "A", None, false)).await;
    assert_eq!(code, StatusCode::BAD_REQUEST);
    let ok32 = "い".repeat(32);
    let (_, r) = post(&app, "/api/join", join_body(&ok32, "A", None, false)).await;
    assert_eq!(r["ok"], true, "32文字は入れる");

    // 表示名：17文字以上は16文字で切る。制御文字は空白、空白だけなら「プレイヤーN」
    let name = "1234567890abcdefXYZ";
    post(&app, "/api/join", join_body("len-name", name, None, false)).await;
    post(
        &app,
        "/api/join",
        join_body("len-name", " \t ", None, false),
    )
    .await;
    let room = state
        .rooms
        .read()
        .unwrap()
        .get("len-name")
        .cloned()
        .unwrap();
    let room = room.lock().unwrap();
    assert_eq!(room.seats["p1"], "1234567890abcdef");
    assert_eq!(room.seats["p2"], "プレイヤー2");
    drop(room);
    let _ = std::fs::remove_file(&db);
}

async fn post_raw(app: &axum::Router, uri: &str, body: String) -> (StatusCode, Value) {
    let req = Request::builder()
        .method("POST")
        .uri(uri)
        .header("content-type", "application/json")
        .body(Body::from(body))
        .unwrap();
    let res = app.clone().oneshot(req).await.unwrap();
    let code = res.status();
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    (code, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
}

#[tokio::test]
async fn oversized_or_broken_bodies_get_json_errors() {
    let db = std::env::temp_dir().join(format!("cf_online_body_{}.redb", std::process::id()));
    let _ = std::fs::remove_file(&db);
    let app = build_router(create_state(&repo_root().join("data"), &db).unwrap(), None);
    // 16KB を超える本文は 413
    let big = json!({ "token": "x", "method": "chat", "args": [{ "text": "あ".repeat(6000) }] })
        .to_string();
    assert!(big.len() > 16 * 1024);
    let (code, r) = post_raw(&app, "/api/action", big).await;
    assert_eq!(code, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(
        r,
        json!({ "ok": false, "reason": "送る内容が大きすぎます" })
    );
    // 壊れた JSON・形の違う本文は 400
    let (code, r) = post_raw(&app, "/api/action", "{ broken".into()).await;
    assert_eq!(code, StatusCode::BAD_REQUEST);
    assert_eq!(r["ok"], false);
    let (code, r) = post_raw(&app, "/api/join", "{}".into()).await;
    assert_eq!(code, StatusCode::BAD_REQUEST, "合言葉がない");
    assert_eq!(r["reason"], "送る内容の形が違います");
    // API が自分で返す JSON の 400 はそのまま
    let (code, r) = post(&app, "/api/join", json!({ "passphrase": "  " })).await;
    assert_eq!(code, StatusCode::BAD_REQUEST);
    assert_eq!(r["reason"], "合言葉を入力してください");
    // デッキの保存は 64KB まで受け取る（鍵が違うので本人確認で断られる＝大きさでは断られない）
    let deck =
        json!({ "userId": "nobody", "secret": "x", "pad": "a".repeat(30 * 1024) }).to_string();
    let (code, _) = post_raw(&app, "/api/decks/put", deck).await;
    assert_ne!(code, StatusCode::PAYLOAD_TOO_LARGE);
    let _ = std::fs::remove_file(&db);
}

#[tokio::test]
async fn playing_an_opponents_card_id_gives_the_same_reason_as_a_missing_card() {
    let db = std::env::temp_dir().join(format!("cf_online_hide_{}.redb", std::process::id()));
    let _ = std::fs::remove_file(&db);
    let app = build_router(create_state(&repo_root().join("data"), &db).unwrap(), None);
    let (_, ja) = post(&app, "/api/join", join_body("hide-ids", "A", None, false)).await;
    let (_, jb) = post(&app, "/api/join", join_body("hide-ids", "B", None, false)).await;
    let mut tokens = std::collections::HashMap::new();
    for j in [&ja, &jb] {
        tokens.insert(
            j["playerId"].as_str().unwrap().to_string(),
            j["token"].as_str().unwrap().to_string(),
        );
    }
    // マリガンがあれば、2人とも戻さずに始める
    for t in tokens.values() {
        post(
            &app,
            "/api/action",
            json!({ "token": t, "method": "mulligan", "args": [[]] }),
        )
        .await;
    }
    let st = post(
        &app,
        "/api/action",
        json!({ "token": ja["token"], "method": "getState" }),
    )
    .await
    .1;
    let cur = st["state"]["currentPlayer"].as_str().unwrap().to_string();
    let other = if cur == "p1" { "p2" } else { "p1" };
    let other_view = post(
        &app,
        "/api/action",
        json!({ "token": tokens[other], "method": "getState" }),
    )
    .await
    .1;
    let their_card = other_view["state"]["players"][other]["hand"][0]["cardId"]
        .as_str()
        .unwrap()
        .to_string();
    let r1 = post(
        &app,
        "/api/action",
        json!({ "token": tokens[&cur], "method": "playCard", "args": [their_card] }),
    )
    .await
    .1;
    let r2 = post(
        &app,
        "/api/action",
        json!({ "token": tokens[&cur], "method": "playCard", "args": ["c999"] }),
    )
    .await
    .1;
    assert_eq!(
        r1["result"]["reason"], "そのカードは手札にありません",
        "{r1}"
    );
    assert_eq!(r1["result"]["reason"], r2["result"]["reason"]);
    let _ = std::fs::remove_file(&db);
}

#[tokio::test]
async fn start_waits_for_the_second_player() {
    let db = std::env::temp_dir().join(format!("cf_online_start_{}.redb", std::process::id()));
    let _ = std::fs::remove_file(&db);
    let app = build_router(create_state(&repo_root().join("data"), &db).unwrap(), None);
    let (_, ja) = post(
        &app,
        "/api/join",
        join_body("start-alone", "A", None, false),
    )
    .await;
    let r = post(
        &app,
        "/api/action",
        json!({ "token": ja["token"], "method": "start" }),
    )
    .await
    .1;
    assert_eq!(r["result"]["reason"], "対戦相手を待っています", "{r}");
    assert_eq!(r["state"]["phase"], "ready");
    let (_, jb) = post(
        &app,
        "/api/join",
        join_body("start-alone", "B", None, false),
    )
    .await;
    assert_eq!(jb["started"], true, "2人目が入ると始まる");
    let _ = std::fs::remove_file(&db);
}

#[tokio::test]
async fn leaving_a_room_is_final_and_the_passphrase_gives_a_new_room() {
    let db = std::env::temp_dir().join(format!("cf_online_leave_{}.redb", std::process::id()));
    let _ = std::fs::remove_file(&db);
    let state = create_state(&repo_root().join("data"), &db).unwrap();
    let app = build_router(state.clone(), None);
    let act = |tok: &Value, method: &str| json!({ "token": tok, "method": method });

    // 始まる前に出ると、席ごと消える（次に入った人がその席に座る）
    let (_, ja) = post(
        &app,
        "/api/join",
        join_body("leave-ready", "A", None, false),
    )
    .await;
    let r = post(&app, "/api/action", act(&ja["token"], "leave"))
        .await
        .1;
    assert_eq!(r["result"]["ok"], true, "{r}");
    let (code, _) = post(&app, "/api/action", act(&ja["token"], "getState")).await;
    assert_eq!(code, StatusCode::FORBIDDEN, "出た人の鍵はもう使えない");
    let (_, jb) = post(
        &app,
        "/api/join",
        join_body("leave-ready", "B", None, false),
    )
    .await;
    assert_eq!(jb["playerId"], "p1");
    assert_eq!(jb["started"], false);

    // 決着したあとに出る：相手に知らされ、「もう1回」はできない。同じ合言葉で入るとすぐ新しい部屋
    let (_, ja) = post(&app, "/api/join", join_body("leave-done", "A", None, false)).await;
    let (_, jb) = post(&app, "/api/join", join_body("leave-done", "B", None, false)).await;
    let mut tokens = std::collections::HashMap::new();
    for j in [&ja, &jb] {
        tokens.insert(
            j["playerId"].as_str().unwrap().to_string(),
            j["token"].as_str().unwrap().to_string(),
        );
    }
    play_and_surrender(&app, &tokens, 1, jb["playerId"].as_str().unwrap()).await;
    let r = post(&app, "/api/action", act(&ja["token"], "leave"))
        .await
        .1;
    assert_eq!(r["result"]["ok"], true, "{r}");
    {
        let room = state
            .rooms
            .read()
            .unwrap()
            .get("leave-done")
            .cloned()
            .unwrap();
        let room = room.lock().unwrap();
        let left = room
            .ring
            .iter()
            .filter_map(|m| m.event.clone())
            .find(|e| e["type"] == "seatLeft")
            .expect("seatLeft が流れていない");
        assert_eq!(left["playerId"], ja["playerId"]);
    }
    let r = post(&app, "/api/action", act(&jb["token"], "rematch"))
        .await
        .1;
    assert_eq!(
        r["result"]["reason"],
        "部屋を出た人がいるので、もう1回はできません（同じ合言葉で入ると新しい部屋になります）"
    );
    let (_, jc) = post(&app, "/api/join", join_body("leave-done", "C", None, false)).await;
    assert_eq!(jc["ok"], true, "{jc}");
    assert_eq!(jc["playerId"], "p1");
    assert_eq!(jc["started"], false, "新しい部屋");
    let _ = std::fs::remove_file(&db);
}

#[tokio::test]
async fn account_apis_are_rate_limited_per_ip_but_games_are_not() {
    use axum::extract::ConnectInfo;
    use std::net::SocketAddr;
    let db = std::env::temp_dir().join(format!("cf_online_rl_{}.redb", std::process::id()));
    let _ = std::fs::remove_file(&db);
    let app = build_router(create_state(&repo_root().join("data"), &db).unwrap(), None);
    let from = |ip: [u8; 4], uri: &str, body: Value| {
        let mut req = Request::builder()
            .method("POST")
            .uri(uri)
            .header("content-type", "application/json")
            .body(Body::from(body.to_string()))
            .unwrap();
        req.extensions_mut()
            .insert(ConnectInfo(SocketAddr::from((ip, 40000))));
        req
    };
    // ゲストを作る（認証系）は、同じ IP から1分に30回まで
    for i in 0..30 {
        let res = app
            .clone()
            .oneshot(from(
                [198, 51, 100, 1],
                "/api/account/guest",
                json!({ "name": format!("g{i}") }),
            ))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
    }
    let res = app
        .clone()
        .oneshot(from(
            [198, 51, 100, 1],
            "/api/account/guest",
            json!({ "name": "x" }),
        ))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::TOO_MANY_REQUESTS);
    assert!(res.headers().get("retry-after").is_some());
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    let v: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(v["reason"], "操作が多すぎます。少し待ってください");
    // 別の IP は別に数える
    let res = app
        .clone()
        .oneshot(from(
            [198, 51, 100, 2],
            "/api/account/guest",
            json!({ "name": "y" }),
        ))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    // 対戦の操作は数えない
    let res = app
        .clone()
        .oneshot(from(
            [198, 51, 100, 1],
            "/api/join",
            join_body("rl-room", "A", None, false),
        ))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let _ = std::fs::remove_file(&db);
}

#[tokio::test]
async fn metrics_are_only_for_localhost_without_a_token() {
    use axum::extract::ConnectInfo;
    use std::net::SocketAddr;
    let db = std::env::temp_dir().join(format!("cf_online_metrics_{}.redb", std::process::id()));
    let _ = std::fs::remove_file(&db);
    let app = build_router(create_state(&repo_root().join("data"), &db).unwrap(), None);
    let get = |ip: [u8; 4]| {
        let mut req = Request::builder()
            .uri("/metrics")
            .body(Body::empty())
            .unwrap();
        req.extensions_mut()
            .insert(ConnectInfo(SocketAddr::from((ip, 40000))));
        req
    };
    let res = app.clone().oneshot(get([127, 0, 0, 1])).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let body =
        String::from_utf8(res.into_body().collect().await.unwrap().to_bytes().to_vec()).unwrap();
    assert!(body.contains("castlefield_rooms"), "{body}");
    assert!(body.contains("castlefield_ranked_queue"), "{body}");
    let res = app.clone().oneshot(get([203, 0, 113, 9])).await.unwrap();
    assert_eq!(res.status(), StatusCode::FORBIDDEN, "外からは読めない");
    let no_ip = Request::builder()
        .uri("/metrics")
        .body(Body::empty())
        .unwrap();
    let res = app.clone().oneshot(no_ip).await.unwrap();
    assert_eq!(
        res.status(),
        StatusCode::FORBIDDEN,
        "相手が分からないときも読めない"
    );
    let _ = std::fs::remove_file(&db);
}

#[test]
fn metrics_token_and_proxy_rules() {
    use axum::extract::ConnectInfo;
    use castlefield_server::metrics_allowed;
    use std::net::SocketAddr;
    let req = |auth: Option<&str>, fwd: bool| {
        let mut b = Request::builder().uri("/metrics");
        if let Some(a) = auth {
            b = b.header("authorization", a);
        }
        if fwd {
            b = b.header("x-forwarded-for", "203.0.113.7");
        }
        let mut r = b.body(Body::empty()).unwrap();
        r.extensions_mut()
            .insert(ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 1))));
        r
    };
    assert!(metrics_allowed(
        &req(Some("Bearer s3cret"), false),
        Some("s3cret"),
        false
    ));
    assert!(!metrics_allowed(
        &req(Some("Bearer wrong!"), false),
        Some("s3cret"),
        false
    ));
    assert!(
        !metrics_allowed(&req(None, false), Some("s3cret"), false),
        "鍵があれば localhost でも要る"
    );
    assert!(metrics_allowed(&req(None, true), None, false));
    assert!(
        !metrics_allowed(&req(None, true), None, true),
        "プロキシの後ろでは外から来たもの"
    );
}
