# 03 · machine + puzzles 深读交接报告


> ⚠️ 历史快照（2026-11-14 前后）：本文的 HEAD/测试数/行为可能已变化；当前状态以 README.md、AGENTS.md 与 tools/features.toml 为准。

> 读者：接手 HeurAMS Core 的 Lead
> 范围：`src/heurams/machine/`（1577 行源码 + 1906 行测试）、`src/heurams/puzzles/`（5303 行源码/文档 + 2753 行测试），含 `puzzles/README.md`
> 基线：git `4ae4d87`（2026-11-14 21:28，工作区 clean）
> 验证：`cd src/heurams && deno test --allow-read --allow-write machine/ puzzles/` → **145 passed / 0 failed**（本次实跑）
> 说明：本报告只读源码；所有结论附 `file:line`，无法从代码确认的明确写“未验证”。
> **2026-11-20 增量**：§8.2（cloze 词库跨端未收口）与 §8.3（单空题泄题）已收口，见文末 §12；正文保留交接时（`4ae4d87`）的历史结论。

---

## 0. TL;DR（先看这一段）

1. **machine 是纯内存、可快照的调度内核**：Router（三层队列）→ Procession（单阶段队列）→ Expander（单原子谜题计划）→ LearningMachine（驱动/评分/恢复）。所有状态都能进 `MachineSnapshot`，恢复不重新随机（`machine/types.ts:61-93`、`machine/machine.ts:144-225`）。
2. **puzzles 是“宿主侧物化 + 声明式 IR”**：legacy `__origin__` 三型（recognition/cloze/mcq）与 Lisp DSL 都在 core 里物化成 `PuzzleInstance`；前端只渲染 `view`、提交 `PuzzleInteraction`，`gradePuzzle()` 是唯一权威判分（`puzzles/README.md:10-16`、`puzzles/ir.ts:277-292`、`puzzles/grade.ts:20-55`）。
3. **最新三个提交是 cloze 交互收口**（`799e651` 词库 → `6b2c94f` 去标题 → `4ae4d87` 词库只留答案 + machine 暴露阶段进度）。TL;DR：**cloze 词库现在只包含答案词**（`puzzles/legacy.ts:201-202`），因此单空题等价于“一个选项的选词题”，这是有意的取舍但值得 Lead 确认。
4. **近期线有半成品/跨端契约未收口**：IR 新增 `cloze.bank` 但 TUI/Web 参考前端都没实现（`puzzles/tui/render.ts:510-534`、`web/renderer.ts:539-570` 均未引用 bank）；KiriMemo 已实现 bank + stage，并在客户端自建 `kCorePuzzleBankVersion=2` 来丢弃旧冻结题面（`../KiriMemo/lib/core/core_state_store.dart:13-20`、`core_controller.dart:317-320`），**core 侧没有对应的题面物化版本号**。
5. **一个已复现的隐藏问题**：某原子在当前阶段没有任何可物化谜题时，Expander 会兜底成 `RECOGNITION_PLAN`，机器随后去物化 `Recognition`；若该 atom 没有 `puzzlesConfig.Recognition`，`LearningMachine.create/advance` 会直接抛 `PuzzleError`（我实测：`无法物化谜题 Recognition…`）。证据链：`machine/types.ts:28-31`、`machine/expander.ts:189-192`、`machine/machine.ts:410-411`、`puzzles/materialize.ts:108-120`。
6. **测试数量多、关键路径覆盖好，但“新东西”没测**：`processionPosition/stagePosition` 无测试；旧快照缺 `position.puzzle/seed` 的恢复路径无测试；IR 的枚举字段（role/open/size/tone…）根本没校验；`normalize` 的 collapse/lowercase 行为无测试。

---

## 1. 模块职责（一句话）

- **machine**：把“本次要复习哪些原子（selection）→ 分三层队列 → 每原子展开谜题计划 → 逐题评分/重排 → 最终 lock+revise”串成可中断、可恢复、可 JSON 序列化的学习会话，并提供会话持久化契约。
- **puzzles**：定义 UI 唯一消费的 Puzzle IR v1，把 legacy 配置与 Lisp 源码在宿主侧物化为 IR，提供权威判分、确定性随机，以及一个只认 IR 的 TUI 参考前端。

---

## 2. 文件清单（行数 / 作用）

### 2.1 `src/heurams/machine/`（源码 1577，测试 1906）

| 文件 | 行数 | 作用 |
| --- | ---: | --- |
| `types.ts` | 101 | 快照类型（MachineSnapshot/RouterSnapshot/ProcessionSnapshot/ExpanderSnapshot）、`PuzzlePlan`、`RECOGNITION_PLAN`、`MachineError`（`types.ts:19-101`） |
| `states.ts` | 35 | 三套状态字符串常量；刻意保持经典取值 `quick_review` 等以兼容数据/日志（`states.ts:1-35`） |
| `router.ts` | 170 | 全局阶段路由：按 new/old 切 quick_review / recognition / final_review 三层，全部走完做一次幂等 finalize（`router.ts:43-146`） |
| `procession.ts` | 134 | 单阶段队列 + 游标；失败原子 append 回队尾；快照只存 ident（`procession.ts:39-133`） |
| `expander.ts` | 243 | 单原子谜题计划展开（整数=强制次数，小数=概率）、逐题游标、每题最低分、exammode→retronly、快照（`expander.ts:26-242`） |
| `machine.ts` | 522 | `LearningMachine`：驱动三层状态机、评分/重排/收尾、物化当前题、快照/恢复、进度；`ADVANCE_RATING=4`（`machine.ts:55-522`） |
| `selection.ts` | 149 | 会话开始前纯函数选材：due/fresh/notDue + `scheduledNew`（经典 35）与 include 开关（`selection.ts:31-148`） |
| `session_store.ts` | 207 | StoredSession（machine 快照 + atomIdents）结构校验、内存实现；Deno/OPFS 实现在 repo 层（`session_store.ts:24-207`） |
| `mod.ts` | 16 | 统一导出（`machine/mod.ts:9-16`） |
| `machine_test.ts` | 720 | Expander/Procession/Router/Machine/快照恢复/端到端（21 个 test） |
| `selection_test.ts` | 292 | 分类、上限、开关、纯函数性（17 个 test） |
| `session_store_test.ts` | 894 | 机器层契约 + Deno store + OPFS store 三层测试（32 个 test，跨层 import repo） |

### 2.2 `src/heurams/puzzles/`（源码/文档 5303，测试 2753）

| 文件 | 行数 | 作用 |
| --- | ---: | --- |
| `ir.ts` | 613 | Puzzle IR v1 的唯一契约：ViewNode 原语（16 种）、grading/interaction/outcome、实例校验、capabilities 计算（`ir.ts:25-613`） |
| `grade.ts` | 111 | 权威判分：self 直接取 rating；auto 按 expected/normalize 比对，全对→correct，否则 wrong（`grade.ts:19-110`） |
| `materialize.ts` | 120 | 物化分发器：legacy 表（`__origin__`）→ legacy 适配器；字符串/计划名→Lisp 源；补 id/seed/needs/capabilities 并 assert（`materialize.ts:48-120`） |
| `legacy.ts` | 686 | 经典三型→IR：recognition（自评）、cloze（按分隔符挖空+词库）、mcq（mapping 抽题+干扰项）；字段读取器统一校验并记录 needs（`legacy.ts:33-686`） |
| `lisp.ts` | 1769 | Lispite 谜题 DSL 编译器：一个顶层 `(puzzle VIEW GRADING [DATA])`、视图/判分原语、宿主绑定、Proxy 记录 needs、预算/错误包装、确定性（`lisp.ts:1-1769`） |
| `library.ts` | 59 | 谜题名→源码的内存索引；重名/空源码报错（`library.ts:12-58`） |
| `rng.ts` | 49 | 会话 seed 生成；xmur3+mulberry32 的 `createDeterministicRandom(seed)`（`rng.ts:16-48`） |
| `tui/terminal.ts` | 93 | TuiTerminal 接口 + DenoTerminal（唯一直接碰 stdin/stdout 的地方）（`tui/terminal.ts:18-92`） |
| `tui/render.ts` | 876 | ViewNode→终端行：组件提取、reveal 展开、语义样式、中文宽度折行、反馈/状态行、未知节点降级（`tui/render.ts:47-876`） |
| `tui/controller.ts` | 667 | 通用键盘状态机：焦点/输入/选择/自评/提交，调用 `gradePuzzle`；raw mode 管理（`tui/controller.ts:46-667`） |
| `tui/mod.ts` | 22 | 导出（`tui/mod.ts:20-22`） |
| `README.md` | 221 | 架构、IR 原语、Lisp DSL、machine 集成、兼容旧仓库、TUI/demo、前端接入清单、状态/TODO（`README.md:1-221`） |
| `legacy_test.ts` | 779 | 三型视图/判分/needs/capabilities、cloze 挖空/词库、mcq 抽题、随机确定性、字段校验（22 个 test） |
| `lisp_test.ts` | 746 | 全原语、needs/Proxy、随机、确定性、错误/预算/状态隔离（24 个 test） |
| `materialize_test.ts` | 433 | legacy→IR、Lisp 新题型→IR、machine 集成、快照题面不变、grade 边界、rng、IR JsonValue（10 个 test） |
| `tui/tui_test.ts` | 795 | FakeTerminal 注入按键：三型真实 IR、焦点/编辑/选择、h/r/q/Ctrl-C、autoInteraction、降级、中文折行（19 个 test） |

> 说明：puzzles 目录没有独立的 `ir_test.ts` / `grade_test.ts` / `library_test.ts`，这些文件的覆盖分散在上述集成测试里（见 §7）。

---

## 3. 关键类型 / 接口 / 函数签名与调用关系

### 3.1 machine 公共接口（精简）

```ts
// types.ts
type PuzzlePlan = { puzzleType: string; alia: string };            // types.ts:20-25
const RECOGNITION_PLAN = { puzzleType: "recognition", alia: "Recognition" }; // types.ts:28-31
type MachineSnapshot = {
  formatVersion: 1;
  router: RouterSnapshot;
  position: { procession: number; atom: string|null; expander: ExpanderSnapshot|null;
              puzzle?: PuzzleInstance|null };
  runtime: Record<string, AtomRuntime>;
  repoContentHash: string|null;
  seed?: string;
};                                                                  // types.ts:61-93
class MachineError extends Error {}

// router.ts
class Router {
  static create(atoms: readonly SchedulableAtom[]): Router;        // :44
  static fromSnapshot(s: RouterSnapshot, atomsById: ReadonlyMap<string, SchedulableAtom>): Router; // :69
  currentProcession(): Procession | null;                          // :105
  get isFinished/finalized: boolean; snapshot(): RouterSnapshot;   // :118-135
}

// procession.ts
class Procession {
  static create(atoms: SchedulableAtom[], route: RouterStateType, name?: string): Procession; // :40
  static fromSnapshot(s: ProcessionSnapshot, atoms: SchedulableAtom[]): Procession;            // :55
  get currentAtom/remaining/totalLength/isFinished; forward(step=1): boolean; append(atom?): void;
  snapshot(): ProcessionSnapshot;                                  // :79-133
}

// expander.ts
class Expander {
  static create(atom: SchedulableAtom, route: RouterStateType, random=()=>number): Expander; // :111
  static fromSnapshot(atom: SchedulableAtom, s: ExpanderSnapshot): Expander;                  // :128
  get currentPuzzle(): PuzzlePlan; report(rating: number): void; forward(step=1): void;
  get quality(): number; get isFinishedPuzzles(): boolean; snapshot(): ExpanderSnapshot;      // :189-242
}

// machine.ts
class LearningMachine {
  static create(atoms: readonly SchedulableAtom[], options?: LearningMachineOptions): LearningMachine; // :122
  static fromSnapshot(s: MachineSnapshot, atomsById: ReadonlyMap<string, SchedulableAtom>,
                      options?: LearningMachineOptions): LearningMachine;                     // :144
  get state/isFinished/procession/atom/expander/puzzle/puzzlePlan/progress;                  // :227-290
  report(rating: number): void;                                                              // :298
  reportInteraction(interaction: PuzzleInteraction): PuzzleOutcome;                          // :332
  snapshot(): MachineSnapshot;                                                               // :343
}

// selection.ts
function selectAtoms<T extends SelectableAtom>(atoms: readonly T[], options?: SelectionOptions): SelectionResult<T>; // :99

// session_store.ts
type StoredSession = { formatVersion: 1; atomIdents: string[]; machine: MachineSnapshot };   // :32-39
function createStoredSession(machine: MachineSnapshot, idents: readonly string[]): StoredSession; // :64
function assertStoredSession(value: unknown): asserts value is StoredSession;                // :85
class MemorySessionStore implements SessionStore { load/save/clear }                         // :106-130
```

### 3.2 puzzles 公共接口（精简）

```ts
// ir.ts
const PUZZLE_IR_VERSION = 1 as const;                               // :26
type ViewNode = text|heading|column|row|grid|divider|progress|cloze|choices|input|
                self-rate|reveal|actions|button|annotation|tags;    // :208-225
type PuzzleGrading = { mode:"auto"; expected; normalize?; rating:{correct,wrong} } | { mode:"self" };
type PuzzleInteraction = { mode:"auto"; values } | { mode:"self"; rating };
type PuzzleOutcome = { correct: boolean|null; rating: Rating; details? };
type PuzzleInstance = { irVersion:1; id; kind; seed; needs; data; view; grading; capabilities };
function assertPuzzleInstance(v: unknown): asserts v is PuzzleInstance;   // :324
function puzzleCapabilities(view: ViewNode): ViewNodeType[];            // :379

// grade.ts
function gradePuzzle(instance: PuzzleInstance, interaction: PuzzleInteraction): PuzzleOutcome; // :20

// materialize.ts
function materializePuzzle(options: MaterializePuzzleOptions): PuzzleInstance; // :49

// legacy.ts
function isLegacyPuzzleDefinition(v: JsonValue|undefined): v is JsonObject;    // :69
function materializeLegacyPuzzle(ctx: LegacyPuzzleContext): LegacyPuzzleResult; // :76

// lisp.ts
function materializeLispPuzzle(source: PuzzleSource, ctx: LispPuzzleContext): LispPuzzleResult; // :195
const DEFAULT_LISP_PUZZLE_BUDGET = { steps: 200_000, ms: 2_000 };               // :156-159

// library.ts / rng.ts
class PuzzleLibrary { static fromSources(...); has(); get(); names(); size }
function createSeed(): string; function createDeterministicRandom(seed: string): () => number;

// tui
async function runPuzzleTui(instance: PuzzleInstance, options: PuzzleTuiOptions): Promise<PuzzleTuiResult>; // controller.ts:69
function collectViewComponents(view, options?): ViewComponent[];                 // render.ts:103
function renderPuzzleFrame(instance, state): string;                            // render.ts:306
```

### 3.3 调用关系（生产代码）

```
repo/session.ts, repo/review_demo.ts, bridge/main.ts, web/*
        └── LearningMachine.create / fromSnapshot
                ├── Router.create / fromSnapshot
                │       └── Procession.create / fromSnapshot
                ├── Expander.create / fromSnapshot        (计划来自 atom.orbital.routes)
                ├── materializePuzzle()                   (puzzles/materialize.ts)
                │       ├── materializeLegacyPuzzle()     (legacy __origin__)
                │       └── materializeLispPuzzle()       (PuzzleLibrary → Lispite)
                ├── gradePuzzle()                         (reportInteraction 内部)
                └── Router.#finalize → atom.lock(true) + atom.revise()
```

- machine → puzzles 的四个生产依赖点：`machine.ts:35`（grade）、`36-44`（ir/library/materialize/rng）。
- puzzles 的生产代码**不反向 import machine**；唯一跨层 import 在测试 `puzzles/materialize_test.ts:16`（测试侧，不影响生产依赖方向）。
- TUI 只依赖 IR + grade（`tui/controller.ts:26-41`），不依赖 machine，可独立作为 IR 参考前端。
- 外部使用方：`repo/session.ts:14-20`、`repo/review_demo.ts:21-24`、`bridge/main.ts:39-65`、`web/repo_controller.ts:10-12`、`web/showcase_controller.ts:10`、`config/*` 与 `efficiency/*` 只依赖 `machine/selection.ts`。

---

## 4. 数据流与状态变化（输入→处理→输出）

### 4.1 一次复习会话

1. **选材**（可选）：`selectAtoms(atoms, opts)` 按 activated/isDue 分 due/fresh/notDue，输出 `selected = due + fresh.slice(0,scheduledNew) + (includeNotDue?notDue:[])`（`selection.ts:99-131`）。`scheduledNew` 只截断 fresh，分类数组不截断；默认 35（`selection.ts:81-82`）。
2. **建机**：`LearningMachine.create(atoms, opts)` → `Router.create` 把原子分成 old/new：
   - old（`isActivated()`）→ 队列 `quick_review` 名称“初始复习”；
   - new → 队列 `recognition` 名称“新记忆”；
   - 全体 → 队列 `final_review` 名称“总体复习”；
   - 空表则没有队列，直接 finalize（`router.ts:44-66`、`machine.ts:122-136`）。
3. **取当前题**：`#advance()` 取第一个未完成队列的当前原子，`Expander.create(atom, route, random)` 按 `atom.orbital.routes[route]` 展开计划（整数部分强制重复 N 次，小数部分按 `random() <= p` 出现；定义缺失则跳过）（`expander.ts:26-81`、`machine.ts:391-412`），再由 `materializePuzzle` 物化成 IR，id = `${atom.ident}:${processionIndex}:${expander.cursor}`（`machine.ts:415-439`）。
4. **UI 交互**：前端把 `PuzzleInteraction` 提交给 `machine.reportInteraction` → `gradePuzzle` 得 rating（`machine.ts:332-340`、`grade.ts:20-55`）。
5. **评分推进**：`report(rating)` 记录当前题最低分；`rating >= 4` 才 `expander.forward()`，否则停在原题（`machine.ts:298-325`、`machine.ts:56`）。
6. **原子收尾**：所有计划题答完 → `quality = min(5, minRatings)`。若原子未 locked：new 原子 `activate + lock + minimize(5)`；old 原子 `minimize(quality)`。quality ≤ 3 的原子 `procession.append()` 回队尾重来，然后 `forward(1)` 并 `#advance()`（`machine.ts:369-388`、`expander.ts:219-225`）。
7. **最终收尾**：所有队列完成后 `Router.currentProcession()` 调用一次 `#finalize`：lock 全部原子并 `revise()`（幂等）（`router.ts:105-146`）。
8. **写回**：`snapshot()` 给出纯 JsonValue；repo/session 层把 `machine.snapshot()` + `algodata` 持久化（`machine.ts:343-366`、`repo/session.ts:1-12`）。

### 4.2 快照 / 恢复

- 快照内容：`formatVersion=1`、router（state/finalized/atoms ident/processions）、position（当前队列下标、原子 ident、Expander 快照、**当前 PuzzleInstance**）、每个原子的 `runtime`（locked/minRate/newActivation）、`repoContentHash`、`seed`（`types.ts:61-93`、`machine.ts:343-366`）。
- 恢复：`assertSnapshotEnvelope`（版本/必备对象/runtime 形状）→ `Router.fromSnapshot` 按 ident 重新绑定原子 → `applyRuntimeFlags` 写回 runtime → 校验 position 与队列/atom 一致 → `Expander.fromSnapshot`（不重新展开、不消耗随机）→ 若 `position.puzzle` 存在则 `assertPuzzleInstance` 直接复用，否则按 `(seed, id)` 重新物化（`machine.ts:144-225`、`machine.ts:443-522`）。
- 题面冻结是“中断后题面/选项顺序/挖空位置完全不变”的关键（`machine/types.ts:69-75`、`puzzles/README.md:140-143`）。

### 4.3 物化数据流

```
atom.puzzlesConfig[alia]  (legacy object w/ __origin__ 或 string 引用)
   │ materializePuzzle (materialize.ts:49-82)
   ├─ legacy: materializeLegacyPuzzle(definition, atom.content, random(seed:id:legacy))
   │     └─ PuzzleDraft {view, grading, data?} + needs（puzzles.<alia>.<field>）
   └─ lisp:   PuzzleLibrary.get(name) → materializeLispPuzzle(source,
         {payload: atom.content, defaults, atom: {ident,route,attemptIndex}, random(seed:id:lisp:name)})
         └─ Lispite 解释一次 → (puzzle VIEW GRADING DATA) → draft + needs（payload.*/default.*/atom.*）
   → 补 irVersion/id/kind/seed/needs/data/view/grading/capabilities → assertPuzzleInstance
```

- legacy 的 needs 路径是 `puzzles.<alia>.<field>`（`legacy.ts:523-525`），另有 `payload.translation/note`（`legacy.ts:242-270`）。
- Lisp 的 needs 由递归 Proxy 在读取时记录，同路径只记首次，值做 JSON 快照（`lisp.ts:398-522`）。

### 4.4 TUI 数据流

`runPuzzleTui(instance, {terminal})` → 提取交互组件（input / cloze blank / choices / self-rate，顺序=视图遍历顺序）（`render.ts:103-172`）→ 逐键维护 values/choices/ratings/focus/revealOverride → Enter 时 `buildInteraction` → `gradePuzzle` → 进入 feedback 渲染 → 返回 `{interaction, outcome, aborted}`；中止时也尽力给 interaction/outcome，但 `aborted=true` 表示调用方不应回写调度（`controller.ts:69-75, 309-346`、`tui/mod.ts:7-15`）。

---

## 5. 重要不变量 / 约定 / 坑（接手必须知道）

### machine

1. **ADVANCE_RATING=4**：rating ≥ 4 才进入下一题；<4 重答当前题（`machine.ts:56, 314-324`）。`quality` 取整轮最低分且上限 5（`expander.ts:219-225`）。
2. **新原子首轮固定质量 5**：新原子在第一次收尾时 `activate + lock(true) + minimize(5)`，之后（含总体复习）因 `locked` 不再 minimize；old 原子才按 quality 写 minRate（`machine.ts:374-383`）。因此 **总体复习中 new 原子的答错不会改变其 minRate**，这是经典行为，不是 bug。
3. **quality ≤ 3 才重排**（append 到当前队列尾部）；append 的去重规则是“长度 ≤1 或队尾不是该原子才追加”（`machine.ts:385`、`procession.ts:114-122`）。
4. **finalize 幂等**：只有全部队列 finished 才 lock+revise 一次；快照恢复重复调用不会二次评分（`router.ts:100-146`）。
5. **快照必须能只靠 ident 重建**：Router/Procession 只存 ident，恢复时由 repo 层重新组装原子（`router.ts:68-98, 127-135`、`procession.ts:124-133`）。
6. **Expander 的展开计划是冻结的**：恢复不重新展开、不消耗随机；所以同一次会话内题序稳定（`expander.ts:110-186, 232-242`）。
7. **谜题的随机边界**：`session seed` 只参与“题面物化”的确定性 RNG（`seed:id:...`，`materialize.ts:55-61, 100-104`）；**抽题（Expander 计划）用的是注入的 `random`（bridge 里就是 `Math.random`）**，不从 seed 派生（`machine.ts:128, 410`、`rng.ts:1-10`）。因此“同 seed 重开”不保证抽到同一组题。
8. **快照里的题面才是真相**：恢复优先 `position.puzzle`，旧快照缺字段才重物化；重物化用快照 seed（旧快照无 seed 则生成新 seed）（`machine.ts:151, 217-223, 471-478`）。
9. **快照里的 `repoContentHash` 由 repo 层比对**；machine 只存不判断（`types.ts:79-85`、`repo/session.ts:100-118`）。
10. **atom ident 唯一性由调用方保证**：machine 不校验；snapshot 的 runtime 是 `Record<ident, ...>`，重复会塌缩（`machine.ts:343-346`；selection 文档也只说“调用方应保证唯一”`selection.ts:22-24`）。
11. **识别题兜底约定**：`RECOGNITION_PLAN.alia = "Recognition"`，任何计划为空/越界都会兜底到它（`types.ts:28-31`、`expander.ts:189-192`）。实际数据必须给每个原子准备 `puzzlesConfig.Recognition`（或别名为 Recognition 的 Lisp 源），否则会抛错（见 §8.1）。
12. **TUI/machine 的 rating 语义**：`report` 只拒绝非有限数，不强制 0–5；0–5 由 `gradePuzzle` 的 `assertRating` 保证（`machine.ts:298-302`、`grade.ts:104-110`）。

### puzzles / IR

13. **IR 是纯 JsonValue + 版本化**：任何不兼容变化要 bump `PUZZLE_IR_VERSION`（现在是 1，`ir.ts:25-26`）；`capabilities` 必须与 view 完全一致且顺序固定（按 `VIEW_NODE_TYPES` 过滤，`ir.ts:379-420`、`assert` 在 361-375）。
14. **新增原语是“高风险改动”**：要同步 `ViewNode` 联合类型、`VIEW_NODE_TYPES`、`assertViewNode`、`collectCapabilities` 的容器递归、TUI render/collect、Web/lite 渲染器、README 与迁移策略（`ir.ts:208-228, 385-420`、`render.ts:112-172, 356-409`）。
15. **capabilities 只统计“出现的原语”**，容器递归只对 column/row/grid/actions/reveal；未来加容器必须改 `collectCapabilities`（`ir.ts:385-401`）。
16. **grading 只认两种**：auto 要求 interaction.mode=auto 且每个 expected slot 都匹配；self 要求 interaction.mode=self 且 rating 0–5 整数（`grade.ts:24-55, 104-110`）。normalize 默认 `["trim"]`（`grade.ts:37`）。
17. **cloze 的 `bank` 约定**：IR 可选字符串数组；Lisp 没有配置项，只有 legacy 生成；当前 legacy 的 bank 只含答案词（`ir.ts:113-124, 466-476`、`legacy.ts:195-202`）。**注意 IR 注释仍写“已经包含正确答案与干扰词”，与实现不一致**（`ir.ts:118-123` vs `legacy.ts:201-202`）。
18. **legacy cloze 挖空数**：`numBlanks = clamp(floor(words.length / min_denominator), 1, words.length)`，分隔符切词后丢空串；`min_denominator` 越大挖空越少（`legacy.ts:176-185`）。`min_denominator=1` 会全挖空，这时才用 `payload.translation/note` 给“上下文提示”（`legacy.ts:209-223, 242-270`）。
19. **legacy recognition 字段类型很硬**：`primary` 必须字符串，`secondary`/`top_dim` 必须是数组（即使空），缺失直接 PuzzleError；`secondary` 里的嵌套数组/对象会被 `flattenTextLines` 拍平成文本行（`legacy.ts:114-118, 477-500, 550-557`）。
20. **legacy mcq 的选项数固定 4**，干扰池 = jammer + 所有 mapping 答案（去重），不足时重复填充；题数 clamp 到 1–5 且 ≤ mapping 条目数（`legacy.ts:60-66, 369-435`）。
21. **Lisp 源必须恰好一个顶层表达式**，且求值结果必须是 `(puzzle VIEW GRADING [DATA])`；每次物化新建解释器，`define` 不跨调用泄漏（`lisp.ts:214-237, 282-332`）。
22. **Lisp 安全/确定性约定**：所有错误包 `PuzzleError`（带谜题名+源码片段），`withBudget` 默认 20 万步/2 秒；随机必须来自注入的 `random`，`random()` 必须落在 [0,1)（`lisp.ts:156-207, 335-348, 1694-1728`）。
23. **needs 是“实际读取路径”**，不是静态分析：Lisp 读一次记一次、同路径只记首次；`keys`/遍历会记父路径（`lisp.ts:398-497`、`lisp_test.ts:300-355`）。
24. **SessionStore 只做结构校验**：不校验 atomIdents 与 router.atoms 一致、不校验 position 引用一致性；语义校验留给 `LearningMachine.fromSnapshot`（`session_store.ts:9-12, 79-98, 159-197`）。
25. **selection 是纯函数、不去重、分类数组与 include 开关解耦**（`selection.ts:20-28`）。

### TUI

26. **焦点顺序 = `collectViewComponents` 的遍历顺序**；render 里用 `context.focus.index` 同序自增，改任何一个都必须同步改另一个（`render.ts:103-172, 356-409`）。
27. **文本输入聚焦时 q/r/h 是普通字符**；中止要用 Ctrl-C（`controller.ts:233-272`、`tui_test.ts:618-626`）。
28. **反馈阶段 Enter/q 返回结果，Ctrl-C 也返回 submitted（aborted=false）**；输入阶段 Ctrl-C/EOF 才 abort（`controller.ts:183-198, 200-205`）。
29. **autoInteraction 不读键盘、不进 raw mode**（`controller.ts:115-134, 141-152`、`tui_test.ts:558-580`）。
30. **未知 view 节点降级为警告+可提取文本**，不让整帧崩（`render.ts:672-687`、`tui_test.ts:692-721`）。

---

## 6. 与其它模块的依赖边界

| 方向 | 内容 | 证据 |
| --- | --- | --- |
| machine → core | `JsonObject`、`isJsonObject` | `machine/expander.ts:12`、`machine/machine.ts:33` |
| machine → models/particles | 只依赖 `SchedulableAtom`/`AtomRuntime` 接口；不依赖具体 Atom 类 | `machine/types.ts:11`、`models/particles/types.ts:52-87` |
| machine → puzzles | `gradePuzzle`、`PuzzleInstance/Interaction/Outcome`、`PuzzleLibrary`、`materializePuzzle`、`createSeed` | `machine/machine.ts:35-44` |
| machine ↛ repo | machine 不 import repo；`repoContentHash` 只是不透明字符串 | `machine/types.ts:79-85`、`repo/session.ts:1-12` |
| puzzles → core | JsonValue/JsonObject | `puzzles/ir.ts:22`、`puzzles/lisp.ts:100` |
| puzzles → models | `Rating` 类型 | `puzzles/ir.ts:23`、`puzzles/grade.ts:10` |
| puzzles → lispite | `Lispite` 解释器、`budget`；TUI 还依赖 `line_editor` 的 KeyEvent/stringWidth | `puzzles/lisp.ts:100-118`、`puzzles/tui/render.ts:17`、`tui/terminal.ts:12` |
| puzzles ↛ machine | 生产代码无反向依赖；仅 `materialize_test.ts:16` 测试侧 import | 全仓 grep 确认 |
| 上游使用方 | repo/session、repo/review_demo、bridge/main、web/*、config/*、efficiency/* | `repo/session.ts:14-20`、`bridge/main.ts:39-65`、`web/repo_controller.ts:10-12` |
| 跨端消费方 | KiriMemo 消费 bridge 的 `state.stage/stageName/stagePosition/stageTotal` 与 IR 的 `cloze.bank` | `bridge/main.ts:596-610`、`../KiriMemo/lib/core/core_models.dart:94-153`、`core_study_page.dart:579-590`、`puzzle_renderer.dart:782-800,1027-1160` |

**修改边界建议**：不要把 repo/fs/网络逻辑塞回 machine；不要把 rating 策略复制到 puzzles 之外；TUI/Web 不得执行 Lisp；IR 是跟外部前端（KiriMemo/Web）的唯一契约，任何字段语义变化都要按跨端版本处理。

---

## 7. 测试覆盖情况

### 7.1 实测结果

- 命令：`cd src/heurams && deno test --allow-read --allow-write machine/ puzzles/`
- 结果：**145 passed / 0 failed（856ms）**；Deno 2.9.8。
- 数量：machine 21 + selection 17 + session_store 32 = 70；puzzles 22 + lisp 24 + materialize 10 + tui 19 = 75。

### 7.2 各测试文件测了什么

| 测试文件 | 覆盖重点 | 明显没测 |
| --- | --- | --- |
| `machine/machine_test.ts` | Expander 展开/最低分/快照；Procession 前进/append/快照；Router 三层/幂等 finalize；Machine 全 5 分/失败重排/快照 codec 往返/中断恢复一致/恢复错误；Lispite+SM-2 端到端；空原子表 | 新字段 `processionPosition/Total`；旧快照缺 `position.puzzle`/缺 seed；route 非法/重复 ident；物化失败时状态原子性 |
| `machine/selection_test.ts` | 空表、分类、未激活即使 due、35 上限、scheduledNew=0/只截 fresh、三个 include、顺序、重复 ident 保留、非法参数、纯函数/新数组 | 与 config 默认值的集成（在 config 测试） |
| `machine/session_store_test.ts` | create/assert 结构、Memory 深拷贝/特殊数字、JSON codec；Deno store（建目录/损坏/原子写/清空/自定义名）；OPFS（writable close 失败、removeEntry 回退、同步句柄） | atomIdents 与 router.atoms 交叉一致性（有意不做）；machine 层语义仍靠 machine 测试 |
| `puzzles/legacy_test.ts` | recognition 视图/needs/capabilities；cloze 挖空/词库/全挖空提示/数字字符串/grade；mcq 题数/选项 id/干扰项不足/max clamp/grade；随机确定性；字段错误 | 词库含重复答案词；单空题“词库=答案”的交互后果；`secondary` 传字符串等真实错误数据的兼容性 |
| `puzzles/lisp_test.ts` | 完整题型、全部原语/嵌套、needs（payload/default/atom/keys/nucleon/数组路径）、random/shuffle/pick、确定性、self-rate/reveal/tags、值转换、非法源码/参数/判分、预算刹车、define 隔离、错误包装 | Lisp cloze 无法生成 bank（实现未提供）；非法 view 枚举（由 ir assert 漏检） |
| `puzzles/materialize_test.ts` | legacy 分发、Lisp 新题型→IR、machine+Lisp 全流程、快照题面一致、grade 边界、rng、IR JsonValue | 物化失败（缺 Lisp 源）在 machine 内的表现；id/seed 空值 |
| `puzzles/tui/tui_test.ts` | 三型真实 IR 键盘流程、Tab/↑↓、中文输入/Backspace、数字选择、空格多选、autoInteraction、q/Ctrl-C、r、h、after-submit、未知节点、缺 self-rate、中文折行、DenoTerminal 构造 | **cloze.bank 完全没测**（TUI 也不渲染）；终端宽度 <8 的边界；多次 reveal 混合状态 |

### 7.3 明显缺口（对本范围最值得补的）

1. `MachineProgress.processionPosition/processionTotal` 是 `4ae4d87` 新加的，**没有任何测试**（全仓 grep 只有 `machine.ts` 与 `bridge/main.ts` 使用）。
2. 旧快照兼容：无 `position.puzzle`（`machine.ts:217-223`）、无 seed（`machine.ts:471-478`）恢复路径没有测试。
3. `Procession.fromSnapshot` 不校验 route/name；`Router.fromSnapshot` 不校验 processions 与 atoms 的包含关系；无对应 fuzz/负例。
4. `ir.ts` 的 `assertViewNode` 不校验 role/open/size/gap/tone/level/multiple，测试也没有覆盖“手工 IR 带非法 role”的降级行为。
5. `normalize` 只测了 `trim`；`collapse-whitespace`/`lowercase` 的行为无测试（`grade.ts:86-101`）。
6. `puzzles/library.ts` 只有间接覆盖；重名/空名/空源码的错误分支未被测试直接断言。
7. TUI/Web 对 `cloze.bank` 的渲染（跨前端 conformance）完全没有；`puzzles/README.md:220-221` 也把 conformance 列为 TODO。

---

## 8. 已知缺陷 / 技术债 / 隐藏问题（按严重度排序）

### 8.1 【高】“缺失谜题定义时跳过”只对 Expander 成立，machine 会因兜底 Recognition 直接抛错

- Expander 计划为空/越界时 `currentPuzzle` 兜底 `RECOGNITION_PLAN`（`expander.ts:189-192`），而 `RECOGNITION_PLAN.alia="Recognition"`（`types.ts:28-31`）。
- machine 创建/推进时立即 `#materializeCurrentPuzzle()`（`machine.ts:410-411, 415-439`），materialize 解析失败会抛 `PuzzleError`（`materialize.ts:108-120`）。
- **我实测**：构造一个 `routes.quick_review=[["Missing",1]]` 且 `puzzlesConfig={}` 的 atom，`LearningMachine.create` 抛：
  `PuzzleError 无法物化谜题 Recognition（type=recognition）：既没有 legacy __origin__，谜题库里也没有对应 Lisp 源`。
- 后果：真实 typedef 若某原子缺 `Recognition` 定义，会话直接起不来；若路由里别名写错，也会在推进时炸。测试只测到 Expander 层面“计划为空”（`machine_test.ts:218-241`），没覆盖 machine 层。
- 建议：要么把“空计划”作为“本阶段无题 → 直接收尾/跳过原子”的显式状态，要么在 machine 物化时捕获“Recognition 缺失”并跳过，而不是把 Recognition 当万能兜底。

### 8.2 【高/契约】cloze 词库跨端未收口：IR 加了 bank，TUI/Web 没实现；core 没有题面版本号

- `799e651` 给 `ClozeViewNode` 加 `bank?`（`ir.ts:113-124`）并让 legacy cloze 生成词库（`legacy.ts:195-202`）；`4ae4d87` 改成“只保留答案词”。
- TUI 的 `renderCloze` 只画 token/输入位，没有 bank（`tui/render.ts:510-534`）；controller 也没有从 bank 填词逻辑（全仓 `bank` 只在 ir/legacy/test 出现，`grep -rn bank src/heurams/puzzles/tui` 为空）。所以同一份 IR 在 TUI 退化成文本输入。
- Web 参考渲染器同样忽略 bank：`web/renderer.ts:539-570` 只创建 `input`；全仓 web 无 bank 引用。
- KiriMemo 已经实现词库（`../KiriMemo/lib/core/puzzle_renderer.dart:782-800, 1027-1160`），但为了丢弃“旧版冻结题面”在客户端自建 `kCorePuzzleBankVersion=2`（`core_state_store.dart:13-20`、`core_controller.dart:317-320`）。这暴露了 core 的缺口：**PuzzleInstance 冻结在快照里，IR 版本仍是 1，core 侧没有“物化器版本/题面 schema 版本”让宿主判断旧题面该不该重建**。
- 同时 IR 注释说 bank “已经包含正确答案与干扰词”（`ir.ts:118-123`），与最新“只保留答案”实现矛盾，会误导下一个前端开发者。
- 建议：core 增加显式的 puzzle/materializer 版本（例如 `PuzzleInstance.materializerVersion` 或 `MachineSnapshot.puzzleVersion`），并在文档中写清 bank 语义；TUI/Web 要么实现 bank 点选，要么显式声明“参考前端不支持 bank、回退文本输入”。

### 8.3 【中】单空 cloze 的“词库”只有一个答案词，等于告诉用户答案

- 挖空数计算：3 个词、`min_denominator=2` → 1 个空（`legacy.ts:181-185`）；bank 只放 `Object.values(expected)`（`legacy.ts:201-202`）。
- 因而常见 cngk 数据（3 词/1 空）会渲染出一个“只有一个候选词”的选词题；KiriMemo 会把它显示成唯一可点的词（`puzzle_renderer.dart:1027-1160`），用户点击即答对。
- 这是最新提交有意对齐“经典 cloze”的取舍（commit message：不造干扰项），但从学习效果看是明显风险；需要 Lead/产品确认。若确认要保留，建议至少单空时回退文本输入或加干扰项并更新 `ir.ts` 注释。
- 另外 `bank` 允许重复词（`Object.values` 不去重），多空同答案时 KiriMemo 的词库项与 slot 没有一一对应关系（按“第一个空位”填词，`puzzle_renderer.dart:788-800`），存在歧义；“未验证”真实数据是否出现重复答案词。

### 8.4 【中】`LearningMachine.fromSnapshot` 静默忽略 `options.contentHash` / `options.seed`

- `create` 使用 `options.contentHash ?? null`（`machine.ts:129`）与 `options.seed ?? createSeed()`（`machine.ts:130`）。
- `fromSnapshot` 使用快照里的 `repoContentHash`/`seed`（`machine.ts:150-160`），**完全没有引用 `options.contentHash`/`options.seed`**（grep 仅有 create 处）。调用方若以为能覆盖/校验会静默失败。
- 文档 `LearningMachineOptions` 写在“构造选项”里（`machine.ts:58-74`），但 fromSnapshot 的 JSDoc 没说明这一点（`machine.ts:138-148`）。
- 建议：要么显式拒绝/校验 options 与快照不一致，要么在文档和类型上区分“create options”和“restore options”。

### 8.5 【中】旧快照缺 seed 时，每次恢复会生成新 seed；若同时缺 `position.puzzle`，题面不稳定

- `normalizeSeed`：undefined/null → `createSeed()`（`machine.ts:471-478`）。
- 旧快照可能缺 `position.puzzle`（`types.ts:69-75` 注释“旧快照可能没有该字段”），此时 `#materializeCurrentPuzzle` 用新 seed（`machine.ts:217-223`）。
- 注释说“按 seed 重新物化（确定性）”（`machine.ts:218`），但**旧快照的 seed 本身是恢复时新生成的**，所以同一旧快照每次恢复可能得到不同题面（只要物化含随机）。这是注释与实现边界不一致的坑。

### 8.6 【中】IR 校验不完整：枚举字段没校验，TUI 可能输出非法 ANSI

- `assertViewNode` 对 `text` 只校验 text 是字符串（`ir.ts:428-430`），不校验 `role`；对 `cloze` 不校验 `size`、对 `column/row` 不校验 `gap`、对 `reveal` 不校验 `open`、对 `heading` 不校验 `level`、对 `choices` 不校验 `multiple` 等（`ir.ts:422-540`）。
- TUI 的 `renderText` 直接 `ROLE_STYLES[node.role]`（`render.ts:411-413`），未知 role → style=undefined；`paintLine` 在 color 模式下执行 `STYLE_CODES[style]`（`render.ts:864-875`）→ 生成 `\x1b[undefinedm` 之类非法转义。手工/解码 IR 若带非法 role 会触发。
- 建议：要么在 `assertPuzzleInstance` 把枚举收紧（更符合“IR 是契约”），要么在 render 对未知枚举显式降级。

### 8.7 【中】快照/路由的部分类型校验缺口

- `Procession.fromSnapshot` 校验 cursor/state，但 **不校验 `route`/`name` 类型**（`procession.ts:55-77`）；`Router.fromSnapshot` 直接把 `snapshot.state` 塞进构造函数，不校验是否为 `RouterState` 之一（`router.ts:91`）。机器恢复后 `router.state` 可能是任意字符串（JSON 解码边界）。
- `Router.fromSnapshot` 不校验 `processions` 里的原子 ident 是否 ⊆ `router.atoms`；`finalize` 只 lock `router.atoms`（`router.ts:138-146`），额外原子不会收尾。
- 这些不影响正常路径（快照由自己产生），但 `fromSnapshot` 的注释声称是“解码/不可信存储”边界（`machine.ts:443-445`），实际校验不完整。

### 8.8 【中】失败重排/物化不是原子的

- `#finishAtom` 先改 atom（activate/lock/minimize）、再 append/forward，最后 `#advance()` 才物化下一题（`machine.ts:369-412`）。
- 若 `#advance` 中 `materializePuzzle` 抛错（缺 Lisp 源、坏定义等，`materialize.ts:92-95, 117-119`），atom/procession 已经变化但异常抛给调用方；重试/回滚语义未定义。建议先物化成功再提交状态，或显式事务化。

### 8.9 【低-中】其它值得记录的点

- **TUI 反馈阶段 Ctrl-C 不标记 aborted**：`#handleFeedbackKey` 把 `interrupt` 和 `enter` 一样返回 submitted（`controller.ts:183-187`）。调用方若把“Ctrl-C=放弃”当约定，会误把这次结果写回调度。
- **TUI 不渲染 bank**（见 8.2）；**Web 不渲染 bank**（见 8.2）。
- **Lisp 无法创作带词库的 cloze**：`clozePrimitive` 只接受 label/size（`lisp.ts:882-897`），IR 的 bank 只有 legacy 能产生；文档也没提示这一限制（`puzzles/README.md:42-56` 只列 cloze+blank）。
- **Lisp 数据 Proxy 没有 set trap**：`wrapContainer` 只定义 get/ownKeys（`lisp.ts:454-497`），若 Lispite 提供写字典操作并作用于 Proxy，默认行为会直写宿主 `atom.content`/defaults（“未验证” Lispite 是否暴露此类原语/是否允许 set；建议接手时写一个探针测试）。
- **mcq 干扰池不足时会产生重复标签**：`pickDistractors` 在 available < 3 时循环随机重复填充（`legacy.ts:424-435`），因此可能出现 4 个选项里多个同文案、仅 id 不同；测试只覆盖了 2 条 mapping 的重复填充（`legacy_test.ts:518-544`），真实 UI 上用户会看到重复项。
- **legacy recognition 的字段严格性**：`secondary`/`top_dim` 必须是数组，字符串会报错（`legacy.ts:545-557`）；存量数据若混入标量会在会话中途物化失败（而非启动时 lint）。repo 层是否有 lint 未验证。
- **`blank.width` 是 UTF-16 字符数**（`legacy.ts:197` 用 `word.length`），不是显示列宽；中文词宽度会偏小（IR 注释说“字符数”`ir.ts:107-108`，TUI/KiriMemo 各自乘系数，跨端一致性未验证）。
- **TUI `renderDivider` 在极窄终端 (width<8) 可能超宽**：`Math.max(8, Math.min(40, width-indent))`（`render.ts:486-493`）；现有测试只测 width=10。
- **`Expander.report` 不校验 rating**：直接调用者传 NaN 会把 minRatings 污染为 NaN；machine 层有 `Number.isFinite` 保护（`expander.ts:195-202`、`machine.ts:300-302`）。
- **`report` 在 RETRONLY 状态忽略传入 rating**：`machine.ts:308-312`；正常流程不会停在 retronly 快照，但 fromSnapshot 允许该状态（`expander.ts:150-157`），恢复后第一次 report 会直接收尾，旧 rating 被丢弃。
- **MemorySessionStore.save 的异常形态**：结构非法时返回 rejected Promise（`session_store.ts:115-124`），但 `cloneSession` 的 `structuredClone` 若因不可克隆对象抛错，会在 `save()` 同步抛出（不在 try 内），与 Promise 契约不一致；StoredSession 理论上都是 JSON 可克隆，风险低。
- **SessionStore 的 atomIdents 与 machine.router.atoms 可不一致**（有意分层，`session_store.ts:9-12, 79-98`）；宿主若只依赖 assert 通过就恢复，仍可能被 machine 的语义校验拒绝——错误归属要分清。
- **`puzzles/README.md` 未更新 bank 语义**：原语表只写 cloze/blank（`puzzles/README.md:42-56`），当前状态/TODO 仍把 conformance 列为待办（`puzzles/README.md:215-221`）。

---

## 9. 我判断的“下一步可继续的工作线索”（按优先级）

1. **先收口 cloze 词库跨端契约**（最高优先，紧接着最新提交）：
   - 决定产品语义：bank 只含答案（现状）是否可接受；单空题是否回退文本输入/加干扰词；
   - 更新 `ir.ts:118-123` 注释与 `puzzles/README.md`；
   - 给 TUI 加 bank 点选（或显式声明不支持并回退），给 Web renderer 加 bank；补 conformance 测试；
   - 考虑在 core 增加“题面物化版本”，让 KiriMemo 不再靠本地 `kCorePuzzleBankVersion`（`../KiriMemo/.../core_state_store.dart:13-20`）。
2. **修 8.1 的兜底崩溃**：明确“某阶段无题”的状态/跳过语义，加 machine 层测试（我给出的最小复现用例：空 `puzzlesConfig` + `routes.quick_review=[["Missing",1]]`）。
3. **补 `4ae4d87` 新字段的测试**：`MachineProgress.processionPosition/processionTotal`（machine 测试 + bridge state 测试），并确认 KiriMemo 的 `position+1 / total` 展示与 append 增长行为一致。
4. **加固 `fromSnapshot`**：route 枚举、processions⊆atoms、重复 ident、旧快照缺 seed/puzzle 的行为；把 `options.contentHash/seed` 的语义写清或校验。
5. **IR 契约校验补全**：枚举字段（role/open/size/gap/tone/level/multiple）与 renderer 降级；补 `ir_test.ts`/手工 IR 负例。
6. **物化原子性**：`#advance` 先物化再改状态，或把已改状态纳入快照/回滚，避免异常后状态半更新。
7. **文档对齐**：machine 无 README（只有模块注释），puzzles README 关于 bank/cloze 的内容、`ir.ts` 的注释、`LearningMachineOptions` 的 create/restore 区分都值得补。
8. **（可选）确定性重放**：如果未来需要“同 seed 重开同一会话”，把 Expander 的抽题随机也从 seed 派生（目前是注入 `Math.random`，`machine.ts:128`、`bridge/main.ts:401`），并写进快照/测试。

---

## 10. 修改时最容易踩的坑（清单）

1. **改 IR 字段语义却不 bump `PUZZLE_IR_VERSION`**：快照里冻结的旧题面会继续被旧前端消费；IR 版本只保护结构，不保护“物化语义变化”（cloze 标题/词库就是例子）。
2. **以为新增可选字段就安全**：`position.puzzle` 冻结意味着老会话永远看到老 view；跨端必须自己判断是否重建（KiriMemo 的做法是本地版本号）。
3. **改 `pushPlan`/`expandPlan` 的随机消耗顺序**：新会话的题序会变（虽然恢复不受影响，因为计划冻结）；如果未来做可复现回放要格外小心。
4. **重命名 `RECOGNITION_PLAN.alia`**：所有 atom 的 `puzzlesConfig.Recognition` 与 fallback 都绑定这个字符串（`types.ts:28-31`、`expander.ts:64-80`）。
5. **在 `assertPuzzleInstance` 加严校验**：恢复旧快照会立刻失败；要同时考虑旧 IR 兼容/迁移。
6. **给 view 加新原语**：IR 联合类型、`VIEW_NODE_TYPES` 顺序、`collectCapabilities` 容器递归、TUI render/collect、Web/lite 渲染器、README 五处必须同步，漏一处 capabilities 断言就会失败（`ir.ts:361-375`）。
7. **TUI 焦点顺序**：render 的 `context.focus.index` 与 `collectViewComponents` 必须严格同序；新增交互节点/改容器递归会错位（`render.ts:103-172, 356-409`）。
8. **改 `Procession.append` 去重条件**：会改变失败重排的队列长度、最终复习的重复次数，并影响 `processionTotal` 展示与 `progress`。
9. **在 machine 里做 repo 校验**：会破坏 machine 可独立测试的边界；`repoContentHash` 只是字符串（`types.ts:79-85`）。
10. **把 rating 策略搬到前端**：`gradePuzzle` 是唯一权威（`puzzles/README.md:75-78`、`grade.ts:1-8`）。
11. **改 legacy cloze 的 `numBlanks`/`min_denominator`**：会改变存量 cngk 的题面（全挖空提示、bank 大小、needs），并影响 KiriMemo 的 bank 展示；这是数据兼容改动。
12. **忘记 `needs` 只是“读取时记录”**：给 Lisp 加新数据读取要确认 Proxy 路径记录；legacy 新字段要走 `LegacyFieldReader` 才会进 needs（`legacy.ts:503-632`）。
13. **`jsonCodec` vs `JSON.stringify`**：快照/评分里有 Infinity/NaN/-0（`minRatings` / `runtime.minRate`），必须走 core/json_codec，不能用裸 `JSON.stringify`（`session_store_test.ts:217-262`、`machine_test.ts:474-498`）。
14. **测试必须带权限**：session_store 的 Deno store 测试依赖 `read/write`，裸 `deno test` 会 skip；CI 用 `deno task test`（`src/heurams/deno.json` tasks）跑全量。
15. **TUI raw mode 必须 try/finally**：`run()` 已处理（`controller.ts:115-134`），自写终端实现不要绕过；非交互/autoInteraction 不应进 raw。
16. **Cloze blank slot 的稳定性**：legacy 用 `blank-N`（按挖空顺序），Lisp 用作者给 id；改分词/采样会改变 slot 名，导致评分 expected 与 UI 提交对不上。
17. **Lisp 错误包装**：所有物化错误必须包成带谜题名/源码片段的 `PuzzleError`（`lisp.ts:1710-1728`），新增原语抛错时别用裸 Error/TypeError。

---

## 11. git 近况（范围内 + 相邻）

工作区 clean，当前 HEAD `4ae4d87`。范围内最近提交：

- `4ae4d87`（2026-11-14 21:28）`feat(core): cloze 词库只保留答案并暴露阶段进度`：`machine/machine.ts` +8（`MachineProgress` 新增 `processionPosition/processionTotal`，`bridge/main.ts` 暴露 `stage/stageName/stagePosition/stageTotal`）、`puzzles/legacy.ts` -21（bank 只保留答案）、legacy 测试同步。
- `6b2c94f`（21:15）`refactor(puzzles): 去掉 cloze 的冗余标题与标签`：cloze view 从 `heading+text+cloze(label)` 收敛为单个 `cloze(size=md)`。
- `799e651`（20:20）`feat(puzzles): 填空改为带词库的选词题`：IR 新增 `cloze.bank` + 校验；legacy 生成词库（当时含干扰词）。
- 更早：`386af2a` 全挖空上下文提示；`8c39c49` 补齐 selection/session_store 并带 1544 行测试；`1c316f2` 初始化本范围几乎全部文件。

判断：**最近三个提交是一条未完全收口的“cloze 交互升级”线**——core 侧改完、KiriMemo 侧实现了（连带本地版本号）、TUI/Web 参考前端与 IR 文档没跟上；`4ae4d87` 同时顺手加了阶段进度（bridge 已暴露、KiriMemo 已消费、core 测试没补）。没有发现未提交的 WIP 文件。

---

## 附录：本次实际执行的验证

1. `wc -l` 统计范围内全部文件（行数见 §2）。
2. `git log --oneline -20`、`git log --stat`、`git show` 查看 `4ae4d87/6b2c94f/799e651/386af2a/8c39c49` 的 diff。
3. `grep` 交叉引用：machine/puzzles 的上游使用方、bank/stage/processionPosition 的引用、TODO/FIXME。
4. `cd src/heurams && deno test --allow-read --allow-write machine/ puzzles/` → 145 passed / 0 failed。
5. 用 `deno eval` 复现 8.1 的 `PuzzleError`（不写临时文件）：
   ```ts
   // atom: puzzlesConfig={}, orbital.routes.quick_review=[["Missing",1]]
   LearningMachine.create([atom], { random: () => 0.5 })
   // → PuzzleError: 无法物化谜题 Recognition（type=recognition）…
   ```
6. 读取 KiriMemo 侧 `core_models.dart/core_study_page.dart/core_state_store.dart/core_controller.dart/puzzle_renderer.dart`，确认 stage/bank 契约的跨端实现现状（只读，未修改）。

> 未验证项：真实 cngk typedef 是否每个原子都有 `Recognition` 定义；bank 中出现重复答案词的真实频率；Lispite 是否存在可写 Proxy 的字典原语；repo 层是否对 legacy 字段做 lint。

---

## 12. 2026-11-20 增量收口（cloze 语义 + materializerVersion + conformance）

> 本节覆盖 §8.2 / §8.3 的问题，正文历史结论不再代表当前实现。

### 12.1 产品语义（已实现）

- **单空 cloze 不生成 bank**：bank 只在空位 >= 2 时生成；单空题由前端回退
  文本输入，避免“唯一候选 = 答案”。（`puzzles/ir.ts` 的
  `CLOZE_BANK_MIN_BLANKS = 2`、`puzzles/legacy.ts`）
- **多空 bank = 答案词多重集合**：每个空位恰好一个词、重复答案保留多份、
  不含干扰词；IR 校验拒绝单空 bank 与 bank 数量 != 空位数。
- **占用按值的使用次数判定**：`puzzles/bank.ts` 是 TUI/Web 共享实现
  （`clozeBankLayout` / `bankWordRemaining` / `assignBankWord`）；禁止按 bank
  下标记占用或去重 bank（历史卡死根因）。
- TUI/Web 参考前端都实现了 bank 点选 + 单空文本输入两条路径。

### 12.2 题面物化版本

- `PuzzleInstance.materializerVersion`（当前 `2`）：与 `irVersion` 分离的
  **语义版本**；`assertPuzzleInstance()` 拒绝缺失/过旧版本。
- `LearningMachine.fromSnapshot()` 对旧冻结题面按 `(seed, 题 id)` 确定性重建；
  bridge `state.instance` / snapshot `machine.position.puzzle` 原样暴露字段。
- KiriMemo 不再需要 `kCorePuzzleBankVersion`：读 `state.instance.materializerVersion`
  即可（旧存档由 core 在恢复阶段重建题面）。

### 12.3 跨前端 conformance

- `conformance/`：真实物化管线生成的 IR fixture（单空 / 多空 / 重复答案
  / 带 materials 的 repo）+ `generate.ts` + TUI/Web 同批断言；fixture 可被
  KiriMemo 直接复用；新增语义变化时先 bump `materializerVersion` 再重生成。

### 12.4 与正文的差异

- 正文 §8.2 说“TUI/Web 都没实现 bank” → 已实现（含单空回退与重复答案）。
- 正文 §8.3 说“单空题唯一候选” → 已消除（单空无 bank）。
- 正文“core 没有题面物化版本号” → 已有 `materializerVersion = 2`。
- 正文 §9 第 1 条“先收口 cloze 词库跨端契约” → 已完成；剩余 TODO 是
  Lisp DSL 生成 bank 与 recognition/mcq 的 conformance 扩展。

