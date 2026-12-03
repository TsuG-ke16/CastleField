//! クラウドのデッキ（docs/accounts.md「デッキ」。旧 Node 版の accounts.js の getDecks / putDecks / importDecks を移した）。
//!
//! - モード（世界）ごとに4枠（`DECK_SLOTS`）。`{ active, slots: [{ name, list } | null ×4], revision }`。モードを省略すると王国（kingdom）。
//!   使えるのは data/modes.json の available のモードだけ
//! - 保存（put）：`baseRevision` を渡し、ほかの端末が先に変えていたら断る（`conflict: true` と今の `revision`。ほかの端末の変更を消さない）
//! - 取り込み（import）：持っているデッキは消さず、まだないデッキを空き枠へ。同じ名前・同じ中身はもうあるものとして飛ばす（何度送っても同じ）
//! - カードは data/cards.json にあるものだけ・1種類1〜99枚・合計1〜300枚・名前は1〜24文字（制御文字は空白に）
use std::collections::BTreeMap;
use std::sync::atomic::Ordering;
use std::sync::Arc;

use axum::extract::State;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::Json;
use redb::{Database, ReadableTable, TableDefinition};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::{ranked, AppState};

/// (userId|モード) → デッキの JSON
pub(crate) const DECKS_TABLE: TableDefinition<&str, &str> = TableDefinition::new("decks");
pub const DECK_SLOTS: usize = 4;
pub const MAX_DECK_NAME: usize = 24;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Deck {
    pub name: String,
    pub list: BTreeMap<String, u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct DeckSet {
    pub active: usize,
    pub slots: Vec<Option<Deck>>,
    pub revision: u64,
}

fn key(uid: &str, mode: &str) -> String {
    format!("{uid}|{mode}")
}

fn empty() -> DeckSet {
    DeckSet {
        active: 0,
        slots: vec![None; DECK_SLOTS],
        revision: 0,
    }
}

fn load(db: &Database, uid: &str, mode: &str) -> Result<DeckSet, String> {
    let txn = db.begin_read().map_err(|e| e.to_string())?;
    let t = match txn.open_table(DECKS_TABLE) {
        Ok(t) => t,
        Err(redb::TableError::TableDoesNotExist(_)) => return Ok(empty()),
        Err(e) => return Err(e.to_string()),
    };
    match t.get(key(uid, mode).as_str()).map_err(|e| e.to_string())? {
        None => Ok(empty()),
        Some(v) => {
            let mut d: DeckSet = serde_json::from_str(v.value())
                .map_err(|e| format!("デッキの記録が壊れています: {e}"))?;
            d.slots.resize(DECK_SLOTS, None);
            Ok(d)
        }
    }
}

fn save(db: &Database, uid: &str, mode: &str, d: &DeckSet) -> Result<(), String> {
    let txn = db.begin_write().map_err(|e| e.to_string())?;
    {
        let mut t = txn.open_table(DECKS_TABLE).map_err(|e| e.to_string())?;
        let s = serde_json::to_string(d).map_err(|e| e.to_string())?;
        t.insert(key(uid, mode).as_str(), s.as_str())
            .map_err(|e| e.to_string())?;
    }
    txn.commit().map_err(|e| e.to_string())
}

/// アカウントを消すとき：その人の全モードのデッキを消す（同じ書き込みトランザクションの中で）
pub(crate) fn delete_user(txn: &redb::WriteTransaction, uid: &str) -> Result<(), String> {
    let mut t = txn.open_table(DECKS_TABLE).map_err(|e| e.to_string())?;
    let prefix = format!("{uid}|");
    let mine: Vec<String> = t
        .iter()
        .map_err(|e| e.to_string())?
        .filter_map(|r| r.ok())
        .map(|(k, _)| k.value().to_string())
        .filter(|k| k.starts_with(&prefix))
        .collect();
    for k in mine {
        t.remove(k.as_str()).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// データの書き出し用：使えるモードごとのデッキ
pub(crate) fn export_for(state: &AppState, uid: &str) -> Result<Value, String> {
    let db = state.db.lock().unwrap_or_else(|e| e.into_inner());
    let mut out = serde_json::Map::new();
    for m in available_modes(state) {
        out.insert(m.clone(), json!(load(&db, uid, &m)?));
    }
    Ok(Value::Object(out))
}

/// data/modes.json の available のモード（読めなければ王国だけ）
fn available_modes(state: &AppState) -> Vec<String> {
    state.deck_modes.clone()
}

/// data/modes.json から、デッキを保存できるモード（available）を読む
pub fn load_deck_modes(data_dir: &std::path::Path) -> Vec<String> {
    let v: Option<Value> = std::fs::read_to_string(data_dir.join("modes.json"))
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok());
    let mut out: Vec<String> = v
        .as_ref()
        .and_then(|v| v.get("modes"))
        .and_then(|m| m.as_object())
        .map(|m| {
            m.iter()
                .filter(|(_, x)| x.get("available").and_then(|a| a.as_bool()) == Some(true))
                .map(|(k, _)| k.clone())
                .collect()
        })
        .unwrap_or_default();
    if out.is_empty() {
        out.push("kingdom".into());
    }
    out
}

/// 送られたデッキの形を確かめて、きれいにする（JS の validateDeckSlots と同じ決まり）
fn clean_slots(
    state: &AppState,
    active: Option<&Value>,
    slots: Option<&Value>,
) -> Result<(usize, Vec<Option<Deck>>), String> {
    let bad = || "デッキの形が正しくありません".to_string();
    let arr = slots.and_then(|s| s.as_array()).ok_or_else(bad)?;
    if arr.len() > DECK_SLOTS {
        return Err(bad());
    }
    let mut out = Vec::with_capacity(DECK_SLOTS);
    for i in 0..DECK_SLOTS {
        let d = arr.get(i).cloned().unwrap_or(Value::Null);
        if d.is_null() {
            out.push(None);
            continue;
        }
        let name = d.get("name").and_then(|x| x.as_str()).ok_or_else(bad)?;
        let list = d.get("list").and_then(|x| x.as_object()).ok_or_else(bad)?;
        let name: String = name
            .chars()
            .map(|c| if c.is_control() { ' ' } else { c })
            .collect::<String>()
            .trim()
            .chars()
            .take(MAX_DECK_NAME)
            .collect();
        if name.is_empty() {
            return Err("デッキの名前を入れてください".into());
        }
        let mut clean = BTreeMap::new();
        let mut total = 0u32;
        for (t, n) in list {
            let n = n
                .as_u64()
                .filter(|n| (1..=99).contains(n))
                .ok_or("カードの枚数が正しくありません")? as u32;
            if !state.base_config.cards.contains_key(t.as_str()) {
                return Err("知らないカードが入っています".into());
            }
            clean.insert(t.clone(), n);
            total += n;
        }
        if !(1..=300).contains(&total) {
            return Err("デッキの枚数が正しくありません".into());
        }
        out.push(Some(Deck { name, list: clean }));
    }
    let first = out.iter().position(|d| d.is_some()).unwrap_or(0);
    let active = active
        .and_then(|a| a.as_u64())
        .map(|a| a as usize)
        .filter(|a| out.get(*a).is_some_and(|d| d.is_some()))
        .unwrap_or(first);
    Ok((active, out))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DecksReq {
    user_id: String,
    secret: String,
    #[serde(default)]
    mode: Option<String>,
    #[serde(default)]
    active: Option<Value>,
    #[serde(default)]
    slots: Option<Value>,
    #[serde(default)]
    base_revision: Option<u64>,
}

type Resp = (StatusCode, Json<Value>);

fn no(reason: impl Into<String>) -> Resp {
    (
        StatusCode::OK,
        Json(json!({ "ok": false, "reason": reason.into() })),
    )
}

fn ok_set(d: &DeckSet, extra: Value) -> Resp {
    let mut v = json!({ "ok": true, "active": d.active, "slots": d.slots, "revision": d.revision });
    if let (Some(o), Some(e)) = (v.as_object_mut(), extra.as_object()) {
        for (k, x) in e {
            o.insert(k.clone(), x.clone());
        }
    }
    (StatusCode::OK, Json(v))
}

/// 本人確認とモードの確認
fn begin(state: &AppState, req: &DecksReq) -> Result<(String, String), Resp> {
    let acc = ranked::authenticate(state, &req.user_id, &req.secret)?;
    let mode = req.mode.clone().unwrap_or_else(|| "kingdom".into());
    if !available_modes(state).contains(&mode) {
        return Err(no("そのモードは使えません"));
    }
    Ok((acc.user_id, mode))
}

/// 自分のデッキ（モードごと）
pub async fn api_decks_get(
    State(state): State<Arc<AppState>>,
    Json(req): Json<DecksReq>,
) -> impl IntoResponse {
    state.requests_total.fetch_add(1, Ordering::Relaxed);
    let (uid, mode) = match begin(&state, &req) {
        Ok(x) => x,
        Err(e) => return e,
    };
    let db = state.db.lock().unwrap_or_else(|e| e.into_inner());
    match load(&db, &uid, &mode) {
        Ok(d) => ok_set(&d, json!({})),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "ok": false, "reason": e })),
        ),
    }
}

/// 保存（baseRevision が今と違えば、ほかの端末の変更を消さないよう断る）
pub async fn api_decks_put(
    State(state): State<Arc<AppState>>,
    Json(req): Json<DecksReq>,
) -> impl IntoResponse {
    state.requests_total.fetch_add(1, Ordering::Relaxed);
    let (uid, mode) = match begin(&state, &req) {
        Ok(x) => x,
        Err(e) => return e,
    };
    let (active, slots) = match clean_slots(&state, req.active.as_ref(), req.slots.as_ref()) {
        Ok(x) => x,
        Err(r) => return no(r),
    };
    let db = state.db.lock().unwrap_or_else(|e| e.into_inner());
    let cur = match load(&db, &uid, &mode) {
        Ok(d) => d,
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "ok": false, "reason": e })),
            )
        }
    };
    if req.base_revision.is_some_and(|b| b != cur.revision) {
        return (
            StatusCode::OK,
            Json(
                json!({ "ok": false, "reason": "ほかの端末でデッキが変わっています", "conflict": true, "revision": cur.revision }),
            ),
        );
    }
    let next = DeckSet {
        active,
        slots,
        revision: cur.revision + 1,
    };
    if let Err(e) = save(&db, &uid, &mode, &next) {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "ok": false, "reason": e })),
        );
    }
    ok_set(&next, json!({}))
}

/// 端末のデッキの取り込み（持っているデッキは消さず、ないものを空き枠へ。何度送っても同じ）
pub async fn api_decks_import(
    State(state): State<Arc<AppState>>,
    Json(req): Json<DecksReq>,
) -> impl IntoResponse {
    state.requests_total.fetch_add(1, Ordering::Relaxed);
    let (uid, mode) = match begin(&state, &req) {
        Ok(x) => x,
        Err(e) => return e,
    };
    let (active, incoming) = match clean_slots(&state, req.active.as_ref(), req.slots.as_ref()) {
        Ok(x) => x,
        Err(r) => return no(r),
    };
    let db = state.db.lock().unwrap_or_else(|e| e.into_inner());
    let cur = match load(&db, &uid, &mode) {
        Ok(d) => d,
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "ok": false, "reason": e })),
            )
        }
    };
    let had_any = cur.slots.iter().any(|d| d.is_some());
    let mut slots = cur.slots.clone();
    let (mut imported, mut skipped) = (0usize, 0usize);
    let mut first_placed = None;
    for (i, d) in incoming.iter().enumerate() {
        let Some(d) = d else { continue };
        if slots.iter().any(|x| x.as_ref() == Some(d)) {
            continue;
        }
        let Some(free) = slots.iter().position(|x| x.is_none()) else {
            skipped += 1;
            continue;
        };
        slots[free] = Some(d.clone());
        imported += 1;
        if i == active {
            first_placed = Some(free);
        }
    }
    let mut out = cur.clone();
    if imported > 0 {
        let act = if had_any {
            cur.active
        } else {
            first_placed
                .or_else(|| slots.iter().position(|x| x.is_some()))
                .unwrap_or(0)
        };
        out = DeckSet {
            active: act,
            slots,
            revision: cur.revision + 1,
        };
        if let Err(e) = save(&db, &uid, &mode, &out) {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "ok": false, "reason": e })),
            );
        }
    }
    ok_set(
        &out,
        json!({ "imported": imported > 0, "skipped": skipped }),
    )
}

/// コスト制のデッキの決まりを確かめるための data（cards.json・rarities.json・rules.json をそのまま持つ）
#[derive(Debug, Clone, Default)]
pub struct CostDeckData {
    pub cards: Value,
    pub rarities: Value,
    pub cost_min: i64,
    pub cost_max: i64,
}

pub fn load_cost_deck_data(data_dir: &std::path::Path) -> Result<CostDeckData, String> {
    let read = |f: &str| -> Result<Value, String> {
        let t = std::fs::read_to_string(data_dir.join(f)).map_err(|e| format!("{f}: {e}"))?;
        serde_json::from_str(&t).map_err(|e| format!("{f}: {e}"))
    };
    let rules = read("rules.json")?;
    Ok(CostDeckData {
        cards: read("cards.json")?,
        rarities: read("rarities.json")?,
        // rules に書いていなければ既定値（JS の DECK_COST_DEFAULTS）
        cost_min: rules
            .get("deckCostMin")
            .and_then(|x| x.as_i64())
            .unwrap_or(90),
        cost_max: rules
            .get("deckCostMax")
            .and_then(|x| x.as_i64())
            .unwrap_or(100),
    })
}

/// コスト制のデッキの決まりに合うか（JS の Setup.js の checkCostDeck と同じ決まり。合わなければ最初の問題の文）
pub fn check_cost_deck(d: &CostDeckData, list: &BTreeMap<String, u32>) -> Result<(), String> {
    let mut problems: Vec<String> = Vec::new();
    let mut counts: BTreeMap<String, i64> = BTreeMap::new();
    let mut cost = 0i64;
    for (t, &n) in list {
        let Some(def) = d.cards.get(t.as_str()) else {
            problems.push(format!("「{t}」というカードはありません"));
            continue;
        };
        let name = def.get("name").and_then(|x| x.as_str()).unwrap_or(t);
        if n == 0 {
            continue;
        }
        if def.get("monster").is_some() {
            problems.push(format!("「{name}」はデッキに入れられません"));
            continue;
        }
        let rarity = def.get("rarity").and_then(|x| x.as_str()).unwrap_or("");
        let rid = def
            .get("deckAs")
            .and_then(|x| x.as_str())
            .or_else(|| {
                d.rarities
                    .get(rarity)
                    .and_then(|r| r.get("deckAs"))
                    .and_then(|x| x.as_str())
            })
            .unwrap_or(rarity)
            .to_string();
        let Some(rdef) = d.rarities.get(rid.as_str()) else {
            problems.push(format!("「{name}」のレアリティがわかりません"));
            continue;
        };
        let max_copies = rdef
            .get("maxCopies")
            .and_then(|x| x.as_i64())
            .unwrap_or(i64::MAX)
            .min(
                def.get("maxCopies")
                    .and_then(|x| x.as_i64())
                    .unwrap_or(i64::MAX),
            );
        if i64::from(n) > max_copies {
            problems.push(format!("「{name}」は{max_copies}枚までです（{n}枚）"));
        }
        *counts.entry(rid.clone()).or_insert(0) += i64::from(n);
        cost += i64::from(n) * rdef.get("deckCost").and_then(|x| x.as_i64()).unwrap_or(0);
    }
    for (rid, n) in &counts {
        let r = &d.rarities[rid.as_str()];
        if let Some(limit) = r.get("deckLimit").and_then(|x| x.as_i64()) {
            if *n > limit {
                let rname = r.get("name").and_then(|x| x.as_str()).unwrap_or(rid);
                problems.push(format!("{rname}は合計{limit}枚までです（{n}枚）"));
            }
        }
    }
    if cost > d.cost_max {
        problems.push(format!(
            "合計コストが{}を超えています（{cost}）",
            d.cost_max
        ));
    }
    if cost < d.cost_min {
        problems.push(format!("合計コストが{}未満です（{cost}）", d.cost_min));
    }
    match problems.into_iter().next() {
        Some(p) => Err(p),
        None => Ok(()),
    }
}

/// ホーム用：使用中のデッキ（王国）の枠と名前。なければ null
pub(crate) fn active_deck_name(state: &AppState, uid: &str) -> Value {
    let db = state.db.lock().unwrap_or_else(|e| e.into_inner());
    match load(&db, uid, "kingdom") {
        Ok(set) => match set.slots.get(set.active).and_then(|d| d.as_ref()) {
            Some(d) => json!({ "slot": set.active, "name": d.name }),
            None => Value::Null,
        },
        Err(_) => Value::Null,
    }
}

/// ランクマッチで使うデッキ：その人のクラウドの使用中のデッキ（王国）が、コスト制の決まりに合えばそれ。合わなければ None（見本のデッキ）
pub(crate) fn ranked_deck(state: &AppState, uid: &str) -> Option<Deck> {
    let db = state.db.lock().unwrap_or_else(|e| e.into_inner());
    let set = load(&db, uid, "kingdom").ok()?;
    let deck = set.slots.get(set.active)?.clone()?;
    check_cost_deck(&state.cost_deck_data, &deck.list).ok()?;
    Some(deck)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn data() -> CostDeckData {
        let root = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .parent()
            .unwrap()
            .to_path_buf();
        load_cost_deck_data(&root.join("data")).unwrap()
    }

    fn list(v: Value) -> BTreeMap<String, u32> {
        v.as_object()
            .unwrap()
            .iter()
            .map(|(k, n)| (k.clone(), n.as_u64().unwrap() as u32))
            .collect()
    }

    /// JS の checkCostDeck（js/game/Setup.js）で出した結果と同じになる
    #[test]
    fn cost_deck_rules_match_js() {
        let d = data();
        let balance = json!({"infantry":4,"scout":2,"spearman":3,"cavalry":3,"fireball":4,"thunder":3,"shield":4,"sandbag":2,"wall":2,"heal":2,"minorHeal":1,"heavy":3,"knight":3,"meteor":2,"steelShield":2,"greatHeal":1,"giant":1,"paladin":1,"starfall":2});
        assert_eq!(check_cost_deck(&d, &list(balance)), Ok(()));
        let cases = [
            (json!({ "infantry": 10 }), "合計コストが90未満です（10）"),
            (
                json!({ "infantry": 11, "knight": 40 }),
                "「歩兵」は10枚までです（11枚）",
            ),
            (
                json!({ "beast_golem": 1 }),
                "「ゴーレム（魔物）」はデッキに入れられません",
            ),
            (json!({ "hero": 6 }), "「勇者」は3枚までです（6枚）"),
            (
                json!({ "kingTreasure": 2 }),
                "「王の財宝」は1枚までです（2枚）",
            ),
        ];
        for (l, want) in cases {
            assert_eq!(
                check_cost_deck(&d, &list(l.clone())),
                Err(want.to_string()),
                "{l}"
            );
        }
        assert!(check_cost_deck(&d, &list(json!({ "nope": 1 }))).is_err());
    }
}
