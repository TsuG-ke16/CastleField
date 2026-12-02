#!/usr/bin/env bash
# 自動バックアップからデータベースを戻す。サーバーが止まっているときだけ使える。
#   restore.sh                    バックアップの一覧を出して、番号で選ぶ
#   restore.sh latest|<ファイル>   指定して戻す          --yes で確認を省く
# 戻す前に、いまのデータベースを pre-restore-*.redb として必ず控える（自動では消えない）。
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
cf_load_config
cf_lock

YES=0; WANT=""
for a in "$@"; do case "$a" in --yes|-y) YES=1 ;; *) WANT="$a" ;; esac; done

BK_DIR="$(dirname "$CF_REDB_PATH")/backups"
BASE="$(basename "$CF_REDB_PATH" .redb)"
cf_check_db_path
cf_server_pid >/dev/null 2>&1 && cf_die 1 "サーバーが動いています。先に stop.bat で止めてください（動いている間は戻せません）。"
cf_port_in_use && cf_die 1 "ポート $PORT が使われています（別のサーバーが DB を開いているかもしれません）。止めてからやり直してください。"

mapfile -t LIST < <(ls -1 "$BK_DIR/$BASE"-*.redb 2>/dev/null | sort -r)
[ "${#LIST[@]}" -gt 0 ] || cf_die 1 "バックアップがありません（$BK_DIR）。サーバーを起動するたびに自動で作られます。"

if [ -z "$WANT" ]; then
  echo "バックアップの一覧（新しい順）："
  for i in "${!LIST[@]}"; do printf '  %2d) %s  (%s)\n' "$((i+1))" "$(basename "${LIST[$i]}")" "$(du -h "${LIST[$i]}" | cut -f1)"; done
  [ -t 0 ] || cf_die 2 "番号を選ぶには端末が必要です。restore.sh latest か、ファイル名を指定してください。"
  read -r -p "戻す番号（空で中止）: " n
  [ -n "$n" ] || { echo "中止しました。"; exit 0; }
  [[ "$n" =~ ^[0-9]+$ ]] && [ "$n" -ge 1 ] && [ "$n" -le "${#LIST[@]}" ] || cf_die 2 "番号が正しくありません: $n"
  SRC="${LIST[$((n-1))]}"
elif [ "$WANT" = "latest" ]; then
  SRC="${LIST[0]}"
else
  case "$WANT" in */*) SRC="$WANT" ;; *) SRC="$BK_DIR/$WANT" ;; esac
  # バックアップ置き場の外のファイルは受け付けない（書き間違いで別のファイルを DB にしないため）
  [ "$(cd "$(dirname "$SRC")" 2>/dev/null && pwd)" = "$BK_DIR" ] || cf_die 2 "バックアップ置き場（$BK_DIR）の中のファイルだけ指定できます。"
  [ -f "$SRC" ] || cf_die 2 "ファイルがありません: $SRC"
fi

if [ "$YES" -ne 1 ]; then
  echo "戻すファイル: $(basename "$SRC")"
  echo "いまのデータベースは pre-restore-$BASE-*.redb として控えます。"
  [ -t 0 ] || cf_die 2 "確認が必要です。--yes を付けてください。"
  read -r -p "戻しますか？ yes と入力: " ans
  [ "$ans" = "yes" ] || { echo "中止しました。"; exit 0; }
fi

mkdir -p "$BK_DIR"
if [ -f "$CF_REDB_PATH" ]; then
  SAFE="$BK_DIR/pre-restore-$BASE-$(date +%Y%m%d-%H%M%S).redb"
  cp -- "$CF_REDB_PATH" "$SAFE" || cf_die 1 "いまのデータの控えに失敗したので、戻しませんでした（空き容量を確認）。"
  cf_info "いまのデータの控え：$SAFE"
fi
TMP="$CF_REDB_PATH.restore.$$"
cp -- "$SRC" "$TMP" && mv -f -- "$TMP" "$CF_REDB_PATH" || { rm -f "$TMP"; cf_die 1 "戻すのに失敗しました。元のデータベースはそのままです。"; }
cf_ok "戻しました：$(basename "$SRC") → $CF_REDB_PATH。start.bat で起動できます。"
