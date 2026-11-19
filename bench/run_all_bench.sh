#!/usr/bin/env bash
# HeurAMS 跨核心 benchmark 一键脚本（用户可直接运行）
#
# 同一台机器上依次测：
#   1. 新核心（heurams-core）同一份 JS bundle：Deno(V8) / 原生 QuickJS（可选 WASM 降级）
#   2. 旧核心（HeurAMS-Classic，Python）：相同 cngk-t 仓库（950 条）
# 最后把三方结果归一化（算法/Electron 统一换算成「每次调用」）并生成对照表。
#
# 用法（任意位置）：
#   bash bench/run_all_bench.sh [选项]
#     --iterations N       每个 metric 的测量次数（warmup 1 + N 次取 median），默认 5
#     --repo <snapshot>    新核心 repo 快照（默认 build/repo-cngk/repo.snapshot.json）
#     --old-root <dir>     旧仓库根（默认 ../HeurAMS-OLD/HeurAMS-Classic）
#     --old-repo-dir <dir> 旧仓库 repo 目录（默认 <old-root>/data/repo/cngk-t）
#     --old-python <path>  旧核心 python（默认 .venv → uv → python3）
#     --quickjs <qjs>      原生 qjs 路径（默认自动查找/下载编译）
#     --with-wasm          额外跑 QuickJS-WASM 降级 backend
#     --no-qjs / --no-python
#     --out <dir>          结果目录（默认 bench/results/<timestamp>）
#     -h|--help
#
# 前置：
#   - deno（必须）；gcc/make/curl/xz（没有 qjs 时自动下载编译用）
#   - 旧核心可运行环境：优先 <old-root>/.venv，其次 uv，最后 python3 + PYTHONPATH
#   - 新核心 build/repo-cngk 需先生成（README 有 repo:convert 命令）
set -euo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
BENCH="$ROOT/bench"
cd "$ROOT"

ITER=5
REPO=""
OLD_ROOT="$ROOT/../../HeurAMS-OLD/HeurAMS-Classic"
OLD_REPO_DIR=""
OLD_PYTHON=""
QJS_BIN=""
WITH_WASM=0
NO_QJS=0
NO_PYTHON=0
OUT=""

while [ $# -gt 0 ]; do
  case "$1" in
    --iterations) ITER="${2:?--iterations 需要值}"; shift 2 ;;
    --repo) REPO="${2:?--repo 需要值}"; shift 2 ;;
    --old-root) OLD_ROOT="${2:?--old-root 需要值}"; shift 2 ;;
    --old-repo-dir) OLD_REPO_DIR="${2:?--old-repo-dir 需要值}"; shift 2 ;;
    --old-python) OLD_PYTHON="${2:?--old-python 需要值}"; shift 2 ;;
    --quickjs) QJS_BIN="${2:?--quickjs 需要值}"; shift 2 ;;
    --with-wasm) WITH_WASM=1; shift ;;
    --no-qjs) NO_QJS=1; shift ;;
    --no-python) NO_PYTHON=1; shift ;;
    --out) OUT="${2:?--out 需要值}"; shift 2 ;;
    -h|--help) sed -n '1,35p' "$0"; exit 0 ;;
    *) echo "未知参数: $1" >&2; exit 2 ;;
  esac
done

if [ -z "$REPO" ]; then
  if [ -f "$ROOT/build/repo-cngk/repo.snapshot.json" ]; then
    REPO="$ROOT/build/repo-cngk/repo.snapshot.json"
  else
    REPO=$(find "$ROOT/build/packages" -maxdepth 2 -name repo.snapshot.json 2>/dev/null | sort | tail -1)
  fi
fi
if [ -z "$REPO" ] || [ ! -f "$REPO" ]; then
  echo "错误: 找不到新核心 repo 快照。" >&2
  echo "  先运行: cd src/heurams && deno task repo:convert <classic-repo> ../../build/repo-cngk" >&2
  echo "  或用 --repo 指定 repo.snapshot.json" >&2
  exit 1
fi

if [ -z "$OLD_REPO_DIR" ]; then
  OLD_REPO_DIR="$OLD_ROOT/data/repo/cngk-t"
fi

if [ -z "$OUT" ]; then
  OUT="$BENCH/results/$(date +%Y%m%d-%H%M%S)"
fi
mkdir -p "$OUT"
OUT=$(cd "$OUT" && pwd)   # 统一绝对路径：Python 侧会在临时 cwd 里写 --out
echo "== HeurAMS benchmark =="
echo "   新核心 repo : $REPO"
echo "   旧核心 repo : $OLD_REPO_DIR"
echo "   iterations  : $ITER"
echo "   结果目录    : $OUT"
echo

echo "== [1/3] 新核心（Deno V8 / QuickJS）=="
mkdir -p "$BENCH/out"
rm -f "$BENCH/out/deno-v8.json" "$BENCH/out/quickjs-native.json" "$BENCH/out/quickjs-wasm.json"
build_args=(--iterations "$ITER" --repo "$REPO")
[ -n "$QJS_BIN" ] && build_args+=(--quickjs "$QJS_BIN")
[ "$NO_QJS" -eq 1 ] && build_args+=(--no-qjs)
[ "$WITH_WASM" -eq 1 ] && build_args+=(--with-wasm)
bash "$BENCH/build_core_bench.sh" "${build_args[@]}"

for engine in deno-v8 quickjs-native quickjs-wasm; do
  if [ -f "$BENCH/out/$engine.json" ]; then
    cp "$BENCH/out/$engine.json" "$OUT/$engine.json"
    cp "$BENCH/out/$engine.samples.json" "$OUT/$engine.samples.json" 2>/dev/null || true
  fi
done
echo

echo "== [2/3] 旧核心（Python，HeurAMS-Classic）=="
PY_CMD=()
if [ "$NO_PYTHON" -eq 1 ]; then
  echo "   跳过（--no-python）"
else
  if [ -n "$OLD_PYTHON" ]; then
    PY_CMD=("$OLD_PYTHON")
  elif [ -x "$OLD_ROOT/.venv/bin/python" ]; then
    PY_CMD=("$OLD_ROOT/.venv/bin/python")
  elif command -v uv >/dev/null 2>&1; then
    PY_CMD=(uv run --frozen --directory "$OLD_ROOT" python)
  else
    PY_CMD=(python3)
    export PYTHONPATH="$OLD_ROOT/src${PYTHONPATH:+:$PYTHONPATH}"
  fi
  if [ ! -d "$OLD_REPO_DIR" ]; then
    echo "   警告: 旧核心 repo 目录不存在，跳过 Python: $OLD_REPO_DIR" >&2
  else
    echo "   python: ${PY_CMD[*]}"
    if "${PY_CMD[@]}" "$BENCH/python_bench.py" --repo-dir "$OLD_REPO_DIR" --iterations "$ITER" --out "$OUT/python-cpython.json" >"$OUT/python-cpython.stdout.json" 2>"$OUT/python-cpython.stderr.log"; then
      [ -f "$OUT/python-cpython.json" ] || cp "$OUT/python-cpython.stdout.json" "$OUT/python-cpython.json"
    else
      echo "   警告: Python benchmark 失败，见 $OUT/python-cpython.stderr.log" >&2
    fi
  fi
fi
echo

echo "== [3/3] 汇总 =="
if command -v python3 >/dev/null 2>&1; then
  python3 "$BENCH/summarize_all.py" "$OUT" | tee "$OUT/summary.md"
else
  echo "警告: 没有 python3，跳过汇总；原始 JSON 在 $OUT" >&2
fi
echo
echo "完成。结果目录: $OUT"
