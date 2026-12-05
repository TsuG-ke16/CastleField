//! 結合テスト（docs/v2-redesign/05-ai-work-orders.md の Track E の完了条件）：
//! 本物のサーバー（TCP）と WebSocket で、入室 → 対戦 → 切断して取りこぼしを受け取りながら再接続 → 決着 → 報酬の反映
use std::net::SocketAddr;
use std::path::PathBuf;
use std::time::Duration;

use castlefield_server::{build_router, create_state};
use futures_util::StreamExt;
use serde_json::{json, Value};
use tokio_tungstenite::tungstenite::Message;

type Ws =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .to_path_buf()
}

struct Server {
    addr: SocketAddr,
    db: PathBuf,
}
impl Drop for Server {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.db);
    }
}

async fn start(name: &str) -> Server {
    let db =
        std::env::temp_dir().join(format!("cf_integration_{name}_{}.redb", std::process::id()));
    let _ = std::fs::remove_file(&db);
    let app = build_router(create_state(&repo_root().join("data"), &db).unwrap(), None);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    Server { addr, db }
}

/// HTTP の POST（外部パッケージを増やさないよう、TCP に直接書く）
async fn post(s: &Server, path: &str, body: Value) -> Value {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let mut tcp = tokio::net::TcpStream::connect(s.addr).await.unwrap();
    let b = body.to_string();
    let req = format!("POST {path} HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{b}", b.len());
    tcp.write_all(req.as_bytes()).await.unwrap();
    let mut buf = Vec::new();
    tcp.read_to_end(&mut buf).await.unwrap();
    let text = String::from_utf8_lossy(&buf);
    let (head, rest) = text.split_once("\r\n\r\n").unwrap();
    // chunked のときは、1つ目の塊だけ読む（返事は小さい JSON）
    let json_text = if head
        .to_ascii_lowercase()
        .contains("transfer-encoding: chunked")
    {
        let (_, after) = rest.split_once("\r\n").unwrap();
        after
            .rsplit_once("\r\n0\r\n")
            .map(|(a, _)| a)
            .unwrap_or(after)
            .trim_end()
            .to_string()
    } else {
        rest.to_string()
    };
    serde_json::from_str(&json_text).unwrap_or_else(|e| panic!("{path}: {e}: {json_text}"))
}

async fn connect(s: &Server, token: &str, last_seq: u64) -> Ws {
    let url = format!("ws://{}/api/ws?token={token}&lastSeq={last_seq}", s.addr);
    tokio_tungstenite::connect_async(url).await.unwrap().0
}

/// 次の state が来るまで読む。途中のイベント（seq と中身）も返す
async fn read_until_state(ws: &mut Ws) -> (Vec<Value>, Value) {
    let mut events = Vec::new();
    loop {
        let msg = tokio::time::timeout(Duration::from_secs(5), ws.next())
            .await
            .expect("5秒以内に届く")
            .unwrap()
            .unwrap();
        let Message::Text(t) = msg else { continue };
        let v: Value = serde_json::from_str(&t).unwrap();
        if v["kind"] == "state" {
            return (events, v);
        }
        events.push(v);
    }
}

/// 指定した型のイベントが来るまで読む
async fn read_until_event(ws: &mut Ws, ty: &str) -> Value {
    loop {
        let msg = tokio::time::timeout(Duration::from_secs(5), ws.next())
            .await
            .expect("5秒以内に届く")
            .unwrap()
            .unwrap();
        let Message::Text(t) = msg else { continue };
        let v: Value = serde_json::from_str(&t).unwrap();
        if v["kind"] == "event" && v["event"]["type"] == ty {
            return v;
        }
    }
}

/// その席の接続の知らせ（seatConnection）が来るまで読む（自分がつないだ知らせなどは飛ばす）
async fn read_connection_of(ws: &mut Ws, seat: &str) -> Value {
    loop {
        let v = read_until_event(ws, "seatConnection").await;
        if v["event"]["playerId"] == seat {
            return v;
        }
    }
}

async fn guest(s: &Server, name: &str) -> Value {
    let g = post(s, "/api/account/guest", json!({ "name": name })).await;
    json!({ "userId": g["userId"], "secret": g["secret"] })
}

/// 席の装備を、買って付ける（castle_crimson は 300 コイン）
async fn equip_crimson(s: &Server, u: &Value) {
    let b = post(
        s,
        "/api/economy/buy",
        json!({ "userId": u["userId"], "secret": u["secret"], "itemId": "castle_crimson" }),
    )
    .await;
    assert_eq!(b["ok"], true, "{b}");
    let r = post(s, "/api/collection/equip", json!({ "userId": u["userId"], "secret": u["secret"], "slot": "castle", "itemId": "castle_crimson" })).await;
    assert_eq!(r["ok"], true, "{r}");
}

#[tokio::test]
async fn seat_cosmetics_reach_late_and_reconnecting_sockets() {
    let s = start("cosmetics").await;
    let a = guest(&s, "Alice").await;
    let b = guest(&s, "Bob").await;
    equip_crimson(&s, &a).await;
    let ja = post(&s, "/api/join", json!({ "passphrase": "cos-room", "name": "Alice", "userId": a["userId"], "secret": a["secret"] })).await;
    let jb = post(&s, "/api/join", json!({ "passphrase": "cos-room", "name": "Bob", "userId": b["userId"], "secret": b["secret"] })).await;
    assert_eq!(jb["started"], true);
    let (ta, tb) = (
        ja["token"].as_str().unwrap().to_string(),
        jb["token"].as_str().unwrap().to_string(),
    );
    let pa = ja["playerId"].as_str().unwrap().to_string();

    // 試合が始まったあとに lastSeq=0 でつないでも、両方の席に届く（Bob の装備は空）
    for t in [&ta, &tb] {
        let mut w = connect(&s, t, 0).await;
        let ev = read_until_event(&mut w, "seatCosmetics").await;
        assert_eq!(
            ev["event"]["seats"][&pa]["castle"], "castle_crimson",
            "{ev}"
        );
        assert_eq!(ev["event"]["seats"].as_object().unwrap().len(), 2, "{ev}");
    }

    // 200件（リングの上限）を超える知らせのあとでも、lastSeq=0 でつなげば届く
    let mut seq = 0;
    for _ in 0..130 {
        let mut w = connect(&s, &ta, 0).await;
        let (_, st) = read_until_state(&mut w).await;
        seq = st["seq"].as_u64().unwrap();
        w.close(None).await.unwrap();
    }
    let mut w = connect(&s, &tb, 0).await;
    let ev = read_until_event(&mut w, "seatCosmetics").await;
    assert_eq!(
        ev["event"]["seats"][&pa]["castle"], "castle_crimson",
        "{ev}"
    );
    assert!(seq > 200, "リングを超えるまで進めた: {seq}");
}

#[tokio::test]
async fn seat_cosmetics_reach_both_ranked_seats() {
    let s = start("cosmetics_ranked").await;
    let a = guest(&s, "Alice").await;
    let b = guest(&s, "Bob").await;
    equip_crimson(&s, &a).await;
    post(&s, "/api/ranked/queue", a.clone()).await;
    let mut qb = post(&s, "/api/ranked/queue", b.clone()).await;
    for _ in 0..20 {
        if qb["state"] == "matched" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
        qb = post(&s, "/api/ranked/status", b.clone()).await;
    }
    assert_eq!(qb["state"], "matched", "{qb}");
    let sa = post(&s, "/api/ranked/status", a.clone()).await;
    assert_eq!(sa["state"], "matched", "{sa}");
    let pa = sa["playerId"].as_str().unwrap().to_string();
    for t in [sa["token"].as_str().unwrap(), qb["token"].as_str().unwrap()] {
        let mut w = connect(&s, t, 0).await;
        let ev = read_until_event(&mut w, "seatCosmetics").await;
        assert_eq!(
            ev["event"]["seats"][&pa]["castle"], "castle_crimson",
            "{ev}"
        );
    }
}

#[tokio::test]
async fn join_play_reconnect_finish_and_reward() {
    let s = start("main").await;
    let a = guest(&s, "Alice").await;
    let b = guest(&s, "Bob").await;

    // 入室（2人目で始まる）
    let ja = post(&s, "/api/join", json!({ "passphrase": "it-room", "name": "Alice", "userId": a["userId"], "secret": a["secret"] })).await;
    assert_eq!(ja["started"], false);
    let ta = ja["token"].as_str().unwrap().to_string();
    let mut wa = connect(&s, &ta, 0).await;
    let (_, st0) = read_until_state(&mut wa).await;
    assert_eq!(st0["state"]["phase"], "ready");

    let jb = post(&s, "/api/join", json!({ "passphrase": "it-room", "name": "Bob", "userId": b["userId"], "secret": b["secret"] })).await;
    assert_eq!(jb["started"], true);
    let tb = jb["token"].as_str().unwrap().to_string();
    let (pa, pb) = (
        ja["playerId"].as_str().unwrap().to_string(),
        jb["playerId"].as_str().unwrap().to_string(),
    );

    // B もつなぐ。つないだ直後に、席ごとの接続の様子（seatConnections）が届く
    let mut wb = connect(&s, &tb, 0).await;
    let (_, _) = read_until_state(&mut wb).await;
    let conns = read_until_event(&mut wb, "seatConnections").await;
    assert_eq!(conns["event"]["seats"][&pa], true, "{conns}");
    assert_eq!(conns["event"]["seats"][&pb], true, "{conns}");

    // 先に入っていた A にも、始まったあとの盤面が届く（最初はマリガン）
    let (_, st1) = read_until_state(&mut wa).await;
    assert_eq!(st1["state"]["phase"], "mulligan");
    // マリガン：A は1枚引き直し、B はそのまま。B には A の引き直した枚数だけが届く
    let a_hand = st1["state"]["players"][&pa]["hand"].clone();
    let back = a_hand[0]["cardId"].as_str().unwrap().to_string();
    let r = post(
        &s,
        "/api/action",
        json!({ "token": ta, "method": "mulligan", "args": [[back]] }),
    )
    .await;
    assert_eq!(r["result"]["ok"], true, "{r}");
    let md = read_until_event(&mut wb, "mulliganDone").await;
    assert_eq!(
        md["event"],
        json!({ "type": "mulliganDone", "playerId": pa, "count": 1 })
    );
    let again = post(
        &s,
        "/api/action",
        json!({ "token": ta, "method": "mulligan", "args": [[]] }),
    )
    .await;
    assert_eq!(again["result"]["reason"], "手札の引き直しはもう選びました");
    let r = post(
        &s,
        "/api/action",
        json!({ "token": tb, "method": "mulligan", "args": [pb, []] }),
    )
    .await;
    assert_eq!(
        r["result"]["ok"], true,
        "画面の形 [playerId, cardIds] も受ける: {r}"
    );
    assert_eq!(r["state"]["phase"], "main");
    let (_, st1) = read_until_state(&mut wa).await;
    let mut last_seq = st1["seq"].as_u64().unwrap();

    // 手番の人には、手札の各カードを今出せるか（playable）が届く。手番でない人は全部 ok:false
    let ga = post(
        &s,
        "/api/action",
        json!({ "token": ta, "method": "getState" }),
    )
    .await;
    let gb = post(
        &s,
        "/api/action",
        json!({ "token": tb, "method": "getState" }),
    )
    .await;
    let (turn_resp, other_resp) = if ga["state"]["currentPlayer"] == json!(pa) {
        (&ga, &gb)
    } else {
        (&gb, &ga)
    };
    let mine = turn_resp["playable"].as_array().unwrap();
    let hand_n = turn_resp["state"]["players"]
        [turn_resp["state"]["currentPlayer"].as_str().unwrap()]["hand"]
        .as_array()
        .unwrap()
        .len();
    assert_eq!(mine.len(), hand_n);
    assert!(
        mine.iter().any(|p| p["ok"] == true),
        "出せるカードがある: {mine:?}"
    );
    assert!(mine
        .iter()
        .all(|p| p["cardId"].is_string() && p["targets"].is_array()));
    // 対象を選ぶカードは { ok: true, needsTarget: true }（「対象を選んでください」で断らない）
    assert!(
        mine.iter().all(|p| p["reason"] != "対象を選んでください"),
        "{mine:?}"
    );
    assert!(mine
        .iter()
        .filter(|p| p["needsTarget"] == true)
        .all(|p| p["ok"] == true && p["targets"].as_array().unwrap().len() > 1));
    assert!(other_resp["playable"]
        .as_array()
        .unwrap()
        .iter()
        .all(|p| p["ok"] == false && p["reason"] == "あなたの番ではありません"));
    // WebSocket の state にも入る
    assert!(st1["playable"].is_array(), "{st1}");
    // 強化：手番の人は can_buy_upgrade の結果、手番でない人は全部「あなたの番ではありません」
    let ups = turn_resp["upgrades"].as_object().unwrap();
    assert!(!ups.is_empty());
    assert!(ups.values().all(|u| u["ok"].is_boolean()));
    assert!(other_resp["upgrades"]
        .as_object()
        .unwrap()
        .values()
        .all(|u| u["ok"] == false && u["reason"] == "あなたの番ではありません"));
    assert!(st1["upgrades"].is_object(), "{st1}");

    // 対戦：手番の人がターンを終える（2回）
    let token_of = |pid: &str| if pid == pa { ta.clone() } else { tb.clone() };
    // getState は何も変えずに今の盤面と seq を返す。手番の人を知るのに使う
    for _ in 0..2 {
        let cur = post(
            &s,
            "/api/action",
            json!({ "token": ta, "method": "getState" }),
        )
        .await;
        let cur_player = cur["state"]["currentPlayer"].as_str().unwrap().to_string();
        let r = post(
            &s,
            "/api/action",
            json!({ "token": token_of(&cur_player), "method": "endTurn" }),
        )
        .await;
        assert_eq!(r["result"]["ok"], true, "{r}");
    }
    // A の接続に、ターンのイベントが届いている
    let ev = read_until_event(&mut wa, "turnStarted").await;
    last_seq = last_seq.max(ev["seq"].as_u64().unwrap());
    // 届いている分を読み切る（今の seq を知る）
    let now_seq = post(
        &s,
        "/api/action",
        json!({ "token": ta, "method": "getState" }),
    )
    .await["seq"]
        .as_u64()
        .unwrap();
    while last_seq < now_seq {
        let msg = tokio::time::timeout(Duration::from_secs(5), wa.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        if let Message::Text(t) = msg {
            let v: Value = serde_json::from_str(&t).unwrap();
            if let Some(q) = v["seq"].as_u64() {
                last_seq = last_seq.max(q);
            }
        }
    }

    // 切断：A が接続を閉じている間に、試合が進む
    wa.close(None).await.unwrap();
    drop(wa);
    // B に「A の接続が切れた」が届く
    let gone = read_connection_of(&mut wb, &pa).await;
    assert_eq!(gone["event"]["playerId"], json!(pa));
    assert_eq!(gone["event"]["connected"], false);
    let cur = post(
        &s,
        "/api/action",
        json!({ "token": tb, "method": "getState" }),
    )
    .await;
    let cur_player = cur["state"]["currentPlayer"].as_str().unwrap().to_string();
    let r = post(
        &s,
        "/api/action",
        json!({ "token": token_of(&cur_player), "method": "endTurn" }),
    )
    .await;
    assert_eq!(r["result"]["ok"], true, "{r}");
    let seq_after = r["seq"].as_u64().unwrap();
    assert!(seq_after > last_seq);

    // 再接続：取りこぼしたイベントが、順番どおり・抜けなく届いてから、今の盤面が届く
    let mut wa = connect(&s, &ta, last_seq).await;
    let (missed, st2) = read_until_state(&mut wa).await;
    // B に「A が戻った」が届く
    let back = read_connection_of(&mut wb, &pa).await;
    assert_eq!(
        (
            back["event"]["playerId"].clone(),
            back["event"]["connected"].clone()
        ),
        (json!(pa), json!(true))
    );
    let seqs: Vec<u64> = missed.iter().map(|m| m["seq"].as_u64().unwrap()).collect();
    assert!(!seqs.is_empty(), "取りこぼしが届く");
    assert_eq!(
        seqs,
        ((last_seq + 1)..=seq_after).collect::<Vec<_>>(),
        "抜けなく順番どおり"
    );
    assert!(missed.iter().any(|m| m["event"]["type"] == "turnStarted"));
    assert_eq!(st2["state"]["currentPlayer"], r["state"]["currentPlayer"]);
    // 相手の手札は中身が見えない（つなぎ直しても隠したまま）
    for m in &missed {
        if m["event"]["type"] == "cardDrawn" && m["event"]["playerId"] != json!(pa) {
            assert!(m["event"].get("cardIds").is_none(), "{m}");
        }
    }

    // 決着：B が降参すると、A の接続に gameOver が届く
    let r = post(
        &s,
        "/api/action",
        json!({ "token": tb, "method": "surrender" }),
    )
    .await;
    assert_eq!(r["result"]["ok"], true, "{r}");
    let over = read_until_event(&mut wa, "gameOver").await;
    assert_eq!(over["event"]["winner"], json!(pa));

    // 文字のチャット：相手に届く。制御文字は空白・長すぎる・つづけて送るのは断る
    let r = post(
        &s,
        "/api/action",
        json!({ "token": ta, "method": "chat", "args": [{ "text": "  いい試合\nでした " }] }),
    )
    .await;
    assert_eq!(r["result"]["ok"], true, "{r}");
    let said = read_until_event(&mut wb, "chatSent").await;
    assert_eq!(
        (
            said["event"]["playerId"].clone(),
            said["event"]["text"].clone()
        ),
        (json!(pa), json!("いい試合 でした"))
    );
    let r = post(
        &s,
        "/api/action",
        json!({ "token": ta, "method": "chat", "args": [{ "text": "もう一度" }] }),
    )
    .await;
    assert_eq!(r["result"]["reason"], "少し待ってから送ってください");
    let r = post(
        &s,
        "/api/action",
        json!({ "token": tb, "method": "chat", "args": [{ "text": "あ".repeat(41) }] }),
    )
    .await;
    assert_eq!(r["result"]["reason"], "1〜40文字で入れてください");

    // スタンプ：data/stamps.json にあるものだけ。知らない ID（文字を送る抜け道）は断る。文字と同じく 0.6 秒ごと
    let r = post(
        &s,
        "/api/action",
        json!({ "token": tb, "method": "stamp", "args": ["ばーか"] }),
    )
    .await;
    assert_eq!(r["result"]["reason"], "そのスタンプはありません");
    let r = post(
        &s,
        "/api/action",
        json!({ "token": tb, "method": "stamp", "args": ["gg"] }),
    )
    .await;
    assert_eq!(r["result"]["ok"], true, "{r}");
    let st = read_until_event(&mut wa, "stampSent").await;
    assert_eq!(st["event"]["stampId"], "gg");
    let r = post(
        &s,
        "/api/action",
        json!({ "token": tb, "method": "stamp", "args": ["nice"] }),
    )
    .await;
    assert_eq!(r["result"]["reason"], "少し待ってから送ってください");

    // もう1回の前に A が装備を付ける（新しい試合の seatCosmetics は、新しい装備に置き換わる）
    {
        let mut w = connect(&s, &tb, 0).await;
        let ev = read_until_event(&mut w, "seatCosmetics").await;
        assert!(
            ev["event"]["seats"][&pa].as_object().unwrap().is_empty(),
            "{ev}"
        );
    }
    equip_crimson(&s, &a).await;

    // もう1回：片方だけでは始まらず、相手に票が知らされる。2人とも押すと、同じ部屋・同じ席で新しい試合
    let r = post(
        &s,
        "/api/action",
        json!({ "token": ta, "method": "rematch" }),
    )
    .await;
    assert_eq!(r["result"]["started"], false, "{r}");
    let votes = read_until_event(&mut wb, "rematchVotes").await;
    assert_eq!(votes["event"]["votes"], json!([pa]));
    let r = post(
        &s,
        "/api/action",
        json!({ "token": tb, "method": "rematch" }),
    )
    .await;
    assert_eq!(r["result"]["started"], true, "{r}");
    // 前の試合の盤面（決着した state）が先に届いていることがあるので、新しい試合の盤面まで読む
    let fresh = loop {
        let (_, st) = read_until_state(&mut wa).await;
        if st["state"]["phase"] != "gameOver" {
            break st;
        }
    };
    assert_eq!(
        fresh["state"]["phase"], "mulligan",
        "新しい試合はマリガンから"
    );
    assert_eq!(fresh["state"]["turn"], 0);
    // つなぎ直した席には、最新（もう1回のあと）の装備が届く
    {
        let mut w = connect(&s, &tb, 0).await;
        let ev = read_until_event(&mut w, "seatCosmetics").await;
        assert_eq!(
            ev["event"]["seats"][&pa]["castle"], "castle_crimson",
            "{ev}"
        );
    }
    for p in [&pa, &pb] {
        assert_eq!(
            fresh["state"]["players"][p]["castleHp"],
            fresh["state"]["players"][p]["castleMaxHp"]
        );
    }
    // 試合中は押せない（断るときは、ほかの操作と同じく一番上に ok:false）
    let r = post(
        &s,
        "/api/action",
        json!({ "token": ta, "method": "rematch" }),
    )
    .await;
    assert_eq!(r["ok"], false, "{r}");
    assert_eq!(r["reason"], "試合が終わってから押してください");

    // 報酬の反映：勝った A・負けた B のお財布に、対戦の報酬が入る
    let before_a = post(&s, "/api/economy/wallet", a.clone()).await["coins"]
        .as_i64()
        .unwrap();
    let ra = post(
        &s,
        "/api/economy/matchReward",
        json!({ "userId": a["userId"], "secret": a["secret"], "won": true }),
    )
    .await;
    let rb = post(
        &s,
        "/api/economy/matchReward",
        json!({ "userId": b["userId"], "secret": b["secret"], "won": false }),
    )
    .await;
    assert_eq!(ra["ok"], true, "{ra}");
    assert!(
        ra["granted"].as_i64().unwrap() > rb["granted"].as_i64().unwrap(),
        "勝ちの方が多い: {ra} {rb}"
    );
    let after_a = post(&s, "/api/economy/wallet", a.clone()).await;
    assert_eq!(
        after_a["coins"].as_i64().unwrap(),
        before_a + ra["granted"].as_i64().unwrap()
    );
    assert_eq!(after_a["wins"], 1);
}

#[tokio::test]
async fn rematch_against_cpu_starts_with_one_vote() {
    let s = start("cpu").await;
    let j = post(
        &s,
        "/api/join",
        json!({ "passphrase": "it-cpu", "name": "Solo", "cpu": true }),
    )
    .await;
    assert_eq!(j["started"], true, "{j}");
    let t = j["token"].as_str().unwrap();
    assert_eq!(
        post(
            &s,
            "/api/action",
            json!({ "token": t, "method": "surrender" })
        )
        .await["result"]["ok"],
        true
    );
    let r = post(
        &s,
        "/api/action",
        json!({ "token": t, "method": "rematch" }),
    )
    .await;
    assert_eq!(r["result"]["started"], true, "{r}");
    assert_ne!(r["state"]["phase"], "gameOver");
}

/// コイントスで CPU が先攻になっても、入った直後には人の番になっている（CPU がすぐ動く。止まらない）。
/// 先攻はランダムなので、16部屋で確かめる（CPU が先攻の部屋がほぼ必ず含まれる）
#[tokio::test]
async fn cpu_moves_first_when_it_wins_the_coin_toss() {
    let s = start("cputoss").await;
    let mut cpu_first = 0;
    for i in 0..16 {
        let j = post(
            &s,
            "/api/join",
            json!({ "passphrase": format!("toss-{i}"), "name": "Solo", "cpu": true }),
        )
        .await;
        assert_eq!(j["started"], true, "{j}");
        // 最初はマリガン：CPU はもう選んでいて、人だけが残っている
        assert_eq!(j["state"]["phase"], "mulligan", "{j}");
        assert_eq!(j["state"]["mulligan"]["pending"], json!(["p1"]));
        let m = post(
            &s,
            "/api/action",
            json!({ "token": j["token"], "method": "mulligan", "args": [[]] }),
        )
        .await;
        let j = json!({ "state": m["state"] });
        // 人が動く番になっている（自分のメインか、CPU に攻められて防御を選ぶところ）
        let st = &j["state"];
        let human_to_act = (st["phase"] == "main" && st["currentPlayer"] == "p1")
            || (st["phase"] == "defend" && st["defense"]["defenderId"] == "p1");
        assert!(human_to_act, "人の番になっている: {j}");
        if j["state"]["turn"].as_u64().unwrap() > 1 {
            cpu_first += 1;
        }
    }
    assert!(cpu_first > 0, "16部屋のどれかは CPU が先攻");
}
