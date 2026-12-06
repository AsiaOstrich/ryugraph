#!/usr/bin/env bash
# 在「目前這台」aarch64 Linux 機器上原生編譯 ryujs.node 並驗證（GitHub 的 ubuntu-24.04-arm
# runner 與 build-linux-arm64.sh 的 ubuntu:24.04 arm64 容器共用這支，兩邊做同樣的事）。
# Natively compile ryujs.node on THIS aarch64 Linux machine and verify it. Shared by the
# ubuntu-24.04-arm GitHub runner and asiaostrich/build-linux-arm64.sh's container.
#
# 前置 / Needs: aarch64、build-essential、cmake、python3、node >= 20（含 npm）。
# cmake-js 維持 package.json 的 ^8：^8 會把 "INFO TOOL ..." 印到 stdout，污染 CMakeLists.txt
# 用 execute_process 讀的 print-cmakejs-* 輸出。cmake-js 讀 npm rc 設定（環境變數
# npm_cmake_js_<選項>）當作命令列選項，npm_cmake_js_l=error 等於 `-l error`，只讓 error
# 走 stderr，stdout 就乾淨；不需要把消費端看得到的依賴退回 ^7。
# Keeps cmake-js ^8 (do NOT downgrade): it logs "INFO TOOL ..." to stdout and so corrupts what
# CMakeLists.txt reads from print-cmakejs-*. cmake-js reads npm rc keys `cmake_js_<opt>` as CLI
# options, so npm_cmake_js_l=error is `-l error`.
#
# 用法 / Usage: asiaostrich/build-linux-arm64-native.sh [輸出檔，預設 ./ryujs-linux-arm64.node]
# 環境變數 / Env: JOBS（預設 4）
set -euo pipefail

OUT="$(realpath -m "${1:-./ryujs-linux-arm64.node}")"
JOBS="${JOBS:-4}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
API="$ROOT/tools/nodejs_api"

[ "$(uname -m)" = "aarch64" ] || { echo "build-linux-arm64-native: 這台不是 aarch64 ($(uname -m))" >&2; exit 1; }
echo "build-linux-arm64-native: 編譯前 / before"; df -h "$ROOT" | sed 's/^/  /'

(cd "$API" && npm install --include=dev)
cmakejs_ver="$(node -p "require('$API/node_modules/cmake-js/package.json').version")"
case "$cmakejs_ver" in 8.*) ;; *) echo "build-linux-arm64-native: cmake-js 是 $cmakejs_ver，預期 8.x" >&2; exit 1;; esac
echo "build-linux-arm64-native: cmake-js $cmakejs_ver"

export npm_cmake_js_l=error
# 守門：stdout 必須只有路徑，不得有 "INFO" 之類的日誌行。
# Guard: print-cmakejs-* stdout must be a bare path, with no log lines.
for c in print-cmakejs-include print-cmakejs-lib print-cmakejs-src; do
  if (cd "$API" && npx cmake-js "$c") | grep -q '^INFO\|^WARN\|^ERR'; then
    echo "build-linux-arm64-native: $c 的 stdout 仍有日誌行" >&2; exit 1
  fi
done

(cd "$ROOT" && make nodejs NUM_THREADS="$JOBS")

cp "$API/build/ryujs.node" "$OUT"
echo "build-linux-arm64-native: wrote $OUT"
# ELF e_machine（第 18 byte）：0xb7 = aarch64，0x3e = x86-64。
[ "$(od -An -tx1 -j18 -N1 "$OUT" | tr -d ' ')" = "b7" ] || { echo "build-linux-arm64-native: 產出不是 aarch64" >&2; exit 1; }
echo "build-linux-arm64-native: ELF e_machine = 0xb7 (aarch64)"
echo "build-linux-arm64-native: 最高 GLIBC 需求 $(objdump -T "$OUT" | grep -o 'GLIBC_[0-9.]*' | sort -Vu | tail -1)"
echo "build-linux-arm64-native: 最高 GLIBCXX 需求 $(objdump -T "$OUT" | grep -o 'GLIBCXX_[0-9.]*' | sort -Vu | tail -1)"
echo "build-linux-arm64-native: sha256 $(sha256sum "$OUT" | cut -d' ' -f1)"

# 在這台 arm64 機器上真的載入並跑一個查詢，確認不只是格式對。
# Load it and run a query here on arm64, so it is more than a well-formed ELF.
node -e '
  const { Database, Connection } = require(process.argv[1]);
  const db = new Database(":memory:");
  const conn = new Connection(db);
  conn.query("RETURN 1 AS x").then((r) => r.getAll()).then((rows) => {
    console.log("build-linux-arm64-native: RETURN 1 ->", JSON.stringify(rows));
    process.exit(rows.length === 1 && Number(rows[0].x) === 1 ? 0 : 1);
  }).catch((e) => { console.error(e); process.exit(1); });
' "$API/build/index.js"
echo "build-linux-arm64-native: 編譯後 / after"; df -h "$ROOT" | sed 's/^/  /'
echo "build-linux-arm64-native: 原始碼樹大小 / tree size: $(du -sh "$ROOT" | cut -f1)"
