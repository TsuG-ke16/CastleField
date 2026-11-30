#!/usr/bin/env bash
# サーバーを止める（pid ファイルの中身が castlefield-server と確認できたものだけ）。
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
cf_load_config
cf_lock
if ! pid="$(cf_server_pid)"; then
  rm -f "$CF_PID_FILE"
  if cf_port_in_use; then
    cf_warn "このスクリプトで起動したサーバーは見つかりませんが、ポート $PORT は使われています（別のプログラム）。触りません。"
  else
    cf_info "サーバーは動いていません。"
  fi
  exit 0
fi
cf_info "停止します（pid $pid）…"
kill -TERM "$pid" 2>/dev/null || true
for _ in $(seq 1 30); do
  kill -0 "$pid" 2>/dev/null || break
  sleep 0.5
done
if kill -0 "$pid" 2>/dev/null; then
  cf_warn "15 秒たっても終わらないので強制終了します（つなぎっぱなしの対戦接続が残っていたときなど。redb は書き込みごとに確定するので、壊れにくい作りです）。"
  kill -KILL "$pid" 2>/dev/null || true
  sleep 0.5
fi
rm -f "$CF_PID_FILE"
cf_ok "停止しました。"
