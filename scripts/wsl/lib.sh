#!/usr/bin/env bash
# CastleField v2 運用スクリプトの共通部品（WSL / Linux 用）。直接は実行しない。
# 各スクリプトの先頭で `source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"` する。

CF_LIB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CF_REPO="$(cd "$CF_LIB_DIR/../.." && pwd)"

# ---- 表示 -------------------------------------------------------------------
if [ -t 1 ]; then
  _C_RED=$'\033[31m'; _C_GRN=$'\033[32m'; _C_YEL=$'\033[33m'; _C_OFF=$'\033[0m'
else
  _C_RED=""; _C_GRN=""; _C_YEL=""; _C_OFF=""
fi
cf_info() { printf '%s\n' "[castlefield] $*"; }
cf_ok()   { printf '%s\n' "${_C_GRN}[castlefield] OK: $*${_C_OFF}"; }
cf_warn() { printf '%s\n' "${_C_YEL}[castlefield] 注意: $*${_C_OFF}" >&2; }
cf_err()  { printf '%s\n' "${_C_RED}[castlefield] エラー: $*${_C_OFF}" >&2; }
# cf_die <終了コード> <メッセージ...>
cf_die()  { local code="$1"; shift; cf_err "$*"; exit "$code"; }

# ---- 設定 -------------------------------------------------------------------
# 優先順位：呼び出し時の環境変数 > 設定ファイル > 既定値
# 設定ファイルはゲームのフォルダの「外」（ZIP を上書きしても消えない場所）
CF_CONFIG_FILE="${CF_CONFIG:-$HOME/.config/castlefield/config.env}"
_CF_VARS="CF_BRANCH CF_REMOTE PORT CF_REDB_PATH CF_STATE_DIR CF_BACKUP_KEEP CF_TUNNEL CF_PUBLIC_URL CF_HEALTH_TIMEOUT CF_ALLOW_MNT_DB"

cf_load_config() {
  local v
  local -A saved=()
  for v in $_CF_VARS; do
    if [ -n "${!v+x}" ]; then saved[$v]="${!v}"; fi
  done
  if [ -f "$CF_CONFIG_FILE" ]; then
    # shellcheck disable=SC1090
    . "$CF_CONFIG_FILE"
  fi
  for v in "${!saved[@]}"; do printf -v "$v" '%s' "${saved[$v]}"; done
  : "${CF_BRANCH:=main}"
  : "${CF_REMOTE:=origin}"
  : "${PORT:=8787}"
  : "${CF_REDB_PATH:=$HOME/castlefield-data/castlefield.redb}"
  : "${CF_STATE_DIR:=$HOME/.local/state/castlefield}"
  : "${CF_BACKUP_KEEP:=7}"
  : "${CF_TUNNEL:=off}"          # off：何もしない（既存のトンネルはそのまま）／auto：状態を表示するだけ
  : "${CF_PUBLIC_URL:=}"         # 例 https://castlefield.example.com（あれば公開側の /healthz も確認）
  : "${CF_HEALTH_TIMEOUT:=30}"
  : "${CF_ALLOW_MNT_DB:=0}"
  CF_PID_FILE="$CF_STATE_DIR/server.pid"
  CF_LOG_FILE="$CF_STATE_DIR/server.log"
  CF_LOCK_FILE="$CF_STATE_DIR/lock"
  mkdir -p "$CF_STATE_DIR" "$CF_STATE_DIR/logs"
}

# ---- ツールチェーン（非ログインシェルでも cargo / node を見つける） -------------
cf_load_toolchains() {
  if ! command -v cargo >/dev/null 2>&1 && [ -f "$HOME/.cargo/env" ]; then
    # shellcheck disable=SC1091
    . "$HOME/.cargo/env"
  fi
  if ! command -v node >/dev/null 2>&1 && [ -s "$HOME/.nvm/nvm.sh" ]; then
    # shellcheck disable=SC1091
    . "$HOME/.nvm/nvm.sh" >/dev/null 2>&1
  fi
}

cf_require_cmds() {
  local missing=() c
  for c in "$@"; do command -v "$c" >/dev/null 2>&1 || missing+=("$c"); done
  if [ "${#missing[@]}" -gt 0 ]; then
    cf_die 2 "必要なコマンドがありません: ${missing[*]}（先に setup.bat を実行してください）"
  fi
}

# ---- パス ---------------------------------------------------------------------
cf_on_windows_drive() { case "$CF_REPO" in /mnt/[a-zA-Z]/*) return 0 ;; esac; return 1; }

# cargo の出力先。ふつうは cargo の既定と同じ場所（キャッシュを共有する）。
# Windows のドライブ（/mnt/c など）上のリポジトリは遅いので WSL 側に置く。
cf_target_dir() {
  case "$1" in
    wasm)   if cf_on_windows_drive; then echo "$CF_STATE_DIR/target/wasm"; else echo "$CF_REPO/rust/target"; fi ;;
    server) if cf_on_windows_drive; then echo "$CF_STATE_DIR/target/server"; else echo "$CF_REPO/rust/server/target"; fi ;;
  esac
}
cf_server_bin() { echo "$(cf_target_dir server)/release/castlefield-server"; }
cf_wasm_out()   { echo "$(cf_target_dir wasm)/wasm32-unknown-unknown/release/castlefield_wasm.wasm"; }

# redb を置く場所の安全確認。Windows ドライブ上はファイルロックが不安定なので拒否する。
cf_check_db_path() {
  case "$CF_REDB_PATH" in
    /*) ;;
    *) cf_die 2 "CF_REDB_PATH は絶対パスで指定してください: $CF_REDB_PATH" ;;
  esac
  case "$CF_REDB_PATH" in
    /mnt/[a-zA-Z]/*)
      if [ "$CF_ALLOW_MNT_DB" != "1" ]; then
        cf_die 2 "データベースが Windows のドライブ（$CF_REDB_PATH）にあります。redb は /mnt/ 上だと壊れる恐れがあります。WSL 側（例 \$HOME/castlefield-data）に置いてください。"
      fi ;;
  esac
  case "$CF_REDB_PATH" in
    "$CF_REPO"/*) cf_warn "データベースがリポジトリの中にあります（$CF_REDB_PATH）。フォルダを入れ替えると消えます。setup で WSL 側に移すのがおすすめです。" ;;
  esac
}

# ---- ロック（同時実行を防ぐ） ---------------------------------------------------
# 子プロセス（サーバー）に fd 9 を引き継がせないこと（start.sh は 9>&- で起動する）
cf_lock() {
  exec 9>"$CF_LOCK_FILE"
  flock -n 9 || cf_die 4 "別の更新・起動処理が動いています。終わるまで待ってください。"
}

# ---- サーバーの状態 --------------------------------------------------------------
cf_server_pid() {
  local pid
  [ -f "$CF_PID_FILE" ] || return 1
  pid="$(cat "$CF_PID_FILE" 2>/dev/null || true)"
  [[ "$pid" =~ ^[0-9]+$ ]] || return 1
  [ -r "/proc/$pid/cmdline" ] || return 1
  # 別のプロセスが同じ PID を使い回していても殺さないよう、中身を確かめる
  local exe; exe="$(readlink "/proc/$pid/exe" 2>/dev/null || true)"
  if [ "$exe" != "$(cf_server_bin)" ] && [ "${exe##*/}" != "castlefield-server" ]; then
    # 実行ファイルが入れ替わった直後（(deleted) 付き）なども見分けるため、最後に cmdline も見る
    tr '\0' ' ' < "/proc/$pid/cmdline" | grep -Eq '(^|/)castlefield-server( |$)' || return 1
  fi
  echo "$pid"
}

cf_port_in_use() { timeout 2 bash -c ">/dev/tcp/127.0.0.1/$PORT" 2>/dev/null; }

cf_health_body() { curl -fsS --max-time 3 "http://127.0.0.1:$PORT/healthz" 2>/dev/null; }
cf_healthy()     { cf_health_body | grep -Eq '"ok"[[:space:]]*:[[:space:]]*true'; }

# ---- ビルドの実行（失敗したらエラー内容を表示して止める） ---------------------------
# cf_run <ラベル> <コマンド...>   出力はログにも残す
cf_run() {
  local label="$1"; shift
  local log="$CF_STATE_DIR/logs/$(date +%Y%m%d-%H%M%S)-${label//[^a-zA-Z0-9_-]/_}.log"
  cf_info "▶ $label"
  set +e
  "$@" 9>&- 2>&1 | tee "$log"
  local rc=${PIPESTATUS[0]}
  set -e
  if [ "$rc" -ne 0 ]; then
    cf_err "「$label」に失敗しました（終了コード $rc）。最後の出力："
    tail -n 40 "$log" >&2
    cf_err "全文：$log"
    return "$rc"
  fi
  # ログは直近 30 本だけ残す
  ls -1t "$CF_STATE_DIR/logs"/*.log 2>/dev/null | tail -n +31 | xargs -r rm -f --
  CF_LAST_LOG="$log"
  return 0
}

cf_sha() { sha256sum | cut -d' ' -f1; }
