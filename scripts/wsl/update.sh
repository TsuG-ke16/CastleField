#!/usr/bin/env bash
# 最新コードの取得と、必要な分だけの再ビルド。サーバーは止めも起動もしない。
#   update.sh [-b|--branch ブランチ] [--no-pull] [--force-web]
# 失敗したら非 0 で終わり、何も壊さない（古い dist はそのまま残す）。
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

BRANCH_ARG=""; NO_PULL=0; FORCE_WEB=0; ACCEPT_DS_REMOVAL=0
while [ $# -gt 0 ]; do
  case "$1" in
    -b|--branch) [ $# -ge 2 ] || cf_die 2 "--branch にブランチ名を指定してください"; BRANCH_ARG="$2"; shift 2 ;;
    --no-pull)   NO_PULL=1; shift ;;
    --force-web) FORCE_WEB=1; shift ;;
    --accept-data-store-removal) ACCEPT_DS_REMOVAL=1; shift ;;
    -h|--help)   sed -n '2,5p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) cf_die 2 "知らない引数です: $1" ;;
  esac
done

cf_load_config
[ -n "$BRANCH_ARG" ] && CF_BRANCH="$BRANCH_ARG"
cf_load_toolchains
cf_require_cmds git cargo node npm flock sha256sum
cf_lock
cd "$CF_REPO"

git rev-parse --is-inside-work-tree >/dev/null 2>&1 \
  || cf_die 2 "ここは git のリポジトリではありません（ZIP を展開したフォルダ？）。README の「ZIP から移行する」を見て git clone してください。"

# ---- ビルドで毎回書き換わる「追跡済みの生成物」は、差分の判定から外す ----------------
# （コミット済みの wasm と tsbuildinfo。ビルドのたびに変わるので、戻してから判定する）
GENERATED="web/public/wasm/castlefield_wasm.wasm web/tsconfig.tsbuildinfo"
for f in $GENERATED; do
  if git ls-files --error-unmatch -- "$f" >/dev/null 2>&1 && ! git diff --quiet -- "$f"; then
    cf_info "生成物 $f の差分を元に戻します（ビルドで作り直されます）"
    git checkout -- "$f"
  fi
done

# ---- 未コミットの変更があれば、何もせず止まる ------------------------------------------
DIRTY="$(git status --porcelain --untracked-files=no)"
if [ -n "$DIRTY" ]; then
  cf_err "未コミットの変更があるため、更新を中止しました（何も変更していません）。"
  printf '%s\n' "$DIRTY" >&2
  if printf '%s\n' "$DIRTY" | grep -Eq 'data-store/|\.(db|redb)(-shm|-wal)?$'; then
    cf_err "データベースのファイル（data-store/ や *.db / *.redb）が変更扱いになっています。"
    cf_err "これらは 'git checkout' や 'git stash' で戻さないでください（データが消えます）。ファイルを別の場所へコピーして退避してから、git 側の扱いを相談してください。"
  else
    cf_err "変更を commit するか、不要なら 'git checkout -- <ファイル>' / 'git stash' で退避してからやり直してください。"
  fi
  exit 3
fi

OLD_HEAD="$(git rev-parse HEAD)"

# data-store/ は .gitignore 対象だが、旧版の DB が git に追跡されている。ブランチ切替・マージで
# 実ファイルが消えたり上書きされたりしないよう、git を動かす前に必ずコピーを取り、
# 取り込み先がデータベースのファイルに触れるなら止まる。
if [ -d data-store ] && [ -n "$(ls -A data-store 2>/dev/null)" ]; then
  DS_BK="$CF_STATE_DIR/backup-data-store/$(date +%Y%m%d-%H%M%S)-$$"
  mkdir -p "$DS_BK" && cp -a data-store/. "$DS_BK/"
  # 古い順は更新日時ではなく名前（日時）で決める（cp -a は元の更新日時を引き継ぐため）
  ls -1d "$CF_STATE_DIR"/backup-data-store/*/ 2>/dev/null | sort -r | tail -n +6 | while IFS= read -r d; do rm -rf -- "$d"; done
fi
RESTORE_DS=0
guard_db_paths() { # $1 = 取り込み先の ref
  local touched changes
  touched="$(git diff --name-only "HEAD" "$1" -- 'data-store' '*.db' '*.db-shm' '*.db-wal' '*.redb' 2>/dev/null || true)"
  # 「git の追跡から外すだけ」（data-store/ の中の削除だけ）なら、オプションで許可できる。
  # 取り込みで実ファイルが消えるので、取ってあるコピーから元に戻す（RESTORE_DS）。
  if [ -n "$touched" ] && [ "$ACCEPT_DS_REMOVAL" -eq 1 ]; then
    changes="$(git diff --name-status "HEAD" "$1" -- 'data-store' '*.db' '*.db-shm' '*.db-wal' '*.redb' 2>/dev/null | cut -f1 | sort -u)"
    if [ "$changes" = "D" ] && ! printf '%s\n' "$touched" | grep -qv '^data-store/'; then
      cf_warn "上流が data-store/ のファイルを git の追跡から外しています。取り込み後、手元のファイルは取ってあるコピーから元に戻します。"
      RESTORE_DS=1; return 0
    fi
  fi
  if [ -n "$touched" ]; then
    cf_err "取り込み先が、データベースのファイルを変更・削除しています。手元のデータが消える恐れがあるため中止しました（何も変更していません）："
    printf '%s\n' "$touched" >&2
    cf_err "data-store/ のコピーは $CF_STATE_DIR/backup-data-store/ にあります。上流が data-store/ の追跡を外しただけ（削除のみ）なら、update.sh --accept-data-store-removal で安全に取り込めます（ファイルは元に戻します）。それ以外なら内容を確認してから手動で git の操作をしてください。"
    exit 3
  fi
}

# ---- 最新コードの取得 ----------------------------------------------------------------
if [ "$NO_PULL" -eq 0 ]; then
  git remote get-url "$CF_REMOTE" >/dev/null 2>&1 || cf_die 2 "リモート '$CF_REMOTE' がありません（git remote -v を確認）"
  cf_info "ブランチ '$CF_BRANCH' を $CF_REMOTE から取得します"
  git fetch --prune "$CF_REMOTE" || cf_die 5 "git fetch に失敗しました（ネットワークを確認）"
  REMOTE_REF="refs/remotes/$CF_REMOTE/$CF_BRANCH"
  if ! git rev-parse --verify -q "$REMOTE_REF^{commit}" >/dev/null; then
    cf_err "リモートにブランチ '$CF_BRANCH' がありません。あるブランチ："
    git for-each-ref --format='  %(refname:short)' "refs/remotes/$CF_REMOTE" >&2
    exit 2
  fi
  guard_db_paths "$REMOTE_REF"
  CUR="$(git symbolic-ref --short -q HEAD || echo "")"
  if [ "$CUR" != "$CF_BRANCH" ]; then
    if git show-ref --verify -q "refs/heads/$CF_BRANCH"; then
      guard_db_paths "refs/heads/$CF_BRANCH"
      git switch "$CF_BRANCH"
    else
      git switch -c "$CF_BRANCH" --track "$CF_REMOTE/$CF_BRANCH"
    fi
  fi
  if [ "$(git rev-parse HEAD)" = "$(git rev-parse "$REMOTE_REF")" ]; then
    cf_info "すでに最新です（$(git rev-parse --short HEAD)）"
  elif git merge-base --is-ancestor HEAD "$REMOTE_REF"; then
    git merge --ff-only "$REMOTE_REF" >/dev/null
  elif git merge-base --is-ancestor "$REMOTE_REF" HEAD; then
    cf_warn "手元のコミットがリモートより進んでいます。取り込むものはありません。"
  else
    cf_die 3 "手元とリモートの履歴が分かれています（自動ではマージしません）。git log / git status を確認してください。"
  fi
else
  cf_info "--no-pull：取得はせず、今のコミットをビルドします"
fi
if [ "$RESTORE_DS" -eq 1 ] && [ -n "${DS_BK:-}" ]; then
  mkdir -p data-store && cp -an "$DS_BK/." data-store/
  cf_ok "data-store/ のファイルを元に戻しました（git の追跡からは外れています）"
fi
NEW_HEAD="$(git rev-parse HEAD)"
if [ "$OLD_HEAD" != "$NEW_HEAD" ]; then
  cf_info "更新：$(git rev-parse --short "$OLD_HEAD") → $(git rev-parse --short "$NEW_HEAD")"
  git log --oneline --no-decorate "$OLD_HEAD..$NEW_HEAD" 2>/dev/null | head -n 15 || true
fi

# ---- npm（package.json / package-lock.json が変わったときだけ npm ci） ---------------
STAMPS="$CF_STATE_DIR/stamps/$(printf %s "$CF_REPO" | cf_sha | cut -c1-12)"; mkdir -p "$STAMPS"
NPM_KEY="$( { cat web/package.json web/package-lock.json; node -v; } | cf_sha )"
DID_NPM=0
if [ ! -d web/node_modules ] || [ "$(cat "$STAMPS/npm" 2>/dev/null || true)" != "$NPM_KEY" ]; then
  rm -f "$STAMPS/npm"   # 途中で失敗したら、次回また npm ci する
  (cd web && cf_run "npm ci" npm ci --no-audit --no-fund) || exit 1
  echo "$NPM_KEY" > "$STAMPS/npm"; DID_NPM=1
else
  cf_info "npm：依存関係に変更なし（npm ci は省略）"
fi

# ---- Rust：WASM（cargo のキャッシュに任せる。変更がなければ一瞬で終わる） ---------------
WASM_OUT="$(cf_wasm_out)"
CARGO_TARGET_DIR="$(cf_target_dir wasm)" cf_run "cargo build wasm" \
  cargo build --manifest-path rust/Cargo.toml -p castlefield-wasm \
  --target wasm32-unknown-unknown --release --locked || exit 1
[ -f "$WASM_OUT" ] || cf_die 1 "WASM が出力されていません: $WASM_OUT"
WASM_DEST="web/public/wasm/castlefield_wasm.wasm"
mkdir -p "$(dirname "$WASM_DEST")"
cmp -s "$WASM_OUT" "$WASM_DEST" || cp "$WASM_OUT" "$WASM_DEST"

# ---- Rust：サーバー -------------------------------------------------------------------
SERVER_BIN="$(cf_server_bin)"
BIN_BEFORE="$(sha256sum "$SERVER_BIN" 2>/dev/null | cut -d' ' -f1 || true)"
CARGO_TARGET_DIR="$(cf_target_dir server)" cf_run "cargo build server" \
  cargo build --manifest-path rust/server/Cargo.toml --release --locked || exit 1
[ -x "$SERVER_BIN" ] || cf_die 1 "サーバーの実行ファイルがありません: $SERVER_BIN"
BIN_AFTER="$(sha256sum "$SERVER_BIN" | cut -d' ' -f1)"

# ---- フロントエンド（web / data / assets / WASM / 依存関係のどれかが変わったときだけ） ----
# 動いているサーバーが配っている web/dist を壊さないよう、リポジトリ内の作業用コピー（.cf-stage/）で
# ビルドし、成功したときだけ rename で入れ替える（失敗しても・途中で止めても今の画面はそのまま）。
TREES="$(git rev-parse HEAD:web HEAD:data HEAD:assets 2>/dev/null || true)"
WEB_KEY="$( { echo "$TREES"; sha256sum "$WASM_DEST"; echo "$NPM_KEY"; } | cf_sha )"
DID_WEB=0
if [ "$FORCE_WEB" -eq 1 ] || [ ! -f web/dist/index.html ] || [ "$(cat "$STAMPS/web" 2>/dev/null || true)" != "$WEB_KEY" ]; then
  rm -f "$STAMPS/web"
  STAGE="$CF_REPO/.cf-stage"
  rm -rf "$STAGE"; mkdir -p "$STAGE/web"
  tar -C web --exclude=./node_modules --exclude=./dist -cf - . | tar -C "$STAGE/web" -xf -
  ln -s "$CF_REPO/web/node_modules" "$STAGE/web/node_modules"
  ln -s "$CF_REPO/data" "$STAGE/data"
  ln -s "$CF_REPO/assets" "$STAGE/assets"
  ln -s "$CF_REPO/js" "$STAGE/js"          # vite.config の @game が REPO_ROOT/js/game を読む
  if (cd "$STAGE/web" && cf_run "web build (tsc + vite)" npm run build) && [ -f "$STAGE/web/dist/index.html" ]; then
    rm -rf web/dist.old
    [ -d web/dist ] && mv web/dist web/dist.old
    mv "$STAGE/web/dist" web/dist
    rm -rf web/dist.old "$STAGE"
    echo "$WEB_KEY" > "$STAMPS/web"; DID_WEB=1
  else
    rm -rf "$STAGE"
    cf_err "フロントエンドのビルドに失敗しました。以前の画面（web/dist）はそのまま残してあります。"
    exit 1
  fi
else
  cf_info "web：変更なし（フロントエンドの再ビルドは省略）"
fi

# ビルドが書き換えた生成物は、次回の判定に影響しないよう戻しておく
for f in web/tsconfig.tsbuildinfo; do
  if git ls-files --error-unmatch -- "$f" >/dev/null 2>&1 && ! git diff --quiet -- "$f"; then git checkout -- "$f"; fi
done

cf_ok "更新完了（$(git rev-parse --short HEAD)）：npm ci=$([ $DID_NPM = 1 ] && echo 実行 || echo 省略) / フロント再ビルド=$([ $DID_WEB = 1 ] && echo 実行 || echo 省略) / サーバー=$([ "$BIN_BEFORE" = "$BIN_AFTER" ] && echo 変更なし || echo 更新)"
