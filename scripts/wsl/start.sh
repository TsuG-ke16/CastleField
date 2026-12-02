#!/usr/bin/env bash
# Rust サーバーをポート（既定 8787）で起動し、/healthz で正常起動を確かめる。
# データベース（redb）はゲームのフォルダの外（既定 ~/castlefield-data）に置く。更新しても消えない。
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
cf_load_config
cf_require_cmds curl flock
cf_lock

BIN="$(cf_server_bin)"
[ -x "$BIN" ] || cf_die 2 "サーバーがまだビルドされていません。先に update.bat（または setup.bat）を実行してください。"
[ -f "$CF_REPO/web/dist/index.html" ] || cf_die 2 "画面（web/dist）がまだビルドされていません。先に update.bat を実行してください。"
cf_check_db_path

report_tunnel() {
  case "$CF_TUNNEL" in
    off|"") ;;
    auto)
      if pgrep -x cloudflared >/dev/null 2>&1; then
        cf_info "cloudflared が動いています。トンネルの向き先が http://localhost:$PORT なら、そのままつながります。"
      else
        cf_warn "WSL 側で cloudflared が見つかりません（Windows 側で動かしている場合は問題ありません）。"
      fi ;;
    *) cf_warn "CF_TUNNEL=$CF_TUNNEL は未対応です（off か auto）" ;;
  esac
  if [ -n "$CF_PUBLIC_URL" ]; then
    if curl -fsS --max-time 8 "${CF_PUBLIC_URL%/}/healthz" 2>/dev/null | grep -Eq '"ok"[[:space:]]*:[[:space:]]*true'; then
      cf_ok "公開URL（${CF_PUBLIC_URL%/}）の /healthz も正常です"
    else
      cf_warn "公開URL（${CF_PUBLIC_URL%/}）の /healthz に届きません。Cloudflare Tunnel の向き先が http://localhost:$PORT か確認してください。"
    fi
  fi
}

if pid="$(cf_server_pid)"; then
  if cf_healthy; then cf_ok "すでに起動中です（pid $pid、http://localhost:$PORT）"; report_tunnel; exit 0; fi
  cf_die 1 "プロセス（pid $pid）はありますが /healthz に答えません。stop.bat で止めてからやり直してください。ログ：$CF_LOG_FILE"
fi
if cf_port_in_use; then
  cf_die 1 "ポート $PORT は別のプログラムが使っています。そのプログラムを止めるか、設定の PORT を変えてください（Cloudflare Tunnel の向き先も合わせる）。"
fi

# ---- データのバックアップ（サーバーが止まっている今だけ。コールドコピーなので安全） ----
mkdir -p "$(dirname "$CF_REDB_PATH")"
if [ -f "$CF_REDB_PATH" ] && [ "$CF_BACKUP_KEEP" -gt 0 ]; then
  BK_DIR="$(dirname "$CF_REDB_PATH")/backups"; mkdir -p "$BK_DIR"
  BK_BASE="$(basename "$CF_REDB_PATH" .redb)"
  BK="$BK_DIR/$BK_BASE-$(date +%Y%m%d-%H%M%S).redb"
  cp -- "$CF_REDB_PATH" "$BK" || { rm -f "$BK"; cf_die 1 "データベースのバックアップに失敗したので起動を中止しました（空き容量を確認）。"; }
  cf_info "バックアップ：$BK"
  ls -1 "$BK_DIR/$BK_BASE"-*.redb 2>/dev/null | sort -r | tail -n +$((CF_BACKUP_KEEP + 1)) | while IFS= read -r old; do rm -f -- "$old"; done
fi

# ---- 起動（9>&- でロックを引き継がせない。端末を閉じても生き残るよう setsid） ----------
: >> "$CF_LOG_FILE"
cd "$CF_REPO"
CF_ROOT="$CF_REPO" CF_DATA_DIR="$CF_REPO/data" CF_REDB_PATH="$CF_REDB_PATH" PORT="$PORT" \
  setsid nohup "$BIN" >> "$CF_LOG_FILE" 2>&1 < /dev/null 9>&- &
LAUNCH_PID=$!
disown "$LAUNCH_PID" 2>/dev/null || true
echo "$LAUNCH_PID" > "$CF_PID_FILE"
cf_info "起動中…（pid $LAUNCH_PID、最大 ${CF_HEALTH_TIMEOUT} 秒待ちます）"

ok=0
for _ in $(seq 1 $((CF_HEALTH_TIMEOUT * 2))); do
  if ! kill -0 "$LAUNCH_PID" 2>/dev/null; then break; fi
  if cf_healthy; then ok=1; break; fi
  sleep 0.5
done
if [ "$ok" -ne 1 ]; then
  cf_err "サーバーが正常に起動しませんでした（/healthz が応答しません）。ログの最後："
  tail -n 30 "$CF_LOG_FILE" >&2 || true
  kill "$LAUNCH_PID" 2>/dev/null || true
  rm -f "$CF_PID_FILE"
  exit 1
fi
pid="$(cf_server_pid || echo "$LAUNCH_PID")"; echo "$pid" > "$CF_PID_FILE"
cf_ok "起動しました：http://localhost:$PORT （pid $pid）"
if curl -fsS --max-time 3 "http://127.0.0.1:$PORT/readyz" 2>/dev/null | grep -Eq '"ok"[[:space:]]*:[[:space:]]*true'; then
  cf_ok "データベース（redb）も読み書きできます：$CF_REDB_PATH"
else
  cf_warn "/readyz が OK を返しません。データベースの状態を確認してください：$CF_REDB_PATH"
fi
report_tunnel
