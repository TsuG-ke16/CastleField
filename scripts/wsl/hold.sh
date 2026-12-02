#!/usr/bin/env bash
# Windows のウィンドウを開いたままにして、サーバーのログを流す（WSL を眠らせない役もする）。
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
cf_load_config
echo "[castlefield] ログを表示中です。このウィンドウは最小化して開いたままにしてください。"
echo "[castlefield] 閉じても stop.bat を押すまでサーバーが動き続けるかは WSL の設定次第です（README 参照）。"
exec tail -n 20 -F "$CF_LOG_FILE"
