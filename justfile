set shell := ["bash", "-uc"]
set positional-arguments

default:
    @just --list --justfile {{justfile()}}

# 工具链自检
doctor:
    @echo "deno $(deno --version 2>/dev/null | head -1 || echo '未安装')"
    @echo "git  $(git --version 2>/dev/null || echo '无')"

# 类型检查
check:
    @cd src/heurams && deno task check

# 静态检查
lint:
    @cd src/heurams && deno task lint

# 格式化（就地改写）；just fmt --check 只报不改
fmt *flags:
    @cd src/heurams && deno fmt {{flags}} .

# 全量测试（带 read/write 权限；裸 deno test 会 skip 掉 fs 用例）
test:
    @cd src/heurams && deno task test

# 本地门禁：类型 + lint + 格式检查 + 全量测试 + 两个 bridge bundle + web bundle
ci: (check) (lint) (test)
    @just fmt --check
    @just bundle --debug
    @just bundle --release
    @cd src/heurams && deno task web:build

# 内核桥 bundle：just bundle [--debug|--release] [--out <file>]
bundle *flags:
    #!/usr/bin/env bash
    set -euo pipefail
    mode=debug
    out=''
    while [ "$#" -gt 0 ]; do
      case "$1" in
        --debug) mode=debug ;;
        --release) mode=release ;;
        --out)
          shift
          [ "$#" -gt 0 ] || { echo "bundle: --out 缺少路径" >&2; exit 2; }
          out="$1" ;;
        -h|--help)
          echo "用法: just bundle [--debug|--release] [--out <file>]"
          echo "  --debug    调试态（默认）→ build/kiri/heurams-core.js"
          echo "  --release  关闭调试/代码执行 API → build/kiri/heurams-core.release.js"
          exit 0 ;;
        *) echo "bundle: 未知参数 $1" >&2; exit 2 ;;
      esac
      shift
    done

    if [ -z "$out" ]; then
      if [ "$mode" = release ]; then
        out=build/kiri/heurams-core.release.js
      else
        out=build/kiri/heurams-core.js
      fi
    fi
    mkdir -p "$(dirname "$out")"
    out_abs="$(cd "$(dirname "$out")" && pwd)/$(basename "$out")"

    commit="$(git rev-parse --short HEAD 2>/dev/null || echo dev)"
    (cd src/heurams/bridge && deno bundle --platform browser --packages bundle -o "$out_abs" main.ts)
    perl -pi -e "s/__HEURAMS_CORE_COMMIT__/$commit/g" "$out_abs"
    if grep -qE '^[[:space:]]*export[[:space:]]*\{' "$out_abs"; then
      echo "bundle: 产物仍含 ES module export，QuickJS 无法 eval" >&2
      exit 1
    fi
    if [ "$mode" = release ]; then
      tmp="$out_abs.tmp"
      { printf 'globalThis.HEURAMS_RELEASE = true;\n'; cat "$out_abs"; } > "$tmp"
      mv "$tmp" "$out_abs"
    fi
    size="$(wc -c < "$out_abs")"
    echo "bundle: $mode → $out（$size B / $((size / 1024)) KiB, commit=$commit）"

# web 演示站：先 bundle → build/web/，再起本地服务；just web -- --showcase / --repo <目录> / --limit 5
web *args:
    @cd src/heurams && deno task web:demo -- {{args}}

# 内容打包：build/repo-cngk → build/packages/<包名>-<版本>-<hash>/；just pack -- --include-state
pack *args:
    @cd src/heurams && deno task repo:pack -- {{args}}

# 内容仓库审阅（转换 + 快照对照）
review:
    @cd src/heurams && deno task repo:review

# 清理编译/打包产物（保留 build/repo-cngk 等本机状态）
clean:
    rm -rf build/kiri build/web build/packages
