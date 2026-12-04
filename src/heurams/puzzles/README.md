# Puzzles: Lisp DSL 至用户界面 IR 解释与处理

此模块使新增谜题类型无需更新前端，同时让题目在客户端能借由 IR 达成原生级体验.

设计决策:

- 宿主侧物化: Lisp 只由 core 解析，前端永远不执行 Lisp
- 前端只解析版本化的 Puzzle IR(纯 JSON): 渲染界面、收集交互、展示判分
- 数据依赖、呈现、判分、rating 映射都在 IR/契约中显式化

```
repo/puzzles/<name>.lisp  ──core 物化──▶  PuzzleInstance (IR v1)  ──▶  UI
        │                                      │
        └ legacy __origin__ 配置 ──适配器──────┘
                                               ▼
                               InteractionResult ──core 判分──▶ Rating ──▶ machine
```

## 运行时契约: `PuzzleInstance`

定义在 [`ir.ts`](./ir.ts)。它是纯 `JsonValue`，可直接进
`core/json_codec`、会话快照、缓存与跨端传输。

```ts
type PuzzleInstance = {
  irVersion: 1; // 视图/判分契约版本
  materializerVersion: 2; // 题面物化**语义**版本（语义变化 +1）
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

`irVersion` 只在视图/判分**形状**不兼容时升级；`materializerVersion` 表示
**同一形状下的物化语义**（挖空策略、bank 生成规则等）。冻结题面（machine 快照 /
宿主存档）必须带当前 `materializerVersion`：

- `assertPuzzleInstance()` 拒绝缺失或过旧的版本；
- `LearningMachine.fromSnapshot()` 对旧题面按 `(seed, 题 id)` **确定性重建**，
  宿主（KiriMemo 等）不再自造 `kCorePuzzleBankVersion` 之类的本地版本号；
- bridge 的 `state.instance` / snapshot 里的 `position.puzzle` 原样暴露该字段。

版本历史：`1`（隐式，旧物化器）→ `2`（单空 cloze 不再生成 bank、多空 bank
按答案多重集合、前端占用按值次数判定）。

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

### `cloze.bank` 语义（materializerVersion = 2）

- **只有多空 cloze 才带 `bank`**（空位 >= `CLOZE_BANK_MIN_BLANKS` = 2）。单空题
  生成 `bank` 会退化成"唯一候选 = 答案"（点即答对），因此物化器不生成；前端
  也必须把单空题（以及缺失 `bank` 的旧 IR）回退为**文本输入**。
- `bank` 是各空答案词的**多重集合**：每个空位恰好一个词，重复答案以相同值的
  多份出现（如两个空都填 `hablo` → `["hablo", "hablo"]`；三空
  `hablo/hablo/comes` 时 bank 是 `["hablo", "comes", "hablo"]` 这类排列）；
  **不含干扰词**，词序由 seed 确定性打乱。
- 目前只有 legacy cloze 会生成 `bank`；Lisp 自定义 cloze 仍无法生成（DSL 的
  cloze 原语只接受 label/size），需要写选词题时可先走 legacy 配置。
- **占用按值的使用次数判定**：某词可选当且仅当
  `已填入该值的次数 < bank 中该值的次数`。不要用"bank 下标是否被用过"判断，
  也不要把 bank 去重——两个同答案的空位会因此永远填不满（历史卡死 bug）。
  共享实现见 [`bank.ts`](./bank.ts)（`clozeBankLayout` / `bankWordRemaining` /
  `assignBankWord`）。
- 交互格式不变：cloze 空位仍是
  `interaction.values[blankSlot] = "词"`（字符串）， 点选与文本输入走同一份
  `PuzzleInteraction`，判分只看 `grading.expected`。

参考前端都已实现两条路径：TUI（数字键选词、Backspace 撤回最后空位）与 Web
（点词填空、点空位清空），行为由 `bank.ts` 单点定义；跨端 conformance 见
[`conformance/README.md`](../conformance/README.md)。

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

DSL 语法完整文档见 [`lisp.ts`](./lisp.ts) 模块注释
