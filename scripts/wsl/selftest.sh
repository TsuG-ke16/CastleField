#!/usr/bin/env bash
# 運用スクリプトの自己テスト。本物の cargo / npm / サーバーの代わりに「偽物（スタブ）」を使い、
# 一時フォルダの中の偽リポジトリだけを触る（あなたのリポジトリ・データには一切触れない）。
#   bash scripts/wsl/selftest.sh
set -uo pipefail
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
T="$(mktemp -d)"; trap 'kill $(cat "$T/home/.local/state/castlefield/server.pid" 2>/dev/null) 2>/dev/null; rm -rf "$T"' EXIT
export HOME="$T/home"; mkdir -p "$HOME"
export CF_CONFIG="$HOME/cfg.env"
export PORT=$((20000 + RANDOM % 20000))
export CF_HEALTH_TIMEOUT=10
export GIT_CONFIG_GLOBAL="$HOME/.gitconfig"
git config --global user.email t@example.com; git config --global user.name t
git config --global init.defaultBranch main

PASS=0; FAIL=0
ok()  { PASS=$((PASS+1)); echo "  ok   $*"; }
bad() { FAIL=$((FAIL+1)); echo "  FAIL $*"; }
check() { local name="$1"; shift; if "$@"; then ok "$name"; else bad "$name"; fi; }
count() { grep -c -- "$1" "$T/calls.log" 2>/dev/null || true; }

# ---- 偽のコマンド --------------------------------------------------------------------
mkdir -p "$T/bin"
cat > "$T/bin/cargo" <<'S'
#!/usr/bin/env bash
echo "cargo $*" >> "$CALLS"
[ "${FAIL_CARGO:-}" = 1 ] && { echo "error[E0432]: fake compile error"; exit 101; }
if [[ "$*" == *castlefield-wasm* ]]; then
  d="$CARGO_TARGET_DIR/wasm32-unknown-unknown/release"; mkdir -p "$d"; echo "wasm-$(cat rust/crates/x 2>/dev/null)" > "$d/castlefield_wasm.wasm"
else
  d="$CARGO_TARGET_DIR/release"; mkdir -p "$d"
  cat > "$d/castlefield-server" <<'P'
#!/usr/bin/env python3
import http.server, os, json
BAD = False
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        ok = os.environ.get("FAKE_UNHEALTHY") != "1" and not BAD
        b = json.dumps({"ok": ok}).encode()
        self.send_response(200 if ok else 503); self.end_headers(); self.wfile.write(b)
    def log_message(self,*a): pass
http.server.HTTPServer(("0.0.0.0", int(os.environ["PORT"])), H).serve_forever()
P
  [ "${FAKE_BUILD_UNHEALTHY:-}" = 1 ] && sed -i 's/^BAD = False/BAD = True/' "$d/castlefield-server"
  chmod +x "$d/castlefield-server"
fi
S
cat > "$T/bin/npm" <<'S'
#!/usr/bin/env bash
echo "npm $*" >> "$CALLS"
case "$1" in
  ci) mkdir -p node_modules; echo x > node_modules/.ok ;;
  run) if [ "${FAIL_WEB:-}" = 1 ]; then rm -rf dist; mkdir dist; echo "error TS2322: fake type error"; exit 2; fi
       rm -rf dist; mkdir -p dist; echo "built-$(cat src/app.txt)" > dist/index.html; echo "$RANDOM" >> tsconfig.tsbuildinfo ;;
esac
S
chmod +x "$T/bin/"*
export CALLS="$T/calls.log"; : > "$CALLS"
export PATH="$T/bin:$PATH"

# ---- 偽のリポジトリ（本物と同じ配置） ---------------------------------------------------------
git init -q --bare "$T/origin.git"
git clone -q "$T/origin.git" "$T/work" 2>/dev/null
cd "$T/work"
mkdir -p web/src web/public/wasm data assets rust/crates rust/server scripts/wsl
echo '{}' > web/package.json; echo '{"l":1}' > web/package-lock.json; echo a > web/src/app.txt
echo old > web/public/wasm/castlefield_wasm.wasm; echo seed > web/tsconfig.tsbuildinfo
echo '{}' > data/cards.json; echo p > assets/p.txt; echo 1 > rust/crates/x
cp "$SRC"/*.sh scripts/wsl/
git add -A && git commit -qm init && git push -q origin main
RUN() { bash scripts/wsl/"$1".sh "${@:2}"; }

# 利用者のデータ（絶対に変わってはいけない）
mkdir -p "$HOME/castlefield-data"; echo "PRECIOUS" > "$HOME/castlefield-data/castlefield.redb"
DBSUM="$(sha256sum "$HOME/castlefield-data/castlefield.redb" | cut -d' ' -f1)"
mkdir -p data-store; echo legacy > data-store/castlefield.db   # 旧 DB（追跡外の想定）

echo "== 1. 初回の更新"
RUN update >"$T/o1" 2>&1; rc=$?
check "終了コード 0" test $rc -eq 0
check "npm ci が1回" test "$(count 'npm ci')" = 1
check "web build が1回" test "$(count 'npm run build')" = 1
check "cargo が wasm と server の2回" test "$(count '^cargo')" = 2
check "dist ができた" test -f web/dist/index.html
check "wasm が web/public にコピーされた" grep -q '^wasm-' web/public/wasm/castlefield_wasm.wasm

echo "== 2. 変更なしの再更新（再ビルドしない）"
: > "$CALLS"; RUN update >"$T/o2" 2>&1; rc=$?
check "終了コード 0" test $rc -eq 0
check "npm ci なし" test "$(count 'npm ci')" = 0
check "web build なし" test "$(count 'npm run build')" = 0
check "追跡済み生成物だけの差分では止まらない" test $rc -eq 0

echo "== 3. 未コミットの変更があれば止まる"
echo "edit" >> web/src/app.txt
: > "$CALLS"; RUN update >"$T/o3" 2>&1; rc=$?
check "終了コード 3" test $rc -eq 3
check "何もビルドしない" test "$(count '')" = 0
check "利用者の編集が消えていない" grep -q '^edit$' web/src/app.txt
git checkout -q -- web/src/app.txt

echo "== 4. フロントだけ変わった（npm ci なし・web 再ビルドあり）"
git clone -q "$T/origin.git" "$T/other" 2>/dev/null
( cd "$T/other" && echo b > web/src/app.txt && git commit -qam web-change && git push -q origin main )
: > "$CALLS"; RUN update >"$T/o4" 2>&1; rc=$?
check "終了コード 0" test $rc -eq 0
check "web build 1回" test "$(count 'npm run build')" = 1
check "npm ci なし" test "$(count 'npm ci')" = 0
check "dist が新しい" grep -q built-b web/dist/index.html

echo "== 5. package-lock が変わった（npm ci あり）"
( cd "$T/other" && git pull -q origin main && echo '{"l":2}' > web/package-lock.json && git commit -qam lock && git push -q origin main )
: > "$CALLS"; RUN update >"$T/o5" 2>&1
check "npm ci 1回" test "$(count 'npm ci')" = 1

echo "== 6. Rust だけ変わった（web は再ビルドされるが npm ci はなし。wasm が変わるため）"
( cd "$T/other" && git pull -q origin main && echo 2 > rust/crates/x && git commit -qam rust && git push -q origin main )
: > "$CALLS"; RUN update >"$T/o6" 2>&1
check "npm ci なし" test "$(count 'npm ci')" = 0
check "cargo が呼ばれる" test "$(count '^cargo')" = 2
check "wasm が変わったので web も再ビルド" test "$(count 'npm run build')" = 1

echo "== 7. ブランチ指定"
( cd "$T/other" && git checkout -q -b dev && echo dev > web/src/app.txt && git commit -qam dev && git push -q origin dev )
RUN update -b dev >"$T/o7" 2>&1; rc=$?
check "終了コード 0" test $rc -eq 0
check "dev に切り替わった" test "$(git symbolic-ref --short HEAD)" = dev
check "dist が dev の中身" grep -q built-dev web/dist/index.html
RUN update -b nothing >"$T/o7b" 2>&1; rc=$?
check "存在しないブランチは失敗（2）" test $rc -eq 2
RUN update -b main >"$T/o7c" 2>&1

echo "== 8. 履歴が分かれたら自動マージしない"
echo local > web/src/local.txt; git add web; git commit -qm local-only
( cd "$T/other" && git checkout -q main && echo c > web/src/app.txt && git commit -qam remote-only && git push -q origin main )
RUN update >"$T/o8" 2>&1; rc=$?
check "終了コード 3" test $rc -eq 3
git reset -q --hard origin/main 2>/dev/null; git fetch -q origin; git reset -q --hard origin/main

echo "== 9. 起動・/healthz・停止"
RUN update >/dev/null 2>&1
RUN start >"$T/o9" 2>&1; rc=$?
check "start 成功" test $rc -eq 0
check "healthz が ok" bash -c "curl -fsS http://127.0.0.1:$PORT/healthz | grep -q true"
check "pid ファイルがある" test -f "$HOME/.local/state/castlefield/server.pid"
check "バックアップができた" bash -c "ls $HOME/castlefield-data/backups/*.redb >/dev/null"
RUN start >"$T/o9b" 2>&1; check "2回目の start は『起動中』で成功" test $? -eq 0
RUN stop >"$T/o9c" 2>&1; check "stop 成功" test $? -eq 0
check "ポートが閉じた" bash -c "! (timeout 2 bash -c '>/dev/tcp/127.0.0.1/$PORT') 2>/dev/null"
RUN stop >/dev/null 2>&1; check "止まっているときの stop も成功" test $? -eq 0

echo "== 10. ビルド失敗 → 起動しない・古い画面と動作中のサーバーは無事"
RUN start >/dev/null 2>&1
PID_BEFORE="$(cat "$HOME/.local/state/castlefield/server.pid")"
( cd "$T/other" && git pull -q origin main && echo d > web/src/app.txt && git commit -qam next && git push -q origin main )
FAIL_WEB=1 RUN update-and-start >"$T/o10" 2>&1; rc=$?
check "終了コードが 0 でない" test $rc -ne 0
check "エラー内容が表示される" grep -q 'fake type error' "$T/o10"
check "古い dist が残っている" test -f web/dist/index.html
check "動作中のサーバーは止められていない" test "$(cat "$HOME/.local/state/castlefield/server.pid")" = "$PID_BEFORE"
check "healthz は生きている" bash -c "curl -fsS http://127.0.0.1:$PORT/healthz >/dev/null"
FAIL_CARGO=1 RUN update >"$T/o10b" 2>&1; rc=$?
check "cargo 失敗でも非0・エラー表示" bash -c "[ $rc -ne 0 ] && grep -q 'fake compile error' $T/o10b"
echo "== 11. 正常な update-and-start（入れ替え）"
RUN update-and-start >"$T/o11" 2>&1; rc=$?
check "終了コード 0" test $rc -eq 0
check "pid が変わった（再起動された）" test "$(cat "$HOME/.local/state/castlefield/server.pid")" != "$PID_BEFORE"
check "dist が最新" grep -q built-d web/dist/index.html
RUN stop >/dev/null 2>&1

echo "== 12. 起動しないサーバー（healthz 不通）は中断して後始末"
FAKE_UNHEALTHY=1 CF_HEALTH_TIMEOUT=3 RUN start >"$T/o12" 2>&1; rc=$?
check "start が失敗する" test $rc -ne 0
check "pid ファイルが残らない" test ! -f "$HOME/.local/state/castlefield/server.pid"
pkill -f "$T/work/rust/server/target/release/castlefield-server" 2>/dev/null || true

echo "== 13. データの保護"
check "redb が一度も変更されていない" test "$(sha256sum "$HOME/castlefield-data/castlefield.redb" | cut -d' ' -f1)" = "$DBSUM"
check "旧 data-store が残っている" test -f data-store/castlefield.db
CF_REDB_PATH=/mnt/c/x/db.redb RUN start >"$T/o13" 2>&1; check "/mnt 上の DB は拒否" test $? -eq 2


echo "== 14. 取り込み先が DB ファイルを消すコミットなら止まる（手元のデータは無事）"
mkdir -p data-store; echo "LEGACY" > data-store/castlefield.db
git add -f data-store/castlefield.db; git commit -qm "track db (simulating old repo)"; git push -q origin main
( cd "$T/other" && git pull -q origin main && git rm -q --cached data-store/castlefield.db && git commit -qm "untrack db" && git push -q origin main )
RUN update >"$T/o14" 2>&1; rc=$?
check "終了コード 3" test $rc -eq 3
check "DB の中身が無事" grep -q LEGACY data-store/castlefield.db
check "data-store のコピーが取られた（最新のコピーが LEGACY）" bash -c "cat \"\$(ls -1d $HOME/.local/state/castlefield/backup-data-store/*/ | sort | tail -1)castlefield.db\" | grep -qx LEGACY"

echo "== 17. 追跡解除だけの上流は --accept-data-store-removal で、手元のファイルを残して取り込める"
RUN update --accept-data-store-removal >"$T/o17" 2>&1; rc=$?
check "終了コード 0" test $rc -eq 0
check "手元の DB ファイルが元の中身で残っている" grep -qx LEGACY data-store/castlefield.db
check "git の追跡からは外れている" test -z "$(git ls-files data-store)"
check "未コミット扱いにならず、次の update も通る" bash -c "cd $T/work && bash scripts/wsl/update.sh >/dev/null 2>&1"

echo "== 15. 別プロセスの pid を pid ファイルに書かれても kill しない"
sleep 1000 & SLP=$!
echo $SLP > "$HOME/.local/state/castlefield/server.pid"
RUN stop >"$T/o15" 2>&1
check "sleep が生きている" kill -0 $SLP
kill $SLP 2>/dev/null; rm -f "$HOME/.local/state/castlefield/server.pid"

echo "== 16. 新しい版が起動しない → 更新前の版に戻って復旧する"
git reset -q --hard origin/main 2>/dev/null; git fetch -q origin; git reset -q --hard origin/main
RUN update-and-start >/dev/null 2>&1                      # まず正常な版を起動
( cd "$T/other" && git pull -q origin main && echo e > web/src/app.txt && git commit -qam bad-release && git push -q origin main )
FAKE_BUILD_UNHEALTHY=1 CF_HEALTH_TIMEOUT=4 RUN update-and-start >"$T/o16" 2>&1; rc=$?
check "終了コードは 0 でない（失敗を知らせる）" test $rc -ne 0
check "それでも healthz は ok（前の版で復旧）" bash -c "curl -fsS http://127.0.0.1:$PORT/healthz | grep -q true"
check "復旧メッセージが出る" grep -q '更新前の版で復旧しました' "$T/o16"
check "画面は更新前のまま（built-d）" grep -q built-d web/dist/index.html
RUN update >/dev/null 2>&1; check "次の update で新しい画面が作り直される" grep -q built-e web/dist/index.html
RUN stop >/dev/null 2>&1

echo "== 19. status（読むだけ）と restore（バックアップから戻す）"
RUN stop >/dev/null 2>&1
RUN status >"$T/o19s" 2>&1; check "status：止まっているとき『動いていません』" grep -q '動いていません' "$T/o19s"
RUN start >/dev/null 2>&1
RUN status >"$T/o19r" 2>&1; check "status：起動中は healthz OK" grep -q 'healthz.*OK' "$T/o19r"
check "status：バックアップ件数が出る" grep -Eq 'バックアップ +[1-9]' "$T/o19r"
RUN restore latest --yes >"$T/o19a" 2>&1; check "restore：サーバー稼働中は拒否" test $? -ne 0
RUN stop >/dev/null 2>&1
echo "CORRUPTED" > "$HOME/castlefield-data/castlefield.redb"
RUN restore /etc/passwd --yes >"$T/o19b" 2>&1; check "restore：置き場の外のファイルは拒否" test $? -ne 0
check "restore：拒否したときは DB を触らない" grep -qx CORRUPTED "$HOME/castlefield-data/castlefield.redb"
RUN restore latest --yes >"$T/o19c" 2>&1; check "restore latest が成功" test $? -eq 0
check "DB がバックアップの中身（PRECIOUS）に戻った" grep -q PRECIOUS "$HOME/castlefield-data/castlefield.redb"
check "壊れていたデータも pre-restore で控えられた" bash -c "grep -lx CORRUPTED $HOME/castlefield-data/backups/pre-restore-*.redb | grep -q ."
RUN start >/dev/null 2>&1
check "backups の回し捨てで pre-restore が消えない" bash -c "ls $HOME/castlefield-data/backups/pre-restore-*.redb >/dev/null"
RUN stop >/dev/null 2>&1

echo "== 18. 改行コード（.sh は LF、.bat は CRLF）"
REPO_SRC="$(cd "$SRC/../.." && pwd)"
check ".sh に CR が混ざっていない" bash -c "! grep -lU $'\r' $REPO_SRC/scripts/wsl/*.sh | grep ."
check ".bat はすべて CRLF" bash -c "for f in $REPO_SRC/*.bat $REPO_SRC/scripts/windows/*.bat; do [ \$(grep -c \$'\r\$' \$f) = \$(wc -l < \$f) ] || exit 1; done"

echo; echo "結果: $PASS 件OK / $FAIL 件NG"
[ "$FAIL" -eq 0 ]
