#!/usr/bin/env bash
# 在 linux/arm64 容器內原生編譯引擎 ryujs.node（不經模擬）。
# Natively compile the engine's ryujs.node for linux/arm64 inside an arm64 container (no emulation).
#
# 為何存在 / Why: upstream 的 linux-arm64 預建檔其實是 x86-64 複本
# (linux-nodejs-workflow.yml 的 aarch64 job 只寫 `runs-on: self-hosted`，沒有架構標籤，
# 落在 x86 機器上編出 x64 檔再改名)。
#
# 基底映像 ubuntu:24.04（glibc 2.39）：產出最高只需 GLIBC_2.38，
# 與 x64 預建檔的需求相同，Debian bookworm（2.36）仍載不起來。
# 實際編譯與驗證在 asiaostrich/build-linux-arm64-native.sh（GitHub 的 arm64 runner 也跑同一支）；
# 這支只負責建容器、裝套件、把原始碼與結果搬進搬出。cmake-js 維持 ^8（做法見該腳本）。
#
# 用法 / Usage: asiaostrich/build-linux-arm64.sh [輸出檔，預設 ./ryujs-linux-arm64.node]
# 環境變數 / Env: JOBS（預設 4）、MEMORY（預設 7g；容器上限不可超過 Docker VM 記憶體）
set -euo pipefail

OUT="${1:-./ryujs-linux-arm64.node}"
JOBS="${JOBS:-4}"
MEMORY="${MEMORY:-7g}"
NODE_VERSION="${NODE_VERSION:-v22.23.5}"
NODE_SHA256="${NODE_SHA256:-2babb9eb5264860d540849f4b064a6fbdebcdc323657d9d382ce23d313fd5e09}"
NAME="ryu-arm64-build-$$"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

command -v docker >/dev/null || { echo "build-linux-arm64: 需要 docker" >&2; exit 2; }
cleanup() { docker rm -f "$NAME" >/dev/null 2>&1 || true; }
trap cleanup EXIT

docker run -d --name "$NAME" --platform linux/arm64 --memory="$MEMORY" ubuntu:24.04 sleep infinity >/dev/null
[ "$(docker exec "$NAME" uname -m)" = "aarch64" ] || { echo "build-linux-arm64: 容器不是 aarch64" >&2; exit 1; }

docker exec "$NAME" mkdir -p /src
# COPYFILE_DISABLE：不讓 macOS tar 夾帶 ._* 檔（會被當成原始碼編譯而失敗）。
# 工作樹（含未提交檔、不含 .git）。Working tree incl. uncommitted files, without .git.
(cd "$ROOT" && git ls-files -co --exclude-standard -z | COPYFILE_DISABLE=1 tar --null -T - -cf -) | docker exec -i "$NAME" tar -x -C /src

docker exec -e DEBIAN_FRONTEND=noninteractive "$NAME" bash -c '
  apt-get update -qq && apt-get install -y -qq build-essential cmake python3 git curl ca-certificates xz-utils >/dev/null'
docker exec "$NAME" bash -c "
  set -e; cd /tmp
  curl -fsSL -o n.tar.xz https://nodejs.org/dist/${NODE_VERSION}/node-${NODE_VERSION}-linux-arm64.tar.xz
  echo '${NODE_SHA256}  n.tar.xz' | sha256sum -c
  tar -xJf n.tar.xz -C /usr/local --strip-components=1"
docker exec "$NAME" bash -c "cd /src && JOBS=${JOBS} asiaostrich/build-linux-arm64-native.sh /tmp/ryujs-linux-arm64.node"
docker cp "$NAME:/tmp/ryujs-linux-arm64.node" "$OUT"
echo "build-linux-arm64: wrote $OUT"
