#!/usr/bin/env bash
# HeurAMS 新核心 benchmark 一键构建 + 双侧实测
#
# 做了什么：
#   1. 确保 bench/core_bench.js 存在：deno bundle --platform browser --packages bundle
#      （入口 bench/core_bench_entry.ts，同一份产物在 Deno 与 QuickJS 里跑）；
#   2. 校验产物没有 export/import 残留（QuickJS 不能 eval ES module）；
#   3. 确保有原生 qjs：优先 $QJS / bench/toolchain/.../qjs / PATH，否则下载
#      bellard.org 源码并用 gcc/make 编译到 bench/toolchain/（本机工具链，gitignore）；
#   4. 生成 bench/core_bench_meta.json（core commit / deno / quickjs 版本）；
#   5. 依次跑 Deno(V8) 与 QuickJS(native)，JSON 输出到 bench/out/；
#   6. 打印两边的 metrics 对照表（可以用 --no-run 只构建不跑）。
#
# 用法（仓库根目录，任意位置执行都可以）：
#   bash bench/build_core_bench.sh [选项]
#     --repo <snapshot.json>   repo 快照，默认 build/repo-cngk/repo.snapshot.json
#     --iterations N           每个 metric 的测量次数（warmup 1 + N 次取 median），默认 5
#     --quickjs <qjs 路径>     指定已有原生 qjs
#     --no-qjs                 跳过 QuickJS（只构建 + 跑 Deno）
#     --with-wasm              额外跑 QuickJS-WASM 降级 backend（需先 cd bench/quickjs-wasm && npm install）
#     --no-run                 只构建产物，不跑 benchmark
#     --rebuild-toolchain      强制重新下载/编译 QuickJS
#
# 环境变量：QJS（同 --quickjs）、QUICKJS_VERSION（覆盖版本号探测）、
#           QUICKJS_TARBALL_URL（镜像/离线包）。
set -euo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
BENCH="$ROOT/bench"
cd "$ROOT"

REPO="build/repo-cngk/repo.snapshot.json"
CONFIG="bench/core_bench_config.json"
ITERATIONS=5
QJS_BIN="${QJS:-}"
NO_QJS=0
NO_RUN=0
REBUILD_TOOLCHAIN=0
WITH_WASM=0

while [ $# -gt 0 ]; do
  case "$1" in
    --repo) REPO="${2:?--repo 需要值}"; shift 2 ;;
    --iterations) ITERATIONS="${2:?--iterations 需要值}"; shift 2 ;;
    --quickjs) QJS_BIN="${2:?--quickjs 需要值}"; shift 2 ;;
    --no-qjs) NO_QJS=1; shift ;;
    --no-run) NO_RUN=1; shift ;;
    --with-wasm) WITH_WASM=1; shift ;;
    --rebuild-toolchain) REBUILD_TOOLCHAIN=1; shift ;;
    -h|--help) sed -n '1,32p' "$0"; exit 0 ;;
    *) echo "未知参数: $1" >&2; exit 2 ;;
  esac
done

mkdir -p "$BENCH/out" "$BENCH/toolchain"

# ---------------------------------------------------------------------------
# 1. deno bundle（同一份 JS 产物）
# ---------------------------------------------------------------------------
echo "==[1/4] deno bundle -> bench/core_bench.js"
deno bundle --platform browser --packages bundle \
  -o "$BENCH/core_bench.js" "$BENCH/core_bench_entry.ts"

# 产物必须是普通脚本：QuickJS 不能 eval ES module
if grep -nE '^[[:space:]]*export[[:space:]]*[{*]' "$BENCH/core_bench.js" >/dev/null; then
  echo "错误: bench/core_bench.js 仍含 export 语句，无法被 QuickJS eval" >&2
  grep -nE '^[[:space:]]*export[[:space:]]*[{*]' "$BENCH/core_bench.js" >&2 || true
  exit 1
fi
if grep -nE '^[[:space:]]*import[[:space:]]' "$BENCH/core_bench.js" >/dev/null; then
  echo "错误: bench/core_bench.js 仍含 import 语句（bundle 未内联依赖）" >&2
  grep -nE '^[[:space:]]*import[[:space:]]' "$BENCH/core_bench.js" >&2 || true
  exit 1
fi
BUNDLE_BYTES=$(wc -c < "$BENCH/core_bench.js")
echo "   产物: bench/core_bench.js (${BUNDLE_BYTES} B) —— 无 export/import 残留"

# ---------------------------------------------------------------------------
# 2. 准备原生 qjs
# ---------------------------------------------------------------------------
QUICKJS_VERSION="${QUICKJS_VERSION:-2026-06-04}"
QUICKJS_TARBALL_URL="${QUICKJS_TARBALL_URL:-https://bellard.org/quickjs/quickjs-${QUICKJS_VERSION}.tar.xz}"
TOOLCHAIN_DIR="$BENCH/toolchain/quickjs-${QUICKJS_VERSION}"

detect_qjs_version() {
  local bin="$1"
  if [ -n "${QUICKJS_VERSION:-}" ] && [ "${QUICKJS_VERSION}" != "2026-06-04" ]; then
    printf '%s' "$QUICKJS_VERSION"
    return
  fi
  # bellard 的 qjs 没有 --version；从二进制里抓 CONFIG_VERSION 字符串
  local found
  found=$(strings "$bin" 2>/dev/null | grep -oE '20[0-9]{2}-[0-9]{2}-[0-9]{2}' | head -1 || true)
  if [ -n "$found" ]; then printf '%s' "$found"; else printf 'unknown'; fi
}

if [ -z "$QJS_BIN" ] && [ -x "$TOOLCHAIN_DIR/qjs" ]; then
  QJS_BIN="$TOOLCHAIN_DIR/qjs"
fi
if [ -z "$QJS_BIN" ] && command -v qjs >/dev/null 2>&1; then
  QJS_BIN=$(command -v qjs)
fi

if [ "$NO_QJS" -eq 0 ]; then
  echo "==[2/4] 准备原生 QuickJS(qjs)"
  if [ -z "$QJS_BIN" ] || [ "$REBUILD_TOOLCHAIN" -eq 1 ]; then
    if [ "$REBUILD_TOOLCHAIN" -eq 1 ]; then rm -rf "$TOOLCHAIN_DIR"; fi
    echo "   编译 QuickJS ${QUICKJS_VERSION} -> bench/toolchain/（需要 gcc/make/curl/xz）"
    mkdir -p "$BENCH/toolchain"
    cd "$BENCH/toolchain"
    if [ ! -f "quickjs-${QUICKJS_VERSION}.tar.xz" ]; then
      curl -fL --retry 3 -o "quickjs-${QUICKJS_VERSION}.tar.xz" "$QUICKJS_TARBALL_URL"
    fi
    if [ ! -d "quickjs-${QUICKJS_VERSION}" ]; then
      tar xJf "quickjs-${QUICKJS_VERSION}.tar.xz"
    fi
    cd "quickjs-${QUICKJS_VERSION}"
    make -j"$(nproc 2>/dev/null || echo 2)" qjs >/dev/null
    QJS_BIN="$TOOLCHAIN_DIR/qjs"
    cd "$ROOT"
  fi
  if [ ! -x "$QJS_BIN" ]; then
    echo "错误: qjs 不可执行: $QJS_BIN" >&2
    exit 1
  fi
  QUICKJS_DETECTED=$(detect_qjs_version "$QJS_BIN")
  echo "   qjs: $QJS_BIN (version $QUICKJS_DETECTED)"
else
  QUICKJS_DETECTED="skipped"
  echo "==[2/4] 跳过 QuickJS（--no-qjs）"
fi

# ---------------------------------------------------------------------------
# 3. meta（core commit / 引擎版本）
# ---------------------------------------------------------------------------
echo "==[3/4] 写 bench/core_bench_meta.json"
CORE_COMMIT=$(git rev-parse --short HEAD 2>/dev/null || echo unknown)
CORE_DIRTY=0
if ! git diff --quiet -- src 2>/dev/null; then CORE_DIRTY=1; fi
DENO_VERSION=$(deno --version | head -1 | awk '{print $2}')
cat > "$BENCH/core_bench_meta.json" <<META
{
  "coreCommit": "$CORE_COMMIT",
  "coreDirty": $CORE_DIRTY,
  "denoVersion": "$DENO_VERSION",
  "quickjsVersion": "$QUICKJS_DETECTED",
  "iterations": $ITERATIONS,
  "repo": "$REPO",
  "generatedBy": "bench/build_core_bench.sh"
}
META
if [ "$CORE_DIRTY" -eq 1 ]; then
  echo "   注意: 工作区 src/ 有未提交改动，coreCommit 只代表 HEAD，不代表被测内容"
fi

if [ "$NO_RUN" -eq 1 ]; then
  echo "==[4/4] --no-run：跳过 benchmark"
  exit 0
fi
if [ ! -f "$REPO" ]; then
  echo "错误: 找不到 repo 快照: $REPO" >&2
  echo "  用 --repo 指定；或先从经典仓库生成（repo/convert_cli.ts）。" >&2
  exit 1
fi

# ---------------------------------------------------------------------------
# 4. 跑两种 backend
# ---------------------------------------------------------------------------
echo "==[4/4] 跑 benchmark（iterations=$ITERATIONS）"
DENO_JSON="bench/out/deno-v8.json"
QJS_JSON="bench/out/quickjs-native.json"
WASM_JSON="bench/out/quickjs-wasm.json"
RESULT_FILES=("$DENO_JSON")

echo "   -> Deno(V8)"
deno run --allow-read --allow-write bench/core_bench_runner_deno.ts \
  --repo "$REPO" --config "$CONFIG" --iterations "$ITERATIONS" \
  --out "$DENO_JSON" --samples-out "bench/out/deno-v8.samples.json"

if [ "$NO_QJS" -eq 0 ]; then
  echo "   -> QuickJS(native)"
  "$QJS_BIN" --std bench/core_bench_runner_qjs.js \
    --repo "$REPO" --config "$CONFIG" --iterations "$ITERATIONS" \
    --out "$QJS_JSON" --samples-out "bench/out/quickjs-native.samples.json"
  RESULT_FILES+=("$QJS_JSON")
fi

if [ "$WITH_WASM" -eq 1 ]; then
  if [ -d "bench/quickjs-wasm/node_modules/quickjs-emscripten" ]; then
    echo "   -> QuickJS(WASM, 降级 backend)"
    node bench/quickjs_wasm_runner.cjs \
      --repo "$REPO" --config "$CONFIG" --iterations "$ITERATIONS" \
      --out "$WASM_JSON" --samples-out "bench/out/quickjs-wasm.samples.json"
    RESULT_FILES+=("$WASM_JSON")
  else
    echo "   跳过 QuickJS-WASM: 先 cd bench/quickjs-wasm && npm install" >&2
  fi
fi

echo
deno run --allow-read bench/summarize_results.ts "${RESULT_FILES[@]}"

echo
echo "完成。原始 JSON: ${RESULT_FILES[*]}"
