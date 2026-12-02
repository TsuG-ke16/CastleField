#!/usr/bin/env bash
# 初回環境構築：必要なツールの導入 → 設定ファイル作成 → データの移行（コピーのみ）→ 初回ビルド。
# 何度実行しても安全（入っているものはそのまま）。
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
cf_load_config

cd "$CF_REPO"
git rev-parse --is-inside-work-tree >/dev/null 2>&1 || cf_die 2 "ここは git のリポジトリではありません。ZIP を展開したフォルダでは自動更新できません。README の「ZIP から移行する」の手順で git clone してください。"
if cf_on_windows_drive; then
  cf_warn "リポジトリが Windows のドライブ（$CF_REPO）にあります。動きますが、ビルドが大幅に遅くなります。WSL 側（~/CastleField など）への git clone をおすすめします。ビルド結果は WSL 側（$CF_STATE_DIR/target）に置きます。"
fi

SUDO=""; [ "$(id -u)" -ne 0 ] && SUDO="sudo"

# ---- 1) OS のパッケージ -------------------------------------------------------------
need_apt=0
for c in git curl cc pkg-config flock; do command -v "$c" >/dev/null 2>&1 || need_apt=1; done
if [ "$need_apt" -eq 1 ]; then
  command -v apt-get >/dev/null 2>&1 || cf_die 2 "apt-get がありません。git curl build-essential pkg-config util-linux を手動で入れてください。"
  cf_info "必要なパッケージを入れます（sudo のパスワードを聞かれることがあります）"
  $SUDO apt-get update
  $SUDO apt-get install -y git curl ca-certificates build-essential pkg-config util-linux
fi

# ---- 2) Rust（rustup）と WASM ターゲット ---------------------------------------------
cf_load_toolchains
if ! command -v cargo >/dev/null 2>&1; then
  cf_info "Rust（rustup）を入れます"
  curl --proto '=https' --tlsv1.2 -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal
  cf_load_toolchains
fi
command -v rustup >/dev/null 2>&1 || cf_die 2 "rustup がありません。https://rustup.rs の手順で入れてください。"
rustup target add wasm32-unknown-unknown

# ---- 3) Node.js 22 以上 -----------------------------------------------------------------
node_major() { node -v 2>/dev/null | sed -E 's/^v([0-9]+).*/\1/' || echo 0; }
if ! command -v node >/dev/null 2>&1 || [ "$(node_major)" -lt 22 ]; then
  cf_info "Node.js 22 を nvm で入れます"
  if [ ! -s "$HOME/.nvm/nvm.sh" ]; then
    curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash
  fi
  # shellcheck disable=SC1091
  . "$HOME/.nvm/nvm.sh"
  nvm install 22
  nvm alias default 22 >/dev/null
fi
cf_require_cmds node npm cargo git curl
cf_ok "ツール：node $(node -v) / npm $(npm -v) / $(cargo --version)"

# ---- 4) 設定ファイル（ゲームのフォルダの外。既にあれば触らない） ------------------------------
if [ ! -f "$CF_CONFIG_FILE" ]; then
  mkdir -p "$(dirname "$CF_CONFIG_FILE")"
  cur_branch="$(git symbolic-ref --short -q HEAD || echo main)"
  cat > "$CF_CONFIG_FILE" <<CONF
# CastleField v2 運用スクリプトの設定（このファイルはゲームのフォルダの外にあるので、更新で消えません）
# 更新するブランチ（update.bat が追いかける）。1回だけ変えたいときは update.sh --branch <名前>
CF_BRANCH=$cur_branch
CF_REMOTE=origin
# サーバーのポート（Cloudflare Tunnel の向き先 http://localhost:ポート と合わせる）
PORT=8787
# redb の場所。WSL 側（ext4）の絶対パス。更新・ZIP の上書きでは消えない
CF_REDB_PATH=$HOME/castlefield-data/castlefield.redb
# 起動前の自動バックアップを残す数（0 で無効）
CF_BACKUP_KEEP=7
# Cloudflare Tunnel：off＝何もしない（既存のトンネルはそのまま）／auto＝起動後に cloudflared の有無を表示
CF_TUNNEL=off
# 公開URLがあれば、起動後にその /healthz も確認する（例 https://castlefield.example.com）
CF_PUBLIC_URL=
CONF
  chmod 600 "$CF_CONFIG_FILE"
  cf_ok "設定ファイルを作りました：$CF_CONFIG_FILE"
  cf_load_config
else
  cf_info "設定ファイルは既にあります（そのまま使います）：$CF_CONFIG_FILE"
fi
cf_check_db_path

# ---- 5) 既存データの移行（コピーだけ。元のファイルは消さない・上書きしない） ------------------------
mkdir -p "$(dirname "$CF_REDB_PATH")"
OLD_DB="$CF_REPO/data-store/castlefield.redb"
if [ -f "$OLD_DB" ] && [ ! -e "$CF_REDB_PATH" ]; then
  cp -p -- "$OLD_DB" "$CF_REDB_PATH"
  cf_ok "既存のデータベースを WSL 側へコピーしました：$OLD_DB → $CF_REDB_PATH（元のファイルは残してあります）"
elif [ -f "$OLD_DB" ] && [ -e "$CF_REDB_PATH" ]; then
  cf_warn "リポジトリ内にも古い redb があります（$OLD_DB）が、$CF_REDB_PATH が既にあるので何もしません。"
fi
if [ -f "$CF_REPO/data-store/castlefield.db" ]; then
  cf_info "旧 Node 版の castlefield.db は Rust 版では使いません（そのまま残します）。"
fi

# ---- 6) 初回ビルド（コミットはそのまま。git の取得はしない） ---------------------------------------
cf_info "初回ビルドを行います（数分〜十数分かかります）"
bash "$CF_LIB_DIR/update.sh" --no-pull
cf_ok "セットアップ完了。update-and-start.bat（または start.bat）で起動できます。"
