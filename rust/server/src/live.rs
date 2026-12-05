//! 試合中の部屋の保存と、再起動のあとの作り直し。
//!
//! ゲームのエンジンは「同じデータ＋同じシード＋同じ操作の順 → 同じ結果」なので、部屋ごとに
//! **試合の作り方（`GameRecipe`：シード・先攻・デッキ）と、Game に呼んだ操作の記録（人も CPU も）**を redb に置く。
//! 起動したら、作り方から Game を作り、記録した操作を順に当て直す（AI は動かさない）。
//! 部屋のほかの情報（席・席の鍵・seq・経験値やランクを反映したかの印など）も一緒に置く。
//!
//! - `live_rooms`：部屋のキー（合言葉 / `ranked:…`）→ 部屋の情報（JSON）
//! - `live_room_ops`：(部屋のキー, 何番目) → 操作1つ（JSON）。操作のたびに、増えたぶんだけ足す
//!
//! 送り直し用の知らせ（ring）と WebSocket の接続の数は置かない（つなぎ直した人には盤面を送る）。

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::{Arc, Mutex};

use redb::{Database, ReadableTable, TableDefinition};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use castlefield_core::action::LoggedAction;
use castlefield_core::data::{DeckDef, GameConfig};
use castlefield_core::game::Game;
use castlefield_core::rng::Mulberry32;

use crate::ranked::MatchResult;
use crate::{missions, AppState, RankedMeta, Room, ROOM_EXPIRE_MS};

pub(crate) const LIVE_ROOMS_TABLE: TableDefinition<&str, &str> = TableDefinition::new("live_rooms");
pub(crate) const LIVE_OPS_TABLE: TableDefinition<(&str, u64), &str> =
    TableDefinition::new("live_room_ops");

/// 保存の形の版（形を変えたら上げる。違う版の部屋は作り直さずに捨てる）
const LIVE_VERSION: u32 = 1;

/// 足すデッキ（ランクマッチのクラウドのデッキ）
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ExtraDeck {
    pub id: String,
    pub name: String,
    pub cards: Vec<(String, u32)>,
    pub cost_deck: bool,
}

/// 試合の作り方：data/ から読んだ設定（AppState.base_config）に、これを当てて Game を作る
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GameRecipe {
    pub seed: u32,
    pub deck_mode: String,
    /// 先攻の席（None なら data のまま）
    #[serde(default)]
    pub first_player: Option<String>,
    /// 席ごとのデッキの ID（None なら data のまま）
    #[serde(default)]
    pub setup_decks: Option<Vec<String>>,
    #[serde(default)]
    pub extra_decks: Vec<ExtraDeck>,
}

impl GameRecipe {
    pub fn config(&self, base: &GameConfig) -> GameConfig {
        let mut cfg = base.clone();
        cfg.seed = self.seed;
        cfg.rules.deck_mode = self.deck_mode.clone();
        for d in &self.extra_decks {
            if let Some(decks) = cfg.decks.as_mut() {
                decks.insert(
                    d.id.clone(),
                    DeckDef {
                        name: d.name.clone(),
                        cards: d.cards.clone(),
                        cost_deck: d.cost_deck,
                    },
                );
            }
        }
        if let Some(setup) = cfg.setup.as_mut() {
            if let Some(f) = &self.first_player {
                setup.first_player = Some(f.clone());
            }
            if let Some(list) = &self.setup_decks {
                setup.decks = Some(list.clone());
            }
        }
        cfg
    }

    /// Game を作り、操作の記録を始める（部屋の Game は、いつもこれで作る）
    pub fn build(&self, base: &GameConfig) -> Result<Game, String> {
        let mut g = Game::new(self.config(base))?;
        g.enable_action_log();
        Ok(g)
    }
}

/// ランクマッチの情報（RankedMeta と同じ）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LiveRanked {
    match_id: String,
    users: [(String, String); 2],
    applied: Option<HashMap<String, Value>>,
}

/// `live_rooms` に置く、部屋の情報
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LiveRoom {
    version: u32,
    recipe: GameRecipe,
    /// この試合の操作の数（`live_room_ops` の 0..opsLen）
    ops_len: u64,
    /// 当て直したあとの盤面が同じかを確かめる値（`board_digest`）
    digest: String,
    ai_rng: u32,
    seats: BTreeMap<String, String>,
    cpu_seats: Vec<String>,
    cpu_level: String,
    users: BTreeMap<String, String>,
    ranked: Option<LiveRanked>,
    /// 席の鍵（token → 席）
    tokens: BTreeMap<String, String>,
    seq: u64,
    progress_recorded: bool,
    match_stats: BTreeMap<String, missions::MatchStats>,
    rematch_votes: BTreeSet<String>,
    left: BTreeSet<String>,
    cosmetics: Option<Value>,
    last_action_at: i64,
    last_seen_at: i64,
}

/// 盤面の指紋（席ごとの見え方の JSON の FNV-1a 64）。当て直しで盤面が変わっていないかを確かめる
pub(crate) fn board_digest(game: &Game) -> String {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    let mut eat = |s: &str| {
        for b in s.bytes() {
            h ^= b as u64;
            h = h.wrapping_mul(0x0100_0000_01b3);
        }
    };
    let seats: Vec<String> = game.get_state(None).players.keys().cloned().collect();
    eat(&game.get_state(None).to_json_string());
    for s in &seats {
        eat("|");
        eat(&game.get_state(Some(s)).to_json_string());
    }
    format!("{h:016x}")
}

/// 部屋のキーのログ用の書き方（合言葉はログに出さない）
fn key_for_log(key: &str) -> String {
    if key.starts_with("ranked:") {
        key.to_string()
    } else {
        format!("合言葉の部屋（{}文字）", key.chars().count())
    }
}

/// redb の失敗を文字にする（`?` で使う）
fn dberr<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

fn delete_in(txn: &redb::WriteTransaction, key: &str) -> Result<(), String> {
    txn.open_table(LIVE_ROOMS_TABLE)
        .map_err(dberr)?
        .remove(key)
        .map_err(dberr)?;
    txn.open_table(LIVE_OPS_TABLE)
        .map_err(dberr)?
        .retain_in((key, 0u64)..=(key, u64::MAX), |_, _| false)
        .map_err(dberr)?;
    Ok(())
}

/// 部屋の記録を消す（後片付け・全員が出たとき・作り直せなかったとき）
pub(crate) fn delete_room(db: &Database, key: &str) {
    let r = (|| -> Result<(), String> {
        let txn = db.begin_write().map_err(dberr)?;
        delete_in(&txn, key)?;
        txn.commit().map_err(dberr)?;
        Ok(())
    })();
    if let Err(e) = r {
        eprintln!("live rooms: {} を消せませんでした: {e}", key_for_log(key));
    }
}

impl Room {
    /// 部屋を保存する（状態を変えたあとに、部屋の鍵を持ったまま呼ぶ）。Game の操作の記録のうち、まだ置いていないぶんを足し、
    /// 部屋の情報を書きかえる（1つの書き込みのトランザクション）。席の鍵が1つも残っていなければ（全員が出た）、記録を消す。
    /// 作り方のない部屋（テストで直に作ったもの）・片付けた部屋は保存しない
    pub fn persist(&mut self, state: &AppState) {
        if self.removed || self.key.is_empty() {
            return;
        }
        let Some(recipe) = self.recipe.clone() else {
            return;
        };
        for a in self.game.take_action_log() {
            self.ops.push(a.to_json_string());
        }
        let tokens: BTreeMap<String, String> = state
            .tokens
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .filter(|(_, (k, _))| *k == self.key)
            .map(|(t, (_, seat))| (t.clone(), seat.clone()))
            .collect();
        let db = state.db.lock().unwrap_or_else(|e| e.into_inner());
        if tokens.is_empty() {
            delete_room(&db, &self.key);
            self.saved_ops = 0;
            self.ops_reset = false;
            return;
        }
        let meta = LiveRoom {
            version: LIVE_VERSION,
            recipe,
            ops_len: self.ops.len() as u64,
            digest: board_digest(&self.game),
            ai_rng: self.ai_rng.state(),
            seats: self.seats.clone().into_iter().collect(),
            cpu_seats: self.cpu_seats.clone(),
            cpu_level: self.cpu_level.clone(),
            users: self.users.clone().into_iter().collect(),
            ranked: self.ranked.as_ref().map(|m| LiveRanked {
                match_id: m.match_id.clone(),
                users: m.users.clone(),
                applied: m.applied.clone(),
            }),
            tokens,
            seq: self.seq,
            progress_recorded: self.progress_recorded,
            match_stats: self.match_stats.clone().into_iter().collect(),
            rematch_votes: self.rematch_votes.clone(),
            left: self.left.clone(),
            cosmetics: self.cosmetics.clone(),
            last_action_at: self.last_action_at,
            last_seen_at: self.last_seen_at,
        };
        let Ok(meta_json) = serde_json::to_string(&meta) else {
            return;
        };
        let key = self.key.clone();
        let (reset, from) = if self.ops_reset {
            (true, 0)
        } else {
            (false, self.saved_ops)
        };
        let r = (|| -> Result<(), String> {
            let txn = db.begin_write().map_err(dberr)?;
            {
                let mut ops = txn.open_table(LIVE_OPS_TABLE).map_err(dberr)?;
                if reset {
                    ops.retain_in((key.as_str(), 0u64)..=(key.as_str(), u64::MAX), |_, _| {
                        false
                    })
                    .map_err(dberr)?;
                }
                for (i, op) in self.ops.iter().enumerate().skip(from) {
                    ops.insert((key.as_str(), i as u64), op.as_str())
                        .map_err(dberr)?;
                }
                txn.open_table(LIVE_ROOMS_TABLE)
                    .map_err(dberr)?
                    .insert(key.as_str(), meta_json.as_str())
                    .map_err(dberr)?;
            }
            txn.commit().map_err(dberr)?;
            Ok(())
        })();
        match r {
            Ok(()) => {
                self.saved_ops = self.ops.len();
                self.ops_reset = false;
            }
            Err(e) => eprintln!(
                "live rooms: {} を保存できませんでした: {e}",
                key_for_log(&self.key)
            ),
        }
    }

    /// 新しい試合にする（「もう1回」）。作り方と Game を入れかえ、保存してある前の試合の操作は次の保存で消す
    pub fn replace_game(&mut self, recipe: GameRecipe, game: Game) {
        self.game = game;
        self.recipe = Some(recipe);
        self.ops.clear();
        self.saved_ops = 0;
        self.ops_reset = true;
    }
}

/// 1つの部屋を、保存した記録から作り直す
fn rebuild(
    state: &AppState,
    ops_table: &impl ReadableTable<(&'static str, u64), &'static str>,
    key: &str,
    meta: LiveRoom,
    now: i64,
) -> Result<Room, String> {
    if meta.version != LIVE_VERSION {
        return Err(format!("保存の形の版が違います（{}）", meta.version));
    }
    if now - meta.last_seen_at >= ROOM_EXPIRE_MS {
        return Err("長いあいだだれもいなかった部屋です".into());
    }
    if meta.tokens.is_empty() {
        return Err("席の鍵がありません".into());
    }
    let mut game = meta.recipe.build(&state.base_config)?;
    let mut ops: Vec<String> = Vec::with_capacity(meta.ops_len as usize);
    for i in 0..meta.ops_len {
        let text = ops_table
            .get((key, i))
            .map_err(|e| e.to_string())?
            .ok_or_else(|| format!("{i}番目の操作がありません"))?
            .value()
            .to_string();
        let op = LoggedAction::from_json_str(&text).map_err(|e| format!("{i}番目の操作: {e}"))?;
        if game.apply_action(&op.action) != op.ok {
            return Err(format!(
                "{i}番目の操作の結果が変わりました（データが変わった？）"
            ));
        }
        ops.push(text);
    }
    let _ = game.drain_events();
    let _ = game.take_action_log();
    if board_digest(&game) != meta.digest {
        return Err("やり直した盤面が、保存した盤面と違います（データが変わった？）".into());
    }
    let mut room = Room::new(game, 0);
    room.key = key.to_string();
    room.recipe = Some(meta.recipe);
    room.saved_ops = ops.len();
    room.ops = ops;
    room.ai_rng = Mulberry32::new(meta.ai_rng);
    room.seats = meta.seats.into_iter().collect();
    room.cpu_seats = meta.cpu_seats;
    room.cpu_level = meta.cpu_level;
    room.users = meta.users.into_iter().collect();
    room.ranked = meta.ranked.map(|m| RankedMeta {
        match_id: m.match_id,
        users: m.users,
        applied: m.applied,
    });
    room.seq = meta.seq;
    room.progress_recorded = meta.progress_recorded;
    room.match_stats = meta.match_stats.into_iter().collect();
    room.rematch_votes = meta.rematch_votes;
    room.left = meta.left;
    room.cosmetics = meta.cosmetics;
    // ランクマッチは、止まっていたあいだを「放置」に数えない（再起動の直後に、相手の勝ちの申し出が通らないように）
    room.last_action_at = if room.ranked.is_some() {
        meta.last_action_at.max(now)
    } else {
        meta.last_action_at
    };
    room.last_seen_at = meta.last_seen_at;
    Ok(room)
}

/// 起動のとき：保存してある部屋を全部作り直して、部屋・席の鍵・ランクマッチの「対戦が決まった」知らせに入れる。
/// 作り直せなかった部屋（記録が壊れている・データが変わった・古すぎる）は、記録を消してログに出す（サーバーは止めない）。
/// 返り値は（作り直した数, 捨てた数）
pub(crate) fn restore_rooms(state: &AppState) -> (usize, usize) {
    let now = (state.clock)();
    let mut restored: Vec<(String, Room, BTreeMap<String, String>)> = Vec::new();
    let mut dropped: Vec<(String, String)> = Vec::new();
    {
        let db = state.db.lock().unwrap_or_else(|e| e.into_inner());
        let read = (|| -> Result<(), String> {
            let txn = db.begin_read().map_err(dberr)?;
            let rooms = txn.open_table(LIVE_ROOMS_TABLE).map_err(dberr)?;
            let ops = txn.open_table(LIVE_OPS_TABLE).map_err(dberr)?;
            for entry in rooms.iter().map_err(dberr)? {
                let (k, v) = entry.map_err(dberr)?;
                let key = k.value().to_string();
                let meta: LiveRoom = match serde_json::from_str(v.value()) {
                    Ok(m) => m,
                    Err(e) => {
                        dropped.push((key, format!("部屋の情報が読めません: {e}")));
                        continue;
                    }
                };
                let tokens = meta.tokens.clone();
                match rebuild(state, &ops, &key, meta, now) {
                    Ok(room) => restored.push((key, room, tokens)),
                    Err(e) => dropped.push((key, e)),
                }
            }
            Ok(())
        })();
        if let Err(e) = read {
            eprintln!("live rooms: 保存した部屋を読めませんでした: {e}");
        }
        for (key, why) in &dropped {
            eprintln!("live rooms: {} を捨てました: {why}", key_for_log(key));
            delete_room(&db, key);
        }
    }
    let n = restored.len();
    let mut rooms = state.rooms.write().unwrap_or_else(|e| e.into_inner());
    let mut toks = state.tokens.write().unwrap_or_else(|e| e.into_inner());
    let mut mm = state.matchmaker.lock().unwrap_or_else(|e| e.into_inner());
    for (key, room, tokens) in restored {
        // ランクマッチ：待合室で「対戦が決まった」を聞き直せるように（ページを読み直した人がつなぎ直すため）
        if let Some(meta) = &room.ranked {
            for (seat, uid) in meta.users.iter() {
                if let Some((t, _)) = tokens.iter().find(|(_, s)| *s == seat) {
                    mm.results.insert(
                        uid.clone(),
                        MatchResult::Matched {
                            room_key: key.clone(),
                            token: t.clone(),
                            player_id: seat.clone(),
                            at: now,
                        },
                    );
                }
            }
        }
        for (t, seat) in tokens {
            toks.insert(t, (key.clone(), seat));
        }
        rooms.insert(key, Arc::new(Mutex::new(room)));
    }
    if n > 0 || !dropped.is_empty() {
        println!(
            "live rooms: {n} 部屋を作り直しました（捨てた部屋 {}）",
            dropped.len()
        );
    }
    (n, dropped.len())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn data_dir() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .parent()
            .unwrap()
            .join("data")
    }

    /// 人（p1）の番なら、受ける・捨てる・ターンを終える。そのあと CPU を動かす
    fn drive(room: &mut Room) {
        let st = crate::state_to_value(&room.game.get_state(Some("p1")));
        match room.game.phase() {
            "mulligan" => {
                let _ = room.game.mulligan("p1", &[]);
            }
            "defend" if st["defense"]["defenderId"] == "p1" => {
                let _ = room.game.pass_defense();
            }
            "discard" if room.game.current_player_id() == "p1" => {
                let hand = st["players"]["p1"]["hand"].as_array().unwrap();
                let need = hand.len() - st["players"]["p1"]["maxHand"].as_u64().unwrap() as usize;
                let ids: Vec<String> = hand[..need]
                    .iter()
                    .map(|c| c["cardId"].as_str().unwrap().to_string())
                    .collect();
                let _ = room.game.discard(&ids);
            }
            "main" if room.game.current_player_id() == "p1" => {
                let _ = room.game.end_turn();
            }
            _ => {}
        }
        let evs = room.game.drain_events();
        room.push_events(evs);
        room.run_cpus();
    }

    /// CPU の乱数（ai_rng）も保存する：作り直した部屋と、作り直さなかった部屋は、同じ人の操作のあとで同じ続きになる
    #[test]
    fn restored_cpu_room_continues_exactly_like_the_original() {
        let db = std::env::temp_dir().join(format!("cf_live_unit_{}.redb", std::process::id()));
        let _ = std::fs::remove_file(&db);
        let st = crate::create_state(&data_dir(), &db).unwrap();
        let recipe = GameRecipe {
            seed: 4242,
            deck_mode: "cost".into(),
            first_player: Some("p2".into()),
            setup_decks: None,
            extra_decks: Vec::new(),
        };
        let mut room = Room::new(recipe.build(&st.base_config).unwrap(), 5);
        room.key = "unit-cpu".into();
        room.recipe = Some(recipe);
        room.seats.insert("p1".into(), "人".into());
        room.seats.insert("p2".into(), "CPU".into());
        room.cpu_seats.push("p2".into());
        room.cpu_level = "normal".into();
        room.seen((st.clock)());
        st.tokens
            .write()
            .unwrap()
            .insert("tok".into(), ("unit-cpu".into(), "p1".into()));
        let evs = room.game.start();
        room.push_events(evs);
        room.run_cpus();
        for _ in 0..6 {
            drive(&mut room);
        }
        // 作り直したときの初めの値（Room::new の 777 ^ seq）とは違う値にしておく（保存した値が使われるのを確かめる）
        room.ai_rng = Mulberry32::new(0x1234_5678);
        room.persist(&st);
        let start_rng = room.ai_rng.state();
        drop(st);

        let st2 = crate::create_state(&data_dir(), &db).unwrap();
        let restored = st2.rooms.read().unwrap()["unit-cpu"].clone();
        let mut again = restored.lock().unwrap();
        assert_eq!(again.ai_rng.state(), start_rng);
        assert_eq!(again.seq, room.seq);
        assert_eq!(board_digest(&again.game), board_digest(&room.game));
        for _ in 0..300 {
            if room.game.phase() == "gameOver" {
                break;
            }
            drive(&mut room);
            drive(&mut again);
            assert_eq!(board_digest(&again.game), board_digest(&room.game));
            assert_eq!(again.ai_rng.state(), room.ai_rng.state());
        }
        assert_eq!(again.game.phase(), "gameOver");
        drop(again);
        drop(restored);
        drop(st2);
        let _ = std::fs::remove_file(db);
    }
}
