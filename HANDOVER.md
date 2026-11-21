# HeurAMS 交接文档（HANDOVER）

> 交接对象：HeurAMS Core（本仓库）与 KiriMemo（同级 Flutter 客户端）
> 基线：heurams-core HEAD 4ae4d87「feat(core): cloze
> 词库只保留答案并暴露阶段进度」（2026-11-14 21:28，作者 Wang Zhiyu）；KiriMemo
> HEAD 6eecba1「fix(debug): 调试菜单只留可点击操作」（2026-11-14
> 21:31）。两个仓库工作树均干净，无未提交改动。 编写方式：5
> 名队友分模块逐文件深读 + Lead 汇总交叉核实。模块级完整报告见
> docs/handover/01…05（约 2,500 行，逐条 file:line
> 证据）；本文是总览、结论、问题清单与接手路线。 验证环境：Deno
> 2.9.8、Flutter/Dart（本机 SDK）、Linux x86_64、无网络访问。
> 复跑日期：2026-11-14。

---

## 0. 30 秒速读

三句话概括项目现状：

1. HeurAMS Core 是新 v3 学习内核（Deno + TypeScript，约 26k
   行非测试代码），已完成「内容 → 配置 → 选材 → 算法 → 会话机 → 谜题 IR → 判分 →
   状态持久化 → 分发打包」的完整闭环；全量 `deno task test`
   通过（交接后修复了一批 P0/P1，见 §11），check / lint / fmt / test 与 CI
   一致。
2. KiriMemo 是 Flutter 客户端（独立 git 仓库，约 22k 行
   Dart），把内核编译成单文件 JS 通过 QuickJS / dart:js_interop 调用；全量 758
   个测试通过（20 个环境相关用例默认跳过，交接后修复见 §11），dart analyze
   无问题，随包内核 JS 与内容快照和 core 构建产物 sha256 完全一致。
3. 最近 48 小时两个仓库在同一条产品线上联动：cloze
   从文本输入改为「选词填空」并精简复习界面，同时把阶段进度（stage / stageName /
   stagePosition / stageTotal）从 kernel 暴露到桥。交接时确认的
   P0（学习进度不落盘）与一批 P1 已在 §11 修复；剩余主线见下。

当前最该做的三件事（P0 修复之后）：

1. 真机 smoke（唯一还没做的验收）：在 KiriMemo 真机/模拟器上跑「首次安装 →
   学一题 → 杀进程 → 重启 → 进度仍在」。core/bridge 层已用真实内容包验证
   algodata 写回与恢复（§11.2）。
2. ~~决策 cloze 词库语义（§5.5）~~ → **2026-11-20 已收口**：单空题回退文本
   输入、多空 bank = 答案词多重集合（重复答案保留多份）、占用按值的使用次数
   判定；`PuzzleInstance.materializerVersion = 2` 成为题面物化语义版本，旧存档
   由 core 恢复时确定性重建。详见 §5.5「收口记录」与
   `src/heurams/conformance/README.md`。
3. 收口剩余 P1/P2：快照/路由校验缺口（§5.9）、SM-15M/QuickJS 性能、剩余 R 项
   （§5.10）与文档卫生；跨前端 conformance 已从 cloze 起步（fixture 可复用）。

硬事实速查（2026-11-14 修复后）：

| 项目                       | 值                                                                                                                                     |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| core 提交数 / 时间范围     | 20 个 / 2026-11-12 ~ 2026-11-16（本次改动已本地提交，不 push）                                                                         |
| KiriMemo 提交数 / 时间范围 | 48 个 / 2026-10-23 ~ 2026-11-16（本次改动已本地提交，不 push）                                                                         |
| core 测试                  | 634 passed / 0 failed（deno task test，约 6s；交接时 545）                                                                             |
| core 静态检查              | check / lint（137 文件）/ fmt:check（146 文件）全部通过                                                                                |
| KiriMemo 测试              | 416 passed / 2 skipped（native 真桥默认 skip；交接时 131）                                                                             |
| KiriMemo 静态检查          | dart analyze lib test：No issues found（flutter analyze 在中文路径会崩，见 §7）                                                        |
| 内容包                     | cngk-t 0.1.0「高考必背古诗文-筛选」，950 条，contentHash = sha256:6eda5a6c69e83e6cc1ff3b47bdead1943b59bba1a821860d52cb3e84b7b9fcc0     |
| 内核桥 JS                  | 294,140 B，sha256 cc73420b…93e6；由当前源码重建后与 build/kiri、KiriMemo assets 三者完全一致（构建确定性）                             |
| KiriMemo 资产              | assets/core/heurams-core.js、repo.snapshot.json、config.json；交接后已用 tool/sync_core.sh 重新同步，快照仍与 core build/packages 一致 |
| 跨仓默认配置               | 算法 NSP-0、scheduledNew 35、cloze.min_denominator " 2"、mcq.max_riddles_num "2"                                                       |
| 版本与协议                 | 内核展示版本 0.1.0；桥协议 protocolVersion = 1                                                                                         |

### 0.1 2026-11-20 增补：宿主生成内容的 sealRepo（协议 v2）

背景：KiriMemo 的「日记」功能需要把用户每天写的条目变成一个**预置单元集**
（每条日记 = 一个 payload unit，自评 0–5 由内核算法做 SRS），但内容由宿主动态
生成，客户端又不能复制 contentHash 的规范化编码 + SHA-256 算法。

内核新增（向后兼容，但客户端强依赖新方法，故协议升版）：

- `repo/snapshot.ts`：拆出 `assertRepoContent`（只校验内容，不含 algodata /
  contentHash）与 `sealRepoContentText(text)`（解码 → 校验 → 盖指纹）；
- `bridge`：新方法 `sealRepo(repoContentJson)` → `{snapshot, contentHash}`，
  输入只认 formatVersion / manifest / typedef / schedule / payload / puzzles /
  可选 materials，algodata 与 contentHash 一律忽略（algodata 是用户状态，
  不属于内容；指纹由内核重算）；
- `protocolVersion` 1 → 2（KiriMemo 启动时强校验相等，旧外部内核脚本快速失败）。

边界：sealRepo 不是新的内容来源或调度能力——内核仍只认识 Repo v2 内容包；
它只是把「宿主生成内容」的校验/指纹职责收回内核，日记的 SRS 状态仍走
createSession(algodataJson) / snapshot 的既有契约。

本日门禁：core `deno task check/lint/fmt:check` 通过，`deno task test` =
706 passed / 0 failed；新增 repo 与 bridge 的 sealRepo 用例（含「日记形状内容
→ createSession → 自评 → algodata 回写」端到端断言）。

两个仓库的 git 状态需要注意：

- heurams-core 没有配置任何 git remote，没有上游分支；历史只在本地。
- KiriMemo 有 origin（git@git.saltworks.cn:pluv/KiriMemo.git），但本地 main 领先
  origin/main 37 个提交（origin 停在 1a48833 的 AGPL
  许可提交，之后的内核集成与全部 UI
  工作都未推送）。交接后若换机器，务必先推送或备份，否则会丢掉全部近期工作。

### 0.2 2026-11-21 增补：Lispite 沙箱 v2 + 字符串 code point 语义

- **沙箱 v2**：新增 `Lispite.runIsolated(source, bindings?)`（一次性全局环境）；
  `createLispiteExpander` 每次模板求值都在一次性环境里执行，模板间 `define` /
  `set!` 不泄漏、也看不到宿主持久绑定。`Environment` 支持只读绑定，
  `installBuiltins` 安装的内建/常量只读：`set!` 与同作用域 `define` 改写会抛
  `LispiteError`；`let` / 闭包参数 / 函数体内的 `define` 仍可局部遮蔽。
- **预算**：`withBudget` 改栈式（嵌套求值同时计入并检查所有外层帧）；新增
  `bytes` 分配估算上限与 `chargeBytes`，默认 `{ steps: 1_000_000, ms: 10_000,
  bytes: 64 MiB }`（expander 4 MiB / Lisp 谜题 8 MiB）；13 类大分配内建按输出
  规模计费，超限抛 `LispiteBudgetError(kind: "bytes")`。
- **诊断**：`LispiteSyntaxError.code` 结构化错误码（unexpected-eof /
  unterminated-string / unexpected-close / empty-source / multiple-expressions /
  invalid-escape），REPL 续行/空输入只看 code；`parseParameters` 拒绝 rest 重名、
  `(a .)`、`(a . b c)` 等非法参数表。
- **字符串**：`string-length` / `substring` 统一按 Unicode code point；
  `string-split ""` 按 code point 拆分；大小写映射可能改变 code point 数量
  （`string-upcase "ß"` → `"SS"`），已在 `lispite/README.md` 文档化。
- 门禁：core `deno task test` = **723 passed / 0 failed**；check / lint / fmt:check
  通过；bridge 重建后 `repo sync-core` 与 `doctor` 资产一致（heurams-core.js 见
  `KiriMemo/docs/HANDOVER.md` 的 sha256 段）；KiriMemo `flutter test` =
  **1210 passed / 20 skipped**（同日完成的 ISS-004 架构重构：CoreController
  3300→622 行 + 全量页面 VM，新增 28 个 VM 单测/2 个服务单测，见
### 0.3 2026-11-21 第二批增补：FSRS 自研 / shape allowlist 清零 / verify 构建覆盖

- **FSRS 自研（ISS-003）**：删除运行时依赖 `npm:ts-fsrs@4`，把 ts-fsrs 4.7.1
  （FSRS-5.0）BasicScheduler 调度路径逐函数移植到
  `models/algorithms/fsrs_core.ts`（MIT 声明保留；`fsrs_golden_4_7_1.ts` 记录
  oracle 数据）。差分验证：低层 205,960 组 + 适配器层 11,314 组 algodata 全字段
  0 差异；golden 测试 5 条固化；deno.lock 清理 ts-fsrs 段。bridge 产物
  322,420 → 304,576 B（sha256
  `eee3d5dd60b65e2f47e4f31f05d192c9ac437315fe52c6f580a6c83ae0ff4ce9`），
  KiriMemo 资产已同步；决策见 ADR-0010。
- **shape allowlist 清零（ISS-006）**：删除死代码 `infra/fsm.ts`、`infra/timer.ts`；
  `hasher.ts` 去掉过时 TODO 并导出流式类、补 `xxh32_test.ts`（xxhsum 向量 +
  流式分块）；`registry.ts` / `particles/atom.ts` 补直接测试（此前 orphan 是
  shape glob 假阳性）。`tools/shape.toml` allowlist 7 → 0。
- **shape glob 修复（ISS-012）**：`globMatch` 转义正则元字符（`**/*.d.ts`
  不再误排除 `mod.ts`）；shape 扫描 files 153→165，唯一新暴露 orphan
  `bridge/build.ts` 登记为构建入口 root；测试 +3。
- **verify 构建覆盖（ISS-010）**：`tools/workspace.toml` 新增 client
  `build-release`（kind=build → `KiriMemo/tool/build_release.sh`），default
  （含 `--changed`）会真跑 web+linux release 构建，`--quick` 不含；脚本内部并行
  （本机冷构建 ~110s→36s，热态 22.7s），`--serial`/`KIRI_BUILD_SERIAL=1` 回退；
  `tool/ci.sh` 复用同一入口；verify 的旧提示删除。
- 门禁：core `deno task test` = **741 passed / 0 failed**；tools `deno task test`
  = **184 passed**；KiriMemo `flutter test` = **1210 passed / 20 skipped**；
  `heur verify --changed` 全绿（client 含真实 release 构建）。

---

## 1. 工作区布局与生成产物

工作区根目录（路径因机器而异，脚本均以工作区根为基准）：

    <workspace root>/
      heurams-core/      本仓库：v3 内核（Deno/TS）+ TUI/Web 参考前端 + 桥
      KiriMemo/   Flutter 客户端（独立 git 仓库）
      design/ site/ tex/ apricot/   与本次交接无关的其它工作区

heurams-core 目录：

    src/heurams/
      core/        JsonValue 与唯一 jsonCodec（Infinity/NaN/-0 保真）
      lispite/     自研类 Scheme Lisp 解释器 + budget + REPL + raw 行编辑器
      models/
        particles/ Nucleon/Electron/Atom、两阶段内容展开、Lispite expander
        algorithms/ SM-2 / NSP-0 / SM-15M / FSRS + 可注入 registry
      config/      LearningConfig 契约、默认值、严格解析、JSON/TOML 加载
      machine/     Router → Procession → Expander → LearningMachine + 选材 + 会话持久化契约
      puzzles/     Puzzle IR v1、Lisp 谜题 DSL、legacy 适配、物化、判分、TUI 参考前端
      repo/        Repo v2 格式、classic 迁移、contentHash、Deno/OPFS/远端 store、会话、分发打包
      web/         Puzzle IR 浏览器参考前端 + Deno HTTP demo
      bridge/      编译成 QuickJS/浏览器单文件 JS 的内核桥（globalThis.HeurAMS）
      efficiency/  只读算法状态的轻量摘要层（启动选材不展开内容）
      infra/       早期工具（fsm/timer/md5/xxh32），不接主线的死代码
      main.ts      Web demo CLI 入口
      deno.json    import map 与 deno task
    .github/workflows/ci.yml   仅 check / lint / fmt:check / test，不构建产物
    build/         本地生成物（全部 gitignore）：repo-cngk、packages、kiri、web、会话
    docs/handover/ 本次深读的 5 份模块报告（约 2,500 行，逐条 file:line 证据）

KiriMemo 目录：

    lib/core/   内核桥抽象 + native/web 实现、CoreController、模型、存档、渲染器、设置
    lib/pages/  学习 / 复习 / 管理 / 统计 / 账户 / 设置 / 调试 / REPL / JS 控制台等页面
    lib/models/ 内核 JSON → UI 展示模型
    lib/widgets/通用组件
    assets/core/  synced 内核资产三件套（heurams-core.js / repo.snapshot.json / config.json）
    docs/CORE_INTEGRATION.md  跨仓边界、协议、存档、错误码、复习界面约定（部分已过期）
    tool/sync_core.sh         唯一同步入口（构建桥 + 拷贝快照 + 生成 config）
    test/       18 个测试文件，131 个用例

关键约定：build/
下全部是可再生产物，不入库。新克隆后必须先跑构建与打包命令（§7.1），否则 Web
demo 启动会因缺少静态资源而失败。

---

## 2. 架构总览

### 2.1 分层与依赖方向

    classic TOML/JSON 仓库
          │ repo:convert（eval: → lisp: 迁移、保序、宽容 Infinity/NaN）
          ▼
    repo v2 源目录（manifest/typedef/schedule/payload + puzzles/*.lisp + algodata.json）
          │ RepoStore.load / contentHash 校验 / repo:pack
          ▼
    RepoSnapshot（纯 JsonValue）
          │ atomsFromRepo（全量）或 efficiency.summarizeRepo + materializeAtoms（轻量）
          ▼
    Atom = Nucleon（内容展开）+ Electron（算法状态，写穿 algodata）+ Orbital（schedule/routes）
          │ LearningConfig（算法名 / scheduledNew / selection / puzzleDefaults）
          ▼
    selection（due / fresh / notDue）→ LearningMachine
          │ Router（quick_review / recognition / final_review 三层队列）
          │ Procession（单阶段队列，失败原子 append 回队尾）
          │ Expander（单原子谜题计划：整数=强制次数，小数=概率）
          ▼
    PuzzleInstance（IR v1，纯 JSON，快照里冻结）
          ├ TUI 参考前端（puzzles/tui）
          ├ Web 参考前端（web/，只渲染 IR）
          └ KiriMemo Flutter（通过 bridge 取 IR、渲染、提交交互）
          ▼
    PuzzleInteraction → core gradePuzzle（权威判分）→ rating
          ▼
    Atom.revise → Electron 写穿 algodata → machine.snapshot() + algodata 持久化
          │
    KiriMemo 侧：写入 shared_preferences 存档（按 contentHash 命名空间）

硬边界（改代码前必须遵守）：

- 判分 / 选材 / 排程 / rating 映射只在 core；Dart 与 Web 只做展示与交互收集。
- Puzzle IR 是前端唯一契约；前端不执行 Lisp、不读 payload。
- machine 不知道 repo 存在；repo 层负责 contentHash 校验与粘合。
- 算法 / 时钟 / 随机源 / 模板引擎全部注入，测试可固定。
- algodata 是唯一可变学习状态；内容与策略只读。

### 2.2 一次复习会话的生命周期

    1. 装载内容：decodeRepoSnapshotText（移动端关闭 contentHash 重算）→ RepoSnapshot
    2. 轻量选材：summarizeRepo 只建 Electron 摘要 → selectAtoms(due/fresh/notDue, scheduledNew)
    3. 物化选中项：materializeAtoms → Atom[]（Nucleon 展开内容 + Electron + Orbital）
    4. 建会话：LearningMachine.create(atoms, { seed, contentHash, puzzles, puzzleDefaults })
    5. 取题：machine.puzzle（PuzzleInstance IR）；题面 id = atom.ident:阶段下标:题目下标
    6. 交互：前端提交 PuzzleInteraction → machine.reportInteraction → gradePuzzle → rating
    7. 推进：rating >= 4 才进入下一题；否则同一题重做
    8. 原子收尾：全部题完成 → quality = 整轮最低分；新原子首次 activate+lock+minimize(5)；
       quality <= 3 的原子 append 回当前队列尾部重来
    9. 最终收尾：所有队列完成 → Router.finalize（幂等）：锁定全部原子并 revise → algodata
    10. 持久化：machine.snapshot()（含当前题面/seed/repoContentHash）+ algodata 写回宿主

### 2.3 模块速览（详见 §3）

| 模块       | 职责                       | 主要文件                                                                            | 接手要点                                                                                 |
| ---------- | -------------------------- | ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| core       | JsonValue 与唯一 codec     | json.ts / json_codec.ts                                                             | 特殊数字只能用 jsonCodec，禁止裸 JSON.parse/stringify                                    |
| config     | 学习配置契约与校验         | types/defaults/parse/deno/mod                                                       | scheduledNew 35 默认；selection.scheduledNew 是派生字段；merge 不等于「保留文件缺省」    |
| lispite    | Lisp 解释器                | reader/evaluator/builtins/budget/repl/line_editor                                   | TCO；预算只管解释器步数；expander 单例有状态泄漏                                         |
| particles  | 内容与状态粒子             | nucleon/electron/atom/lispite_expander                                              | Electron 写穿共享 algodata；Nucleon 两阶段展开；minRate 用 Infinity（依赖 jsonCodec）    |
| algorithms | 4 种调度算法               | sm2/nsp0/sm15m/fsrs/fsrs_core/registry                                              | 纯函数 revise；NSP-0 产 Infinity；SM-15M 最复杂且慢；FSRS 为自研 FSRS-5（移植 ts-fsrs 4.7.1，无运行时依赖，golden 固化） |
| machine    | 三层调度与快照             | router/procession/expander/machine/selection/session_store                          | ADVANCE_RATING=4；新原子首轮固定质量 5；快照冻结题面；旧快照边界多                       |
| puzzles    | IR + DSL + 判分 + TUI      | ir/grade/materialize/legacy/lisp/library/rng/tui                                    | IR 版本化；新原语要同步 5 处；cloze.bank 跨端未收口                                      |
| repo       | 格式/迁移/分发/会话        | snapshot/content_hash/assemble/session/deno_store/opfs_store/pack/envelope/remote/… | algodata 回填缺陷；OPFS source 丢 puzzles；JSON 往返只走 codec                           |
| efficiency | 轻量摘要选材               | mod.ts                                                                              | 只被 bridge 使用；与 assemble 重复实现；Electron 构造有写副作用                          |
| web        | 浏览器参考前端 + HTTP demo | server/protocol/app/renderer/model/lite                                             | 只渲染 IR；无 DOM 自动化测试；debug/rate 是后门                                          |
| bridge     | 单文件 JS 内核桥           | main.ts / polyfills / build.ts                                                      | 同步 JSON 协议；禁止 ES export；algodata 回写 P0；plan 数字过期                          |
| infra      | 早期工具                   | fsm/timer/hasher                                                                    | 主线零引用，属于死代码；xxh32 无测试                                                     |
| KiriMemo   | Flutter 客户端             | lib/core/_、lib/pages/_                                                             | 单例 CoreController；存档版本策略；复习页自动提交；文档已漂移                            |

### 2.4 跨端桥协议 v1（KiriMemo 契约）

全部方法同步，参数与返回值都是 JSON 字符串，统一 envelope：

    { "ok": true, "data": ... }
    { "ok": false, "error": { "code": "...", "message": "..." } }

挂到 globalThis.HeurAMS 的方法：

    protocolVersion / version / core               常量与展示版本
    plan(repoJson, configJson?, algodataJson?)     选材统计（轻量，不展开内容）
    overview(repoJson, configJson?, algodataJson?, limit?)   条目/统计/14 天负荷（entries 默认 500）
    createSession(repoJson, configJson?, sessionJson?, algodataJson?, seed?)
    state(handle) / submit(handle, interactionJson) / debugRate(handle, rating)
    snapshot(handle) / resetSession(handle) / dispose(handle)
    lispiteEval(source) / lispiteReset()           持久 Lispite REPL
    debugEval(source)                              JS 调试控制台（间接 eval）
    encodeRepo(snapshotJson)                       重新规范化快照（无文档无测试）

state 形状（含 4ae4d87 新增字段）：

    {
      instance, finished, atom, phase,             // phase = 阶段展示名（中文）
      stage, stageName, stagePosition, stageTotal, // 4ae4d87 新增；以原子计，非题数
      puzzleIndex, puzzleCount, plan
    }

session 与 algodata 都是 core/json_codec 文本字符串（Infinity/NaN
保真），宿主必须原样存取、不得 JSON.parse 后重编码。协议破坏性变更必须升
protocolVersion 并同步 Dart 解析层。

KiriMemo 侧边界（详见 docs/handover/05）：

- UI 只依赖 CoreSession 契约与 CoreBridge 抽象；native 用 flutter_js 独立
  isolate，web 用 dart:js_interop。
- 存档：kiri.core.state.version +
  kiri.core.state.session.<sanitized contentHash>，单 blob 原子写；含 session /
  algodata / plan / configFingerprint / puzzleBankVersion。
- 两份设置严格分开：内核配置
  kiri.core.config（影响排程与题面，修改会重建会话）；客户端设置
  kiri.client.settings（外观，立即生效）。
- 内容包身份 = contentHash；内容包变化即新存档命名空间，旧会话自动失效。
- 复习页：自动提交、答对直接跳题、答错展示反馈；调试菜单提供快速通过/失败、复制
  IR、复制条目 ident、复制调试信息、打开内核调试页。

### 2.5 身份、状态与版本

- contentHash：sha256:...，覆盖 manifest / typedef / schedule / payload /
  puzzles，不覆盖 algodata（FORMAT.md 的旧描述漏了 puzzles，实际实现包含，见
  §5.10）。仓库身份即指纹；机器快照记录
  repoContentHash，恢复时全等比较，旧快照（null）一律拒绝。
- algodata：唯一可变学习状态，形状 [[ident, {算法名: {...}}], ...]，jsonCodec
  编码；经典 Python json.dump 的裸 Infinity/NaN 由 tolerant_json 读入。
- 机器快照：formatVersion 1，含 router / position（含冻结的当前
  PuzzleInstance）/ 每个原子的 runtime（locked / minRate / newActivation）/
  repoContentHash / seed。
- 存档版本：KiriMemo 的 kCoreStateStoreVersion（整档清空）与
  kCorePuzzleBankVersion（题面词库版本，字段级）双轨并存；core
  侧没有对应的题面物化版本号（§5.5）。
- 展示版本与协议版本分离：bridge.version = 0.1.0（手动维护），protocolVersion =
  1。

---

## 3. 逐模块要点

以下按模块给出「职责 / 关键文件 / 必须知道的不变量 /
已确认问题」。完整细节与逐条证据见 docs/handover/01…05。

### 3.1 core（约 485 行，含测试）

- 文件：json.ts（JsonValue 类型与 isJsonObject）、json_codec.ts（235 行，唯一
  codec）。
- 特殊数字：NaN / +Infinity / -Infinity / -0 用 {"$num": ...}
  标签；用户数据撞标签时用 {"$obj": ...} 转义；**proto** 写入走 defineProperty
  防原型污染。
- decodeText 有基于字符串包含 "$num"/"$obj" 的快路径；外部把 $ 转义成 u0024 的
  JSON 会绕过标签还原（P3，见 §5.10）。

### 3.2 config（约 700 行）

- LearningConfig = { version:1, algorithm, scheduledNew, selection,
  puzzleDefaults }。
- 严格解析：未知顶层字段直接报错；缺省回落 DEFAULT_LEARNING_CONFIG（scheduledNew
  = 35）；返回全新对象（深拷贝）。
- mergeLearningConfig(base, overrides)：顶层覆盖、selection
  逐字段合并、puzzleDefaults 深合并；不做「文件缺省字段保留 base」。
- configFingerprint（KiriMemo 侧）= 规范化 JSON 的
  FNV-1a；配置任何文本变化都会让会话存档失效。
- 已确认问题：loadDemoConfig 用「先 parse 再 merge」，导致配置文件只写 algorithm
  时 scheduledNew 从 5 被静默改成 35（§5.10）。改 demo 时注意
  CNGK_PUZZLE_DEFAULTS 的字符串形态 " 2" 是刻意兼容经典数据。

### 3.3 lispite（约 4,830 行源码）

- 文件：reader（词法/S 表达式/行列号）、evaluator（主循环 + TCO + 16
  个特殊形式）、builtins（约 65
  个内建过程）、values/environment、budget、index（Lispite
  门面）、repl、line_editor。
- 值模型：表 = 数组、字典 = 普通对象、符号 = LispiteSymbol；NIL
  是冻结空数组；假值只有 #f 与空表。
- 尾调用：闭包体最后一个表达式交回 while 主循环；但宿主/内建过程进入 Lisp
  的调用（apply/map/filter）不是尾调用。
- 预算：withBudget 是模块级同步帧；只有求值主循环
  chargeStep，内建过程（range/map/string-split 等）不受步数限制。
- 使用方：内容模板 lisp:（Lispite expander）、谜题 DSL、migrate 测试、bridge
  REPL、TUI 行编辑复用。
- 已确认问题：expander 复用单例解释器导致模板 define/set!
  跨模板泄漏（实测已复现）；预算可被 (range 0 2000000) 绕过（实测 50
  步预算仍完成，46ms）；剩余参数重名静默接受；字符串过程混用 UTF-16/code
  point；REPL 续行依赖错误消息文本前缀（§5.7）。

### 3.4 models/particles（约 1,790 行源码）

- Nucleon：payload 与 common 深合并（common 覆盖同名顶层字段），puzzles 先置空 →
  第一阶段展开主数据 → 第二阶段展开 puzzles；任何错误包成 ParticleError。
- Electron：包装 algodata[algorithm.name] 写穿；构造时对缺失算法写入
  defaults（会修改传入对象）；revise 返回新记录并替换 algodata
  中该算法的值；isDue 只看激活与算法到期。
- Atom：Nucleon + Electron + Orbital + runtime（locked / minRate /
  newActivation）；assembleAtom 是唯一组装入口。
- 不变量：数据纯 JsonValue；旧字段名保持 snake_case；算法 revise
  必须是纯函数；Atom.revise 只在 locked 且 minRate 有限时生效。
- 已确认问题：Electron 构造有写副作用（summarizeRepo
  的「只读摘要」名不副实）；minRate = Infinity 只能走 jsonCodec，裸
  JSON.stringify 会变 null；Atom.fromSnapshot 不校验 runtime；Atom.revise
  不幂等（重复调用会二次评分）。

### 3.5 models/algorithms（约 2,128 行源码）

- 统一端口 Algorithm：name / defaults / checkIntegrity / revise / isDue /
  nextDate / getRating；registry 每次创建新实例，不是全局单例。
- SM-2：经典公式，EF 下限 1.3；首次 rept=0→1、1→6、之后 round(interval*EF)。
- NSP-0：低分 interval=1 且 important 只升不降；高分
  interval=Infinity（掌握后永不到期）；real_rept 递增是移植约定。
- SM-15M：回归/遗忘曲线/FI-G/RFM/OFM 完整移植 + 单卡历史序列化；每次 revise 重建
  20×20 曲线矩阵与回归（桌面 V8 探针约 4.1ms/次，QuickJS 未验证）。
- FSRS：自研 FSRS-5 调度核心（fsrs_core.ts 为 ts-fsrs 4.7.1 默认参数路径的逐函数
  移植，MIT 声明保留；fsrs_golden_4_7_1.ts 记录 oracle 数据）；无运行时依赖，
  与经典 py-fsrs 有 5 条已知差异（模块头注释必读）；checkIntegrity 对历史字段
  规模无上限。
- 已收口（2026-11-21，见 §0.3）：ts-fsrs 运行时依赖与 import map TODO 删除；
  registry 补独立测试；shape allowlist 清零；`verify` 默认覆盖 client 构建。

### 3.6 machine（约 1,577 行源码）

- 文件：router（三层队列，new/old 分派，幂等 finalize + 统一
  revise）、procession（单阶段队列游标、失败 append
  回队尾）、expander（整数=强制次数、小数=概率；题序冻结）、machine（驱动/评分/收尾/快照）、selection（due/fresh/notDue +
  scheduledNew 限新）、session_store（StoredSession 契约 + Memory 实现）。
- 关键规则：ADVANCE_RATING = 4；新原子首轮固定质量 5（activate + lock +
  minimize(5)）；quality <= 3 才重排；finalize
  只执行一次；快照冻结当前题面，恢复不重新随机。
- 快照恢复校验：版本、router/position/runtime 形状、position
  与队列/原子一致、expander 阶段一致；旧快照缺 position.puzzle 时按 (seed, id)
  重物化，缺 seed 则生成新 seed。
- 已确认问题：某阶段没有可物化谜题时 Expander 兜底 Recognition；若 atom 没有
  Recognition 定义，LearningMachine.create/advance 直接抛
  PuzzleError（已复现，§5.6）；fromSnapshot 静默忽略 options.contentHash /
  options.seed；processionPosition/Total 无测试；IR/route 枚举校验不足。

### 3.7 puzzles（约 5,300 行源码/文档）

- ir.ts（613 行）：PuzzleInstance = { irVersion:1, id, kind, seed, needs, data,
  view, grading, capabilities }；16 种 ViewNode 原语；assertPuzzleInstance
  校验结构与 capabilities（capabilities 必须与 view 完全一致且顺序固定）。
- grade.ts：权威判分。auto：expected 逐 slot 比对（normalize 默认 trim），全对
  correct；self：rating 由前端给 0–5 整数。
- materialize.ts：legacy 表（**origin**）→ legacy 适配器；字符串/计划名 → Lisp
  源；补 id/seed/needs/capabilities 后 assert。
- legacy.ts：recognition（自评）、cloze（按分隔符挖空；numBlanks =
  clamp(floor(词数/min_denominator),1,词数)）、mcq（mapping 抽题 +
  干扰项，选项固定 4 个）三型适配。
- lisp.ts（1,769 行）：Lispite 谜题 DSL；顶层唯一 (puzzle VIEW GRADING
  [DATA])；记录 needs；预算 20 万步 / 2 秒；随机必须来自注入源。
- library.ts / rng.ts：谜题名索引；xmur3+mulberry32 确定性随机（seed:id:type
  派生）。
- tui/：IR 参考渲染器 + 键盘状态机；焦点顺序与 collectViewComponents
  必须严格同序。
- 已确认问题：cloze.bank 语义与实现矛盾（IR 注释仍写含干扰词）；bank 只含答案 →
  单空题泄题；TUI/Web 均不渲染 bank；IR
  枚举字段（role/open/size/gap/tone/level/multiple）不校验；mcq
  干扰池不足时会出现重复文案选项（§5.5、§5.9）。

### 3.8 repo（约 7,050 行源码 + FORMAT.md）

- 纯数据/格式：types、paths、snapshot（校验/封指纹/编解码）、content_hash（规范化编码 +
  纯 TS SHA-256）、from_v2/to_v2、from_classic（五件套迁移、payload
  保序）、legacy_guard、migrate_templates（Python eval: 子集 →
  Lispite）、tolerant_json、toml_util、assemble（RepoSnapshot → Atom）。
- 平台适配：deno_store（v2
  目录）、opfs_store（source/snapshot/auto）、snapshot_store（内容包目录 +
  验签）、envelope/envelope_deno（单文件 .heur：magic + gzip +
  可选签名）、remote/remote_store（HTTP 目录包与
  .heur）、session_store_deno/opfs。
- 会话粘合：session.ts（start/resume/身份校验/saveRepoSessionState/restoreRepoSessionState）。
- 分发：pack.ts（剥离 algodata、确定性
  meta）、pack_cli（目录包/签名/.heur/keygen）、signature（Ed25519，verify 永不
  throw）。
- 不变量：payload 顺序有语义；algodata 顺序无语义；所有 JSON 往返只能走
  jsonCodec；contentHash 不含 algodata，改 typedef/payload/puzzles
  会让旧会话拒绝恢复；写盘原子性（Deno tmp+rename，OPFS writable.close）。
- 已确认问题：空 algodata 的新原子对象不回填 RepoSnapshot（P0，§5.1）；OPFS
  source 布局读写都丢 puzzles（§5.3）；指纹在 seal/encode/assert
  中重复计算（§5.4）；demo 配置合并丢 scheduledNew=5（§5.10）；TOML 写 null
  静默丢字段（§5.10）；远端目录包无响应体上限；jsonCodec 快路径对 Unicode
  转义失效；FORMAT.md 关于 contentHash 与 OPFS 的描述过期；pack_cli
  覆盖/回滚语义不一致；Windows 路径未收口；repo/mod.ts 门面导出不全。

### 3.9 efficiency（113 行）

- summarizeRepo：只按 payload.ident + algodata 构造 Electron
  摘要（AtomSummary），供 selectAtoms 选材；materializeAtoms：只对选中 ident
  组装 Atom。
- 只有 bridge 使用（plan / createSession / restore / reset）；overview 与
  repo/session、web/review 仍全量 atomsFromRepo。
- 已确认问题：与 assemble.ts 的组装逻辑重复；summarizeRepo 不校验
  typedef.common；Electron 构造有写副作用；缺失 algodata 条目时创建游离 {} ——
  这正是 P0 的直接来源（§5.1）。

### 3.10 web（约 5,550 行，含 CSS/HTML）

- 服务端：server.ts（/api/state、/api/interaction、/api/reset、/api/debug/rate +
  静态资源）、protocol.ts、repo_controller.ts（真实复习，持久化走
  collectAlgodata 的正确路径）、showcase_controller.ts（三型
  showcase）、repo_store.ts（自动识别源目录/内容包）。
- 浏览器：app.ts（状态机）、renderer.ts（16 原语 →
  DOM）、model.ts（纯逻辑：收集控件/构造交互/反馈/校验）、index.html、styles.css、lite.html（单文件调试前端）、renderer_test.ts（21
  个纯逻辑测试）。
- 构建：deno task web:build（deno bundle app.ts + 复制 HTML/CSS）→ build/web。
- 边界：浏览器只拿 IR 与 PuzzleOutcome，不拿 repo/algodata；不执行 Lisp。
- 已确认问题：DOM 层无自动化测试（README 声称的 Chromium E2E 没有脚本）；server
  对坏 JSON 返回 500（语义应为 400）；/api/debug/rate 与桥的 debugEval
  是调试后门；loadWebAssets/assertWebAssets 无测试（后者无调用方）；README 的
  API 表缺 debug rate。

### 3.11 bridge（约 1,843 行）

- main.ts（839 行）：把内核编成无 ES export 的单文件 JS，挂
  globalThis.HeurAMS；同步函数 + JSON 字符串。
- polyfills.ts（289 行）：QuickJS 缺失的
  TextEncoder/TextDecoder/structuredClone/Array.at 等。
- build.ts（88 行）：deno bundle --platform browser --packages
  bundle，构建后拒绝产物含 export {。
- 协议与错误码、宿主契约见 §2.4 与桥 README（部分过期）。
- 已确认问题：P0 algodata 写回（§5.1）；state.plan
  提交后不更新（§5.2）；plan/overview 注入 algodata 后默认重算全量
  contentHash（§5.4）；debugEval/lispiteEval 未在文档中标注为攻击面；sessions
  Map 无上限；encodeRepo 无文档无测试；SESSION_ATOM_MISSING
  文档写了但代码不存在。

### 3.12 infra（718 行）

- fsm/timer：早期工具，主线零引用（grep 确认），属于死代码；timer
  有模块级可变全局。
- hasher：md5 有测试（含 node:crypto 对拍），xxh32 完全无测试；barrel
  不导出流式类；hasher.ts 首行 TODO 已过时。

### 3.13 KiriMemo（Flutter，约 22k 行 Dart）

- 入口：main.dart 先加载客户端外观（避免闪主题）→ 读外部内核覆盖 → 创建唯一
  CoreController → 不 await 初始化 →
  runApp；CoreScope（InheritedNotifier）注入。
- 桥：core_bridge.dart 抽象 + decodeCoreEnvelope + 错误码中文映射 +
  isStaleSession；native（flutter_js IsolateQjs，外部脚本优先失败回退内置）与
  web（dart:js_interop）条件导入。
- CoreController（1,058
  行）：唯一会话持有者；初始化/恢复、submit/debugRate/reset、配置校验与重建、存档写盘、overview
  缓存。启动链路：读资产 → 解析 meta/contentHash → bridge.initialize（校验
  protocolVersion）→ 决定 config（store 优先）→ store.migrate →
  旧题面版本判断（puzzleBankVersion）→ configFingerprint 判断 stale →
  createSession → _applyState → _persist → 后台 _fetchOverview。
- 渲染：puzzle_renderer.dart（1,586 行）16 原语 + 交互收集 + 反馈模型 +
  词库选词填空；collectPuzzleWidgets 与 _renderNode 必须同步。
- 页面：学习首页（真实 plan
  三态）、复习页（自动提交/答对跳题/阶段进度/调试菜单）、管理（单元集/计划/算法）、统计（真实
  stats + 14 天负荷 + 暂无记录的时间/正确率）、账户（真实已学/已掌握 +
  本地资料）、设置（分类 + 搜索 + 内核/客户端两组）、内核调试页、JS
  控制台、Lispite REPL、OOBE（仅调试入口）、关于、文档、反馈、扫码骨架。
- 存档：见 §2.4；写失败只设置 storageWarning，不中断学习。
- 测试：18 个文件 131 用例；core_controller_test
  最扎实（初始化/存档/迁移/配置/overview）；页面测试使用假 IR 与生产 IR 有偏差。
- 已确认问题：无 bank 的 cloze
  输入首字符即自动提交；词库去重导致两个同答案空位卡死（当前数据未触发）；账户页无本地资料时展示
  sample 假用户（zhiyu / KM-1024）；顶栏进度条依赖 IR progress 节点（真实 IR
  已无）；unsure 阶段无中文映射；docs/CORE_INTEGRATION.md 与 README
  未同步（§5.8）。

---

## 4. 最近工作线与收口状态

两个仓库的提交在 2026-11-13 ~ 11-14 高度对齐（core 先改、KiriMemo 同步资产并实现
UI）：

    11-13 20:48  core 394af6e  bridge + Flutter/QuickJS 内核桥与构建产线
    11-13 20:48  kirimemo 13a484e  接入编译内核、状态持久化与 IR 学习页
    11-13 20:54  core 386af2a  cloze 全挖空上下文提示，demo 默认保留原文
    11-13 20:54  kirimemo b139934  cngk 填空默认保留原文上下文
    11-13 21:07  kirimemo a928dcd  配置变更丢弃旧会话，避免旧题面冻结
    11-13 21:33  core 0355fb4  overview 提供真实条目/统计/14 天负荷
    11-13 21:37  kirimemo 795aec8  内核/客户端设置、真实管理统计与数据总览
    11-13 21:44  kirimemo b04ee70  复习界面按钮、收藏与内核调试页
    11-13 22:15  core 4d1a93c  持久 Lispite REPL 求值接口
    11-13 22:48  kirimemo 80592ff  Termux 式辅助按键
    11-13 23:39  core 01619eb  复用原子组装与排程结果
    11-13 23:49  core 844135f  efficiency 摘要层按整包选材（启动不展开全部）
    11-13 23:50  kirimemo c506582  启动用摘要选材 + QuickJS 后台 isolate
    11-13 23:57  core 1945180  JS 调试控制台求值接口
    11-14 00:21  core 574ff3e  暴露内核展示版本
    11-14 00:22  kirimemo 02267c9  运行信息可复制、开发者工具入口
    11-14 10:44  kirimemo 5e25775  OOBE 重构
    11-14 20:20  core 799e651  填空改为带词库的选词题
    11-14 20:20  kirimemo f4e61da  选词填空渲染并精简复习界面
    11-14 20:32  kirimemo b55c9ee  清理缺少词库的旧题面快照
    11-14 20:35  kirimemo bc9b4a9  提交后不再阻塞等待 overview 刷新
    11-14 20:42  kirimemo 6cf6812  答完自动提交、正确直接跳题
    11-14 21:00  kirimemo 360a337  简化选词样式、退出与跳题动画
    11-14 21:15  core 6b2c94f  去掉 cloze 冗余标题与标签
    11-14 21:15  kirimemo 2b13639  去调试信息、简化填空框、顶栏收敛
    11-14 21:28  core 4ae4d87  cloze 词库只保留答案 + 暴露阶段进度
    11-14 21:28  kirimemo e14193e  阶段进度与调试菜单聚合，词库只显示答案
    11-14 21:31  kirimemo 6eecba1  调试菜单只留可点击操作

当前未收口的三条线（按性质）：

A. cloze 选词填空（进行中，需产品决策） core 已完成 IR 增加 cloze.bank、legacy
生成词库、词库只留答案；KiriMemo 已完成词库点选渲染与自动提交；但 TUI/Web
参考前端没有实现 bank，IR 注释与 puzzles/README 未更新，core
没有题面物化版本号（KiriMemo 自建 kCorePuzzleBankVersion=2
兜底），单空题等于泄题。

B. 阶段进度（基本收口，缺测试） core 在 machine.progress 增加
processionPosition/Total，bridge 暴露
stage/stageName/stagePosition/stageTotal；KiriMemo 已消费并展示。core
侧新字段没有测试；KiriMemo 页面的进度条仍依赖真实 IR 中不存在的 progress 节点。

C. 启动摘要层（半收口，是 P0/P1 的根） 844135f 让 plan/createSession/restore 走
summarizeRepo + materializeAtoms，但 overview 仍全量展开，repo/session 与
web/review 仍全量组装；摘要对象与物化对象是两批 Electron，导致 algodata
回写（P0）与 plan 过期（P1）没有被统一建模。

除此之外没有发现未提交的 WIP 文件或未合并分支；两个仓库都只有 main。

---

## 5. 问题清单（按优先级）

以下每条尽量给出：现象 / 证据 / 影响 / 建议修法 / 验证方式。P0/P1
均已由至少两名队友独立确认，Lead 对 P0 与关键 P1 做了复跑。

### 5.1 P0：空 algodata 起步时，学习进度不会写回 algodata（跨 repo / efficiency / bridge）

现象：内容包式快照（algodata 为空数组）创建会话，答对题后 submit/snapshot 返回的
algodata 仍是 []。实测两个独立探针都复现：

    内容包快照 payload=950, algodata=0
    createSession ok
    submit 第 1 题（正确答案）ok → algodata: []
    snapshot → algodata: []

根因链：

    repo/assemble.ts:48 与 efficiency/mod.ts:46,95
      对「快照里没有 algodata 条目」的 ident 用 ?? {} 新建游离对象，且不回填 snapshot.algodata
    models/particles/electron.ts:104-108,191-204
      Electron 把 defaults / revise 结果写进这个传入对象（写穿共享引用）
    repo/session.ts:126-132,148-155
      saveRepoSession / saveRepoSessionState 写的是 session.repo.algodata（不是 atom 收集结果）
    bridge/main.ts:708-710,722-724,735-737
      submit / debugRate / snapshot 返回的也是 running.repo.algodata
    → 新原子的评分只落在游离对象里，从不进入 RepoSnapshot.algodata

影响：任何「内容包 algodata 为空 + 用 repo/session 或 bridge
持久化」的宿主都会丢学习进度。KiriMemo 随包快照正是 algodata 0
条（assets/core/repo.snapshot.json），所以首次学习后的进度实际上永远不会落盘；重启后
overview/stats/plan 仍把条目当新卡。（KiriMemo 的 session
快照能恢复当前这一轮，但 algodata
里的排程状态为空，一轮结束后又从零开始。）开发用的 build/repo-cngk 有 950 条
algodata，恰好掩盖了这个缺陷。

注意：重复验证过——当快照里已有该 ident 的 algodata
条目时，写穿能正常工作（我实测预置一条后 submit 返回了更新后的
algodata）。所以这不是 Electron 的 bug，而是「新建条目没有登记进
RepoSnapshot」的组装/保存边界 bug。

建议修法（择一或组合，注意不要丢未参与会话的条目）：

    方案 A（推荐，最小改动）：在 assemble.atomsFromRepo / efficiency.materializeAtoms 中，
      新建 algodata 对象时同时 upsert 进 snapshot.algodata；
    方案 B：在 repo/session.saveRepoSession(State) 与 bridge 的 submit/snapshot 前，
      用 session.atoms 做一次按 ident 的 upsert（不是整体替换）。
    不要直接把 saveRepoSession 改成 collectAlgodata(session.atoms) —— 会丢失未选中条目/孤儿条目。

回归测试（当前完全没有）：用 algodata=[] 的内容包式快照 createSession → 提交一题
→ 断言 submit 的 algodata 非空、snapshot 的 algodata 非空、重新
createSession(algodataJson=该文本) 后 plan.freshItems 减少 / activatedItems
增加。bridge_test 现在只断言 algodata 是字符串（"[]" 也算字符串），必须改成断言
JSON 内容。

KiriMemo 侧验收：真机或模拟器上「首次安装 → 学完一题 → 杀进程 → 重启 →
进度仍在」。

### 5.2 P1：state.plan 在提交后不更新（与 P0 同根）

现象：fresh 原子提交后 state.plan 的 freshItems/activatedItems 不变化（实测 plan
before/after 完全相同）。

根因：prepareSummary 产生的 AtomSummary[] 与 materializeAtoms 产生的 Atom[]
是两批 Electron；对缺失条目各持有各自的 {}；submit/debugRate 后用
planFromSummaries(running.session.summaries, ...)
重算（bridge/main.ts:704,718,381-387），因此新卡激活后数字仍是旧的。

影响：KiriMemo 首页/管理的今日 due/new 数字在学完新卡后不刷新；与 P0
叠加时更明显。

修法：修 P0 时让摘要与物化对象共享同一 algodata 对象（或提交后从 atoms
重建摘要/重算 plan）。同样需要回归测试（fresh 提交后 plan 必须变化）。

### 5.3 P1：OPFS source 布局静默丢 puzzles

现象：通过 writeOpfsSource 写入含 Lisp 谜题的仓库，再 load 回来 repo.puzzles 从
1 变 0；contentHash 也按缺失 puzzles 重算，与 Deno 源仓库指纹不同，跨 store
恢复会话会被拒。

证据：opfs_store.ts:150-165（读取不含 puzzles）、opfs_store.ts:257-269（写也不写
puzzles/）、to_v2.ts:30-31,73-76（V2RepoFiles.puzzles 是有的）。测试夹具 puzzles
固定为空，所以从未暴露。

修法：source 布局读写 getDirectoryHandle("puzzles") + .lisp（或显式声明 source
布局不支持 puzzles 并在 API/文档/类型上限制）；补 puzzles 非空的 OPFS
测试；顺便决定 writeOpfsSource 是否还额外写 repo.snapshot.json（现在与 source
语义重复，易变陈旧副本）。

### 5.4 P1：内容指纹在热点路径重复计算

现象：sealRepoSnapshot、encodeRepoSnapshot、assertRepoSnapshot 默认都会全量重算
SHA-256；pack 一轮至少 3 次。Deno 实测（cngk 950 条）：不验指纹解码
17.6ms，验指纹 35.7ms（每次多约 18ms）；QuickJS 上会放大。

另外 bridge 的 plan/overview 在注入 algodata 后调用
assertRepoSnapshot（默认验指纹），而 decodeSnapshot
本身已刻意关闭校验（bridge/main.ts:255-259 vs 301-304）；只有 createSession
正确传了 verifyContentHash:false（bridge/main.ts:635-638）。

修法：给 DenoSnapshotRepoStore / DenoEnvelopeRepoStore / OpfsRepoStore 暴露
verifyContentHash 透传（默认
true，可信本地内容包可关）；内部合并重复哈希为「算一次、传结果」；给 950
条基准测试。不要对不可信远端源默认关闭校验。

### 5.5 P1：cloze 词库跨端契约未收口（产品语义需先决策）

> **2026-11-20 已收口。** 下面是交接时的现状与证据（保留作背景），最终决策与
> 跨端契约见本节末尾「收口记录」。

现状与证据：

- IR 新增可选
  cloze.bank（ir.ts:113-124），但注释仍写「已经包含正确答案与干扰词」，与最新实现矛盾（legacy.ts:201-202
  只放答案词）。
- 单空题：3 词 + min_denominator=2 → 1 个空；bank 只放该答案 →
  用户看到唯一可点的词，点即答对（KiriMemo 会渲染成唯一候选）。
- TUI 完全没实现 bank（tui/render.ts 的 cloak 渲染只画 token 与输入位）；Web
  renderer 同样忽略 bank（web/renderer.ts:539-570）。同一份 IR
  在参考前端退化为文本输入，与 KiriMemo 行为不一致。
- core 没有「题面物化版本」；KiriMemo 只能自建
  kCorePuzzleBankVersion=2，检测到旧存档的题面缺 bank 时丢弃 sessionJson、保留
  algodata 重建。
- Lisp 侧无法创作带词库的 cloze（lisp.ts 的 cloze 原语只接受 label/size）。

需要决策的问题：

1. bank 只含答案是否可接受？若保留，建议单空题回退文本输入或加干扰项，并更新
   ir.ts 注释与 puzzles/README。
2. TUI/Web 参考前端：实现 bank 点选，还是明确声明「不支持
   bank、回退文本输入」并写进 README/测试。
3. 是否在 core 增加题面物化版本（PuzzleInstance.materializerVersion 或
   MachineSnapshot 里的 puzzleVersion），让所有宿主不再各自造本地版本号。

#### 收口记录（2026-11-20）

**产品决策（core 已实现，KiriMemo / 其他宿主按此对齐）**：

1. **单空 cloze 回退文本输入**：bank 只在空位 >= 2 时生成（单一候选 = 泄题）。
   `CLOZE_BANK_MIN_BLANKS = 2`；前端对单空/缺 bank 的题面必须走文本输入。
2. **多空 bank = 答案词的多重集合**：每个空位恰好一个词，重复答案保留多份，
   不含干扰词；顺序由 seed 确定性打乱。IR 校验拒绝"单空 + bank"与 "bank 数量 !=
   空位数"（含被去重的旧形态）。
3. **占用按值的使用次数判定**：可选当且仅当 `已用次数 < bank 中该值次数`；
   禁止按 bank 下标记占用、禁止把 bank 去重——这是"两个同答案空位填不满"
   卡死的根因。core 共享实现：`src/heurams/puzzles/bank.ts`。
4. **题面物化版本**：`PuzzleInstance.materializerVersion`（整数，当前 `2`）。
   `irVersion`（当前 1）只约束视图/判分形状；`materializerVersion` 约束语义。
   `assertPuzzleInstance()` 拒绝缺失/过旧版本； `LearningMachine.fromSnapshot()`
   对旧冻结题面按 `(seed, 题 id)` 确定性重建； bridge 的
   `state.instance`（createSession/submit/state）与 snapshot 的
   `machine.position.puzzle` 原样暴露该字段。**宿主不再自造
   `kCorePuzzleBankVersion`**：KiriMemo 可改为读
   `state.instance.materializerVersion` （其旧常量 2 与 core
   当前值语义一致），旧存档不需要宿主先丢 sessionJson。

**参考前端**：TUI 实现数字键选词（填入最左空位）+ Backspace 撤回最后空位； Web
实现点词填空 + 点已填空位清空；两条路径与 `bank.ts` 单点语义一致。

**Conformance**：`src/heurams/conformance/` 落盘真实 IR fixture （单空 /
多空 / 重复答案 / 带 materials 的 repo），TUI 与 Web 对同一份 fixture
断言渲染可选词、交互与判分一致；fixture 可用 `conformance/generate.ts`
重生成（仅在有意升级 `materializerVersion` 时），详见该目录 README。

**测试**：`bank_test.ts`、`ir_test.ts`（版本/单空/数量校验）、
`legacy_test.ts`（单空无 bank、重复答案多份）、`machine_test.ts`（旧版本题面
重建）、`tui_test.ts`（点选/撤回/值用完）、`web/renderer_test.ts`（hasBank/
交互转录/旧版本拒绝）、`conformance/conformance_test.ts`（跨端）。

**遗留**：Lisp DSL 的 cloze 原语仍不能生成 bank（需要新原语/版本升级）；
conformance 目前只覆盖 cloze。

跨前端 conformance 测试集（puzzles/README 已列为 TODO）是这条线的收口标志。

### 5.6 P1：machine 兜底 Recognition 可能在 create/advance 时直接抛错

现象：某原子在当前阶段没有任何可物化谜题时，Expander.currentPuzzle 兜底
RECOGNITION_PLAN（expander.ts:189-192，alia="Recognition"）；machine
立即物化该题（machine.ts:410-411,415-439）；若 atom 的 puzzlesConfig 里没有
Recognition，materialize 抛
PuzzleError（materialize.ts:108-120）。已复现：routes.quick_review=[["Missing",1]] +
空 puzzlesConfig → LearningMachine.create 抛「无法物化谜题 Recognition」。

影响：内容数据里某原子缺 Recognition
定义（或路由别名写错）会让会话直接起不来，而不是跳过该原子。真实 cngk
数据每个原子都有 Recognition，所以未触发。

修法：把「本阶段无题」变成显式状态（跳过该原子/直接收尾），或在 machine
物化时捕获「Recognition 缺失」并跳过；补 machine 层测试（当前只测了 Expander
层空计划）。

### 5.7 P1：lispite expander 状态泄漏与预算绕过

现象（均已实测复现）：

- 模板 1：(begin (define helper 41) (+ helper 1)) → 42；模板 2：helper → 41。即
  define/set! 跨模板泄漏，甚至可改写内置过程（set! car 1 后 (car (list 1 2))
  报错）。内容模板来自外部内容包，属于不可信输入；与 lispite_expander.ts:17-18
  的注释承诺矛盾。
- withBudget 只统计求值主循环步数：50 步预算下 (length (range 0 2000000))
  正常返回 2000000（46ms）。

修法：每次模板求值新建 Lispite 实例（对照 puzzles/lisp.ts
的做法），或提供全局环境快照/回滚并补测试；给 range/append/string-split/map 等加
chargeStep
或结果长度上限，或增加内建调用预算。注意这两项都涉及性能与语义，需要与内容模板兼容性一起评估。

> 2026-11-21 复核：本节两项均已收口并升级为沙箱 v2 —— expander 改用
> `Lispite.runIsolated()` 一次性环境、内建绑定只读；预算改栈式并增加 bytes /
> 墙钟硬上限。详见 §0.2 与 `src/heurams/lispite/README.md`。

### 5.8 P1：KiriMemo 侧已确认的 UX/数据问题

- 无 bank 的 cloze 会在输入第一个字符时自动提交：_autoSubmitEnabled 只把
  PuzzleInputWidget 与多选视为「不能自动提交」，cloze 的 TextField
  不算；_interactionComplete 只判断 slot 非空。当前 cngk 内容所有 cloze 都带
  bank（实测 1200 题 0 例外），旧存档也会被 puzzleBankVersion
  清掉，所以线上暂不触发；但这是渲染器同时支持两条路径留下的雷。修法：自动提交只对「cloze
  且有 bank」「单选」「self-rate」开启；文本输入型 cloze
  保留提交按钮（或失焦提交）。
- 词库去重假设：bank 来自 Object.values(expected)，答案重复时只有一个副本；UI 按
  bank 下标判占用 → 两个相同答案的空永远填不满，自动提交不触发且没有提交按钮 =
  卡死。当前数据未触发。需与 core 协商 bank 是否允许重复（或 UI
  按「值的使用次数」判断）。
- 账户页假用户：无本地资料时 AccountPage 初始值直接用
  AccountProfile.sample（zhiyu / KM-1024 /
  大一），与「不伪造数据」原则冲突。修法：引入 AccountProfile.empty，无存档返回
  null，页面展示空态。
- 顶栏进度条依赖 IR progress 节点，真实内核 IR 已不含 progress（实测各类题面只有
  column/cloze/actions/button/reveal/text/heading/tags/divider/self-rate）→
  生产上只有文字阶段进度；测试用假 IR（带 progress）掩盖。建议 stage 有
  position/total 时用 stage 画条。
- unsure 阶段（RouterState 有该枚举）无中文映射，stageName=null
  时会显示英文；触发条件未验证。
- 阶段进度以原子计，final_review 每个原子 2 道题；用户看到「1/35」却要做 2
  题，口径需产品确认。
- 文档漂移：docs/CORE_INTEGRATION.md 的 state 字段缺 stage*、存档缺
  puzzleBankVersion、复习界面/调试菜单描述已过时；README
  的复习页描述同样过时。这是交接最大隐患之一（按旧文档改代码会写出不一致的
  UI）。
- 测试与生产 IR 脱节：页面测试用假 IR（无 bank、带 progress）与真实内核 IR
  不一致；词库点选 + 自动提交 +
  真实阶段进度组合路径没有端到端测试。建议先用真实内核 IR 固化成 fixture。
- 其他：QR
  扫码只有视觉骨架；文档页助手提示未接入；反馈页文案声称附带版本/设备信息但实现没带；死代码
  batch_selection_bar（无引用）、lisp_code_view（仅测试引用）。

### 5.9 P1/P2：IR 与快照校验缺口、恢复边界

- assertViewNode 不校验 role/open/size/gap/tone/level/multiple 等枚举；TUI
  对未知 role 会生成非法 ANSI（\x1b[undefinedm 类）。建议收紧 IR 校验或在
  renderer 显式降级。
- Procession.fromSnapshot 不校验 route/name；Router.fromSnapshot 不校验 state
  枚举与 processions 与 atoms 的包含关系。
- LearningMachine.fromSnapshot 静默忽略 options.contentHash /
  options.seed（create 时使用），文档未说明。
- 旧快照缺 seed 且缺 position.puzzle 时，每次恢复生成新 seed →
  题面可能变化（注释与实现边界不一致）。
- #finishAtom 先改 atom/procession 再 #advance
  物化，物化抛错时状态半更新（非原子）。建议先物化成功再提交状态。
- Atom.revise 不幂等；Atom.fromSnapshot 不校验 runtime；SessionStore
  只做结构校验。
- 补测试：processionPosition/Total 新字段、旧快照兼容路径、normalize 的
  collapse/lowercase、IR 负例、库重名/空源码。

### 5.10 P2/P3：其余已确认问题（简表）

| 编号 | 问题                                                                                                                                                           | 证据                                                   | 建议                                                                              |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ | --------------------------------------------------------------------------------- |
| R1   | demo 配置合并把 scheduledNew 从 5 静默变 35（配置文件只写 algorithm 时）                                                                                       | demo_config.ts:39-45 + parse 填默认值；已实测 5→35     | 先对原始 JSON merge 再 parse，或给 parse 增加保留缺省模式；补 loadDemoConfig 测试 |
| R2   | TOML 写 null 静默丢字段（{a:null} → 空表 [a]）                                                                                                                 | toml_util.ts:34-37；已实测                             | stringify 前深度校验 TOML 可表示性并抛错；补往返测试                              |
| R3   | jsonCodec.decodeText 快路径对 Unicode 转义（u0024）失效                                                                                                        | json_codec.ts:89-100                                   | 检测 u 转义也走慢路径；补外部 JSON 测试                                           |
| R4   | 远端目录包无响应体大小上限                                                                                                                                     | remote.ts:295-339                                      | 加 maxBytes / content-length 预检 + 流式累计上限                                  |
| R5   | pack_cli --envelope 覆盖不受 --force 约束；签名非原子的                                                                                                        | pack_cli.ts:206-241                                    | 临时目录组装后整体 rename，或文档写清失败语义                                     |
| R6   | Windows 路径：new URL(...).pathname + decodeURIComponent 直接拼                                                                                                | pack_cli.ts:47-54、review_demo.ts:50-56、main.ts:22-27 | 统一 fromFileUrl/joinPath                                                         |
| R7   | efficiency 与 assemble 组装逻辑重复                                                                                                                            | assemble.ts:43-64 vs efficiency/mod.ts:76-111          | 抽共享 buildAtom；改 algodata 回填时两处同步                                      |
| R8   | summarizeRepo 不校验 typedef.common，plan 成功但 createSession 失败                                                                                            | efficiency/mod.ts:40-58                                | 提前校验或复用同一入口                                                            |
| R9   | SM-15M 每次 revise 重建 400 格曲线 + OFM 回归（桌面约 4.1ms/次，QuickJS 未验证）                                                                               | sm15m.ts:586-611,718-771,1017-1023                     | 真机测；必要时缓存上一模型（会破坏纯函数约定，谨慎）                              |
| R10  | FSRS / ts-fsrs 版本策略：@4 允许漂移、测试钉死 4.7.1；import map TODO                                                                                          | fsrs.ts:55-77、deno.lock、fsrs_test.ts:9-12            | 固定精确版本或 CI 锁定；收口 import map（**2026-11-21 已由自研 fsrs_core + golden 收口，见 §0.3**） |
| R11  | NSP-0 产 Infinity，裸 JSON 会写坏（必须走 jsonCodec/tolerant_json）                                                                                            | nsp0.ts:201-212                                        | 新增持久化通道时强制 codec；文档强调                                              |
| R12  | SM-15M checkIntegrity 不限历史字段规模/键合法性                                                                                                                | sm15m.ts:350-357 vs 99-103                             | 校验规模与键格式                                                                  |
| R13  | algorithms barrel 导出不一致（SM15MData、NSP-0/SM-15M 常量）                                                                                                   | algorithms/mod.ts:22                                   | 统一导出，避免测试从子模块 import                                                 |
| R14  | infra/fsm、infra/timer 死代码零测试；xxh32 无测试；barrel 不导出流式类；TODO 过时                                                                              | infra/*、hasher.ts:1                                   | 删除或接入 + 补测试（**2026-11-21 已收口：删 fsm/timer、补 xxh32/registry 测试、修 barrel TODO，见 §0.3**） |
| R15  | repo/mod.ts 门面导出不全；deno_store 注释「唯一碰 Deno fs」过时                                                                                                | repo/mod.ts:9-26、deno_store.ts:4-5                    | 整理导出面与注释                                                                  |
| R16  | contentHash 文档漏 puzzles；README 测试数 539 过时（实际 545）；OPFS source 不支持 puzzles 未在 FORMAT 声明                                                    | FORMAT.md:68-79、README.md:175                         | 一次性文档收口                                                                    |
| R17  | web server 对坏 JSON 返回 500（应 400）；/api/debug/rate 与 debugEval 是后门；assertWebAssets 无调用方；README API 表缺 debug rate；声称的 Chromium E2E 无脚本 | web/server.ts:94-97,158-162；README                    | 修状态码、接上或删除死代码、补 E2E 脚本或改文档                                   |
| R18  | CI 只跑 check/lint/fmt/test，不构建 web/bridge 产物                                                                                                            | ci.yml:15-22                                           | 加构建冒烟（产物存在、无 export、大小上限）                                       |
| R19  | bridge sessions Map 无上限/无空闲回收；encodeRepo 无文档无测试                                                                                                 | bridge/main.ts:107,825-836                             | dispose 依赖宿主；补文档或回收策略                                                |
| R20  | KiriMemo origin 落后 37 个提交（未推送）；core 无 remote                                                                                                       | git status/log                                         | 先推送/备份                                                                       |
| R21  | KiriMemo 死代码与占位（batch_selection_bar、lisp_code_view、QR 骨架、反馈文案与实现不符）                                                                      | 报告 §8-C                                              | 清理或补文案                                                                      |
| R22  | core overview 仍全量展开（950 次 expander），与 844135f 的承诺不一致                                                                                           | bridge/main.ts:545-550                                 | 若 QuickJS 统计页卡顿，优先优化为摘要 + 按需 entries                              |

---

## 6. 接手路线图（建议顺序与验收标准）

阶段 0：环境与基线（半天）

- 跑通 §7.1 的全部命令；确认 545 / 131 测试与静态检查全绿；确认资产 sha 与 core
  构建一致。
- 备份/推送 KiriMemo（领先 origin 37 提交），确认 core 是否需要加 remote。

阶段 1：止血（1–2 天）

- 修 P0 algodata 回填 + 回归测试（§5.1），同时修 P1 plan 过期（§5.2）。
- 在 KiriMemo 真机/模拟器做一次「学一题 → 重启 → 进度仍在」的 smoke（可用
  tool/sync_core.sh 重新同步资产后跑）。
- 验收：新增测试覆盖「空 algodata → 提交 → snapshot 非空 → 重启恢复后 plan
  变化」；KiriMemo smoke 通过。

阶段 2：跨端契约收口（2–3 天）

- 决策 cloze 词库语义（§5.5）并执行：更新 ir.ts 注释、puzzles/README；TUI/Web
  实现或声明不支持；core 增加题面物化版本（或明确由宿主负责）；补 conformance
  测试。
- 修 machine 兜底 Recognition 崩溃（§5.6）。
- 验收：同一份 IR 在 TUI / Web / KiriMemo
  三端行为一致；新增测试覆盖单空题、多空题、无 bank 回退。

阶段 3：稳定性与正确性（3–5 天）

- OPFS source puzzles（§5.3）；指纹性能与 verifyContentHash 透传（§5.4）。
- lispite expander 隔离与预算加固（§5.7，注意内容兼容性）。
- IR/快照校验缺口（§5.9）、fromSnapshot options 语义。
- KiriMemo：无 bank 自动提交、重复答案兜底、假用户、进度条、unsure
  映射（§5.8）。
- 验收：每个修复都有对应测试；KiriMemo 131+ 测试通过；真机 smoke。

阶段 4：文档与工程卫生（1–2 天）

- 文档收口：根 README（测试数/能力）、FORMAT.md（contentHash/puzzles、OPFS
  限制）、bridge/README（缺的接口/错误码/安全边界）、web/README（debug
  rate、E2E）、KiriMemo docs/CORE_INTEGRATION.md 与
  README（stage*、puzzleBankVersion、复习页/调试菜单、自动提交）。
- P2/P3 简表按价值挑选（R1–R22）；CI 加构建冒烟；清理死代码。

产品决策清单（需要与负责人确认）：

1. cloze 词库只含答案是否可接受？单空题如何处理（词库/文本输入/干扰项）？
2. 阶段进度是「原子进度」还是「题目进度」？final_review 一原子多题如何展示？
3. 自评题与答对自动跳题是否需要正向反馈（现在答对无任何反馈直接跳）？
4. 单词语条缺上下文（min_denominator=1 时）是内容侧过滤还是题型策略排除？
5. 同步/账户/扫码/文档助手等占位功能是否保留在正式版（现在是诚实的「未接入」提示）？

---

## 7. 操作手册

### 7.1 常用命令

heurams-core（在 src/heurams 下执行）：

    deno task test                      # 全量测试（需要 --allow-read/write，CI 用这个）
    deno task check                     # deno check .
    deno task lint                      # deno lint .
    deno task fmt:check                 # deno fmt --check .
    deno task lispite:repl              # Lispite REPL
    deno task repo:convert <classic> <v2>          # 经典仓库 → v2
    deno task repo:pack                            # build/repo-cngk → build/packages（目录包）
    deno task repo:pack -- --envelope              # 单文件 .heur
    deno task repo:pack -- --keygen                # Ed25519 密钥对
    deno task repo:pack -- --sign-key <key> --envelope
    deno task repo:review                          # TUI 真实复习（默认 5 个新原子）
    deno task repo:review -- --all --algorithm NSP-0
    deno task repo:review -- --auto                # smoke（非交互）
    deno task web:demo                             # 构建并启动 http://127.0.0.1:8787/
    deno task web:demo -- --showcase               # recognition/cloze/mcq 三型
    deno task web:demo -- --config <toml> --session-dir build/web-session
    deno task bridge:build                         # → build/kiri/heurams-core.js

KiriMemo（在 KiriMemo 下执行）：

    flutter pub get
    flutter test                    # 131 passed / 2 skipped 是正常
    dart analyze lib test           # 不要用 flutter analyze（中文路径会崩，见下）
    tool/sync_core.sh               # 构建桥 + 同步内容快照 + 生成 config.json
    tool/sync_core.sh --algorithm NSP-0 --scheduled-new 35
    tool/test_native_bridge.sh      # 真实 QuickJS 桥集成测试（需 native 库）
    flutter run -d linux            # 或真机/模拟器
    flutter build apk --release     # 打包

已知环境坑：

- KiriMemo 工作区路径含中文时 flutter analyze 会因 LSP Content-Length 使用
  UTF-16 码元而崩溃（Flutter 3.47 已知问题，本机 SDK 已打补丁）。换机器优先用
  dart analyze。
- build/ 全部 gitignore；新克隆必须先 web:build / bridge:build / repo:pack，否则
  demo 会因缺产物失败。
- 测试需要文件权限（session/store 测试），裸 deno test 会 skip 一批；用 deno
  task test。

### 7.2 跨仓同步流程（改内核 → 客户端）

    1. 在 heurams-core 改代码 + 补测试，跑 deno task test / check / lint / fmt:check
    2. deno task bridge:build                         # 产物 build/kiri/heurams-core.js
    3. deno task repo:pack（如内容/配置有变）          # 产物 build/packages/<pkg>-<ver>-<hash>/
    4. cd ../KiriMemo && tool/sync_core.sh      # 构建 JS + 拷贝快照 + 生成 config
    5. 校验：sha256sum 对比 core build 产物与 assets/core（本交接时完全一致）
    6. flutter test && dart analyze lib test
    7. 真机/模拟器 smoke：启动 → 复习一题 → 杀进程 → 重启 → 进度仍在
    8. 两个仓库分别提交（注意 KiriMemo 尚未推送到 origin）

协议/字段变更时：先改 core bridge → 更新 core bridge/README 与 KiriMemo
docs/CORE_INTEGRATION.md → 再改 Dart 解析层（core_models.dart /
core_session.dart / core_controller.dart）→ 必要时升 protocolVersion。

### 7.3 通用修改 checklist

- 持久化/编码：RepoSnapshot / algodata / session 只能用
  core/json_codec（Infinity/NaN/-0 会丢）。
- contentHash：改覆盖范围或规范化编码必须升
  formatVersion，并重新打包签名；否则历史包与进行中会话身份校验全变。
- 快照：新增字段要么可选并兼容旧快照，要么升
  formatVersion；恢复路径要考虑旧快照缺字段。
- IR：新增原语要同步 ir.ts 联合类型 + VIEW_NODE_TYPES + assertViewNode +
  collectCapabilities + TUI + Web/lite + KiriMemo 渲染器 + README，漏一处
  capabilities 断言就会失败。
- 谜题渲染：KiriMemo 的 _renderNode 与 collectPuzzleWidgets
  必须同步；自动提交逻辑要覆盖「无 bank cloze / 多选 / input / self-rate / 折叠
  reveal」五种情况。
- 存档：改结构时想清楚走 kCoreStateStoreVersion（整档清空）还是字段缺省（如
  puzzleBankVersion），并更新 docs 与迁移测试。
- 配置：min_denominator 保持字符串形态 " 3"；深合并用 Map.of 复制（Map.cast
  是视图会污染缓存）。
- 桥：不能加 ES module export；不能把同步 API 改成 async；跨语言值一律 JSON
  字符串；debugEval/lispiteEval 不要默认暴露给最终用户。
- TUI：焦点顺序 = collectViewComponents 遍历顺序；raw mode 必须 try/finally。
- 测试：processionPosition 等新字段、旧快照兼容、空 algodata 路径、单空
  cloze、无 bank 回退都应有测试；页面测试要用真实内核 IR。
- 双仓：本仓库没有 remote；KiriMemo 有 37 个未推送提交，交接后尽快备份/推送。

### 7.4 测试与 CI 期望

- core：545 个测试，约 4 秒；失败常见原因：忘记 --allow-read/write（store 测试
  skip/失败）、jsonCodec 与裸 JSON 混用、随机性假设（题面随机来自
  seed，但抽题计划用注入 random）。
- KiriMemo：131 passed / 2 skipped（native 真桥默认
  skip）；失败常见原因：AppNotice 浮动提示遮挡（测试需 pump 4
  秒等消失）、手机尺寸（400×800）、ValueKey 变化、假 IR 与生产 IR 偏差。
- CI：.github/workflows/ci.yml 只跑 check/lint/fmt/test；不构建
  web/bridge，也不跑浏览器测试。

---

## 8. 建议阅读顺序（新人 1 小时）

1. README.md（总览与命令）→ 本文 §0–§2。
2. src/heurams/machine/machine.ts（会话核心，约 520 行）+ machine/types.ts。
3. src/heurams/bridge/main.ts（协议与生命周期，839 行）+ bridge/README.md。
4. src/heurams/puzzles/ir.ts + puzzles/README.md（前端唯一契约）。
5. src/heurams/repo/assemble.ts + repo/session.ts +
   repo/types.ts（持久化边界）。
6. KiriMemo/lib/core/core_controller.dart + core_models.dart +
   core_bridge.dart（客户端链路）。
7. KiriMemo/docs/CORE_INTEGRATION.md（边界约定，注意已部分过期）+
   tool/sync_core.sh。
8. 需要深入时读 docs/handover/ 对应模块报告。

按问题域索引：

- 想改题型/判分 →
  puzzles/ir.ts、grade.ts、legacy.ts、lisp.ts、materialize.ts；KiriMemo
  puzzle_renderer.dart。
- 想改调度/算法 →
  models/algorithms/*、machine/expander.ts、machine/machine.ts、repo/session.ts。
- 想改内容格式/分发 →
  repo/FORMAT.md、snapshot.ts、content_hash.ts、pack*.ts、envelope*.ts。
- 想改持久化/恢复 →
  machine/session_store.ts、repo/session.ts、repo/session_store_*.ts、KiriMemo
  core_state_store.dart。
- 想改客户端 UI → KiriMemo lib/pages/_、lib/core/_。
- 想改桥/协议 → bridge/main.ts、bridge/README.md、KiriMemo
  core_bridge*.dart、core_models.dart。

---

## 9. 术语表

| 术语                           | 含义                                                        |
| ------------------------------ | ----------------------------------------------------------- |
| Nucleon                        | 内容粒子：payload + common 展开后的内容数据                 |
| Electron                       | 算法状态粒子：包装 algodata[算法名]，写穿                   |
| Atom                           | Nucleon + Electron + Orbital + runtime，一次复习的单元      |
| Orbital                        | schedule（阶段列表）与 routes（阶段 → 谜题计划）            |
| Router / Procession / Expander | 三层调度：全局阶段 / 阶段队列 / 单原子谜题计划              |
| Puzzle IR                      | 前端唯一消费的题面数据结构（v1，16 种视图原语）             |
| legacy **origin**              | 经典仓库的三型谜题配置（recognition / cloze / mcq）适配入口 |
| Lisp DSL                       | repo/puzzles/*.lisp 的谜题定义语言（Lispite）               |
| algodata                       | 唯一可变学习状态（算法记录），按 ident 索引                 |
| contentHash                    | 内容与策略指纹（不含 algodata），也是存档命名空间           |
| 机器快照                       | MachineSnapshot：会话可恢复状态（含冻结题面与 seed）        |
| bank                           | cloze 的选词词库（IR 可选字段）                             |
| stage*                         | 阶段进度（stage / stageName / stagePosition / stageTotal）  |
| configFingerprint              | KiriMemo 对内核配置的 FNV-1a 指纹，用于存档失效             |
| puzzleBankVersion              | KiriMemo 本地题面词库版本，用于丢弃旧冻结题面               |
| SessionStore                   | 机器快照持久化契约（Deno/OPFS/Memory 实现）                 |

---

## 10. 附录

### 10.1 深读报告索引（docs/handover/）

| 文件                   | 范围                                       | 行数 | 重点                                                                       |
| ---------------------- | ------------------------------------------ | ---- | -------------------------------------------------------------------------- |
| 01-repo-core-config.md | repo / core / config / infra / efficiency  | 582  | algodata 回填 P0、OPFS puzzles、指纹性能、demo/TOML、文档漂移              |
| 02-lispite-models.md   | lispite / models（particles + algorithms） | 530  | 解释器与算法细节、expander 泄漏、预算绕过、SM-15M 性能、bridge P0 交叉确认 |
| 03-machine-puzzles.md  | machine / puzzles（含 TUI、README）        | 477  | 三层调度与快照、IR/判分、cloze 词库跨端、兜底 Recognition 崩溃、校验缺口   |
| 04-interfaces-web.md   | bridge / web / main / 构建 / CI            | 554  | 桥协议与 P0/P1、deploy、Web 前端与测试缺口、文档漂移                       |
| 05-kirimemo.md         | KiriMemo 全部 Dart/测试/文档/工具          | 414  | 客户端链路、存档版本、复习页行为、自动提交隐患、假用户、测试脱节           |

### 10.2 本次验证记录（复跑命令与结果）

    # core
    cd src/heurams && deno task test        → ok | 545 passed | 0 failed (4s)
    deno task check / lint / fmt:check      → 全部 exit 0（lint 133 文件，fmt 142 文件）
    deno task repo:review -- --auto --limit 3 → 完成 15 道题，平均评分 4.33，algodata 与 session 已保存
    deno task repo:pack -- --envelope（到 /tmp）→ 生成 cngk-t-0.1.0-6eda5a6c69e8.heur（128,388 B）
    deno task bridge:build -- --out /tmp/...  → 产物 sha 与 build/kiri、KiriMemo assets 三者一致
    # KiriMemo
    cd KiriMemo && flutter test       → All tests passed! 131 passed / 2 skipped
    flutter analyze                         → No issues found!
    # 桥行为探针（node 加载构建产物 + 内容包快照）
    createSession → submit 正确题 → algodata: []（P0 复现）
    预置 algodata 条目后再 submit → algodata 正常更新（证明为「新条目未登记」问题）
    # lispite 探针
    expander 跨模板泄漏 41；50 步预算下 (range 0 2000000) 正常返回（预算绕过）
    # repo 探针
    writeOpfsSource/load 后 puzzles 1 → 0（OPFS bug）
    loadDemoConfig(只写 algorithm 的 toml) → scheduledNew 35（demo 合并 bug）
    stringifyTomlObject({a:null}) → 空表（TOML null 丢字段）
    # 资产一致性
    sha256sum build/kiri/heurams-core.js KiriMemo/assets/core/heurams-core.js → 相同
    sha256sum build/packages/.../repo.snapshot.json KiriMemo/assets/core/repo.snapshot.json → 相同

### 10.3 未验证 / 需产品决策 / 不要当事实的项

- KiriMemo 真机行为（本次只做静态阅读、Dart 测试与内核 JS 探针，未跑
  Android/iOS）。
- QuickJS 下的真实性能（SM-15M revise、overview
  全量展开、指纹重算）；文中性能数字来自桌面 V8/Deno。
- Web 浏览器端完整链路（无浏览器自动化；README 声称的 Chromium E2E
  没有脚本可复现）。
- quick_review 阶段的真实 IR 形态、unsure 阶段的触发条件。
- 真实 cngk 数据是否会出现「cloze 重复答案词」「缺 Recognition
  定义」；本次只确认当前数据未触发。
- Lispite 是否存在可写 Proxy 的字典原语（lisp.ts 的 Proxy 没有 set trap）。
- Windows 构建/路径行为。
- cloze 产品语义、阶段进度口径、自评反馈等需要产品决策的项（§6 末尾）。

---

## 11. 修复记录（2026-11-14 交接后）

### 11.1 已修复

| 问题（§5 编号）                            | 修法                                                                                                                                                                                                                                                  | 回归测试                                                                                    | 主要位置                                                                                                      |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| §5.1 P0 空 algodata 进度不落盘             | 新增 `ensureAlgodataEntry`：只对实际物化的原子（`materializeAtoms`）登记进 `snapshot.algodata`；摘要层保持只读不登记（否则每次动作都要传输整包默认记录）。bridge 的 plan 改为提交后从 repo.algodata 重新摘要                                          | bridge +3、repo +1、efficiency +1                                                           | repo/assemble.ts、efficiency/mod.ts、bridge/main.ts                                                           |
| §5.2 P1 submit 后 state.plan 不更新        | 同 §5.1 根因：摘要与 Atom 现在共享同一 algodata 对象，planFromSummaries 能看到新状态                                                                                                                                                                  | 同上（bridge 测试断言 plan 随提交变化）                                                     | bridge/main.ts（间接）                                                                                        |
| §5.3 P1 OPFS source 丢 puzzles             | source 布局读写 `puzzles/*.lisp`（`values()` 枚举、按名排序；缺目录/无枚举能力按空）；路径常量收口到 paths.ts                                                                                                                                         | opfs +3（puzzles 往返、contentHash 覆盖 puzzles、无目录兼容）                               | repo/opfs_store.ts、repo/paths.ts、deno_store.ts                                                              |
| §5.4 P1 指纹重复重算                       | bridge 的 plan/overview 注入 algodata 后改用 `verifyContentHash:false`（与 createSession 一致）                                                                                                                                                       | bridge +1（坏指纹快照 + algodata 注入仍可 plan/overview）                                   | bridge/main.ts                                                                                                |
| §5.6 P1 machine 兜底 Recognition 崩溃      | `#advance` 改循环：展开计划为空时跳过该原子（forward 不评分），继续找下一个原子/阶段；全部跳过则正常 finalize                                                                                                                                         | machine +7（单原子空计划、跳过后续跑、快照往返、新进度字段、fromSnapshot 校验、旧快照兼容） | machine/machine.ts                                                                                            |
| §5.7 P1 lispite expander 状态泄漏          | `Lispite.reset()` 重建全局环境并重装内置过程；expander 每次求值前 reset 再绑 payload/nucleon/default（2026-11-21 升级为 `runIsolated()` 一次性环境 + 只读内建，见 §0.2）                                                                                  | expander +2、lispite +1、budget +3                                                          | lispite/index.ts、models/particles/lispite_expander.ts                                                        |
| §5.7 P1 步数预算可被内建过程绕过           | range/map/filter/reduce/for-each/append/reverse/member?/string-split/string-join/string-replace/keys/values 按元素数 chargeStep（2026-11-21 升级为栈式预算 + bytes 上限，见 §0.2）                                                                                                                       | budget_test.ts（range 2e6 在 50 步预算下报错等）                                            | lispite/builtins.ts                                                                                           |
| §5.9（部分）IR 枚举不校验、TUI 非法 ANSI   | `assertViewNode` 收紧 role/level/gap/wrap/size/open/tone/multiple/width/maxLength 等校验（带路径）；TUI 未知 role 降级 plain、未知样式不输出 `ESC[undefinedm`                                                                                         | ir_test.ts +3、tui +1                                                                       | puzzles/ir.ts、puzzles/tui/render.ts                                                                          |
| §5.9（部分）fromSnapshot 静默忽略 options  | contentHash/seed 与快照不一致 → MachineError；旧快照缺字段时采用 options 值                                                                                                                                                                           | machine +2（见上）                                                                          | machine/machine.ts                                                                                            |
| §5.10 R1 demo 配置丢 scheduledNew=5        | 新增 `parseLearningConfigWithBase` / `loadLearningConfigFile({ base })`；demo 以 DEFAULT_DEMO_CONFIG 为缺省，puzzleDefaults 深合并                                                                                                                    | demo_config_test.ts +5、config/deno +1                                                      | config/parse.ts、config/deno.ts、repo/demo_config.ts                                                          |
| §5.10 R2 TOML 写 null 静默丢字段           | stringifyTomlObject 写前深度校验 null/undefined/非有限数字，抛带路径 RepoError                                                                                                                                                                        | toml_util_test.ts +3                                                                        | repo/toml_util.ts                                                                                             |
| §5.10 R3 jsonCodec Unicode 转义快路径失效  | decodeText 快路径检测 `\u` 转义后走慢路径                                                                                                                                                                                                             | json_codec_test.ts +1                                                                       | core/json_codec.ts                                                                                            |
| §5.8 KiriMemo 无 bank cloze 首字符自动提交 | 自动提交只对「带 bank 的 cloze / 单选 / self-rate」开启；文本输入、无 bank cloze、多选保留底部提交按钮                                                                                                                                                | core_study_page_test.dart 全面改用真实 IR fixture 并新增边界测试                            | KiriMemo lib/pages/core_study_page.dart、lib/core/puzzle_renderer.dart                                        |
| §5.8 KiriMemo 账户页假用户                 | 删除 AccountProfile.sample，新增 empty 与空态文案；store 无存档返回 null                                                                                                                                                                              | account_profile_store_test +3、manage_pages_test 更新                                       | KiriMemo lib/models/account_profile.dart、lib/core/account_profile_store.dart、lib/pages/account_page.dart 等 |
| §5.8 KiriMemo 顶栏进度条无效               | 优先用 stagePosition/stageTotal 画进度，IR progress 仅兜底                                                                                                                                                                                            | core_study_page_test 新增进度条测试                                                         | KiriMemo lib/pages/core_study_page.dart                                                                       |
| §5.8 KiriMemo unsure 无中文映射            | `_stageLabel` 补 unsure→「待确认」，未知阶段不再暴露英文枚举                                                                                                                                                                                          | core_study_page_test 新增用例                                                               | 同上                                                                                                          |
| 快速通过/答题后可感延迟（新发现）          | 根因是 P0 修复初版把整包 950 条 algodata 默认记录写入快照：每次 submit/debugRate 都要跨 QuickJS 传 ~151KB、写 ~180KB 存档。改为稀疏登记后 payload 降到 ~5.6KB；另把自动 overview 刷新改为 800ms 防抖，避免全量展开（V8 实测 ~180ms/次）挡住下一次操作 | core_controller_test 更新防抖断言；node e2e 验证                                            | efficiency/mod.ts、bridge/main.ts、KiriMemo core_controller.dart                                              |
| 设置页开关/选项点击无反应（新发现）        | 分类详情是独立路由，不随 SettingsPage 的 setState 重建；新增 `_settingsRevision` 通知器，客户端开关/滑块改动后立即重绘。顺带把「当前算法」整行改为可点并打开算法选择弹层，overview 未加载时用 kAlgorithmFallbackOptions 兜底                          | settings_page_test 新增「点击后立即反映新状态」；算法用例改为点整行                         | KiriMemo lib/pages/settings_page.dart                                                                         |
| §5.8 文档漂移                              | KiriMemo docs/CORE_INTEGRATION.md 与 README 已同步 stage*/puzzleBankVersion/自动提交/调试菜单/bank 语义；core bridge/README、repo/FORMAT.md、puzzles/README、web/README、根 README 测试数与边界同步更新                                               | 文档                                                                                        | 两仓库多个 README                                                                                             |

测试增量：core 545 → 634（新增 89 个；含 inspectRepo 内容包校验、附带资料
materials、作者 CLI），KiriMemo 131 → 416（新增 285
个；含持久化日志、日志浏览器、旧 algodata
压缩、内容包安装/管理、多单元集切换、收藏夹、附带资料阅读、自我测试、每包配置、备份导入导出与通知）。

### 11.2 验证记录（本次实际运行）

    # core
    cd src/heurams && deno task check / lint / fmt:check → 全部 exit 0
    deno task test → ok | 634 passed | 0 failed (6s)
    deno task bridge:build → 278,733 B, sha256 aaade83c…cada（与 KiriMemo assets 一致）
    deno task web:build → 通过
    deno task repo:review -- --auto --reset → 真实 cngk 完成 15 道题、algodata/session 已保存
    # web demo HTTP 冒烟
    启动 main.ts --limit 2 --port 8799 → GET /api/state 返回 cloze IR（capabilities 完整）
    POST /api/interaction 正确答案 → outcome correct=true / rating=4，state 推进到下一个原子
    # P0 端到端（node 加载构建产物 + KiriMemo 内容包快照，algodata 为空）
    plan before: fresh=950 activated=0
    提交第 1 题 → algodata entries=950、first atom 记录 is_activated=1、state.plan fresh=949/activated=1
    snapshot algodata entries=950；plan(重新加载 algodata) fresh=949/activated=1
    createSession(带回 session+algodata) 恢复成功；再提交第 2 题 → plan activated=2（进度可跨重启延续）
    # KiriMemo
    tool/sync_core.sh → assets/core/heurams-core.js 更新为 aaade83c…cada，快照/config 不变
    flutter test → 416 passed / 2 skipped, All tests passed
    dart analyze lib test → No issues found!

### 11.2.1 快速通过可感延迟（追加修复）

现象：复习页调试菜单点「快速通过」后要停顿一下才切下一题。

根因（两级）：

1. P0 的初版修法把 **全部 950 条** payload 的默认 algodata
   记录在摘要阶段登记进快照。 于是每次 submit/debugRate
   的协议响应、snapshot、SharedPreferences 存档都带上 ~151 KB algodata，KiriMemo
   每次操作要跨 QuickJS 传两次、再编码/写盘 ~180 KB。
2. 每次提交/评分后都会立刻 `unawaited(_fetchOverview())`；overview 需要展开全量
   950 条内容（V8 实测 ~180ms，QuickJS 更慢），会和下一次内核调用抢同一个 JS
   isolate。

修法：

- 摘要层（summarizeRepo）不再登记新条目；只有 `materializeAtoms` 真正实例化的
  原子才登记。bridge 的 `state.plan` 在提交后从 repo.algodata
  重新做一次轻量摘要。
- KiriMemo 的自动 overview 刷新改成 800ms 防抖（合并连续答题/快速通过），
  页面需要即时数据仍走显式 `refreshOverview()`。

实测对比（同一内容包快照，Node 加载构建产物）：

| 指标                             | 修复前       | 修复后                            |
| -------------------------------- | ------------ | --------------------------------- |
| createSession 后 algodata 条目   | 950          | 35（仅本次选中的原子）            |
| submit 返回 algodata 字符数      | 151,016      | 5,639                             |
| debugRate 耗时（V8）             | 4.6 ms       | 1.0 ms                            |
| snapshot 返回 algodata 字符数    | 151,016      | 5,638                             |
| 估算 SharedPreferences 存档 blob | 179,566 字符 | ~15,880 字符                      |
| 完整 35 原子一轮（V8，含 35 题） | —            | 24.6 ms，结束 algodata 仍有 35 条 |

整轮结束并重启恢复验证：snapshot 的 algodata 含 35 条（激活标记正确），
`createSession(带回 session+algodata)` 恢复成功，`plan` 显示 fresh=915 /
activated=35（进度不再丢失，且不再整包传输）。

### 11.2.1.1 旧存档仍膨胀的补充修复（用户日志反馈）

线上日志显示旧安装的存档里仍是 `algodataChars=150866`：稀疏登记只影响**新**
条目，之前写入的 950 条未激活默认记录会一直留在存档，并在每次恢复/落盘时重写。

修法（KiriMemo）：

- `lib/core/algodata_compaction.dart`：只保留任一算法记录 `is_activated` 为真
  （1/true）的条目；未激活默认记录与「缺失条目」语义等价，内核会补相同默认值。
  结构异常/非法 JSON/无需删除时原样返回，绝不抛错。
- 启动恢复时先压缩再 `createSession`，并写日志
  `core algodata compacted before=… after=…`；
- 每次 `_persist` 落盘前再做一次兜底压缩（防止其它路径写回整包默认记录）。

升级后首次启动会把旧存档从 ~150 KB / 950 条压到实际学过的条目数（通常几条到
几十条），之后 snapshot/persist 的耗时回到毫秒级。新增测试：
`algodata_compaction_test`（6，含异常旧数据保守保留）+ controller
启动迁移用例（1）。

注意：随着学习推进，被选中的原子会逐步累积到 algodata（最终最多 950 条），
存档体积会随时间增长；若届时再次出现延迟，可考虑把用户状态拆成独立文件或
增量写入（但这属于后续优化，不在本次范围）。

### 11.2.2 持久化调试日志（新功能，2026-11-15）

需求：打开选项后，程序的所有操作与响应都带时间戳落盘，便于排查卡顿/报错。

实现（全部在 KiriMemo）：

- 设置 → 调试 → 「持久化调试日志」开关 + 「查看调试日志」入口；默认关闭。 存储键
  `ClientSettings.diagnostics.persistentLog`（客户端设置，不经过内核）。
- 新模块：
  - `lib/core/app_log.dart`：单例日志门面，行格式
    `[2026-11-15T01:30:00.123+08:00] INFO  bridge   submit dur=12.4ms rating=4 ...`；
    内存环形缓冲 2000 行供查看页展示；关闭时只保留 warn/error 的 debugPrint。
  - `lib/core/log_sink*.dart`：日志端抽象 + native 文件端（应用支持目录
    `logs/kirimemo.log`，1 MiB 轮转为 `.1`，写入串行化）+ web/测试内存端。
  - `lib/core/traced_core_bridge.dart`：`CoreBridge` 装饰器，统一记录每个桥
    方法（plan/overview/createSession/state/submit/debugRate/snapshot/reset/
    disposeSession/evalJs/lispiteEval）的耗时、返回摘要与错误码；main.dart
    用它包裹 `createCoreBridge`。
  - `lib/pages/log_viewer_page.dart`：日志浏览器——搜索（大小写不敏感）、
    级别过滤（全部/INFO/WARN/ERROR）、批量选择（逐行点选/全选/清除）、
    范围选择（长按设起点后点终点）、复制选中/全部/单行、刷新/清空；
    列表按行渲染（非整块文本），支持数千行。
- 额外埋点：`CoreController` 初始化与 `_persist`（session/algodata 字符数、
  存档耗时）、复习页 submit/快速通过（题 id/评分/下一题）、设置项变更
  （字段+值）、应用启动与内核就绪。
- 隐私：只记录标识/计数/枚举/错误码/耗时，不记录答案、algodata 正文、内容
  正文、JS/REPL 源码。
- 设置页修复顺带覆盖：分类详情路由不随 setState 重建的问题（`_settingsRevision`
  通知器），日志开关同样立即生效。

验证：新增测试 `app_log_test`（5）、`log_viewer_page_test`（5）、
`core_trace_log_test`（2），设置页持久化日志开关测试（+1）； `flutter test` 416
passed / 2 skipped，`dart analyze` 无问题。

用法：遇到卡顿/异常时打开开关，复现一次，再进「查看调试日志」复制
（或到应用支持目录取 `logs/kirimemo.log`）；报告问题时附上时间戳附近的
`ui`/`bridge`/`core persist` 行即可定位是内核调用、存档写盘还是 overview。

### 11.2.1.2 压缩后的残余延迟：overview 抢 isolate

压缩生效后的日志（用户实测）：

- `snapshot` 从 ~420ms 降到 14–32ms，`persist` 从 ~430ms 降到 15–35ms；
- 但 `debugRate` 仍有 0.6–1.0s 的尖峰，且出现位置紧挨着 `overview dur≈2.4s`。

原因：先前仍是「每次提交/快速通过后自动刷新 overview」；overview 要在 QuickJS
里展开 950 条内容（2–2.6s），与下一次答题/快速通过抢同一个 JS isolate，所以
调试评分被排队拖慢。

修法（KiriMemo）：

- 移除 submit/debugRate 后的自动 overview 刷新（含 800ms 防抖逻辑）；
- overview 改为按需：启动时后台加载一次；`AppShell` 在切换到管理/统计/账户 tab
  时调用 `refreshOverview()`，设置页首次进入且算法列表为空时也补一次；
  其它查看页沿用现有下拉刷新/重试。
- 结果：复习流程里不再出现 2.4s 的 overview 调用；`debugRate` 只剩内核自身
  推进/物化下一题的成本（QuickJS 下约 130–170ms），不再被 overview 阻塞。

对应测试改为断言「submit/debugRate 不再自动刷新 overview」，其余页面刷新
路径仍由现有测试覆盖；`flutter test` 223 passed / 2 skipped。

### 11.2.3 外部内容包安装（新功能，2026-11-15）

需求：支持从外部导入内容包（.heur /
repo.snapshot.json），安装、列出、切换、删除； 内容只读、按 contentHash
隔离，切换包保留各自学习进度。

存储布局（KiriMemo，native）：

    <app support>/content/
      index.json                              # {version:1, active:"bundled"|"<hash>", packages:[...]}
      packages/<sanitizedHash>/repo.snapshot.json
      packages/<sanitizedHash>/package.json   # 包元信息（title/version/entryCount/size/installedAt...）
      packages/<sanitizedHash>/signature.json # 可选，原样保存（本轮不验签）
    内置包：仍从 assets/core/repo.snapshot.json 读取，不复制到磁盘。
    用户状态：仍按 contentHash 命名空间存 SharedPreferences（本轮未迁移到文件）。

导入与校验链路：

    file picker (.heur/.json)
      → store.decodeImportBytes：.heur = "HEURAMS\0" 8B + version 1B + gzip(envelope)，gzip 上限 64MiB；.json 直接当 snapshot
      → HeurAMS.inspectRepo(snapshotJson)：内核重算 contentHash 并校验结构（bridge 新方法，只读）
      → envelope.meta.contentHash 与 inspectRepo 结果交叉校验
      → store.install：tmp+rename 原子写 packages/<hash>/…，更新 index（同 hash 重复安装直接复用）
      → 刷新列表；不自动激活

激活/删除语义：

- 激活：写 index.active → 销毁当前内核会话 → 按新包 repo 重新
  initialize；新包初始化失败时自动切回旧 active 并恢复会话；
- 切换后按新 contentHash 读取/新建该包自己的
  session+algodata，学习进度互不污染；
- 内置包不可删除；当前激活包不可删除（需先切换）。

代码与 API：

- core（heurams-core）：bridge/main.ts 新增
  HeurAMS.inspectRepo(repoJson)（decodeRepoSnapshotText 强制
  verifyContentHash，返回
  contentHash/formatVersion/package/version/title/author/desc/entryCount/puzzleCount），bridge/bridge_test.ts
  +4 测试、README 更新；桥产物已重建并同步。
- KiriMemo 新增
  lib/core/content_package_models.dart、content_package_store.dart（抽象+条件工厂）、content_package_store_io.dart（native
  文件实现）、content_package_store_web.dart（web OPFS
  实现）、content_envelope.dart；CoreBridge/native/web/Traced 增加
  inspectRepo；CoreController 增加 contentPackageStore
  注入、contentPackages/activeContentPackage/contentPackageBusy、refreshContentPackages/installContentPackage/activateContentPackage/removeContentPackage，initialize
  优先读 active 包并在损坏时回落 bundled；main.dart 注入 store；dispose 释放。
- KiriMemo
  UI：lib/pages/content_packages_page.dart（当前包卡片/列表/导入/切换/删除/错误码文案，web
  禁用导入）；设置新增「内容包」分类与管理入口；开发者工具也可进入；docs/CORE_INTEGRATION.md
  新增 3.5 节，README 更新。

验证：

- core：check/lint/fmt 通过，deno task test → 634 passed；inspectRepo 真实包返回
  contentHash=sha256:6eda…、entryCount=950；篡改内容后 BAD_REPO。
- KiriMemo：flutter test → 223 passed / 2 skipped；dart analyze → No issues。
- 真实 .heur 联调（临时测试，已删除）：用 heurams-core 的 repo:pack --envelope
  产物 （cngk-t…heur, 128,388 B）走 store.decodeImportBytes → install → activate
  → readSnapshot → remove 全链路通过（950 条、contentHash 一致）。
- 桥产物已同步：build/kiri 与 KiriMemo assets/core/heurams-core.js 同为 279,799
  B / sha256 2c3c345b…4535。

使用方式：设置 → 内容包 → 管理内容包 → 导入 .heur/.json → 询问「立即切换」；
切换会重建当前会话但保留该包进度。日志里对应 core content package installed /
activated。

已知限制 / 下一步：

1. 签名只保存并展示「已签名（未验签）」，暂未做 Ed25519 验签（需要纯 Dart
   或桥内验签实现）。
2. web（Chrome）安装已在 OPFS 迁移后启用（见 §11.2.5）；签名仍未验签，OPFS
   不可用时导入禁用。
3. 用户状态仍存 SharedPreferences（按 contentHash 隔离），尚未迁移到
   state/<hash>/ 文件；每包独立 LearningConfig 也未做（目前全局 config）。
4. 包大小/解压上限 64MiB、错误码/回滚已有测试，但未在真机 QuickJS
   上做完整安装联调（桥产物已同步并做过 node 级校验）。
5. 内容包市场/远端 URL 导入/自动更新回滚未做（core 已有 .heur
   远端加载能力可复用）。

### 11.2.4 多单元集切换（产品入口，2026-11-16）

问题：存储层已支持多内容包，但产品层仍绑定单个内置单元集——首页单元集卡片点击
只弹「尚未接入内核」，管理页单元集 Tab 写死「共 1 个单元集」，用户只能去设置深处
切换。

实现（全部在 KiriMemo）：

- 新增 lib/widgets/deck_switcher.dart：
  - showDeckSwitcher(context,
    controller)：底部可滚动面板（loading/错误/空态/busy），
    列出全部单元集（内置 + 已导入），当前项高亮 + 勾选，其它项「切换」；
    切换前确认（重建当前会话、每个单元集学习进度分别保留），成功后关闭并提示；
  - 可复用 confirmAndActivateDeck()，管理页与首页共用同一确认/执行逻辑；
  - DeckSwitcherFacade / DeckSwitcherSheet 注入接口，便于 widget 测试。
- 首页（study_page.dart）：单元集卡片点击打开切换面板，副标题提示「点击切换单元集」。
- 管理页「单元集」Tab（manage_tabs.dart）：重写为多单元集列表—— 「共 N
  个单元集」；当前项显示完整进度/算法/待复习/指纹（点进 DeckDetailPage），
  其它项显示版本/来源/条目数/短指纹 +「切换」；RefreshIndicator 同时刷新
  overview 与内容包列表；底部「导入 / 管理单元集」。
- 文案统一为「单元集」（设置分类/字段、管理页标题），技术格式仍称内容包
  （.heur/.json 说明保留）。
- 切换语义沿用 core：activateContentPackage → 销毁旧内核会话 → 按新包 repo
  initialize；失败自动回滚旧包。切换后 controller notify，首页/管理页/统计页随
  active 包重建；每个 contentHash 的 session+algodata 独立。

测试与文档：

- 新增 test/deck_switcher_test.dart（8）+ 管理页多包场景（1）+ 首页入口（1），
  更新既有单单元集断言；测试辅助
  test/support/memory_content_package_store.dart。
- docs/CORE_INTEGRATION.md 3.5 补「产品入口」；README 更新。
- 验证：flutter test → 416 passed / 2 skipped；dart analyze → No issues；
  flutter build web --release 通过。

仍存在的单单元集假设（后续）：

1. LearningConfig（算法/新识记上限/挖空比例）仍是全局一份，切包不隔离；
2. OOBE 向导只提供随包内置单元集，未列出已安装包；
3. 统计/账户页只展示当前激活单元的累计数据（按设计，多包汇总未做）；
4. web 端在多单元集切换完成后可用（OPFS 已支持安装/存档/日志，见
   §11.2.5）；签名验签、每包独立 LearningConfig 仍待做。

### 11.2.5 Web 端全部持久化迁移到 OPFS（2026-11-16）

需求：Web/Chrome 端不再用
localStorage（shared_preferences）存状态，所有持久化数据改存 浏览器 OPFS；不做
localStorage 旧数据迁移（web 首次启动视为全新用户），不写测试。

实现（全部在 KiriMemo）：

- 新增 lib/core/opfs_storage.dart（740 行）：dart:js_interop 封装
  navigator.storage.getDirectory；提供
  OpfsFileSystem（readText/writeText/exists/
  deleteFile/deleteDirectory/ensureDirectory，临时文件+move 原子写，move
  不支持回退 直接写）与 OpfsKeyValue（单 JSON
  文件键值，串行写）。非安全上下文/浏览器不支持时 available=false，不降级
  localStorage，读写在不可用时抛 StateError。
- Web 条件实现替换所有 Store：
  - 小键值（kiri.core.config / kiri.client.settings / favorites / profile）→
    OPFS settings.json（OpfsKeyValue，键名/JSON 与 native 完全一致）；
  - 会话存档 → state/version.json + state/<sanitized hash>/session.json；
  - 内容包 → content/index.json + content/packages/<hash>/{repo.snapshot.json,
    package.json,signature.json}（.heur 用浏览器 DecompressionStream('gzip')
    解码）；
  - 日志 → logs/kirimemo.log（+ .1，缓冲写/轮转）；
  - 外部内核脚本 → kernel-override.js/.failed（注意：WebCoreBridge 仍忽略
    scriptOverride，落盘但 web 不生效，属既有桥边界）。
- 新增 storage_factories{,_io,_web}.dart：native 走原
  SharedPreferences/文件实现， web 走 OPFS；main.dart 与设置/账户/复习页/OOBE
  的默认 Store 全部改为工厂。
- 新增 CoreController.contentPackageSupportsInstall getter，并修掉内容包页面写死
  !kIsWeb 导致的 web 导入入口被禁用/tree-shake 问题（OPFS 可用时 web 可导入）。

OPFS 目录（origin 级，root = kirimemo/）：

    settings.json                                   # 4 个小键值 Store 合一的 KV JSON
    content/index.json
    content/packages/<sanitizedHash>/{repo.snapshot.json,package.json[,signature.json]}
    state/version.json
    state/<sanitizedContentHash>/session.json
    logs/kirimemo.log（+ .1）
    kernel-override.js / kernel-override.failed

验证（真实 Chromium headless + 本地 HTTP，通过 CDP 直接读 OPFS）：

- 启动后 OPFS 出现 state/version.json、state/<bundledHash>/session.json、
  settings.json（含 kiri.core.config）、content/index.json；localStorage 为空。
- 打开 settings 的 diagnostics.persistentLog 后刷新：logs/kirimemo.log 出现， 12
  行带时间戳日志，刷新后仍在；localStorage 仍为空。
- 放入第二个内容包并 active=external hash 后刷新：controller 从 OPFS 读取并创建
  state/<externalHash>/session.json；再切回 bundled 后刷新：**两个 hash 的
  session.json 同时保留**，active 恢复 bundled。
- 顺带修复：native/web 的 SessionStateStore.write 原来会删除其它 contentHash
  的存档 （单单元集时代的设计），与多单元集“进度各自保留”冲突；现已改为按 hash
  隔离保留 （SharedPreferences/InMemory/OPFS 三处 + 对应测试断言）。
- dart analyze lib test → No issues；flutter test → 416 passed / 2 skipped；
  flutter build web --release → 通过；bundle 中确认 DecompressionStream/gzip/
  content/index.json/logs/kirimemo.log 等标记未被 tree-shake。

已知限制（按用户要求本轮不写测试、不做旧数据迁移）：

1. OPFS 需要安全上下文（HTTPS / localhost / 127.0.0.1）；否则 available=false，
   全部 web 存储不可用（不降级
   localStorage/IndexedDB），页面会提示/降级内存日志。
2. 未在 Safari/Firefox 实机验证（仅 Chromium）；FileHandle.move 在非 Chromium
   走直接写回退；无跨标签页锁（后写者胜）。
3. 未做 localStorage → OPFS 迁移：过去 web 的进度/设置不会被读取（也未删除）。
4. 未写测试（按用户要求）；用 Chromium headless
   冒烟覆盖了启动/日志/切包/保留进度。
5. web 内核覆盖脚本仅落盘，Web 桥不消费；签名仍只存不验；每包独立 LearningConfig
   未做。

### 11.2.6 收藏夹（2026-11-16）

之前只有 FavoriteStore（按 contentHash 存
ident）和复习页的收藏按钮，首页快捷入口 「收藏夹」是 `_pending`
占位，用户没有地方查看/管理收藏。

实现（KiriMemo）：

- 新增 lib/pages/favorites_page.dart：
  - FavoritesPage + 可测试的 FavoritesFacade 接口 + CoreFavoritesFacade 适配器
    （页面只依赖 facade，widget test 注入 fake，不启动内核/存储）；
  - AppBar「收藏夹」+「<单元集名> · N 条收藏」+ 刷新；
  - 搜索：text / note / translation / ident（大小写不敏感）；
  - 列表：text 主文案、note · translation 副文案、due/fresh/learned 状态 chip、
    星形取消收藏；点行打开底部详情（完整文本/笔记/翻译/状态/下次复习/间隔/ident，
    详情内也可取消收藏）；
  - 收藏 ident 不在当前 overview entries 时显示兜底行（ident +「条目未在当前
    加载列表」），仍可取消；
  - 空态（无收藏 / overview 未加载或失败可重试 / 内核未就绪）、下拉刷新；
  - 切换单元集（repoContentHash 变化）后自动清空旧命名空间并重载新包收藏，
    标题同步显示当前单元集。
- 首页 study_page.dart 的 _QuickActions「收藏夹」改为 push FavoritesPage；
- CoreController.refreshOverview({int?
  limit})：收藏夹等需要覆盖全部已学条目的页面 可按 limit 加载 entries（默认仍是
  500），进行中请求的补刷保留最新 limit；
- 收藏存储继续走 FavoriteStore：native =
  shared_preferences（kiri.client.favorites）， web = OPFS settings.json；按
  contentHash 隔离，不参与排程/判分、不上传、无云同步。
- 文档：docs/CORE_INTEGRATION.md 新增「收藏夹（客户端本地设施）」小节并更新
  refreshOverview(limit)；README 能力列表补充。

测试：test/favorites_page_test.dart 新增 11 个 widget test（fake
facade）——空态、 列表渲染、搜索、详情、列表/详情取消收藏、缺失 entry
兜底、错误重试、切换单元集 重载、内核未就绪、无 controller；全量 flutter test →
416 passed / 2 skipped， dart analyze → No issues，flutter build web --release
通过。

已知限制：

1. 没有「进入该条目复习」的跳转：内核目前没有按 ident 开始单条复习的 API；
2. 管理页/复习页未额外加入口（首页快捷入口 + 复习页收藏按钮已够用）；
3. 删除/重装内容包后，旧 contentHash 的收藏仍留在本地（重新导入同一包可恢复，
   不自动清理）；
4. CoreFavoritesFacade 的 refreshOverview(limit) 透传没有单独单测（页面测试用
   fake facade；现有 controller 测试覆盖 refreshOverview 基础路径）。

### 11.2.7 附带资料（materials，2026-11-16）

需求：附带资料是独立可阅读文件（本轮只支持 .md / .txt），随内容包分发；单元通过
特殊键 ref 引用材料的一段区间。用户既能在材料阅读器里看到引用（划线/高亮），
也能在 SRS 复习单元时看到该单元的引用。

数据模型（core）：

- RepoSnapshot 新增可选 materials: Record<string, {mime,text,meta?}>； mime 只能
  text/markdown（.md）或 text/plain（.txt）；单文件 ≤2MiB、总 ≤16MiB；
- formatVersion 仍为 2；只有非空 materials 才纳入 contentHash，老内容包指纹不变
  （已用改动前实现交叉验证 sha256:f5e66b…a112 逐字节一致）；空 materials
  归一为无字段；
- 仓库 v2 源目录新增 materials/（materials/教材.txt）；from_v2/to_v2、deno_store
  （新增 writeV2RepoDir）、opfs_store source 布局、repo:pack、.heur envelope
  全部携带；
- payload 保留键 ref，支持三种写法： · "[133:35~135:39,155:22~156:99]@教材.txt"
  · ["[…]@教材.txt", "[…]@注释.md"] · {material, ranges:[…], meta?} 区间行/列
  1-based、行按 （兼容 ）、列按 UTF-16 code unit、半开 [start,end)； @ 兼容全角
  ＠；材料名禁止 @ , ~ [ ] / \；支持多区间/跨行/多材料。
- 新增 repo/materials.ts：解析/校验/行列表↔offset；运行时坏 ref 跳过并给
  warning， 安装内容包时严格校验（inspectRepo 非法 → BAD_REPO）；
- bridge 新增 materialIndex(repoJson)（材料列表 +
  units[{ident,refs,ranges,startOffset,…}]
  - warnings）、materialText(repoJson,name)；state(handle) 增加
    materials（当前原子 refs）；inspectRepo 增加
    materialCount/refCount。协议仍为 v1，纯增量。

KiriMemo：

- CoreMaterialInfo/Range/Position/Refs/Unit/Index/Text 模型 +
  CoreState.materials； CoreBridge/native/web/Traced 增加
  materialIndex/materialText；controller 懒加载/ 缓存（切换内容包、initialize
  清缓存）；
- 新增 MaterialSource 抽象 + MaterialsPage（材料库：名称/mime/大小/被引用 unit
  数、 刷新/空态/错误/warnings）与
  MaterialReaderPage（纯文本阅读、引用区间高亮合并、
  点击高亮看引用单元、从复习页带 ref 打开默认「引用片段 ±2 行」、全文/搜索）；
- 复习页顶栏「附带资料」入口（currentMaterialRefs 非空时）→ 底部弹层列 refs →
  打开阅读器聚焦；首页快捷入口「附带资料」→ 材料库；
- markdown 本轮按纯文本展示（不渲染）；「去复习该单元」与逐行预览未做。

验证：

- core：check/lint/fmt 通过，deno task test → 613 passed；真实内容包（cngk +
  materials/教材.txt + 单元 ref）inspectRepo materialCount=1/refCount=1；
  materialIndex 返回 2 个区间（offset 0–3、7–14）；materialText 返回原文；
  createSession 后 state.materials 与 state(handle).materials 一致；
  materialText 不存在 → BAD_REPO；
- KiriMemo：dart analyze → No issues；flutter test → 304 passed / 2 skipped
  （新增 32）；flutter build web --release 通过；
- 真实浏览器冒烟（Chromium headless + CDP + OPFS）：把上述 materials 包写入 OPFS
  content/packages 并 active 后刷新，KiriMemo 成功初始化并把会话落到该包
  state/<hash>/session.json（同时保留内置包状态）；页面内 HeurAMS.materialIndex/
  materialText 返回材料列表与全文；localStorage 为空；
- 桥产物已同步：294,140 B / sha256 cc73420b…93e6（build/kiri 与 KiriMemo assets
  一致）。

已知限制：

1. 只支持 .md/.txt 内嵌文本；图片/PDF/音频与包内二进制 materials/ 目录、外部 src
   留待后续（结构预留扩展）；
2. markdown 不渲染、按原文纯文本显示；
3. 阅读器搜索跳转是按文本比例的近似滚动，非像素级定位；阅读位置/搜索不持久化；
4. 引用高亮浮层只展示引用单元，暂不能从材料跳回该单元开始复习（内核无按 ident
   进入复习的 API）；
5. 材料全文随 repo snapshot 进内存/桥，超大教材（接近 16MiB 上限）在 QuickJS 下
   会有明显内存/传输成本，后续可改按需从内容包 store 读取；
6. 无作者编辑/区间预览工具；暂无「材料引用」的 UI 编辑入口。

### 11.2.8 自我测试（自评抽样估算，2026-11-16）

需求：学习百词斩的“抽样估算掌握量”，但材料不是英语单词，因此不做客观对错，
只给用户「记住了 / 没记住」自评；与 SRS 完全独立。用户确认规则：

- 从当前单元集全部单元中**均匀随机、不放回**抽题；
- 每题固定 **8 秒**倒计时；只有「记住了 /
  没记住」；超时自动记「没记住」并下一题；
- 「没记住」/超时都算未掌握；不显示答案、不做对错校验、不读不写 SRS；
- 最少抽样数 minSamples = min(N, max(40, ceil(N*0.2)))（N=950 → 190）； 答满
  minSamples 前「结束测试」禁用，答满后可随时结束；全部答完自动结束；
- 结果按 M = N * k / n 估算掌握量，并给 95% 近似区间 se = sqrt(p(1-p)/n *
  (N-n)/(N-1))，clip(p ± 1.96·se) × N；n=N 时精确；
- 不保存历史、不收藏、不建错题体系；结果页只列出没记住的单元文本。

实现（KiriMemo）：

- 新增 lib/core/self_test.dart（纯逻辑，可单测）： selfTestMinSamples /
  selfTestShuffle（Fisher–Yates 不放回）/ selfTestEstimate
  （含边界：N=0、n=0、k=0、k=n、n=N、越界输入夹取；区间恒在 [0,N]）；
- 新增 lib/pages/self_test_page.dart（入口说明 / 答题 / 结果三态）：
  - 数据来自 controller.entries（只读 ident/text），不足时
    refreshOverview(limit: max(500, entryCount))；
  - 8 秒环形倒计时 + 剩余秒数；点「记住了/没记住」立即下一题；超时自动
    「没记住」；后台暂停/回前台继续；dispose 取消 Timer；
  - 进度显示 已答 n / 最少 minSamples；答满前结束按钮禁用并提示还差多少；
    答满后可结束；退出未完成有确认弹窗；
  - 结果页：估算掌握量（取整）/百分比/样本 n/记住 k/95% 区间（n=N 显示精确）/
    没记住的单元列表/再测一次/返回；
- 首页 study_page.dart 快捷入口「自我测试」由 _pending 改为 push SelfTestPage；
- 文档：docs/CORE_INTEGRATION.md 新增 §9.6；README 能力列表补充。

验证：

- dart analyze lib test → No issues；flutter test → 304 passed / 2 skipped
  （新增 27：14 个纯逻辑 + 13 个页面）；flutter build web --release 通过；
- 逻辑测试覆盖：minSamples 公式（N=1/39/40/41/100/950）、随机排列不重复、
  估算公式/区间/全量精确/边界不崩；
- 页面测试覆盖：开始、记住/没记住、8 秒超时、结束按钮门槛、答满可结束、
  全部答完自动结果、结果数字/没记住列表、再测一次、空内容包/加载错误。

已知限制：

1. 结果完全是**用户自评**，不是客观正确率；文案用「自我评估掌握量」；
2. 95% 区间是正态近似（含有限总体校正），小样本或 p 接近 0/1 时较粗； n=N
   才是精确值；
3. 不保存历史/趋势、不收藏、不建错题本；退出结果即丢；
4. 抽样是均匀随机，不分层（用户明确暂不考虑 SRS/分层）；
   “提前结束偏差”按用户要求暂不处理；
5. CoreSelfTestSource 的 controller 适配路径没有单独单测（页面测试用注入
   entries/source；适配与收藏夹 facade 同构）；首页快捷入口导航只有一行 push。

### 11.2.9 平台能力收口（2026-11-16 第二批）

在 §11.2.3~11.2.8 基础上继续完成“日常可用/可迁移/可生产内容”的平台能力。用户明确
暂不做签名验签、内核正确性/性能收尾、云同步与真机 E2E；本地 git 接受提交、不
push。

#### 11.2.9.1 每单元集独立 LearningConfig + native 会话文件化

- 配置：全局默认 kiri.core.config + 每包覆盖 kiri.core.config.packages（JSON map
  contentHash→configJson）；CoreConfigStore 新增
  loadForPackage/loadPackageOverride/
  savePackageOverride/clearPackageOverride/loadPackageOverrides（SharedPreferences/
  OPFS/InMemory 三实现）。
- CoreController：initialize 用 loadForPackage(当前
  hash)；保存配置时当前包有覆盖写 覆盖层，否则写全局；新增
  hasPackageConfigOverride / setPackageConfigOverride /
  clearPackageConfigOverride /
  export/importPackageConfigOverrides；开启独立配置不重建， 关闭或导入后
  resolved 变化时保留 algodata 重建；切包自然按新包配置重建。
- 新增
  package_config_page.dart：当前单元集指纹、跟随全局/独立配置开关、清除覆盖、
  resolved 摘要与 JSON（设置页入口由 Lead 接线）。
- native 会话：新增 FileSessionStateStore（appSupport/state/version.json +
  state/<sanitizedHash>/session.json，tmp+rename 原子写、按 hash 隔离）；旧
  SharedPreferences kiri.core.state.*
  首次启动逐条迁移，全部成功后才删旧键/写版本， 失败保留可重试。web OPFS
  不变，未引入 SQLite。

#### 11.2.9.2 导出/导入 Wizard + 备份格式

- 单文件 gzip(JSON)：format=kirimemo-backup、formatVersion=1；manifest（时间/
  app/core 版本/active/统计/标题备注）+
  global（coreConfig/packageConfigOverrides/ clientSettings/日志可选）+
  packages（state/favorites/overrideConfig/可选包本体）。
- 导出向导：树形多选（全局三节点 +
  每个单元集下学习状态/收藏/每包配置/内容包本体；
  三态父复选框/全选/仅当前单元集）→ 打包元数据页 → 保存 → 完成页。
- 导入向导：打开文件 → 全量校验/树预览（冲突/缺失包）→ 冲突策略（覆盖/跳过/合并
  本机优先）+ 是否切换 active（默认不切换）→ 元数据确认 →
  执行（部分失败逆序回滚）。
- gzip/文件读写条件导入：native GZipCodec + file_selector/path_provider；web
  Compression/DecompressionStream + Blob 下载。上限压缩后 64MiB/解压后 256MiB。
- 限制：内容包签名导出为预留字段（store 无读签名 API）；日志可导出但不自动导入；
  导入后 active 只写 index，重启生效；自测历史字段预留未实现。

#### 11.2.9.3 作者工具 CLI（uv 风格）

- 统一入口 deno task repo -- <subcommand>（旧 repo:pack/convert/review 保留）。
- 全局：-C/--directory、-q、-v、--json、--no-color、-V、-h。
- 命令：init（最小 repo v2
  模板/非空保护）、lint（TOML/ident/payload/materials/ref 语法与越界/eval
  遗留/contentHash，file:line 诊断，--strict）、inspect（统计/hash/
  包大小）、pack（复用 pack，含
  --envelope/--version/--sign-key）、preview（单文件 HTML 报告 + 可选只读 HTTP
  服务，单元/材料全文/ref 高亮/双向跳转）。
- 新增 repo/cli.ts、lint.ts、preview.ts、cli_test.ts、AUTHORING.md；deno.json +
  repo task；README/FORMAT 链接。测试 634（+21）。

#### 11.2.9.4 本地通知

- ClientSettings 增加
  NotificationSettings（enabled/hour/minute/onlyWhenDue，默认
  off/20:00/仅到期）；旧文档缺段回退默认。
- notification_service.dart + 条件 io/stub：flutter_local_notifications +
  timezone + flutter_timezone；Android/iOS/Linux/macOS 本地通知，web
  明确不支持；Android POST_NOTIFICATIONS/通知 channel/desugar/receiver，iOS
  delegate。
- notification_scheduler.dart 纯逻辑（未来 14
  天、仅到期过滤、文案）；notification_ coordinator.dart 由
  settings+overview.load 排程，无 overview 时 dataUnavailable 且 不清旧计划。
- notification_settings_page.dart：开关/时间/仅到期/权限/测试/不支持说明；保存时同步
  排程。Lead 接线：设置“通知”分类入口；main 内核就绪后、app_shell overview
  刷新后 调用 NotificationCoordinator().sync(overview:)。
- 限制：最多排 14 天，需应用启动/刷新时重排；真机权限/投递、Linux D-Bus、iOS
  出包 未实测；Windows 暂不支持。

验证：

- core：check/lint/fmt 全绿，deno task test 634 passed；CLI
  init→lint→inspect→pack 链路与 lint 负例测试通过。
- KiriMemo：dart analyze 无问题，flutter test 416 passed / 2 skipped，flutter
  build web --release 通过，flutter build apk --debug
  通过（通知依赖/manifest/desugar）。
- 新增测试：core +21；Kiri
  +43（配置/会话文件）+37（备份）+32（通知）；其余为前序。
- 桥产物未变：294,140 B / sha256 cc73420b…93e6。

### 11.3 明确遗留（未在本次修复）

- ~~cloze 产品语义（§5.5）~~：2026-11-20 已收口（单空回退文本输入、多空 bank
  为答案多重集合、占用按值次数、`materializerVersion = 2`、TUI/Web 点选 + 跨端
  conformance）。收口细节见 §5.5「收口记录」。
- KiriMemo 真机/模拟器 smoke 未做（本次只做 Dart 测试、Dart analyze 与内核 JS
  探针）。
- §5.9 剩余快照/路由校验缺口：Procession.route/name、Router.state 枚举与
  processions⊆atoms、重复 ident、Atom.revise 幂等、`#finishAtom` 物化原子性。
- §5.10 其余 R 项：R4 远端 body 上限、R5 pack_cli 覆盖语义、R6 Windows 路径、R9
  SM-15M/QuickJS 性能、R10 ts-fsrs 版本策略与 import map、R12 SM-15M
  历史字段校验、R14 infra 死代码/xxh32 测试、R17 web 状态码与浏览器 E2E、R19
  bridge sessions 回收、R22 overview 全量展开。
- expander 隔离的性能代价：950 条全量展开约 23.6ms → 97.1ms（约 2.8x，Deno
  桌面；QuickJS 会更明显）。正确性优先，后续可考虑脏标记或环境快照优化。
- KiriMemo web 分支（dart:js_interop）不在 dart analyze 覆盖内，未验证。

### 11.4 2026-11-20 增量：cloze 语义收口 + materializerVersion + 跨端 conformance

本节只记录本次**增量**（不改写前文历史结论）：

- 新增 `puzzles/bank.ts`：单空回退/多空点选/占用按值次数的唯一语义实现；
- `PuzzleInstance.materializerVersion = 2`（`ir.ts`），进入 IR 校验；
  `LearningMachine.fromSnapshot()` 对旧冻结题面按 `(seed, 题 id)` 确定性重建；
- legacy cloze：单空不生成 bank；多空 bank 保留重复答案；IR 校验拒绝单空 bank
  与数量不符；
- TUI：多空词库数字选词 + Backspace 撤回；单空/无 bank 文本输入；
- Web：主渲染器词库点选 + 点空位清空；单空/无 bank 文本输入；`hasClozeBank`
  用于页面提示；
- `conformance/`：真实 IR fixture（单空/多空/重复答案/带 materials）
  + TUI/Web 同批断言 + 生成器（fixture 可被 KiriMemo 复用）；
- 验证：`deno task check/lint/fmt:check` 全绿，`deno task test` 通过； bridge
  协议 schema 已由并行任务登记 `materializerVersion`；
- 文档：`puzzles/README.md`、`web/README.md`、根 README、本 HANDOVER
  §5.5/§11.3、 `docs/handover/03-machine-puzzles.md` 增补。

### 11.5 改动状态与提交建议

用户明确：本地 git 即可，不
push。本次所有源码/测试/文档改动已在两个仓库本地提交：

- heurams-core：feat(core): add materials, authoring CLI, inspectRepo and
  data-layer fixes
- KiriMemo：feat(kiri): multi-unit sets, OPFS storage, materials, favorites,
  self-test, backup and notifications

提交前已跑：core deno task check && lint && fmt:check && test（634 passed）；
KiriMemo flutter test（416 passed / 2 skipped）、dart analyze lib test 无问题、
flutter build web --release、flutter build apk --debug。桥产物与 KiriMemo assets
sha 一致（294,140 B / cc73420b…93e6）。

未提交：core 仓库根目录 bench/（32MB 基准脚本/样本/QuickJS tarball，历史遗留的
未跟踪目录，不属于本次改动，保持不提交）。KiriMemo 工作区已 clean。

后续提交建议：按功能主题继续拆分（每包配置/备份/通知可各成一个 commit），提交前
先跑 CI 等价命令；改内核后必须 deno task bridge:build + tool/sync_core.sh， 保证
assets/core/heurams-core.js 与内核一致。

---

## 结语

内核本身的设计质量较高：分层清晰、状态可序列化、测试密度大（core 545 / KiriMemo
131），大部分「半成品」集中在最近 48
小时的跨端联动上，而不是核心逻辑缺失。接手的关键不是重写，而是：

1. 先修 P0 数据落盘（否则 KiriMemo 的学习进度没有意义）；
2. 用「真实 IR + 真实内容包」补齐回归测试与真机 smoke，替代当前的假 IR/预置
   algodata 测试；
3. ~~对 cloze 词库与阶段进度做一次产品决策并跨仓收口~~（cloze 已于 2026-11-20
   收口；阶段进度按真实 stage* 字段继续对齐）；
4. 最后统一文档与工程卫生，把「已知边界」变成「明确约束」。

祝接手顺利。
