# Puzzles：Lisp 定义 → Puzzle IR → UI

目标：**新增谜题类型不需要更新前端**，同时让 recognition / cloze / mcq 三类题
能做到"原生级"的体验。核心决定：

- **Lisp 只由 core 解析**（宿主侧物化），前端永远不执行 Lisp；
- 前端只解析版本化的 **Puzzle IR（纯 JSON）**：画 `view`、收交互、展示判分；
- 数据依赖、呈现、判分、rating 映射都在 IR/契约里显式化。

```
repo/puzzles/<name>.lisp  ──core 物化──▶  PuzzleInstance (IR v1)  ──▶  UI
        │                                      │
        └ legacy __origin__ 配置 ──适配器──────┘
                                               ▼
                               InteractionResult ──core 判分──▶ Rating ──▶ machine
```

## 1. 运行时契约：`PuzzleInstance`

定义在 [`ir.ts`](./ir.ts)。它是纯 `JsonValue`，可直接进
`core/json_codec`、会话快照、 缓存与跨端传输。

```ts
type PuzzleInstance = {
  irVersion: 1;
  id: string; // 稳定题 id，如 "u1:0:0"
  kind: string; // "recognition" | "cloze" | "mcq" | "typing" | ...
  seed: string; // 物化随机种子
  needs: { path: string; value: JsonValue }[]; // 实际读取的数据依赖
  data: JsonObject; // 语义数据（答案、题目等，供前端附加展示/调试）
  view: ViewNode; // 抽象呈现树（前端唯一需要渲染的东西）
  grading: PuzzleGrading; // 声明式判分规格
  capabilities: ViewNodeType[]; // view 用到的原语集合
};
```

### `view` 原语（IR v1）

前端实现下列原语即可渲染**所有** IR v1
谜题；新题型只要组合这些原语，就不用改前端。

| 原语                      | 用途                                                |
| ------------------------- | --------------------------------------------------- |
| `column` / `row` / `grid` | 布局容器                                            |
| `text` / `heading`        | 文本，`role` 表示语义（primary/secondary/hint/...） |
| `divider` / `progress`    | 分隔/进度                                           |
| `cloze` + `blank`         | 填空题 token（inline 输入位）                       |
| `choices` + `option`      | 单选/多选                                           |
| `input`                   | 文本输入                                            |
| `self-rate` + `rate`      | 0–5 自评（recognition 用）                          |
| `reveal`                  | 提示/答案/解释折叠                                  |
| `actions` + `button`      | 提交/重置                                           |
| `annotation` / `tags`     | 笔记/维度标签                                       |

新增原语 = **IR 版本升级 + 前端实现**；新增题型不需要。未知原语的降级策略由前端
决定（建议渲染为文本/隐藏，不能让整个页面崩）。

> **`cloze.bank` 语义**：只有 legacy cloze 会生成 `bank`，且只包含各空位的答案词
> （不去重、不造干扰词）；Lisp 自定义 cloze 目前无法生成 `bank`。参考 TUI
> （`puzzles/tui/`）与 Web（`web/`）**当前都不渲染 bank**，会回退为文本输入；
> 需要选词交互的前端要自行实现，并按这个语义消费 `bank`。

### `grading` 与交互

```ts
type PuzzleGrading =
  | {
    mode: "auto";
    expected: Record<string, string | string[]>; // slot → 答案（数组=集合，顺序无关）
    normalize?: ("trim" | "collapse-whitespace" | "lowercase")[];
    rating: { correct: Rating; wrong: Rating }; // 经典 cloze/mcq: 4 / 2
  }
  | { mode: "self" }; // rating 直接来自 self-rate

type PuzzleInteraction =
  | { mode: "auto"; values: Record<string, string | string[]> }
  | { mode: "self"; rating: Rating };
```

- 前端把交互原样提交给 core；`gradePuzzle()` 是**权威判分**，`rating` 映射只在
  core 实现一次。前端若要即时反馈，可按同一份声明式规格做本地比较（不跑 Lisp）。
- 为了离线/低延迟，答案在 IR 里可见（学习应用默认不把"防作弊"当威胁模型）；
  若以后要防作弊，可加 `grading mode: "host"`，前端只提交交互。

### 数据依赖 `needs`

物化时 Lisp/legacy
读取的字段会被记录（`payload.content`、`default.cloze.min_denominator`…）。
前端不需要这些路径，但宿主/缓存/诊断/隐私审查需要：

- 缓存键可含 `contentHash + puzzle id + seed`；
- 未来远程仓库可只取需要的字段；
- 排查"这个题到底读了什么"。

## 2. Lisp 定义（作者层）

文件：`repo/puzzles/<name>.lisp`；**文件名（去掉 .lisp）= 谜题名**。 typedef
只引用名字：

```toml
[common.puzzles]
Typer = "typing"   # 轨道 routes 里的 Typer 别名 → repo/puzzles/typing.lisp
```

旧的 `__origin__ = "cloze"` 表继续可用（由 [`legacy.ts`](./legacy.ts) 适配），
不需要迁移存量 cngk。

DSL 语法速查（完整文档见 [`lisp.ts`](./lisp.ts) 模块注释）：

```lisp
(puzzle VIEW GRADING [DATA])   ; 文件顶层唯一表达式

; 宿主绑定：payload / nucleon / default / atom / seed
; 随机： (random) (random-int ...) (shuffle LIST) (pick LIST) —— 都由 seed 派生
; 数据： (get payload "content")；缺失键返回 ()

(puzzle
  (column
    (heading (get payload "title") 1)
    (text (get payload "prompt") 'secondary)
    (input "answer" "你的答案")
    (actions (button "submit" "提交")))
  (auto-grade (dict "answer" (get payload "answer")) 4 2))
```

判分原语：`(auto-grade EXPECTED [CORRECT] [WRONG])`、`(self-grade)`。
所有错误统一包成 `PuzzleError`（带谜题名/源码片段），有 `withBudget` 防死循环。

## 3. 与 machine 的集成

```ts
const machine = LearningMachine.create(atoms, {
  seed: "session-seed",
  puzzles: PuzzleLibrary.fromSources(repo.puzzles),
  puzzleDefaults,
});

const instance = machine.puzzle; // PuzzleInstance（已物化）
const outcome = machine.reportInteraction({ // 判分 + 推进
  mode: "auto",
  values: { answer: "hello" },
});
```

- 当前题实例**存在 machine
  快照里**（`position.puzzle`）：这样恢复后题面/选项顺序/
  挖空位置完全不变，不依赖重新随机；
- 同一 `(seed, 题 id)` 重新物化也会得到同一题（确定性 RNG），双保险；
- 只有 `rating >= 4` 才继续；`reportInteraction` 里 core 用 `gradePuzzle` 得到
  rating；
- recognition 等自评题提交 `{ mode: "self", rating }`。

## 4. 兼容旧仓库

- legacy 表（`__origin__`）→ [`legacy.ts`](./legacy.ts) 适配为同一份 IR；
- cngk 转换后无需改 typedef、无需 Lisp 文件即可跑；
- 新题可逐步迁移到 `repo/puzzles/*.lisp`，两者可以混用（同一个 repo 里）。

## 5. 参考 TUI 前端 + cngk 复习 demo

`puzzles/tui/` 是 IR 的参考终端前端（不是 cngk 专属）：

- `terminal.ts`：`TuiTerminal` 接口 + `DenoTerminal`（raw mode，复用
  `StdinKeyReader`）；
- `render.ts`：遍历 `ViewNode` 生成终端帧，按 `stringWidth` 折行（中文 2 列），
  role → 样式，未知节点降级；
- `controller.ts`：从 IR 提取 input/cloze
  blank/choices/self-rate，通用键盘状态机， 提交后 `gradePuzzle` 判分/反馈；
- 测试里用 FakeTerminal 注入键序列，不依赖真实 TTY。

```ts
import { DenoTerminal, runPuzzleTui } from "./tui/mod.ts";
const result = await runPuzzleTui(machine.puzzle!, {
  terminal: new DenoTerminal(),
  title: "cngk-t · u/001 · quick_review",
});
if (!result.aborted) machine.reportInteraction(result.interaction);
```

按键：Tab/↑↓ 切焦点；字符/Backspace 编辑；choices ←/→ 或数字；多选空格；
self-rate 0–5 立即提交；Enter 提交 auto 题；h 切提示/答案；r 重置；Ctrl-C 退出
（文本输入聚焦时 q/r/h 是普通字符）。

### Web 参考渲染器

`src/heurams/web/` 是同一份 IR 的浏览器参考前端（`deno task web:demo`）。 它只
fetch `PuzzleInstance` / 提交 `PuzzleInteraction`，不执行 Lisp；详见
[`web/README.md`](../web/README.md)。`--showcase` 可依次展示
recognition/cloze/mcq。

### cngk 真实复习 demo

```sh
cd src/heurams
deno task repo:review                      # 默认 build/repo-cngk → build/cngk-review，复习 5 个原子
deno task repo:review -- --all             # 全部 950 个原子
deno task repo:review -- --limit 10
deno task repo:review -- --reset           # 丢弃 session
deno task repo:review -- --auto            # 非交互自测（自动答对后打印摘要）
```

demo 的行为：

- 首次运行把 `build/repo-cngk` 复制为可写 session（不污染转换产物）；
- 用 SM-2 + Lispite expander + Puzzle IR 复习；
- 每完成一个原子把 **algodata + machine 快照**写回 session 目录（中断可恢复）；
- 恢复时校验 repo `contentHash`；
- `--auto` 只用于 smoke test，不代表真实复习。

## 6. 前端接入清单

1. 校验 `irVersion`；不认识就提示升级；
2. 按 `capabilities` 检查本前端支持的原语，不支持的走降级；
3. 渲染 `view`（保留 `role` / `tone` 的语义，不硬编码业务样式）；
4. 收集交互 → 提交 `PuzzleInteraction`（选项用 option id；空输入用字符串）；
5. 用 `grading` 做本地即时反馈（可选）；最终 rating 以 core 为准；
6. 对 `reveal(open=after-submit)` 在判分后自动展开；
7. 不要试图从 `needs`/`data` 里推业务逻辑——只展示 `view`。

## 7. 当前状态

- ✅ IR v1 契约/校验/判分、legacy 三型适配、Lisp DSL、machine
  集成、快照冻结题面、 repo v2 `puzzles/` 加载/哈希、测试（见 `*_test.ts`）；
- ✅ TUI 参考渲染器 + 交互控制器 + cngk 真实复习 demo（`repo/review_demo.ts`）；
- TODO：Web/移动端的**原生前端渲染器**（把 IR 原语映射到最佳组件/动效/无障碍）、
  `tts/audio` 等可选 capability、跨前端 conformance 测试集、IR 版本迁移策略。
