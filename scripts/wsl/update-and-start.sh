#!/usr/bin/env bash
# 更新（ビルド）→ 成功したときだけ、サーバーを止めて入れ替え、起動する。
# ビルドに失敗したら動いているサーバーには触れない。引数は update.sh と同じ。
set -euo pipefail
D="$(dirname "${BASH_SOURCE[0]}")"
bash "$D/update.sh" "$@" || { echo "[castlefield] 更新に失敗したので、起動処理は行いません（動いていたサーバーはそのままです）。" >&2; exit 1; }
bash "$D/stop.sh"
bash "$D/start.sh"
