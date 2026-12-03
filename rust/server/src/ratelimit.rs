//! IP ごとの回数の制限（docs/accounts.md「回数の制限：IP ごと。認証系 30回/分、そのほか 240回/分（`429` と `Retry-After`）」。
//! 旧 Node 版の server/accounts/ratelimit.js と http.js の使い方を移した）。
//!
//! - 効かせるのはアカウント系の API だけ（旧版と同じ）。対戦の操作（`/api/join`・`/api/action`・`/api/stream`・`/api/ws`）と、
//!   画面・データの配信には効かせない（対戦の操作はチャットの間隔など別の決まりで守る）
//! - 「認証系」は、ゲストを作る・引き継ぎコードを作る／使う（コードの総当たりを遅くする）
//! - IP は、つないできた相手のアドレス。`CF_TRUST_PROXY=1` のときだけ `X-Forwarded-For` の先頭を信じる（リバースプロキシの後ろ）。
//!   IP が分からない（テストの oneshot など）ときは数えない
//! - メモリだけ（再起動で数え直し）。IP は保存しない・ログに出さない
use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::Arc;

use axum::extract::{ConnectInfo, Request, State};
use axum::http::{HeaderValue, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Json, Response};
use serde_json::json;

use crate::AppState;

/// 認証系：1分に30回
pub const AUTH_PER_MIN: u32 = 30;
/// そのほかのアカウント系：1分に240回
pub const API_PER_MIN: u32 = 240;
const WINDOW_MS: i64 = 60_000;

/// 回数を数えない（対戦の操作）
const GAME_PATHS: [&str; 4] = ["/api/join", "/api/action", "/api/stream", "/api/ws"];
/// 認証系
const AUTH_PATHS: [&str; 3] = [
    "/api/account/guest",
    "/api/account/transferCode",
    "/api/account/redeem",
];

#[derive(Default)]
pub struct IpLimiter {
    hits: HashMap<String, (u32, i64)>,
    last_sweep: i64,
}

impl IpLimiter {
    /// 1回数える。(許すか, あと何秒で数え直すか)
    pub fn check(&mut self, key: &str, limit: u32, window_ms: i64, now: i64) -> (bool, i64) {
        if now - self.last_sweep > 60_000 {
            self.last_sweep = now;
            self.hits.retain(|_, (_, reset)| *reset > now);
        }
        let h = self
            .hits
            .entry(key.to_string())
            .or_insert((0, now + window_ms));
        if h.1 <= now {
            *h = (0, now + window_ms);
        }
        h.0 += 1;
        (h.0 <= limit, ((h.1 - now + 999) / 1000).max(1))
    }
}

/// どの決まりで数えるか（数えないなら None）
pub fn class_of(path: &str) -> Option<(&'static str, u32)> {
    if !path.starts_with("/api/") || GAME_PATHS.contains(&path) {
        return None;
    }
    if AUTH_PATHS.contains(&path) {
        Some(("auth", AUTH_PER_MIN))
    } else {
        Some(("api", API_PER_MIN))
    }
}

/// 相手の IP。`trust_proxy` のときは信頼できるプロキシが付与するヘッダを優先して使う：
/// 1. `CF-Connecting-IP`（Cloudflare Tunnel / Proxy が上書き付与）
/// 2. `Fly-Client-IP`（Fly.io エッジが付与）
/// 3. `X-Forwarded-For` の**右端**（直前プロキシが追記した実アドレス。左端はクライアントが偽装可能）
///
/// それ以外は直接接続の `ConnectInfo`。
pub fn client_ip(req: &Request, trust_proxy: bool) -> Option<String> {
    if trust_proxy {
        for header in ["cf-connecting-ip", "fly-client-ip"] {
            if let Some(v) = req
                .headers()
                .get(header)
                .and_then(|v| v.to_str().ok())
                .map(str::trim)
                .filter(|v| !v.is_empty())
            {
                return Some(v.to_string());
            }
        }
        if let Some(v) = req
            .headers()
            .get("x-forwarded-for")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.rsplit(',').map(str::trim).find(|s| !s.is_empty()))
        {
            return Some(v.to_string());
        }
    }
    req.extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map(|c| c.0.ip().to_string())
}

pub async fn rate_limit(State(state): State<Arc<AppState>>, req: Request, next: Next) -> Response {
    let Some((class, limit)) = class_of(req.uri().path()) else {
        return next.run(req).await;
    };
    let Some(ip) = client_ip(&req, state.trust_proxy) else {
        return next.run(req).await;
    };
    let (ok, retry) = state
        .ip_limits
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .check(&format!("{ip}:{class}"), limit, WINDOW_MS, (state.clock)());
    if ok {
        return next.run(req).await;
    }
    let mut res = (
        StatusCode::TOO_MANY_REQUESTS,
        Json(json!({ "ok": false, "reason": "操作が多すぎます。少し待ってください", "retryAfterSec": retry })),
    )
        .into_response();
    if let Ok(v) = HeaderValue::from_str(&retry.to_string()) {
        res.headers_mut().insert(axum::http::header::RETRY_AFTER, v);
    }
    res
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counts_per_key_and_resets_after_the_window() {
        let mut l = IpLimiter::default();
        for _ in 0..3 {
            assert!(l.check("a:auth", 3, 60_000, 1_000).0);
        }
        let (ok, retry) = l.check("a:auth", 3, 60_000, 31_000);
        assert!(!ok);
        assert_eq!(retry, 30);
        assert!(
            l.check("b:auth", 3, 60_000, 31_000).0,
            "別の IP は別に数える"
        );
        assert!(l.check("a:auth", 3, 60_000, 61_001).0, "1分たつと数え直す");
    }

    #[test]
    fn game_paths_are_not_limited() {
        assert_eq!(class_of("/api/action"), None);
        assert_eq!(class_of("/api/join"), None);
        assert_eq!(class_of("/data/cards.json"), None);
        assert_eq!(
            class_of("/api/account/redeem"),
            Some(("auth", AUTH_PER_MIN))
        );
        assert_eq!(class_of("/api/friends/list"), Some(("api", API_PER_MIN)));
    }

    #[test]
    fn forwarded_for_is_used_only_behind_a_trusted_proxy() {
        let mut req = Request::builder()
            .uri("/api/home")
            .header("x-forwarded-for", "198.51.100.99, 203.0.113.7")
            .body(axum::body::Body::empty())
            .unwrap();
        req.extensions_mut()
            .insert(ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 5000))));
        // 左端（クライアント偽装値）ではなく右端（直前プロキシが追記した値）を採用
        assert_eq!(client_ip(&req, true).as_deref(), Some("203.0.113.7"));
        assert_eq!(client_ip(&req, false).as_deref(), Some("127.0.0.1"));
    }

    #[test]
    fn cf_connecting_ip_and_fly_client_ip_take_precedence() {
        let mut req = Request::builder()
            .uri("/api/home")
            .header("x-forwarded-for", "198.51.100.1, 10.0.0.1")
            .header("cf-connecting-ip", "203.0.113.42")
            .body(axum::body::Body::empty())
            .unwrap();
        req.extensions_mut()
            .insert(ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 5000))));
        assert_eq!(client_ip(&req, true).as_deref(), Some("203.0.113.42"));
        assert_eq!(client_ip(&req, false).as_deref(), Some("127.0.0.1"));

        let mut fly_req = Request::builder()
            .uri("/api/home")
            .header("x-forwarded-for", "198.51.100.1, 10.0.0.1")
            .header("fly-client-ip", "203.0.113.88")
            .body(axum::body::Body::empty())
            .unwrap();
        fly_req
            .extensions_mut()
            .insert(ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 5000))));
        assert_eq!(client_ip(&fly_req, true).as_deref(), Some("203.0.113.88"));
    }
}
