# HeurAMS Core

HeurAMS 的新一代核心实现（v3）。目标是把"学习内容 + 策略 +
学习状态"拆成可组合、可序列化、 可注入的纯内核，让同一套领域逻辑跑在
Deno、现代浏览器（OPFS/Web API）乃至未来 RPC 前端上。

> 旧实现见同级的 `HeurAMS-OLD/`；当前仓库只包含新核心。

## 设计原则

- **内核与宿主解耦**：内核只依赖纯数据/端口；TOML、OPFS、HTTP、TUI、Web DOM
  都是适配器。
- **数据是纯 `JsonValue`**：仓库快照、algodata、会话快照都能直接进
  `core/json_codec`。
- **内容/策略只读，`algodata` 是唯一可变状态**：会话结束（或中途）统一回写。
- **算法/时钟/模板引擎/随机源全部注入**：测试可固定，前端可替换。
- **Lisp 只由 core 解析**：谜题定义用 Lisp 写，但我们在宿主侧物化成版本化 Puzzle
  IR； UI 只解析 IR，不执行 Lisp、不读 payload。
- **可恢复**：machine 快照冻结当前题面 + seed；repo `contentHash` 校验仓库身份。

## 目录

```
src/heurams/
  core/                 JsonValue / 唯一的 jsonCodec
  lispite/              Lisp 解释器 + budget + REPL/行编辑
  models/
    particles/          Nucleon/Electron/Atom、内容展开、Lispite expander
    algorithms/         SM-2 / NSP-0 / SM-15M / FSRS + 可注入 registry
  config/               LearningConfig 契约、严格校验、JSON/TOML 加载
  machine/              Router → Procession → Expander → LearningMachine（快照/恢复）、
                        选材 selection、SessionStore 持久化契约
  repo/                 Repo v2 格式、classic 转换、contentHash、Deno/OPFS store、
                        session（完整会话持久化/恢复）、分发打包（pack/snapshot_store）、
                        作者 CLI（cli.ts：init/lint/inspect/pack/preview）
  puzzles/              Puzzle IR v1、Lisp 谜题 DSL、legacy 适配、物化、判分
    tui/                IR 的 TUI 参考渲染器 + 交互控制器
  web/                  Web IR 渲染器（浏览器 app）、HTTP 协议、demo 服务端
  bridge/              Flutter/QuickJS 内核桥（globalThis.HeurAMS）+ 构建脚本
  infra/                早期工具（hasher/md5/xxh32），独立于学习主线；fsm/timer 已于 2026-11-21 删除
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
RepoSnapshot ──atomsFromRepo──▶ Atom（particles）
      │                              │
      │ LearningConfig               │ selectAtoms（due / fresh / notDue）
      └──────────────┬───────────────┘
                     ▼
               LearningMachine（algorithm 由 registry 按名字注入）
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
# 单文件 .heur（gzip + 可选签名；推荐用于分享/离线导入）：
deno task repo:pack -- --envelope
# 密钥 + 签名 + 单文件（可选）：
deno task repo:pack -- --keygen
deno task repo:pack -- --sign-key build/keys/ed25519.key --envelope

# 作者 CLI（uv 风格统一入口；详见 repo/AUTHORING.md）
deno task repo -- --help
deno task repo -- init my-pack            # 最小 repo v2 源目录
deno task repo -- lint my-pack --strict   # 校验（诊断带文件/行号）
deno task repo -- inspect my-pack         # 统计 + contentHash + 预计包大小
deno task repo -- pack my-pack -o build/packages --envelope
deno task repo -- preview my-pack         # 生成 HTML 预览报告（材料区间高亮）
deno task repo -- preview my-pack --port 8787   # 只读本地预览服务

# 终端里真实复习 cngk（TUI 参考前端；默认 5 个新原子）
deno task repo:review
deno task repo:review -- --all
deno task repo:review -- --algorithm NSP-0 --all
deno task repo:review -- --config my-config.toml
deno task repo:review -- --auto     # smoke test

# Flutter/QuickJS 内核桥 JS（KiriMemo 等客户端）
deno task bridge:build                 # dev 产物：调试 API 默认开启
deno task bridge:build -- --release    # release 产物：调试 API 默认关闭

# 浏览器 Web demo（先构建前端，再启动 HTTP 服务）
deno task web:demo                  # http://127.0.0.1:8787/（完整前端）
                                    # 精简调试前端: http://127.0.0.1:8787/lite
deno task web:demo -- --showcase    # recognition/cloze/mcq 三型 showcase
deno task web:demo -- --config my-config.toml --session-dir build/web-session
                                    # 配置算法/选材，并让 Web 会话可跨进程恢复
```

前置条件：需要一个转换好的 v2 仓库。仓库里的 `build/repo-cngk` 是 cngk
的本地转换产物 （已 gitignore，可用 `repo:convert` 重新生成）。

## 当前能力

- ✅ `core/json_codec`：顺序、特殊数字（Infinity/NaN）、`__proto__` 安全；
- ✅ Lispite：完整解释器 + budget + REPL/行编辑；
- ✅ particles：两阶段内容展开、Electron/Algorithm 端口、Atom、legacy/`lisp:`
  模板；
- ✅ 算法：SM-2 / NSP-0 / SM-15M / FSRS（FSRS 为自研 FSRS-5，移植自 ts-fsrs 4.7.1、无运行时依赖）+
  算法 registry；
- ✅ machine：三层调度、评分/重排、幂等收尾、可序列化快照（含当前
  PuzzleInstance + seed）；
- ✅ 选材：`selectAtoms` 按 activated/due/new 分类，经典 `scheduled_num`
  限新原子，确定性顺序；
- ✅
  配置：`LearningConfig`（algorithm/scheduledNew/selection/puzzleDefaults），严格校验 +
  JSON/TOML 加载；
- ✅ 会话持久化：`SessionStore` 契约 + 内存/Deno fs/OPFS 实现，algodata +
  machine 快照可恢复；
- ✅ repo v2：classic 转换、保序、contentHash、宽容 algodata、Deno/OPFS
  store、session；
- ✅ repo 分发：content package（剥离 algodata）+
  `DenoSnapshotRepoStore`（打包/加载/状态分离）；
- ✅ 作者 CLI（`deno task repo`）：init / lint / inspect / pack / preview
  单一入口， 全局 `-C/-q/-v/--json/--no-color`，lint 带文件行号诊断与
  `--strict`， preview 生成带材料区间高亮的单文件报告或只读本地服务（见
  `repo/AUTHORING.md`）；
- ✅ 附带资料：materials（`.md` / `.txt`）随内容包分发，payload `ref` 引用
  1-based / UTF-16 / 半开区间；非空 materials 纳入 contentHash，bridge 暴露
  `materialIndex` / `materialText` / `state.materials`；
- ✅ puzzles：IR v1、`materializerVersion` 语义版本（旧题面按 seed 重建）、 Lisp
  DSL、legacy `__origin__` 三型适配、权威判分、物化；
- ✅ cloze 词库语义：单空回退文本输入、多空 bank = 答案词多重集合、占用按值
  次数判定（TUI/Web 点选参考实现 + 真实 IR fixture 跨端 conformance）；
- ✅ TUI 参考渲染器 + cngk 真实复习 demo；
- ✅ Web IR 渲染器 + server demo（真实 cngk 会话或三型 showcase）；
- ✅ 浏览器/Deno 都能只靠 IR 渲染，不执行 Lisp；
- ✅ Flutter/QuickJS 内核桥（无 ES module 导出、JSON 协议、快照/algodata
  由宿主持久化）；
- ✅ Gitea Actions CI（自建 act_runner：check/lint/fmt/test + bridge/web 产物构建与上传）。

## 仓库与状态

- **内容包**（只读）：`repo.snapshot.json` +
  `package.json`（`formatVersion`、`package`、
  `version`、`contentHash`）。`contentHash` 覆盖
  manifest/typedef/schedule/payload/puzzles， **不含 algodata**。
- **用户状态**（每用户）：`algodata.json`（学习进度）+ machine
  会话快照（中断恢复）。 内容包默认不包含 algodata；需要迁移种子时用
  `repo:pack --include-state` 单独生成。
- **浏览器**：`OpfsRepoStore` 的 snapshot
  布局直接读取内容包；`writeOpfsSnapshot` 导入； `OpfsSessionStore` 持久化
  machine 快照。
- **Deno**：`DenoRepoStore`（v2 源目录）或 `DenoSnapshotRepoStore`（只读内容包 +
  可写 algodata）；`DenoSessionStore` 持久化会话（`session.json`，json_codec +
  原子 rename）。

## 核心完备性

当前核心已经形成"内容 → 配置 → 选材 → 算法 → machine → 题型 → 判分 →
状态持久化"的完整闭环：

- 选材：`machine/selection.ts`（due / fresh / notDue + `scheduled_num`）；
- 配置：`config/`（`LearningConfig` + JSON/TOML 加载 + 严格校验）；
- 调度：`models/algorithms/`（SM-2 / NSP-0 / SM-15M / FSRS + registry）；
- 会话：`machine/session_store.ts` + Deno/OPFS store（algodata + machine
  快照）；
- 验证：CI（`.github/workflows/ci.yml`）+ `deno task test`（全绿）。

## 已知边界（非核心）

- 内容包已有 Ed25519 签名和远端目录式加载，但仍无
  zip/压缩、增量下载、自动更新/回滚； `repo:pack` 目前是本地目录产物。
- Web/移动端只有参考实现（TUI + Web），还没有正式产品级前端；IR
  版本升级策略待定。
- cngk 仍走 legacy `__origin__` 适配；可以逐步迁移到 `puzzles/*.lisp`。跨前端
  conformance 套件已经从 cloze 起步（见
  `src/heurams/conformance/`），但尚未覆盖 recognition/mcq。
- cloze 词库语义已收口（`materializerVersion = 2`）：单空题不生成 bank、多空
  bank 只含答案词（重复答案保留多份）、占用按值次数判定；TUI/Web 参考前端与
  KiriMemo 都按该契约实现。限制仍在：Lisp DSL 的 cloze 原语还不能生成 bank。
- FSRS 使用自研 FSRS-5 调度核心（逐函数移植 ts-fsrs 4.7.1 默认参数，无运行时依赖；
  golden 数据记录 oracle 来源），和经典 `py-fsrs` 的短期间隔/`fsrs_step`
  语义有差异；属性测试实测 `maximum_interval=36500` 封顶附近间隔可达 36500~36502
  （due 仍严格单调）； SM-15M 的跨卡共享统计改为单卡 algodata 序列化；NSP-0 按旧
  TS 约定维护 `real_rept`。
- `infra/` 是早期工具（hasher/md5/xxh32），独立于学习主线；`fsm`/`timer` 与 `arm/` 已移除。
