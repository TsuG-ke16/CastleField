#!/usr/bin/env bash
# いまの状態を一覧する（読むだけ。何も変更しない）。   status.sh [--fetch]
#   --fetch：先に git fetch して、上流との差を最新にする
set -uo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
cf_load_config
cf_load_toolchains
cd "$CF_REPO"

line() { printf '  %-14s %s\n' "$1" "$2"; }
[ "${1:-}" = "--fetch" ] && git fetch -q --prune "$CF_REMOTE" 2>/dev/null

echo "== サーバー"
if pid="$(cf_server_pid)"; then
  line "プロセス" "動いています（pid $pid）"
else
  line "プロセス" "動いていません"
fi
if body="$(cf_health_body)"; then
  line "/healthz" "OK  $body"
  curl -fsS --max-time 3 "http://127.0.0.1:$PORT/readyz" 2>/dev/null | grep -Eq '"ok"[[:space:]]*:[[:space:]]*true' \
    && line "/readyz" "OK（データベースを読めます）" || line "/readyz" "NG（データベースの状態を確認）"
else
  line "/healthz" "応答なし（http://localhost:$PORT）"
  cf_port_in_use && line "ポート $PORT" "別のプログラムが使っています"
fi
line "URL" "http://localhost:$PORT"
[ -n "$CF_PUBLIC_URL" ] && {
  curl -fsS --max-time 8 "${CF_PUBLIC_URL%/}/healthz" 2>/dev/null | grep -Eq '"ok"[[:space:]]*:[[:space:]]*true' \
    && line "公開URL" "OK  ${CF_PUBLIC_URL%/}" || line "公開URL" "届きません  ${CF_PUBLIC_URL%/}"; }
pgrep -x cloudflared >/dev/null 2>&1 && line "cloudflared" "WSL 内で動いています" || line "cloudflared" "WSL 内では見つかりません（Windows 側なら問題なし）"

echo "== コード"
branch="$(git symbolic-ref --short -q HEAD || echo '(detached)')"
line "ブランチ" "$branch（設定の追跡先: $CF_BRANCH）"
line "コミット" "$(git log -1 --format='%h %s' 2>/dev/null)"
if git rev-parse --verify -q "refs/remotes/$CF_REMOTE/$CF_BRANCH" >/dev/null; then
  behind="$(git rev-list --count "HEAD..refs/remotes/$CF_REMOTE/$CF_BRANCH")"; ahead="$(git rev-list --count "refs/remotes/$CF_REMOTE/$CF_BRANCH..HEAD")"
  line "上流との差" "遅れ $behind 件 / 進み $ahead 件（最後の fetch 時点。--fetch で最新に）"
fi
dirty="$(git status --porcelain --untracked-files=no | grep -v -E 'web/public/wasm/castlefield_wasm.wasm|web/tsconfig.tsbuildinfo' | wc -l)"
line "未コミット" "$dirty 件$([ "$dirty" -gt 0 ] && echo '（update は停止します）')"
bin="$(cf_server_bin)"
[ -x "$bin" ] && line "サーバー本体" "ビルド済み（$(date -r "$bin" '+%Y-%m-%d %H:%M')）" || line "サーバー本体" "未ビルド（update.bat）"
[ -f web/dist/index.html ] && line "画面 (dist)" "ビルド済み（$(date -r web/dist/index.html '+%Y-%m-%d %H:%M')）" || line "画面 (dist)" "未ビルド（update.bat）"

echo "== データ"
if [ -f "$CF_REDB_PATH" ]; then
  line "redb" "$CF_REDB_PATH（$(du -h "$CF_REDB_PATH" | cut -f1)、更新 $(date -r "$CF_REDB_PATH" '+%Y-%m-%d %H:%M')）"
else
  line "redb" "まだありません（初回起動で作られます）: $CF_REDB_PATH"
fi
bk_dir="$(dirname "$CF_REDB_PATH")/backups"
n="$(ls -1 "$bk_dir"/*.redb 2>/dev/null | wc -l)"
line "バックアップ" "$n 件（$bk_dir）"
[ "$n" -gt 0 ] && line "最新" "$(ls -1 "$bk_dir"/*.redb | sort | tail -1 | xargs -n1 basename)"
echo "== 設定"
line "設定ファイル" "$CF_CONFIG_FILE$([ -f "$CF_CONFIG_FILE" ] || echo '（まだない：setup.bat）')"
line "ログ" "$CF_LOG_FILE"
