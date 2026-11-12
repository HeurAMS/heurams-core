# HeurAMS Core

HeurAMS 的新一代核心实现（v3）。目标是把"学习内容 + 策略 + 学习状态"拆成可组合、可序列化、
可注入的纯内核，让同一套领域逻辑跑在 Deno、现代浏览器（OPFS/Web API）乃至未来 RPC 前端上。

> 旧实现见同级的 `HeurAMS-OLD/`；当前仓库只包含新核心。

## 设计原则

- **内核与宿主解耦**：内核只依赖纯数据/端口；TOML、OPFS、HTTP、TUI、Web DOM 都是适配器。
- **数据是纯 `JsonValue`**：仓库快照、algodata、会话快照都能直接进 `core/json_codec`。
- **内容/策略只读，`algodata` 是唯一可变状态**：会话结束（或中途）统一回写。
- **算法/时钟/模板引擎/随机源全部注入**：测试可固定，前端可替换。
- **Lisp 只由 core 解析**：谜题定义用 Lisp 写，但我们在宿主侧物化成版本化 Puzzle IR；
  UI 只解析 IR，不执行 Lisp、不读 payload。
- **可恢复**：machine 快照冻结当前题面 + seed；repo `contentHash` 校验仓库身份。

## 目录

```
src/heurams/
  core/                 JsonValue / 唯一的 jsonCodec
  lispite/              Lisp 解释器 + budget + REPL/行编辑
  models/
    particles/          Nucleon/Electron/Atom、内容展开、Lispite expander
    algorithms/         SM-2 算法
  machine/              Router → Procession → Expander → LearningMachine（快照/恢复）
  repo/                 Repo v2 格式、classic 转换、contentHash、Deno/OPFS store、
                        session、分发打包（pack/snapshot_store）
  puzzles/              Puzzle IR v1、Lisp 谜题 DSL、legacy 适配、物化、判分
    tui/                IR 的 TUI 参考渲染器 + 交互控制器
  web/                  Web IR 渲染器（浏览器 app）、HTTP 协议、demo 服务端
  infra/                早期工具（hasher/fsm/timer），独立于学习主线
  main.ts               Web demo 入口
  deno.json             import map 与 task
build/                  本地生成物（repo-cngk、session、web 产物），已 gitignore
```

## 数据流

```
classic TOML/JSON repo
      │ repo:convert（模板 eval:→lisp:、保序、宽容 Infinity）
      ▼
repo v2（manifest/typedef/schedule/payload + puzzles/*.lisp + algodata）
      │ RepoStore.load / contentHash / repo:pack
      ▼
RepoSnapshot ──atomsFromRepo──▶ Atom（particles）──▶ LearningMachine
                                                      │
                                                      ▼
                                          PuzzleInstance（IR v1，纯 JSON）
                                            ├─ TUI 参考渲染器
                                            └─ Web IR 渲染器
                                                      │
                                            PuzzleInteraction
                                                      ▼
                                       core gradePuzzle → rating
                                                      ▼
                                    algodata 写回 + machine 快照
```

## 快速开始

所有命令都在 `src/heurams/` 下执行：

```sh
cd src/heurams

# 全部测试（core/lispite/models/machine/puzzles/repo/infra/web/main）
deno task test

# Lispite REPL
deno task lispite:repl

# 经典仓库 → v2（参数：经典目录、输出目录）
deno task repo:convert /path/to/classic-repo /path/to/new-repo

# 从 build/repo-cngk 打包可分发内容包（→ heurams-core/build/packages）
deno task repo:pack
# 自定义路径/版本：
deno task repo:pack -- --repo /abs/path/repo-cngk --out /abs/path/packages --version 0.2.0

# 终端里真实复习 cngk（TUI 参考前端；默认 5 个原子）
deno task repo:review
deno task repo:review -- --all
deno task repo:review -- --auto     # smoke test

# 浏览器 Web demo（先构建前端，再启动 HTTP 服务）
deno task web:demo                  # http://127.0.0.1:8787/（完整前端）
                                    # 精简调试前端: http://127.0.0.1:8787/lite
deno task web:demo -- --showcase    # recognition/cloze/mcq 三型 showcase
```

前置条件：需要一个转换好的 v2 仓库。仓库里的 `build/repo-cngk` 是 cngk 的本地转换产物
（已 gitignore，可用 `repo:convert` 重新生成）。

## 当前能力

- ✅ `core/json_codec`：顺序、特殊数字（Infinity/NaN）、`__proto__` 安全；
- ✅ Lispite：完整解释器 + budget + REPL/行编辑；
- ✅ particles：两阶段内容展开、Electron/Algorithm 端口、Atom、legacy/`lisp:` 模板；
- ✅ SM-2（忠实经典实现）；
- ✅ machine：三层调度、评分/重排、幂等收尾、可序列化快照（含当前 PuzzleInstance + seed）；
- ✅ repo v2：classic 转换、保序、contentHash、宽容 algodata、Deno/OPFS store、session；
- ✅ repo 分发：content package（剥离 algodata）+ `DenoSnapshotRepoStore`（打包/加载/状态分离）；
- ✅ puzzles：IR v1、Lisp DSL、legacy `__origin__` 三型适配、权威判分、物化；
- ✅ TUI 参考渲染器 + cngk 真实复习 demo；
- ✅ Web IR 渲染器 + server demo（真实 cngk 会话或三型 showcase）；
- ✅ 浏览器/Deno 都能只靠 IR 渲染，不执行 Lisp。

## 仓库与状态

- **内容包**（只读）：`repo.snapshot.json` + `package.json`（`formatVersion`、`package`、
  `version`、`contentHash`）。`contentHash` 覆盖 manifest/typedef/schedule/payload/puzzles，
  **不含 algodata**。
- **用户状态**（每用户）：`algodata.json`（学习进度）+ machine 会话快照（中断恢复）。
  内容包默认不包含 algodata；需要迁移种子时用 `repo:pack --include-state` 单独生成。
- **浏览器**：`OpfsRepoStore` 的 snapshot 布局直接读取内容包；`writeOpfsSnapshot` 导入。
- **Deno**：`DenoRepoStore`（v2 源目录）或 `DenoSnapshotRepoStore`（只读内容包 + 可写 algodata）。

## 已知边界 / TODO

- 仓库分发还没有签名/远程更新/增量下载；`repo:pack` 目前是本地目录产物。
- Web/移动端只有参考实现（TUI + Web），还没有正式产品级前端；IR 版本升级策略待定。
- cngk 仍走 legacy `__origin__` 适配；可以逐步迁移到 `puzzles/*.lisp`。
- `infra/` 是早期工具，独立于学习主线；`arm/` 已移除。
- 学习算法目前只有 SM-2；NSP-0/SM-15M/FSRS 尚未移植。
