use std::path::PathBuf;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Arc;

use axum::body::Body;
use axum::http::Request;
use castlefield_server::{build_router, create_state_with_clock};
use http_body_util::BodyExt;
use serde_json::{json, Value};
use tower::ServiceExt;

struct Env {
    app: axum::Router,
    clock: Arc<AtomicI64>,
    db: PathBuf,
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
    let db = std::env::temp_dir().join(format!("cf_wallet_{name}_{}.redb", std::process::id()));
    let _ = std::fs::remove_file(&db);
    let clock = Arc::new(AtomicI64::new(
        1_793_491_200_000 + 10 * 86_400_000 + 3_600_000,
    ));
    let c2 = clock.clone();
    let state = create_state_with_clock(
        &root.join("data"),
        &db,
        Arc::new(move || c2.load(Ordering::SeqCst)),
    )
    .unwrap();
    Env {
        app: build_router(state, None),
        clock,
        db,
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

async fn guest(e: &Env) -> Value {
    let g = post(e, "/api/account/guest", json!({ "name": "W" })).await;
    json!({ "userId": g["userId"], "secret": g["secret"] })
}

fn with(base: &Value, extra: Value) -> Value {
    let mut v = base.clone();
    for (k, x) in extra.as_object().unwrap() {
        v[k] = x.clone();
    }
    v
}

#[tokio::test]
async fn migrate_moves_only_shop_cosmetics_once_and_never_coins() {
    let e = env("migrate");
    let a = guest(&e).await;
    let w = post(&e, "/api/economy/wallet", a.clone()).await;
    assert_eq!(w["coins"], 2400);
    assert_eq!(w["migrated"], false);
    let r = post(
        &e,
        "/api/economy/migrate",
        with(&a, json!({ "ownedSkins": ["unit_crimson", "castle-blue", "frame_gold", "hack_item"], "coins": 999999 })),
    )
    .await;
    assert_eq!(r["ok"], true, "{r}");
    assert_eq!(
        r["added"],
        json!(["unit_crimson"]),
        "ランク報酬・知らない品は移さない"
    );
    assert_eq!(r["coins"], 2400, "コインは移さない");
    assert_eq!(r["migrated"], true);
    let r = post(
        &e,
        "/api/economy/migrate",
        with(&a, json!({ "ownedSkins": ["unit_gold"] })),
    )
    .await;
    assert_eq!(r["ok"], false, "2回目は移せない");
    // 認証なしは断る
    let r = post(
        &e,
        "/api/economy/wallet",
        json!({ "userId": a["userId"], "secret": "x" }),
    )
    .await;
    assert_eq!(r["ok"], false);
}

#[tokio::test]
async fn match_rewards_have_a_daily_limit() {
    let e = env("daily");
    let a = guest(&e).await;
    let mut last = Value::Null;
    for i in 0..10 {
        last = post(
            &e,
            "/api/economy/matchReward",
            with(&a, json!({ "won": i % 2 == 0 })),
        )
        .await;
        assert!(last["granted"].as_i64().unwrap() > 0, "{i}: {last}");
    }
    assert_eq!(last["coins"], 2400 + 5 * 150 + 5 * 40);
    assert_eq!(last["matchRewardsLeft"], 0);
    let r = post(
        &e,
        "/api/economy/matchReward",
        with(&a, json!({ "won": true })),
    )
    .await;
    assert_eq!(r["granted"], 0, "上限を超えたら増えない");
    assert_eq!(r["coins"], last["coins"]);
    assert_eq!(r["matches"], 11, "試合数は数える");
    // 次の日は戻る
    e.clock.fetch_add(86_400_000, Ordering::SeqCst);
    let r = post(
        &e,
        "/api/economy/matchReward",
        with(&a, json!({ "won": true })),
    )
    .await;
    assert_eq!(r["granted"], 150);
    assert_eq!(r["matchRewardsLeft"], 9);
}

#[tokio::test]
async fn missions_check_server_counts_and_pay_once() {
    let e = env("mission");
    let a = guest(&e).await;
    let m = |id: &str| with(&a, json!({ "missionId": id }));
    let r = post(&e, "/api/economy/mission", m("welcome_gift")).await;
    assert_eq!(r["ok"], true);
    assert_eq!(r["coins"], 2550);
    let r = post(&e, "/api/economy/mission", m("welcome_gift")).await;
    assert_eq!(r["ok"], false, "1回だけ");
    let r = post(&e, "/api/economy/mission", m("win_three")).await;
    assert_eq!(r["ok"], false, "まだ勝っていない: {r}");
    for _ in 0..3 {
        post(
            &e,
            "/api/economy/matchReward",
            with(&a, json!({ "won": true })),
        )
        .await;
    }
    let r = post(&e, "/api/economy/mission", m("win_three")).await;
    assert_eq!(r["ok"], true, "{r}");
    assert_eq!(r["granted"], 500);
    let r = post(&e, "/api/economy/mission", m("gacha_ten")).await;
    assert_eq!(r["ok"], false);
    let g = post(&e, "/api/economy/gacha", with(&a, json!({ "count": 10 }))).await;
    assert_eq!(g["wallet"]["gachaRolls"], 10);
    let r = post(&e, "/api/economy/mission", m("gacha_ten")).await;
    assert_eq!(r["ok"], true, "{r}");
    let r = post(&e, "/api/economy/mission", m("no_such")).await;
    assert_eq!(r["ok"], false);
}

#[tokio::test]
async fn transfer_code_moves_account_once_and_retires_old_secret() {
    let e = env("transfer");
    let a = guest(&e).await;
    post(&e, "/api/economy/gacha", with(&a, json!({ "count": 1 }))).await;
    let before = post(&e, "/api/economy/wallet", a.clone()).await;

    // 出し直すと、前のコードは使えない
    let old = post(&e, "/api/account/transferCode", a.clone()).await;
    let c = post(&e, "/api/account/transferCode", a.clone()).await;
    assert_eq!(c["ok"], true);
    let code = c["code"].as_str().unwrap().to_string();
    assert_eq!(code.len(), 10);
    let r = post(&e, "/api/account/redeem", json!({ "code": old["code"] })).await;
    assert_eq!(r["ok"], false, "古いコードは使えない");

    // 小文字・ハイフン入りでも通る
    let typed = format!("{}-{}", &code[..5], &code[5..]).to_lowercase();
    let r = post(&e, "/api/account/redeem", json!({ "code": typed })).await;
    assert_eq!(r["ok"], true, "{r}");
    assert_eq!(r["userId"], a["userId"]);
    let b = json!({ "userId": r["userId"], "secret": r["secret"] });
    assert_ne!(b["secret"], a["secret"]);
    let w = post(&e, "/api/economy/wallet", b.clone()).await;
    assert_eq!(w["coins"], before["coins"]);
    assert_eq!(w["ownedSkins"], before["ownedSkins"]);
    // 元の端末の鍵は使えない
    let r = post(&e, "/api/economy/wallet", a.clone()).await;
    assert_eq!(r["ok"], false);
    // コードは1回だけ
    let r = post(&e, "/api/account/redeem", json!({ "code": code })).await;
    assert_eq!(r["ok"], false);

    // 期限切れ
    let c = post(&e, "/api/account/transferCode", b.clone()).await;
    e.clock.fetch_add(24 * 3_600_000 + 1, Ordering::SeqCst);
    let r = post(&e, "/api/account/redeem", json!({ "code": c["code"] })).await;
    assert_eq!(r["ok"], false);
    let r = post(&e, "/api/economy/wallet", b.clone()).await;
    assert_eq!(
        r["ok"], true,
        "期限切れのコードを使われても、今の鍵はそのまま"
    );
}

fn gacha_json() -> Value {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .to_path_buf();
    serde_json::from_str(&std::fs::read_to_string(root.join("data/gacha.json")).unwrap()).unwrap()
}

#[tokio::test]
async fn gacha_price_and_shortage_follow_gacha_json() {
    let e = env("gachacfg");
    let a = guest(&e).await;
    let cfg = gacha_json();
    let single = cfg["banners"]["standard"]["costSingle"].as_i64().unwrap();
    let ten = cfg["banners"]["standard"]["costTen"].as_i64().unwrap();
    let w0 = post(&e, "/api/economy/wallet", a.clone()).await;
    let coins0 = w0["coins"].as_i64().unwrap();

    let g = post(&e, "/api/economy/gacha", with(&a, json!({ "count": 1 }))).await;
    assert_eq!(g["wallet"]["coins"].as_i64().unwrap(), coins0 - single);
    let g = post(&e, "/api/economy/gacha", with(&a, json!({ "count": 10 }))).await;
    assert_eq!(
        g["wallet"]["coins"].as_i64().unwrap(),
        coins0 - single - ten
    );
    assert!(
        g["results"]
            .as_array()
            .unwrap()
            .iter()
            .any(|r| ["rare", "epic", "legendary"].contains(&r["rarity"].as_str().unwrap())),
        "10連は rare 以上が1枚以上"
    );

    // （重複ポイントのレアリティ別の確認は lib.rs の gacha_state_tests::duplicate_always_pays_points_by_rarity。確率に左右されない形）

    // コイン不足は断る
    loop {
        let w = post(&e, "/api/economy/wallet", a.clone()).await;
        if w["coins"].as_i64().unwrap() < ten {
            break;
        }
        post(&e, "/api/economy/gacha", with(&a, json!({ "count": 10 }))).await;
    }
    let w = post(&e, "/api/economy/wallet", a.clone()).await;
    let g = post(&e, "/api/economy/gacha", with(&a, json!({ "count": 10 }))).await;
    assert_eq!(g["ok"], false);
    let w2 = post(&e, "/api/economy/wallet", a.clone()).await;
    assert_eq!(w["coins"], w2["coins"], "断ったらコインは減らない");
}

#[tokio::test]
async fn gacha_history_lists_pulls_newest_first() {
    let e = env("gachahistory");
    let a = guest(&e).await;
    let w0 = post(&e, "/api/economy/wallet", a.clone()).await;
    let g10 = post(&e, "/api/economy/gacha", with(&a, json!({ "count": 10 }))).await;
    assert_eq!(g10["ok"], true, "{g10}");
    let g1 = post(&e, "/api/economy/gacha", with(&a, json!({ "count": 1 }))).await;
    assert_eq!(g1["ok"], true, "{g1}");

    let h = post(&e, "/api/economy/gachaHistory", a.clone()).await;
    let list = h["history"].as_array().unwrap();
    assert_eq!(list.len(), 11);
    // 新しい順：いちばん上は1回だけ引いたもの（11回目のガチャ）
    assert_eq!(list[0]["itemId"], g1["results"][0]["id"]);
    assert_eq!(list[0]["group"], 11);
    assert!(list[1..].iter().all(|x| x["group"] == 1), "10連は同じ番号");
    // 10連の結果と同じ品が、引いた順の逆で並ぶ
    let ten: Vec<Value> = g10["results"]
        .as_array()
        .unwrap()
        .iter()
        .rev()
        .map(|x| x["id"].clone())
        .collect();
    let got: Vec<Value> = list[1..].iter().map(|x| x["itemId"].clone()).collect();
    assert_eq!(got, ten);
    // 重複でもらったポイントの合計は、ポイントの増え方と同じ
    let w1 = post(&e, "/api/economy/wallet", a.clone()).await;
    let gained: i64 = list
        .iter()
        .map(|x| x["pointsGained"].as_i64().unwrap())
        .sum();
    assert_eq!(
        w1["points"].as_i64().unwrap() - w0["points"].as_i64().unwrap(),
        gained
    );
    assert!(list
        .iter()
        .all(|x| x["duplicate"] == (x["pointsGained"].as_i64().unwrap() > 0)));
    // limit
    let h3 = post(
        &e,
        "/api/economy/gachaHistory",
        with(&a, json!({ "limit": 3 })),
    )
    .await;
    assert_eq!(h3["history"].as_array().unwrap().len(), 3);
}

#[tokio::test]
async fn wallet_ledger_records_every_coin_and_point_change() {
    let e = env("ledger");
    let a = guest(&e).await;
    let w0 = post(&e, "/api/economy/wallet", a.clone()).await;
    assert_eq!(w0["ledger"], json!([]));
    let g = post(&e, "/api/economy/gacha", with(&a, json!({ "count": 10 }))).await;
    assert_eq!(g["ok"], true, "{g}");
    let w = post(&e, "/api/economy/wallet", a.clone()).await;
    let ledger = w["ledger"].as_array().unwrap();
    // いちばん古いのがガチャの支払い（新しい順なので最後）
    let pay = ledger.last().unwrap();
    assert_eq!(pay["currency"], "coins");
    assert_eq!(pay["reason"], "gacha");
    assert_eq!(
        pay["delta"].as_i64().unwrap(),
        -(w0["coins"].as_i64().unwrap() - w["coins"].as_i64().unwrap())
    );
    assert_eq!(pay["balanceAfter"], w["coins"]);
    // 重複のポイントは、合計がポイントの増え方と同じ。最新の残高はいちばん上の記録と同じ
    let dup: i64 = ledger
        .iter()
        .filter(|x| x["reason"] == "duplicate")
        .map(|x| x["delta"].as_i64().unwrap())
        .sum();
    assert_eq!(
        dup,
        w["points"].as_i64().unwrap() - w0["points"].as_i64().unwrap()
    );
    if let Some(top_pt) = ledger.iter().find(|x| x["currency"] == "points") {
        assert_eq!(top_pt["balanceAfter"], w["points"]);
    }
    // 書き出しにも入る
    let x = post(&e, "/api/account/export", a.clone()).await;
    assert_eq!(
        x["wallet"]["ledger"].as_array().unwrap().len(),
        ledger.len()
    );
}

#[tokio::test]
async fn home_summary_collects_level_coins_deck_and_rank() {
    let e = env("home");
    let a = guest(&e).await;
    let h = post(&e, "/api/home", a.clone()).await;
    assert_eq!(h["ok"], true, "{h}");
    assert_eq!(h["level"]["level"], 1);
    assert_eq!(h["title"], "見習い兵");
    assert_eq!(h["deck"], Value::Null);
    assert_eq!(h["rewardsAvailable"], 0);
    assert_eq!(h["rank"], Value::Null, "認定戦の前はランクなし");
    assert!(h["season"]["season"].is_number());
    let w = post(&e, "/api/economy/wallet", a.clone()).await;
    assert_eq!(h["coins"], w["coins"]);
    // デッキを保存すると、使用中のデッキの名前が出る
    let r = post(
        &e,
        "/api/decks/put",
        with(
            &a,
            json!({ "slots": [null, { "name": "攻め", "list": { "infantry": 10 } }] }),
        ),
    )
    .await;
    assert_eq!(r["ok"], true, "{r}");
    let h2 = post(&e, "/api/home", a.clone()).await;
    assert_eq!(h2["deck"], json!({ "slot": 1, "name": "攻め" }));
    assert!(
        h2.to_string().find(a["secret"].as_str().unwrap()).is_none(),
        "鍵は出さない"
    );
}

#[tokio::test]
async fn collection_equip_follows_slots_targets_and_ownership() {
    let e = env("equip");
    let a = guest(&e).await;
    let eq = |slot: Value, item: Value| with(&a, json!({ "slot": slot, "itemId": item }));
    // 持っていない品は付けられない
    let r = post(
        &e,
        "/api/collection/equip",
        eq(json!("castle"), json!("castle_crimson")),
    )
    .await;
    assert_eq!(r["reason"], "持っていないアイテムです");
    for item in ["castle_crimson", "skin_infantry"] {
        let b = post(&e, "/api/economy/buy", with(&a, json!({ "itemId": item }))).await;
        assert_eq!(b["ok"], true, "{b}");
    }
    let r = post(
        &e,
        "/api/collection/equip",
        eq(json!("castle"), json!("castle_crimson")),
    )
    .await;
    assert_eq!(r["ok"], true, "{r}");
    assert_eq!(r["equipped"]["castle"], "castle_crimson");
    // キャラのスキンは「charSkin:対象」で、対象が合うときだけ
    assert_eq!(
        post(
            &e,
            "/api/collection/equip",
            eq(json!("charSkin"), json!("skin_infantry"))
        )
        .await["ok"],
        false
    );
    assert_eq!(
        post(
            &e,
            "/api/collection/equip",
            eq(json!("charSkin:knight"), json!("skin_infantry"))
        )
        .await["ok"],
        false
    );
    assert_eq!(
        post(
            &e,
            "/api/collection/equip",
            eq(json!("charSkin:infantry"), json!("skin_infantry"))
        )
        .await["ok"],
        true
    );
    // 枠と品の種類が違う・知らない枠は断る
    assert_eq!(
        post(
            &e,
            "/api/collection/equip",
            eq(json!("cardBack"), json!("castle_crimson"))
        )
        .await["reason"],
        "そこには装備できません"
    );
    assert_eq!(
        post(
            &e,
            "/api/collection/equip",
            eq(json!("hat"), json!("castle_crimson"))
        )
        .await["reason"],
        "そこには装備できません"
    );
    // 一覧に出る。null で外せる
    let c = post(&e, "/api/collection", a.clone()).await;
    assert_eq!(
        c["equipped"],
        json!({ "castle": "castle_crimson", "charSkin:infantry": "skin_infantry" })
    );
    assert!(c["owned"]
        .as_array()
        .unwrap()
        .contains(&json!("castle_crimson")));
    let r = post(
        &e,
        "/api/collection/equip",
        eq(json!("castle"), Value::Null),
    )
    .await;
    assert_eq!(
        r["equipped"],
        json!({ "charSkin:infantry": "skin_infantry" })
    );
}
