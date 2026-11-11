# HeurAMS Core

HeurAMS 的新一代核心实现

## 目标

- 内核与宿主解耦：Deno、现代浏览器（OPFS/Web API）、未来 RPC 前端共享同一套领域逻辑；
- 内容/策略只读，`algodata` 是唯一可变状态，会话结束统一回写；
- 会话是纯 reducer + 可序列化状态 + 显式 effects，可回放、可测试；
- 算法、谜题、选材策略都是可注入的纯策略，便于做对照实验。

## 目录

```
src/core/
  domain/          协议、仓库、内容展开、算法、轨道、选材、会话 reducer
  ports/           Clock / RandomSource / RepoStore / Logger / 确定性测试替身
  adapters/        Lispite 模板、内存仓库、Deno TOML/JSON + 系统端口
  cli/             终端垂直切片（示例前端）
tests/core/        单元测试 + 经典单元集兼容测试
docs/CONTRACT.md   稳定契约与语义决策
```

## 快速开始

```sh
# 单元测试（含经典单元集兼容测试；不存在时自动跳过）
deno task test

# 类型检查
deno task check:core

# 在 Deno 终端里跑完一次完整会话
deno task core:demo --repo tests/fixtures/repo-mini \
  --daystamp 20000 --timestamp 1000000000 --seed 1
```

写回 algodata 时请先复制单元集，避免改动 fixture：

```sh
tmp=$(mktemp -d) && cp tests/fixtures/repo-mini/* "$tmp"/
deno task core:demo --repo "$tmp" --daystamp 20000 \
  --timestamp 1000000000 --seed 1 --save
```

## 实现状态

- ✅ 仓库契约/校验、两阶段内容展开、SM-2、轨道展开、选材、会话 reducer、algodata
  补丁
- ✅ Puzzle IR v1、Lisp 谜题 DSL（core 侧物化，UI 不执行 Lisp）、legacy
  `__origin__` 三型适配、machine 交互判分/题面快照
- ✅ TUI 参考渲染器（recognition/cloze/mcq 通用 IR 前端）+ cngk 真实复习 demo
  （`deno task repo:review`）
- ✅ 端口与 Deno 适配（TOML/JSON、宽容 `Infinity`、系统时钟/随机、Lispite 模板）
- ✅ 终端垂直切片与测试（58 个用例）
- ⏳ 浏览器 OPFS 宿主（`RepoStore`/contentHash 已实现，跨浏览器 CI 矩阵待补）、
  谜题渲染协议的具体前端实现、更多算法（NSP-0/SM-15M/FSRS）与谜题（mcq/cloze
  渲染）
- ⚠️ 经典 Python `eval:` 模板需要迁移到 `lisp:`（Lispite）；旧 TS 的 `eval:` JS
  表达式可通过 `src/core/adapters/deno/legacy_js_template.ts` 过渡

## 与旧实现的关系

`src/heurams/` 未做改动，仍是参考实现。旧测试依赖已缺失的 `context`
等模块，暂不可运行； 新实现的入口在 `src/core/mod.ts`，测试命令不会触碰旧代码。
