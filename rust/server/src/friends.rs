//! フレンド機能のサーバー側。ゲスト本人確認（ranked::authenticate）を通った人だけが使える。
//! - 保存は redb の3つの表：friends（userId → FriendRecord）・friend_codes（コード → userId）・friend_code_of（userId → コード）
//! - 二人の記録を変える操作は、1つの書き込みトランザクションの中で両方を更新して commit する。
//!   途中で断ったとき（ok:false）は commit せずに捨てるので、片方だけ変わった状態は残らない
//! - db の鍵は await をまたいで持たない（ハンドラはすべて同期の処理だけ）
//!
//! 自分の userId は本人確認用なので、相手を指すときは `targetId` を使う（旧 Node 版は `userId` だった）

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::Ordering;
use std::sync::Arc;

use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Json};
use redb::{ReadOnlyTable, ReadableTable, Table, TableDefinition, TableError};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::ranked::{self, Account, ACCOUNTS_TABLE};
use crate::AppState;

const FRIENDS_TABLE: TableDefinition<&str, &str> = TableDefinition::new("friends");
/// フレンドコード → userId
const CODES_TABLE: TableDefinition<&str, &str> = TableDefinition::new("friend_codes");
/// userId → フレンドコード
const CODE_OF_TABLE: TableDefinition<&str, &str> = TableDefinition::new("friend_code_of");

pub const MAX_FRIENDS: usize = 50;
pub const MAX_INCOMING: usize = 50;
pub const MAX_OUTGOING: usize = 20;
pub const MAX_BLOCKED: usize = 200;
pub const MAX_SEARCH: usize = 20;
/// 検索は1分に20回まで（旧 Node 版と同じ）
pub const SEARCH_PER_MINUTE: usize = 20;
/// 新しい申請（返事待ちになるもの）は1時間に10件まで（旧 Node 版と同じ。即成立・断られた申請は数えない）
pub const REQUESTS_PER_HOUR: usize = 10;

/// オンラインとみなす時間（最後に一覧・招待を読んでから。画面は開いている間ときどき読む）
pub const PRESENCE_MS: i64 = 75_000;
/// 招待の有効期限
pub const INVITE_TTL_MS: i64 = 2 * 60_000;
/// 招待は1分に6回まで（旧 Node 版と同じ）
pub const INVITES_PER_MINUTE: usize = 6;

#[derive(Clone)]
struct Invite {
    id: String,
    from: String,
    to: String,
    passphrase: String,
    at: i64,
}

/// オンライン状態と招待（メモリだけ。サーバーを起動し直すと消える）
#[derive(Default)]
pub struct Live {
    seen: HashMap<String, i64>,
    invites: Vec<Invite>,
}

impl Live {
    /// アカウントを消したとき、その人のオンライン状態と、出した・届いた招待を消す
    pub(crate) fn forget(&mut self, user: &str) {
        self.seen.remove(user);
        self.invites.retain(|i| i.from != user && i.to != user);
    }

    fn touch(&mut self, user: &str, now: i64) {
        if self.seen.len() > 10_000 {
            self.seen.retain(|_, &mut t| now - t <= PRESENCE_MS);
        }
        self.seen.insert(user.to_string(), now);
    }
    fn online(&self, user: &str, now: i64) -> bool {
        self.seen.get(user).is_some_and(|&t| now - t <= PRESENCE_MS)
    }
    fn sweep(&mut self, now: i64) {
        self.invites.retain(|i| now - i.at <= INVITE_TTL_MS);
    }
}

/// 回数の制限（メモリだけ。サーバーを起動し直すと消える）
#[derive(Default)]
pub struct RateLimits {
    hits: HashMap<(String, &'static str), VecDeque<i64>>,
}

impl RateLimits {
    /// 直近 window_ms に max 回より少なければ1回ぶん記録して true。多ければ記録せず false
    pub(crate) fn hit(
        &mut self,
        user: &str,
        kind: &'static str,
        max: usize,
        window_ms: i64,
        now: i64,
    ) -> bool {
        // 古い記録がたまり続けないよう、ときどき空の記録を消す
        if self.hits.len() > 10_000 {
            self.hits
                .retain(|_, q| q.back().is_some_and(|&t| now - t < 3_600_000));
        }
        let q = self.hits.entry((user.to_string(), kind)).or_default();
        while q.front().is_some_and(|&t| now - t >= window_ms) {
            q.pop_front();
        }
        if q.len() >= max {
            return false;
        }
        q.push_back(now);
        true
    }
}

/// ブロックされているときも同じ文で断る（ブロックされたと分からないように）
const NOT_SENT: &str = "申請を送れませんでした";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Entry {
    user_id: String,
    at: i64,
}

fn yes() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FriendRecord {
    /// 申請を受けるか（false なら、届く申請を「申請を送れませんでした」で断る）
    #[serde(default = "yes")]
    accept_requests: bool,
    /// 名前検索に出るか（false でもフレンドコードでは見つかる。旧 Node 版と同じ）
    #[serde(default = "yes")]
    searchable: bool,
    /// 対戦の招待を受けるか
    #[serde(default = "yes")]
    accept_invites: bool,
    /// フレンドにオンライン状態を見せるか
    #[serde(default = "yes")]
    show_online: bool,
    #[serde(default)]
    friends: Vec<Entry>,
    /// 届いた申請
    #[serde(default)]
    incoming: Vec<Entry>,
    /// 送った申請
    #[serde(default)]
    outgoing: Vec<Entry>,
    #[serde(default)]
    blocked: Vec<Entry>,
}

impl Default for FriendRecord {
    fn default() -> Self {
        FriendRecord {
            accept_requests: true,
            searchable: true,
            accept_invites: true,
            show_online: true,
            friends: vec![],
            incoming: vec![],
            outgoing: vec![],
            blocked: vec![],
        }
    }
}

impl FriendRecord {
    fn settings_json(&self) -> Value {
        json!({
            "acceptRequests": self.accept_requests,
            "searchable": self.searchable,
            "acceptInvites": self.accept_invites,
            "showOnline": self.show_online,
        })
    }
}

/// 2人の関係（プロフィールの公開範囲に使う）：(フレンドか, どちらかがブロックしているか)
pub(crate) fn relation(state: &AppState, a: &str, b: &str) -> Result<(bool, bool), String> {
    let db = state.db.lock().unwrap_or_else(|e| e.into_inner());
    let txn = db.begin_read().map_err(|e| e.to_string())?;
    let table = match txn.open_table(FRIENDS_TABLE) {
        Ok(t) => t,
        Err(TableError::TableDoesNotExist(_)) => return Ok((false, false)),
        Err(e) => return Err(e.to_string()),
    };
    let load = |id: &str| -> Result<FriendRecord, String> {
        match table.get(id).map_err(|e| e.to_string())? {
            None => Ok(FriendRecord::default()),
            Some(v) => serde_json::from_str(v.value())
                .map_err(|e| format!("フレンドの記録が壊れています: {e}")),
        }
    };
    let ra = load(a)?;
    let rb = load(b)?;
    Ok((
        has(&ra.friends, b),
        has(&ra.blocked, b) || has(&rb.blocked, a),
    ))
}

/// アカウントを消すとき（同じ書き込みトランザクションの中で）：自分のフレンドの記録とコードを消し、
/// ほかの全員の記録（フレンド・申請・ブロック）から自分を外す（自分をブロックしている人も、表を全部見て外す）
pub(crate) fn delete_user(txn: &redb::WriteTransaction, uid: &str) -> Result<(), String> {
    let e = |x: &dyn std::fmt::Display| x.to_string();
    let mut friends = txn.open_table(FRIENDS_TABLE).map_err(|x| e(&x))?;
    let mut changed: Vec<(String, String)> = Vec::new();
    for r in friends.iter().map_err(|x| e(&x))? {
        let (k, v) = r.map_err(|x| e(&x))?;
        if k.value() == uid {
            continue;
        }
        let mut rec: FriendRecord = serde_json::from_str(v.value())
            .map_err(|x| format!("フレンドの記録が壊れています: {x}"))?;
        let mut hit = false;
        for list in [
            &mut rec.friends,
            &mut rec.incoming,
            &mut rec.outgoing,
            &mut rec.blocked,
        ] {
            hit |= drop_id(list, uid);
        }
        if hit {
            changed.push((
                k.value().to_string(),
                serde_json::to_string(&rec).map_err(|x| e(&x))?,
            ));
        }
    }
    for (k, v) in &changed {
        friends.insert(k.as_str(), v.as_str()).map_err(|x| e(&x))?;
    }
    friends.remove(uid).map_err(|x| e(&x))?;
    let mut code_of = txn.open_table(CODE_OF_TABLE).map_err(|x| e(&x))?;
    let code = code_of
        .remove(uid)
        .map_err(|x| e(&x))?
        .map(|c| c.value().to_string());
    if let Some(c) = code {
        let mut codes = txn.open_table(CODES_TABLE).map_err(|x| e(&x))?;
        codes.remove(c.as_str()).map_err(|x| e(&x))?;
    }
    Ok(())
}

/// データの書き出し用：自分のフレンドコード・設定と、フレンド・申請・ブロックの相手の**名前だけ**（他人の userId は出さない）
pub(crate) fn export_for(state: &AppState, uid: &str) -> Result<Value, String> {
    let db = state.db.lock().unwrap_or_else(|e| e.into_inner());
    let txn = db.begin_read().map_err(|x| x.to_string())?;
    let open = |def| match txn.open_table(def) {
        Ok(t) => Ok(Some(t)),
        Err(TableError::TableDoesNotExist(_)) => Ok(None),
        Err(x) => Err(x.to_string()),
    };
    let friends = open(FRIENDS_TABLE)?;
    let code_of = open(CODE_OF_TABLE)?;
    let accounts = txn.open_table(ACCOUNTS_TABLE).map_err(|x| x.to_string())?;
    let rec: FriendRecord = match friends
        .as_ref()
        .map(|t| t.get(uid))
        .transpose()
        .map_err(|x| x.to_string())?
        .flatten()
    {
        Some(v) => serde_json::from_str(v.value())
            .map_err(|x| format!("フレンドの記録が壊れています: {x}"))?,
        None => FriendRecord::default(),
    };
    let name_of = |id: &str| -> String {
        accounts
            .get(id)
            .ok()
            .flatten()
            .and_then(|v| serde_json::from_str::<Account>(v.value()).ok())
            .map(|a| a.name)
            .unwrap_or_else(|| "（不明）".into())
    };
    let names = |list: &[Entry]| -> Vec<Value> {
        list.iter()
            .map(|x| json!({ "name": name_of(&x.user_id), "at": x.at }))
            .collect()
    };
    let code = code_of
        .as_ref()
        .map(|t| t.get(uid))
        .transpose()
        .map_err(|x| x.to_string())?
        .flatten()
        .map(|v| v.value().to_string());
    Ok(json!({
        "code": code,
        "settings": { "acceptRequests": rec.accept_requests, "searchable": rec.searchable, "acceptInvites": rec.accept_invites, "showOnline": rec.show_online },
        "friends": names(&rec.friends),
        "incoming": names(&rec.incoming),
        "outgoing": names(&rec.outgoing),
        "blocked": names(&rec.blocked),
    }))
}

fn has(list: &[Entry], id: &str) -> bool {
    list.iter().any(|e| e.user_id == id)
}
fn drop_id(list: &mut Vec<Entry>, id: &str) -> bool {
    let n = list.len();
    list.retain(|e| e.user_id != id);
    list.len() != n
}

/// 失敗の種類。Logical は画面に出す理由（HTTP 200・ok:false）、Storage は保存の失敗（500）
enum Fail {
    Logical(String),
    Storage(String),
}
fn no<T>(reason: &str) -> Result<T, Fail> {
    Err(Fail::Logical(reason.to_string()))
}
fn se(e: impl ToString) -> Fail {
    Fail::Storage(e.to_string())
}

struct Ctx<'a> {
    friends: Table<'a, &'static str, &'static str>,
    codes: Table<'a, &'static str, &'static str>,
    code_of: Table<'a, &'static str, &'static str>,
    accounts: Table<'a, &'static str, &'static str>,
    now: i64,
}

/// 読むだけの操作（書き込みの Ctx と、読み取り専用の Reader で共通）
trait Store {
    fn friend_raw(&self, id: &str) -> Result<Option<String>, Fail>;
    fn account_raw(&self, id: &str) -> Result<Option<String>, Fail>;
    fn code_user_raw(&self, code: &str) -> Result<Option<String>, Fail>;

    /// 記録がなければ空。壊れていたらエラー（空にして上書きし、消してしまわない）
    fn load(&self, id: &str) -> Result<FriendRecord, Fail> {
        match self.friend_raw(id)? {
            None => Ok(FriendRecord::default()),
            Some(s) => serde_json::from_str(&s)
                .map_err(|e| Fail::Storage(format!("フレンドの記録が壊れています: {e}"))),
        }
    }
    fn account(&self, id: &str) -> Result<Option<Account>, Fail> {
        Ok(self
            .account_raw(id)?
            .and_then(|s| serde_json::from_str(&s).ok()))
    }
    /// 一覧・検索に出す相手の見た目 { userId, name, avatar, iconFrame }
    fn person(&self, id: &str) -> Result<Value, Fail> {
        Ok(match self.account(id)? {
            Some(a) => {
                json!({ "userId": id, "name": a.name, "avatar": a.avatar, "iconFrame": a.icon_frame })
            }
            None => json!({ "userId": id, "name": "（不明）", "avatar": null, "iconFrame": null }),
        })
    }
    fn user_of_code(&self, code: &str) -> Result<Option<String>, Fail> {
        self.code_user_raw(code)
    }
    fn blocked_either(&self, a: &str, b: &str) -> Result<bool, Fail> {
        Ok(has(&self.load(a)?.blocked, b) || has(&self.load(b)?.blocked, a))
    }
}

impl Store for Ctx<'_> {
    fn friend_raw(&self, id: &str) -> Result<Option<String>, Fail> {
        Ok(self
            .friends
            .get(id)
            .map_err(se)?
            .map(|v| v.value().to_string()))
    }
    fn account_raw(&self, id: &str) -> Result<Option<String>, Fail> {
        Ok(self
            .accounts
            .get(id)
            .map_err(se)?
            .map(|v| v.value().to_string()))
    }
    fn code_user_raw(&self, code: &str) -> Result<Option<String>, Fail> {
        Ok(self
            .codes
            .get(code)
            .map_err(se)?
            .map(|v| v.value().to_string()))
    }
}

/// 読み取りトランザクション（commit しない）。まだ書かれていない表は None
struct Reader {
    friends: Option<ReadOnlyTable<&'static str, &'static str>>,
    codes: Option<ReadOnlyTable<&'static str, &'static str>>,
    accounts: ReadOnlyTable<&'static str, &'static str>,
}

fn get_raw(
    t: &Option<ReadOnlyTable<&'static str, &'static str>>,
    id: &str,
) -> Result<Option<String>, Fail> {
    match t {
        None => Ok(None),
        Some(t) => Ok(t.get(id).map_err(se)?.map(|v| v.value().to_string())),
    }
}

impl Store for Reader {
    fn friend_raw(&self, id: &str) -> Result<Option<String>, Fail> {
        get_raw(&self.friends, id)
    }
    fn account_raw(&self, id: &str) -> Result<Option<String>, Fail> {
        Ok(self
            .accounts
            .get(id)
            .map_err(se)?
            .map(|v| v.value().to_string()))
    }
    fn code_user_raw(&self, code: &str) -> Result<Option<String>, Fail> {
        get_raw(&self.codes, code)
    }
}

impl Ctx<'_> {
    fn save(&mut self, id: &str, rec: &FriendRecord) -> Result<(), Fail> {
        let s = serde_json::to_string(rec).map_err(se)?;
        self.friends.insert(id, s.as_str()).map_err(se)?;
        Ok(())
    }
    /// 自分のコード。なければ作って保存（かぶったらやり直す）
    fn ensure_code(&mut self, id: &str) -> Result<String, Fail> {
        if let Some(c) = self.code_of.get(id).map_err(se)? {
            return Ok(c.value().to_string());
        }
        loop {
            let code = ranked::new_code();
            if self.codes.get(code.as_str()).map_err(se)?.is_some() {
                continue;
            }
            self.codes.insert(code.as_str(), id).map_err(se)?;
            self.code_of.insert(id, code.as_str()).map_err(se)?;
            return Ok(code);
        }
    }
    /// 申請を消して、双方のフレンドにする（上限は呼ぶ前に確かめる）
    fn make_friends(&mut self, a: &str, b: &str) -> Result<(), Fail> {
        let (mut ra, mut rb) = (self.load(a)?, self.load(b)?);
        for (r, other) in [(&mut ra, b), (&mut rb, a)] {
            drop_id(&mut r.incoming, other);
            drop_id(&mut r.outgoing, other);
            if !has(&r.friends, other) {
                r.friends.push(Entry {
                    user_id: other.to_string(),
                    at: self.now,
                });
            }
        }
        self.save(a, &ra)?;
        self.save(b, &rb)
    }
}

type Resp = (StatusCode, Json<Value>);

/// 認証 → 書き込みトランザクション → 成功なら commit。Logical な失敗は commit せずに捨てる
fn run(state: &AppState, req: &Req, f: impl FnOnce(&mut Ctx, &str) -> Result<Value, Fail>) -> Resp {
    state.requests_total.fetch_add(1, Ordering::Relaxed);
    let acc = match ranked::authenticate(state, &req.user_id, &req.secret) {
        Ok(a) => a,
        Err(e) => return e,
    };
    if let Err(Fail::Logical(r)) = req.check() {
        return (StatusCode::OK, Json(json!({ "ok": false, "reason": r })));
    }
    let now = (state.clock)();
    let db = state.db.lock().unwrap_or_else(|e| e.into_inner());
    let out = (|| -> Result<Value, Fail> {
        let txn = db.begin_write().map_err(se)?;
        let v = {
            let mut ctx = Ctx {
                friends: txn.open_table(FRIENDS_TABLE).map_err(se)?,
                codes: txn.open_table(CODES_TABLE).map_err(se)?,
                code_of: txn.open_table(CODE_OF_TABLE).map_err(se)?,
                accounts: txn.open_table(ACCOUNTS_TABLE).map_err(se)?,
                now,
            };
            f(&mut ctx, &acc.user_id)?
        };
        txn.commit().map_err(se)?;
        Ok(v)
    })();
    finish(out)
}

fn finish(out: Result<Value, Fail>) -> Resp {
    match out {
        Ok(mut v) => {
            v["ok"] = json!(true);
            (StatusCode::OK, Json(v))
        }
        Err(Fail::Logical(r)) => (StatusCode::OK, Json(json!({ "ok": false, "reason": r }))),
        Err(Fail::Storage(e)) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "ok": false, "reason": e })),
        ),
    }
}

/// 読むだけの API。読み取りトランザクションで読み、commit しない
fn run_read(
    state: &AppState,
    req: &Req,
    f: impl FnOnce(&Reader, &str) -> Result<Value, Fail>,
) -> Resp {
    state.requests_total.fetch_add(1, Ordering::Relaxed);
    let acc = match ranked::authenticate(state, &req.user_id, &req.secret) {
        Ok(a) => a,
        Err(e) => return e,
    };
    if let Err(Fail::Logical(r)) = req.check() {
        return (StatusCode::OK, Json(json!({ "ok": false, "reason": r })));
    }
    let db = state.db.lock().unwrap_or_else(|e| e.into_inner());
    let out = (|| -> Result<Value, Fail> {
        let txn = db.begin_read().map_err(se)?;
        let opt = |def| match txn.open_table(def) {
            Ok(t) => Ok(Some(t)),
            Err(TableError::TableDoesNotExist(_)) => Ok(None),
            Err(e) => Err(se(e)),
        };
        let r = Reader {
            friends: opt(FRIENDS_TABLE)?,
            codes: opt(CODES_TABLE)?,
            accounts: txn.open_table(ACCOUNTS_TABLE).map_err(se)?,
        };
        f(&r, &acc.user_id)
    })();
    finish(out)
}

const MAX_ID_LEN: usize = 64;
const MAX_CODE_LEN: usize = 32;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Req {
    user_id: String,
    secret: String,
    /// 相手の userId
    #[serde(default)]
    target_id: Option<String>,
    #[serde(default)]
    code: Option<String>,
    #[serde(default)]
    q: Option<String>,
    #[serde(default)]
    accept: Option<bool>,
    #[serde(default)]
    settings: Option<Value>,
    #[serde(default)]
    invite_id: Option<String>,
}

impl Req {
    fn check(&self) -> Result<(), Fail> {
        if self
            .target_id
            .as_deref()
            .is_some_and(|t| t.chars().count() > MAX_ID_LEN)
            || self
                .invite_id
                .as_deref()
                .is_some_and(|t| t.chars().count() > MAX_ID_LEN)
            || self
                .code
                .as_deref()
                .is_some_and(|c| c.chars().count() > MAX_CODE_LEN)
        {
            return no("入力が長すぎます");
        }
        Ok(())
    }
}

fn target(req: &Req) -> Result<&str, Fail> {
    match req.target_id.as_deref() {
        Some(t) if !t.is_empty() => Ok(t),
        _ => no("相手を指定してください"),
    }
}

pub async fn api_code(
    State(state): State<Arc<AppState>>,
    Json(req): Json<Req>,
) -> impl IntoResponse {
    run(&state, &req, |c, me| {
        Ok(json!({ "code": c.ensure_code(me)? }))
    })
}

pub async fn api_search(
    State(state): State<Arc<AppState>>,
    Json(req): Json<Req>,
) -> impl IntoResponse {
    run_read(&state, &req, |c, me| {
        // 数える前に先頭64文字で切る（長い入力で重くならないように）
        let q: String = req
            .q
            .as_deref()
            .unwrap_or("")
            .chars()
            .take(64)
            .map(|ch| if ch.is_control() { ' ' } else { ch })
            .collect::<String>()
            .trim()
            .to_string();
        let n = q.chars().count();
        if n == 0 || n > 16 {
            return no("1〜16文字で入れてください");
        }
        if !state
            .friend_limits
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .hit(me, "search", SEARCH_PER_MINUTE, 60_000, (state.clock)())
        {
            return no("検索が多すぎます。少し待ってください");
        }
        let mine = c.load(me)?;
        let mut results: Vec<Value> = Vec::new();
        let push = |c: &Reader, id: &str, results: &mut Vec<Value>| -> Result<(), Fail> {
            // 外すのは自分がブロックした相手だけ（ブロックされた側の検索には出る。申請で断る）
            if id == me
                || has(&mine.blocked, id)
                || results.iter().any(|r| r["userId"] == json!(id))
            {
                return Ok(());
            }
            let request = if has(&mine.outgoing, id) {
                "outgoing"
            } else if has(&mine.incoming, id) {
                "incoming"
            } else {
                "none"
            };
            let mut v = c.person(id)?;
            v["isFriend"] = json!(has(&mine.friends, id));
            v["request"] = json!(request);
            results.push(v);
            Ok(())
        };
        // フレンドコードの完全一致を先に
        if let Some(u) = c.user_of_code(&ranked::normalize_code(&q))? {
            push(c, &u, &mut results)?;
        }
        // 表示名の部分一致（大文字小文字は区別しない）。索引（userId の順）から探し、20件集まったら打ち切る
        let needle = q.to_lowercase();
        let hits: Vec<String> = state
            .name_index
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, name)| name.contains(&needle))
            .map(|(id, _)| id.clone())
            .collect();
        for id in hits {
            if results.len() >= MAX_SEARCH {
                break;
            }
            if c.load(&id)?.searchable {
                push(c, &id, &mut results)?;
            }
        }
        results.truncate(MAX_SEARCH);
        Ok(json!({ "results": results }))
    })
}

pub async fn api_request(
    State(state): State<Arc<AppState>>,
    Json(req): Json<Req>,
) -> impl IntoResponse {
    run(&state, &req, |c, me| {
        let other: String = match (
            req.target_id.as_deref().filter(|t| !t.is_empty()),
            req.code.as_deref(),
        ) {
            (Some(t), _) => t.to_string(),
            (None, Some(code)) => match c.user_of_code(&ranked::normalize_code(code))? {
                Some(u) => u,
                None => return no("フレンドコードが見つかりません"),
            },
            _ => return no("相手を指定してください"),
        };
        if other == me {
            return no("自分には申請できません");
        }
        if c.account(&other)?.is_none() {
            return no("相手が見つかりません");
        }
        if c.blocked_either(me, &other)? {
            return no(NOT_SENT);
        }
        let (mine, theirs) = (c.load(me)?, c.load(&other)?);
        if has(&mine.friends, &other) {
            return no("すでにフレンドです");
        }
        if has(&mine.outgoing, &other) {
            return no("すでに申請中です");
        }
        // 申請を受けない相手には、ブロックと同じ文で断る。ただし相手から申請が来ているなら、承認と同じなので通す
        if !theirs.accept_requests && !has(&mine.incoming, &other) {
            return no(NOT_SENT);
        }
        if mine.friends.len() >= MAX_FRIENDS {
            return no("フレンドは50人までです");
        }
        if has(&mine.incoming, &other) {
            // 相手からも申請が来ていた：そのまま成立
            if theirs.friends.len() >= MAX_FRIENDS {
                return no(NOT_SENT);
            }
            c.make_friends(me, &other)?;
            return Ok(json!({ "state": "accepted" }));
        }
        if mine.outgoing.len() >= MAX_OUTGOING {
            return no("返事待ちの申請が20件に達しています。返事が来てから送ってください");
        }
        if theirs.friends.len() >= MAX_FRIENDS || theirs.incoming.len() >= MAX_INCOMING {
            return no(NOT_SENT);
        }
        if !state
            .friend_limits
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .hit(me, "request", REQUESTS_PER_HOUR, 3_600_000, c.now)
        {
            return no("申請が多すぎます。しばらくしてから送ってください");
        }
        let (mut mine, mut theirs) = (mine, theirs);
        mine.outgoing.push(Entry {
            user_id: other.clone(),
            at: c.now,
        });
        theirs.incoming.push(Entry {
            user_id: me.to_string(),
            at: c.now,
        });
        c.save(me, &mine)?;
        c.save(&other, &theirs)?;
        Ok(json!({ "state": "pending" }))
    })
}

pub async fn api_respond(
    State(state): State<Arc<AppState>>,
    Json(req): Json<Req>,
) -> impl IntoResponse {
    run(&state, &req, |c, me| {
        let from = target(&req)?;
        let Some(accept) = req.accept else {
            return no("承認か拒否かを指定してください");
        };
        let mut mine = c.load(me)?;
        if !has(&mine.incoming, from) {
            return no("その申請はもうありません");
        }
        if accept {
            if mine.friends.len() >= MAX_FRIENDS {
                return no("フレンドは50人までです");
            }
            if c.load(from)?.friends.len() >= MAX_FRIENDS {
                return no("承認できませんでした");
            }
            c.make_friends(me, from)?;
            return Ok(json!({ "state": "accepted" }));
        }
        // 拒否：申請を消すだけ（相手には知らせない。送った側の「送信待ち」も消える）
        let mut theirs = c.load(from)?;
        drop_id(&mut mine.incoming, from);
        drop_id(&mut theirs.outgoing, me);
        c.save(me, &mine)?;
        c.save(from, &theirs)?;
        Ok(json!({ "state": "declined" }))
    })
}

pub async fn api_cancel(
    State(state): State<Arc<AppState>>,
    Json(req): Json<Req>,
) -> impl IntoResponse {
    run(&state, &req, |c, me| {
        let to = target(&req)?;
        let mut mine = c.load(me)?;
        if !drop_id(&mut mine.outgoing, to) {
            return no("取り消せる申請がありません");
        }
        let mut theirs = c.load(to)?;
        drop_id(&mut theirs.incoming, me);
        c.save(me, &mine)?;
        c.save(to, &theirs)?;
        Ok(json!({}))
    })
}

pub async fn api_remove(
    State(state): State<Arc<AppState>>,
    Json(req): Json<Req>,
) -> impl IntoResponse {
    run(&state, &req, |c, me| {
        let other = target(&req)?;
        let mut mine = c.load(me)?;
        if !drop_id(&mut mine.friends, other) {
            return no("フレンドではありません");
        }
        let mut theirs = c.load(other)?;
        drop_id(&mut theirs.friends, me);
        c.save(me, &mine)?;
        c.save(other, &theirs)?;
        Ok(json!({}))
    })
}

fn describe(c: &impl Store, list: &[Entry], at_key: &str) -> Result<Vec<Value>, Fail> {
    list.iter()
        .map(|e| {
            let mut v = c.person(&e.user_id)?;
            v[at_key] = json!(e.at);
            Ok(v)
        })
        .collect()
}

/// フレンドのオンライン状態：in_match（対戦中）/ online / offline / hidden（相手が見せない設定）
fn with_status(
    c: &impl Store,
    live: &Live,
    busy: &std::collections::HashSet<String>,
    mut list: Vec<Value>,
    now: i64,
) -> Result<Vec<Value>, Fail> {
    for v in list.iter_mut() {
        let id = v["userId"].as_str().unwrap_or("").to_string();
        let status = if !c.load(&id)?.show_online {
            "hidden"
        } else if busy.contains(&id) {
            "in_match"
        } else if live.online(&id, now) {
            "online"
        } else {
            "offline"
        };
        v["status"] = json!(status);
    }
    Ok(list)
}

pub async fn api_list(
    State(state): State<Arc<AppState>>,
    Json(req): Json<Req>,
) -> impl IntoResponse {
    // 部屋の鍵は db の鍵より先に、別に取る（鍵の順番をそろえて、止まらないように）
    let busy = crate::busy_users(&state);
    run_read(&state, &req, |c, me| {
        let r = c.load(me)?;
        let now = (state.clock)();
        let friends = {
            let mut live = state.friend_live.lock().unwrap_or_else(|e| e.into_inner());
            live.touch(me, now);
            with_status(c, &live, &busy, describe(c, &r.friends, "addedAt")?, now)?
        };
        Ok(json!({
            "friends": friends,
            "incoming": describe(c, &r.incoming, "requestedAt")?,
            "outgoing": describe(c, &r.outgoing, "requestedAt")?,
            "blocked": describe(c, &r.blocked, "blockedAt")?,
            "settings": r.settings_json(),
        }))
    })
}

pub async fn api_block(
    State(state): State<Arc<AppState>>,
    Json(req): Json<Req>,
) -> impl IntoResponse {
    run(&state, &req, |c, me| {
        let other = target(&req)?;
        if other == me {
            return no("自分はブロックできません");
        }
        if c.account(other)?.is_none() {
            return no("相手が見つかりません");
        }
        let mut mine = c.load(me)?;
        if has(&mine.blocked, other) {
            return Ok(json!({}));
        }
        if mine.blocked.len() >= MAX_BLOCKED {
            return no("ブロックは200人までです");
        }
        let mut theirs = c.load(other)?;
        // フレンドも、どちら向きの申請も消す
        for (r, o) in [(&mut mine, other), (&mut theirs, me)] {
            drop_id(&mut r.friends, o);
            drop_id(&mut r.incoming, o);
            drop_id(&mut r.outgoing, o);
        }
        mine.blocked.push(Entry {
            user_id: other.to_string(),
            at: c.now,
        });
        c.save(me, &mine)?;
        c.save(other, &theirs)?;
        Ok(json!({}))
    })
}

pub async fn api_unblock(
    State(state): State<Arc<AppState>>,
    Json(req): Json<Req>,
) -> impl IntoResponse {
    run(&state, &req, |c, me| {
        let other = target(&req)?;
        let mut mine = c.load(me)?;
        if !drop_id(&mut mine.blocked, other) {
            return no("ブロックしていません");
        }
        c.save(me, &mine)?;
        Ok(json!({}))
    })
}

/// 申請を受けるか・名前検索に出るかの設定。`settings` を省略すると今の設定を返すだけ
pub async fn api_settings(
    State(state): State<Arc<AppState>>,
    Json(req): Json<Req>,
) -> impl IntoResponse {
    run(&state, &req, |c, me| {
        let mut r = c.load(me)?;
        if let Some(v) = &req.settings {
            let Some(obj) = v.as_object() else {
                return no("設定が正しくありません");
            };
            for (k, x) in obj {
                let Some(b) = x.as_bool() else {
                    return no("設定が正しくありません");
                };
                match k.as_str() {
                    "acceptRequests" => r.accept_requests = b,
                    "searchable" => r.searchable = b,
                    "acceptInvites" => r.accept_invites = b,
                    "showOnline" => r.show_online = b,
                    _ => return no("設定が正しくありません"),
                }
            }
            c.save(me, &r)?;
        }
        Ok(json!({ "settings": r.settings_json() }))
    })
}

/// フレンドを対戦に招く。サーバーが合言葉を決めて返す（招いた人と、承認した人にだけ渡す）。
/// 招いた人は、その合言葉でふつうの部屋（/api/join）に入って待つ
pub async fn api_invite(
    State(state): State<Arc<AppState>>,
    Json(req): Json<Req>,
) -> impl IntoResponse {
    run_read(&state, &req, |c, me| {
        let to = target(&req)?.to_string();
        let mine = c.load(me)?;
        // フレンドでない・招待を受けない相手は同じ文で断る（設定を明かさない）
        if to == me || !has(&mine.friends, &to) || !c.load(&to)?.accept_invites {
            return no("このフレンドは招待できません");
        }
        let now = (state.clock)();
        if !state
            .friend_limits
            .lock()
            .unwrap()
            .hit(me, "invite", INVITES_PER_MINUTE, 60_000, now)
        {
            return no("招待が多すぎます。少し待ってください");
        }
        let mut live = state.friend_live.lock().unwrap_or_else(|e| e.into_inner());
        live.sweep(now);
        live.touch(me, now);
        // 同じ相手への古い招待は置きかえる
        live.invites.retain(|i| !(i.from == me && i.to == to));
        let inv = Invite {
            id: crate::util::random_hex(9),
            from: me.to_string(),
            to,
            passphrase: format!("f-{}{}", ranked::new_code(), ranked::new_code()).to_lowercase(),
            at: now,
        };
        let out = json!({ "inviteId": inv.id, "passphrase": inv.passphrase, "expiresAt": now + INVITE_TTL_MS });
        live.invites.push(inv);
        Ok(out)
    })
}

/// 自分に届いている招待（新しい順）。呼ぶとオンラインになる（画面はときどき読む）
pub async fn api_invites(
    State(state): State<Arc<AppState>>,
    Json(req): Json<Req>,
) -> impl IntoResponse {
    run_read(&state, &req, |c, me| {
        let now = (state.clock)();
        let mine = c.load(me)?;
        let pending: Vec<Invite> = {
            let mut live = state.friend_live.lock().unwrap_or_else(|e| e.into_inner());
            live.sweep(now);
            live.touch(me, now);
            live.invites
                .iter()
                .filter(|i| i.to == me)
                .cloned()
                .collect()
        };
        let mut out = Vec::new();
        // フレンドでなくなった（解除・ブロック）相手からの招待は出さない
        for i in pending.iter().rev().filter(|i| has(&mine.friends, &i.from)) {
            let mut v = c.person(&i.from)?;
            v["inviteId"] = json!(i.id);
            v["at"] = json!(i.at);
            v["expiresAt"] = json!(i.at + INVITE_TTL_MS);
            out.push(v);
        }
        // 届いているフレンド申請の数（メニューのバッジ用。招待と一緒にときどき読む）
        Ok(json!({ "invites": out, "incomingRequests": mine.incoming.len() }))
    })
}

/// 招待に返事する。承認すると合言葉を返す（その合言葉で /api/join に入る）
pub async fn api_invite_respond(
    State(state): State<Arc<AppState>>,
    Json(req): Json<Req>,
) -> impl IntoResponse {
    run_read(&state, &req, |c, me| {
        let Some(id) = req.invite_id.as_deref().filter(|s| !s.is_empty()) else {
            return no("招待を指定してください");
        };
        let Some(accept) = req.accept else {
            return no("参加するか断るかを指定してください");
        };
        let now = (state.clock)();
        let inv = {
            let mut live = state.friend_live.lock().unwrap_or_else(|e| e.into_inner());
            live.sweep(now);
            let Some(pos) = live.invites.iter().position(|i| i.id == id && i.to == me) else {
                return no("その招待はもうありません");
            };
            live.invites.remove(pos)
        };
        if !accept {
            return Ok(json!({ "state": "declined" }));
        }
        if !has(&c.load(me)?.friends, &inv.from) {
            return no("その招待はもうありません");
        }
        Ok(json!({ "state": "accepted", "passphrase": inv.passphrase }))
    })
}
