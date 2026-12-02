#!/usr/bin/env bash
# 更新（ビルド）→ 成功したときだけ、サーバーを止めて入れ替え、起動する。引数は update.sh と同じ。
#  - ビルドに失敗したら、動いているサーバーには触れない
#  - ビルドは成功したが新しい版が起動しなかったら、更新前のサーバーと画面に戻して起動し直す
set -euo pipefail
D="$(dirname "${BASH_SOURCE[0]}")"
. "$D/lib.sh"
cf_load_config

# 更新前の版を控える（cargo が上書きする前）。コピーなので元は壊さない
SNAP="$CF_STATE_DIR/prev"
BIN="$(cf_server_bin)"
rm -rf "$SNAP"; mkdir -p "$SNAP"
[ -x "$BIN" ] && cp -p "$BIN" "$SNAP/castlefield-server"
[ -f "$CF_REPO/web/dist/index.html" ] && cp -a "$CF_REPO/web/dist" "$SNAP/dist"

bash "$D/update.sh" "$@" || { echo "[castlefield] 更新に失敗したので、起動処理は行いません（動いていたサーバーはそのままです）。" >&2; exit 1; }
bash "$D/stop.sh"
if bash "$D/start.sh"; then exit 0; fi

cf_err "新しい版が起動しませんでした。"
if [ -x "$SNAP/castlefield-server" ]; then
  cf_warn "更新前の版に戻して起動し直します…"
  mkdir -p "$(dirname "$BIN")"
  cp -p "$SNAP/castlefield-server" "$BIN"       # 古い日付のまま戻すので、次の update では cargo が作り直す
  if [ -d "$SNAP/dist" ]; then rm -rf "$CF_REPO/web/dist"; cp -a "$SNAP/dist" "$CF_REPO/web/dist"; fi
  rm -f "$CF_STATE_DIR"/stamps/*/web   # 戻した画面は新しいコミットと対応しないので、次の update で作り直す
  if bash "$D/start.sh"; then
    cf_warn "更新前の版で復旧しました。新しい版の失敗原因はログ（$CF_LOG_FILE）で確認してください。"
  else
    cf_err "更新前の版でも起動できませんでした。ログ：$CF_LOG_FILE"
  fi
else
  cf_err "戻せる以前の版がありません（初回の更新です）。ログ：$CF_LOG_FILE"
fi
exit 1
