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
    let db = state.db.lock().unwrap();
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
    let db = state.db.lock().unwrap();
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
    let db = state.db.lock().unwrap();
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
    let db = state.db.lock().unwrap();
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
