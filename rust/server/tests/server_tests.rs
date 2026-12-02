use std::path::PathBuf;

use axum::body::Body;
use axum::http::{Request, StatusCode};
use castlefield_server::{build_router, create_state};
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

async fn json_req(
    app: &axum::Router,
    method: &str,
    uri: &str,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let req = Request::builder()
        .method(method)
        .uri(uri)
        .header("content-type", "application/json")
        .body(match body {
            Some(b) => Body::from(b.to_string()),
            None => Body::empty(),
        })
        .unwrap();
    let resp = app.clone().oneshot(req).await.unwrap();
    let status = resp.status();
    let bytes = resp.into_body().collect().await.unwrap().to_bytes();
    let val: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    (status, val)
}

#[tokio::test]
async fn health_room_action_and_economy_persistence_work() {
    let root = repo_root();
    let tmp_db = std::env::temp_dir().join(format!("cf_server_test_{}.redb", std::process::id()));
    let _ = std::fs::remove_file(&tmp_db);
    let state = create_state(&root.join("data"), &tmp_db).unwrap();
    let app = build_router(state, None);

    let (st, body) = json_req(&app, "GET", "/healthz", None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(body["ok"], true);

    let (st, rdy) = json_req(&app, "GET", "/readyz", None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(rdy["ok"], true);

    let (st, join) = json_req(
        &app,
        "POST",
        "/api/join",
        Some(json!({ "passphrase": "rust-room-1", "name": "Tester", "cpu": true })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(join["ok"], true);
    assert_eq!(join["playerId"], "p1");
    let token = join["token"].as_str().unwrap().to_string();

    // 最初の手札：CPU はもう選んでいる。人は引き直さずに始める
    let (_, m) = json_req(
        &app,
        "POST",
        "/api/action",
        Some(json!({ "token": token, "method": "mulligan", "args": [[]] })),
    )
    .await;
    assert_eq!(m["result"]["ok"], true, "{m}");
    // 先攻はコイントスで決まる。CPU が先攻なら、CPU の攻撃を防御しないで受けてから自分の番を終える
    let mut act = json!(null);
    for _ in 0..20 {
        let (_, g) = json_req(
            &app,
            "POST",
            "/api/action",
            Some(json!({ "token": token, "method": "getState", "args": [] })),
        )
        .await;
        let method = if g["state"]["phase"] == "defend" {
            "passDefense"
        } else {
            "endTurn"
        };
        let (st, a) = json_req(
            &app,
            "POST",
            "/api/action",
            Some(json!({ "token": token, "method": method, "args": [] })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        act = a;
        if method == "endTurn" && act["result"]["ok"] == true {
            break;
        }
    }
    assert_eq!(act["result"]["ok"], true, "{act}");
    assert!(act["state"]["turn"].as_u64().unwrap() >= 3);

    // ガチャ・ショップは本人確認が要る（user を名乗るだけでは動かない）
    let (st, bad) = json_req(
        &app,
        "POST",
        "/api/economy/gacha",
        Some(json!({ "user": "tester1", "count": 10 })),
    )
    .await;
    assert_ne!(st, StatusCode::OK, "{bad}");
    let (_, g) = json_req(
        &app,
        "POST",
        "/api/account/guest",
        Some(json!({ "name": "Tester" })),
    )
    .await;
    let (uid, secret) = (g["userId"].clone(), g["secret"].clone());
    let (st, wrong) = json_req(
        &app,
        "POST",
        "/api/economy/buy",
        Some(json!({ "userId": uid, "secret": "x", "itemId": "unit_crimson" })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN, "{wrong}");

    let (st, gacha) = json_req(
        &app,
        "POST",
        "/api/economy/gacha",
        Some(json!({ "userId": uid, "secret": secret, "count": 10 })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(gacha["ok"], true);
    assert_eq!(gacha["results"].as_array().unwrap().len(), 10);
    assert_eq!(gacha["profile"]["coins"], 1500);

    // ガチャで引いていない、値段のある品を買う（ガチャの乱数しだいで同じ品を引くことがあるため）
    let shop: Value =
        serde_json::from_str(&std::fs::read_to_string(root.join("data/shop.json")).unwrap())
            .unwrap();
    let owned = gacha["profile"]["ownedSkins"].as_array().unwrap().clone();
    let (item, price) = shop["items"]
        .as_object()
        .unwrap()
        .iter()
        .filter(|(id, it)| {
            it["price"].as_i64().is_some_and(|p| p <= 1500) && !owned.contains(&json!(id))
        })
        .map(|(id, it)| (id.clone(), it["price"].as_i64().unwrap()))
        .next()
        .unwrap();
    let (st, buy) = json_req(
        &app,
        "POST",
        "/api/economy/buy",
        Some(json!({ "userId": uid, "secret": secret, "itemId": item, "usePoints": false })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(buy["ok"], true, "{buy}");
    assert_eq!(buy["profile"]["coins"], 1500 - price);

    let (st, prof) = json_req(
        &app,
        "POST",
        "/api/economy/profile",
        Some(json!({ "userId": uid, "secret": secret })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(prof["profile"]["coins"], 1500 - price);

    let _ = std::fs::remove_file(&tmp_db);
}

#[tokio::test]
async fn cors_defaults_to_same_origin_and_respects_allowlist() {
    use axum::routing::get;
    use axum::Router;
    use castlefield_server::build_cors_layer_from;

    // 既定（未設定）では別オリジンへ Access-Control-Allow-Origin を返さない
    let app_default = Router::new()
        .route("/ping", get(|| async { "ok" }))
        .layer(build_cors_layer_from(None));
    let req = Request::builder()
        .method("GET")
        .uri("/ping")
        .header("origin", "https://evil.example")
        .body(Body::empty())
        .unwrap();
    let res = app_default.oneshot(req).await.unwrap();
    assert!(
        res.headers().get("access-control-allow-origin").is_none(),
        "default CORS must not allow arbitrary origins"
    );

    // 許可リスト指定時は一致オリジンのみ許可
    let app_allow =
        Router::new()
            .route("/ping", get(|| async { "ok" }))
            .layer(build_cors_layer_from(Some(
                "https://play.castlefield.example, https://staging.castlefield.example",
            )));
    let req_ok = Request::builder()
        .method("GET")
        .uri("/ping")
        .header("origin", "https://play.castlefield.example")
        .body(Body::empty())
        .unwrap();
    let res_ok = app_allow.clone().oneshot(req_ok).await.unwrap();
    assert_eq!(
        res_ok
            .headers()
            .get("access-control-allow-origin")
            .and_then(|v| v.to_str().ok()),
        Some("https://play.castlefield.example")
    );

    let req_bad = Request::builder()
        .method("GET")
        .uri("/ping")
        .header("origin", "https://evil.example")
        .body(Body::empty())
        .unwrap();
    let res_bad = app_allow.oneshot(req_bad).await.unwrap();
    assert!(res_bad
        .headers()
        .get("access-control-allow-origin")
        .is_none());
}

#[tokio::test]
async fn guest_secret_is_stored_hashed_in_redb() {
    let root = repo_root();
    let tmp_db = std::env::temp_dir().join(format!(
        "castlefield_test_secret_hash_{}.redb",
        std::process::id()
    ));
    let _ = std::fs::remove_file(&tmp_db);
    let state = create_state(&root.join("data"), &tmp_db).expect("state");
    let app = build_router(state.clone(), None);

    let (st, g) = json_req(
        &app,
        "POST",
        "/api/account/guest",
        Some(json!({ "name": "HashTester" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let uid = g["userId"].as_str().unwrap();
    let plain_secret = g["secret"].as_str().unwrap();

    // DB 上には平文ではなく sha256:<hex> が保存されている
    {
        let db = state.db.lock().unwrap();
        let txn = db.begin_read().unwrap();
        let tbl = txn
            .open_table(redb::TableDefinition::<&str, &str>::new("accounts"))
            .unwrap();
        let raw = tbl.get(uid).unwrap().unwrap();
        let stored: Value = serde_json::from_str(raw.value()).unwrap();
        let stored_secret = stored["secret"].as_str().unwrap();
        assert!(
            stored_secret.starts_with("sha256:"),
            "stored secret must be hashed, got {stored_secret}"
        );
        assert_ne!(stored_secret, plain_secret);
    }

    // 発行された平文 secret で認証が通る
    let (st, prof) = json_req(
        &app,
        "POST",
        "/api/economy/profile",
        Some(json!({ "userId": uid, "secret": plain_secret })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{prof}");
    assert_eq!(prof["ok"], true);

    let _ = std::fs::remove_file(&tmp_db);
}
