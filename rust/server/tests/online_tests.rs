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
