# 跨前端 conformance fixture

这里存真实的 **Puzzle IR v1** 题面，供 core 的 TUI / Web 参考渲染器与 KiriMemo
（以及未来任何宿主前端）跑同一批断言。fixture **不是手写 IR**：由
`fixture_sources.ts` 用真实物化管线生成，`generate.ts` 落盘，
`conformance_test.ts` 每次测试重新生成并逐字段比对——fixture 漂移会直接失败。

## 文件

| 文件                                  | 内容                                          | 关键断言                          |
| ------------------------------------- | --------------------------------------------- | --------------------------------- |
| `fixture_sources.ts`                  | fixture 的唯一来源（真实 legacy/repo 物化）   | —                                 |
| `generate.ts`                         | 写 `fixtures/*.json`（有意升级语义时才跑）    | —                                 |
| `conformance_test.ts`                 | 跨前端 conformance 测试集                     | 两端交互/判分一致                 |
| `fixtures/cloze-single-blank.json`    | 单空 cloze                                    | **没有 bank**，两端回退文本输入   |
| `fixtures/cloze-multi-unique.json`    | 多空 cloze，答案唯一                          | bank = 答案多重集合，可点选完成   |
| `fixtures/cloze-multi-duplicate.json` | 多空 + 重复答案（`hablo` ×2）                 | 重复词按次数占用，两个空都能填    |
| `fixtures/cloze-with-materials.json`  | payload `ref` 引用 materials 的真实 repo 快照 | IR 与材料管线可以共存；ref 可解析 |

重新生成（cwd `src/heurams`，只在有意升级题面语义时运行）：

```sh
deno run -A conformance/generate.ts
deno test --allow-read --allow-write conformance/
```

> 为什么单独放在 `src/heurams/conformance/`：这是**集成层**（要 import repo /
> puzzles / TUI / Web），不属于 puzzles 生产代码；放在 `puzzles/` 下会违反
> `heur check boundaries` 的 `puzzles ↛ repo` 架构边界。

## 契约（materializerVersion = 2）

这些 fixture 固化了以下跨端语义，宿主前端必须按同一份规则实现：

1. **`PuzzleInstance.materializerVersion`**（整数，当前
   `2`）：题面物化语义版本。 与 `irVersion` 分工不同：`irVersion`
   管视图/判分**形状**，`materializerVersion`
   管同一形状下的**语义**。不匹配（含旧存档缺字段）的冻结题面必须**重建**： core
   的 `LearningMachine.fromSnapshot()` 会按 `(seed, 题 id)` 确定性重建，
   `assertPuzzleInstance()` 拒绝旧版本。宿主不再自造版本号。
2. **单空 cloze 没有 bank**：bank 只在空位 >= 2 时生成；单空题回退文本输入，
   否则唯一候选就是答案（点即答对）。
3. **bank = 答案词的多重集合**：每个空位恰好一个词；重复答案会以相同值的多份
   出现（`["hablo","comes","hablo"]`）；**不含干扰词**；顺序由 seed 确定性打乱。
4. **占用按值的使用次数判定**：某词可用当且仅当
   `已填入该值的次数 < bank 中该值出现的次数`。不要用"bank 下标是否被用"判断，
   也不要把 bank 去重（去重会让两个同答案的空位永远填不满 = 历史卡死 bug）。
   core 参考实现见 `../puzzles/bank.ts`（`bankWordRemaining` /
   `assignBankWord`）。
5. **交互格式不变**：cloze 空位仍然是 `values[blankSlot] = "词"`（字符串），
   点选与文本输入走同一个 `PuzzleInteraction`，判分只看 slot 期望值。

## KiriMemo 对齐清单

- `kCorePuzzleBankVersion`（本地常量 = 2）可以退役：读
  `state.instance.materializerVersion`（bridge `createSession` / `submit` /
  `state` 的 `state.instance`，以及 snapshot 里的
  `machine.position.puzzle.materializerVersion`）。旧存档的题面缺该字段时， core
  恢复阶段会直接重建，不需要宿主先丢 sessionJson。
- `PuzzleBlankWidget.hasBank` 应与 `clozeBankLayout(node) !== null` 等价：
  单空题 / bank 被去重的旧题面都应回退文本输入。
- 词库点选的"已用完"状态按 `bankWordRemaining` 计算；渲染成"每个 bank 词条一个
  chip"或"同值一个 chip + 剩余次数"都行，写进测试的应该是**可选值与剩余次数**。
- 本目录的 fixture 由 `./tools/heur codegen` 复制到
  `KiriMemo/test/fixtures/conformance/*.json`（生成物，`codegen --check`
  防漂移）， KiriMemo 的 `test/conformance_fixture_test.dart` 用真实 Dart
  渲染器逐份渲染并 校验顶层字段属于 protocol schema——客户端渲染层不再只靠 core
  内部自洽保证。
