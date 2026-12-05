set shell := ["bash", "-uc"]
set positional-arguments

alias b := bundle

[private]
default: gitsetup
    @just --usage --justfile {{justfile()}}

# 环境检查
doctor:
    @echo "just   $(just --version)"
    @echo "deno   $(deno --version 2>/dev/null | head -1 || echo 'not found')"
    @echo "git    $(git --version 2>/dev/null || echo 'not found')"

# 运行类型检查, Linter 与格式化检查
[working-directory('src/heurams')]
chk:
    deno fmt
    deno check -q
    deno lint

# 设置 Git 偏好
gitsetup:
    git config merge.ff false # 为了可追溯性, 项目禁止使用 Fast-forward 合并
    git config core.hooksPath .githooks
    chmod +x .githooks/*

# 运行测试
[working-directory('src/heurams')]
test:
    deno task test

# 版本号构建
version:
    @if ! git rev-parse --git-dir >/dev/null 2>&1; then \
      echo nogit; \
    elif [ -n "$(git status --porcelain)" ]; then \
      echo "$(TZ=UTC git show -s --date=format-local:%y.%m.%d --format=%cd HEAD)-g$(git rev-parse --short HEAD)-dirty"; \
    else \
      echo "$(TZ=UTC git show -s --date=format-local:%y.%m.%d --format=%cd HEAD)-g$(git rev-parse --short HEAD)"; \
    fi

# 构建 core.js
[arg("out", short="o", help="output path")]
bundle out='./build/core.js':
    #!/usr/bin/env bash
    set -euo pipefail
    out_abs="$(cd "$(dirname '{{out}}')" && pwd)/$(basename '{{out}}')"
    mkdir -p "$(dirname "$out_abs")"
    cd src/heurams/bridge
    deno bundle --platform browser --packages bundle -o "$out_abs" main.ts
    cd ../../..
    version=$(if ! git rev-parse --git-dir >/dev/null 2>&1; then \
      echo nogit; \
    elif [ -n "$(git status --porcelain)" ]; then \
      echo "$(TZ=UTC git show -s --date=format-local:%y.%m.%d --format=%cd HEAD)-g$(git rev-parse --short HEAD)-dirty"; \
    else \
      echo "$(TZ=UTC git show -s --date=format-local:%y.%m.%d --format=%cd HEAD)-g$(git rev-parse --short HEAD)"; \
    fi)
    deno eval --allow-read --allow-write '
      const [path, version] = Deno.args;
      const text = await Deno.readTextFile(path);
      await Deno.writeTextFile(path, text.replaceAll("__HEURAMS_CORE_VERSION__", version));
    ' "$out_abs" "$version"
    if grep -qE '^[[:space:]]*export[[:space:]]*\{' "$out_abs"; then
      echo "bundle: 产物仍含 ES module export，QuickJS 无法 eval" >&2
      exit 1
    fi
    echo "__HEURAMS_CORE_VERSION__ -> $version"
    echo Built {{out}}

# 单元集编排 CLI
[working-directory('src/heurams')]
repo *args:
    @-deno task repo -- {{args}}

# 删除构建产物
clean:
    rm -rf build
