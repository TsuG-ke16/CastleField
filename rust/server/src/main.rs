use std::env;
use std::path::PathBuf;

use castlefield_server::{build_router, create_state};

#[tokio::main]
async fn main() {
    let repo_root = env::var("CF_ROOT").map(PathBuf::from).unwrap_or_else(|_| {
        if PathBuf::from("data/cards.json").exists() {
            PathBuf::from(".")
        } else {
            PathBuf::from("../..")
        }
    });
    let data_dir = env::var("CF_DATA_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| repo_root.join("data"));
    let db_path = env::var("CF_REDB_PATH")
        .map(PathBuf::from)
        .unwrap_or_else(|_| repo_root.join("data-store").join("castlefield.redb"));
    let port: u16 = env::var("PORT")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(8787);

    let state = create_state(&data_dir, &db_path).expect("failed to init castlefield-server state");
    let app = build_router(state, Some(repo_root));

    let addr = format!("0.0.0.0:{port}");
    println!("castlefield-server listening on http://{addr}");
    let listener = tokio::net::TcpListener::bind(&addr)
        .await
        .expect("bind failed");
    // つないできた相手のアドレスを渡す（IP ごとの回数の制限に使う。ratelimit.rs）
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<std::net::SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown_signal())
    .await
    .expect("server error");
    // ここまで来れば、受付を止めて処理中のリクエストを終え、redb のハンドルも通常どおり閉じられる
    println!("castlefield-server stopped");
}

/// SIGTERM（stop.bat / systemd）または Ctrl+C を待つ。
async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut sig) => {
                sig.recv().await;
            }
            Err(_) => std::future::pending::<()>().await,
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
}
