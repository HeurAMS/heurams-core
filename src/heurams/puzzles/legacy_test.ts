/**
 * legacy 谜题适配器测试
 *
 * 覆盖：三种 `__origin__` 的视图/判分/needs/capabilities、cloze 挖空语义、
 * mcq 抽题与选项、随机注入可复现、字段校验与错误、IR 合法性（assertPuzzleInstance）。
 * @module
 */

import { assert, assertEquals, assertThrows } from "@std/assert";

import { isJsonObject, type JsonObject, type JsonValue } from "../core/mod.ts";
import {
  assertPuzzleInstance,
  type AutoPuzzleGrading,
  type ChoicesViewNode,
  type ClozeViewNode,
  type ColumnViewNode,
  DEFAULT_SELF_RATE_OPTIONS,
  PUZZLE_IR_VERSION,
  PUZZLE_MATERIALIZER_VERSION,
  puzzleCapabilities,
  PuzzleError,
  type PuzzleGrading,
  type PuzzleInstance,
  type ViewNode,
  type ViewNodeType,
} from "./ir.ts";
import { gradePuzzle } from "./grade.ts";
import {
  isLegacyPuzzleDefinition,
  type LegacyPuzzleContext,
  type LegacyPuzzleResult,
  materializeLegacyPuzzle,
} from "./legacy.ts";

// ============================================================================
// 测试数据
// ============================================================================

/** cngk typedef 里的 Recognition（`__hint__` 为空） */
const recognitionDefinition: JsonObject = {
  __origin__: "recognition",
  __hint__: "",
  primary: "临安/春雨/初霁",
  secondary: ["南宋都城, 今杭州", "雨后或雪后转晴"],
  top_dim: ["临安春雨初霁"],
};

/** cngk typedef 里的 FillBlank：3 个词、min_denominator=2 → 1 个空 */
const clozeDefinition: JsonObject = {
  __origin__: "cloze",
  __hint__: "",
  text: "临安/春雨/初霁/",
  delimiter: "/",
  min_denominator: 2,
};

/** cngk typedef 里的 SelectMeaning：3 条 mapping、最多 2 题 */
const mcqDefinition: JsonObject = {
  __origin__: "mcq",
  __hint__: "临安/春雨/初霁",
  primary: "临安/春雨/初霁",
  mapping: {
    临安: "南宋都城, 今杭州",
    春雨: "春天的雨",
    初霁: "雨后或雪后转晴",
  },
  jammer: ["南宋都城, 今杭州", "春天的雨", "雨后或雪后转晴"],
  max_riddles_num: 2,
  prefix: "选择正确项: ",
};

// ============================================================================
// 测试工具
// ============================================================================

/** 可注入的确定性 PRNG（mulberry32，仅测试用） */
function createRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 0x100000000;
  };
}

/** 构造物化上下文（随机/别名可覆盖） */
function createContext(
  definition: JsonObject,
  options: {
    readonly random?: () => number;
    readonly id?: string;
    readonly seed?: string;
    readonly alia?: string;
    readonly payload?: JsonObject;
  } = {},
): LegacyPuzzleContext {
  return {
    definition,
    payload: options.payload ?? {},
    random: options.random ?? createRandom(1),
    id: options.id ?? "临安春雨初霁:procession-0:0",
    seed: options.seed ?? "seed-0",
    alia: options.alia ?? "Puzzle",
  };
}

/** 物化结果 + 按 dispatcher 语义装配出的 IR 实例 */
interface Materialized {
  readonly context: LegacyPuzzleContext;
  readonly result: LegacyPuzzleResult;
  readonly instance: PuzzleInstance;
}

/** 物化并顺手按 IR 校验（任何不合法的 view/grading 都会立刻失败） */
function materialize(
  definition: JsonObject,
  options: {
    readonly random?: () => number;
    readonly id?: string;
    readonly seed?: string;
    readonly alia?: string;
    readonly payload?: JsonObject;
  } = {},
): Materialized {
  const context = createContext(definition, options);
  const result = materializeLegacyPuzzle(context);
  const instance: PuzzleInstance = {
    irVersion: PUZZLE_IR_VERSION,
    materializerVersion: PUZZLE_MATERIALIZER_VERSION,
    id: context.id,
    kind: result.kind,
    seed: context.seed,
    needs: result.needs,
    data: result.draft.data ?? {},
    view: result.draft.view,
    grading: result.draft.grading,
    capabilities: puzzleCapabilities(result.draft.view),
  };
  assertPuzzleInstance(instance);
  return { context, result, instance };
}

/** 展平视图树（只关心这几种容器） */
function flatten(view: ViewNode): ViewNode[] {
  const nodes: ViewNode[] = [view];
  if (
    view.type === "column" || view.type === "row" || view.type === "grid" ||
    view.type === "actions" || view.type === "reveal"
  ) {
    for (const child of view.children) nodes.push(...flatten(child));
  }
  return nodes;
}

/** 按原语类型取节点（返回已收窄的类型） */
function nodesOfType<T extends ViewNode["type"]>(
  view: ViewNode,
  type: T,
): Extract<ViewNode, { type: T }>[] {
  return flatten(view).filter(
    (node): node is Extract<ViewNode, { type: T }> => node.type === type,
  );
}

/** 断言顶层是 column 并返回 */
function expectColumn(view: ViewNode): ColumnViewNode {
  assert(view.type === "column", "顶层视图必须是 column");
  return view;
}

/** 断言自动判分并返回规格 */
function expectAutoGrading(grading: PuzzleGrading): AutoPuzzleGrading {
  assert(grading.mode === "auto", "期望自动判分");
  return grading;
}

/** 取 needs 里某个路径的值 */
function needValue(
  result: LegacyPuzzleResult,
  path: string,
): JsonValue | undefined {
  return result.needs.find((need) => need.path === path)?.value;
}

/** 数一数 cloze 视图里的挖空数 */
function clozeBlankCount(result: LegacyPuzzleResult): number {
  const clozeNode = nodesOfType(result.draft.view, "cloze")[0];
  return clozeNode.tokens.filter((token) => token.type === "blank").length;
}

/** 取 cloze 节点 */
function clozeNodeOf(result: LegacyPuzzleResult): ClozeViewNode {
  return nodesOfType(result.draft.view, "cloze")[0];
}

/** 取所有选择题节点 */
function choicesOf(result: LegacyPuzzleResult): ChoicesViewNode[] {
  return nodesOfType(result.draft.view, "choices");
}

// ============================================================================
// 定义识别
// ============================================================================

Deno.test("legacy: isLegacyPuzzleDefinition 只认带字符串 __origin__ 的对象", () => {
  assert(isLegacyPuzzleDefinition({ __origin__: "recognition" }));
  assert(!isLegacyPuzzleDefinition(undefined));
  assert(!isLegacyPuzzleDefinition(null));
  assert(!isLegacyPuzzleDefinition([]));
  assert(!isLegacyPuzzleDefinition("cloze"));
  assert(!isLegacyPuzzleDefinition({ primary: "内容" }));
  assert(!isLegacyPuzzleDefinition({ __origin__: 1 }));
});

Deno.test("legacy: 未知 __origin__ 抛 PuzzleError", () => {
  assertThrows(
    () => materializeLegacyPuzzle(createContext({ __origin__: "typing" })),
    PuzzleError,
    "typing",
  );
});

// ============================================================================
// recognition
// ============================================================================

Deno.test("recognition: 富文本视图 + 6 档自评", () => {
  const { result } = materialize(recognitionDefinition);
  assertEquals(result.kind, "recognition");
  assertEquals(result.draft.grading, { mode: "self" });

  const view = expectColumn(result.draft.view);

  const heading = nodesOfType(view, "heading")[0];
  assertEquals(heading.text, "识别");

  const texts = nodesOfType(view, "text");
  const primary = texts.find((node) => node.role === "primary");
  assert(primary !== undefined);
  assertEquals(primary.text, "临安/春雨/初霁");
  assertEquals(
    texts.filter((node) => node.role === "secondary").map((node) => node.text),
    ["南宋都城, 今杭州", "雨后或雪后转晴"],
  );

  const tags = nodesOfType(view, "tags")[0];
  assertEquals(tags.items, ["临安春雨初霁"]);
  assertEquals(tags.label, "维度");

  const selfRates = nodesOfType(view, "self-rate");
  assertEquals(selfRates.length, 1);
  assertEquals(selfRates[0].options, DEFAULT_SELF_RATE_OPTIONS);
  // 实例不应共享默认数组（IR 是独立可序列化的数据）
  assert(selfRates[0].options !== DEFAULT_SELF_RATE_OPTIONS);
});

Deno.test("recognition: data/needs/capabilities 与 IR 一致", () => {
  const { result, instance } = materialize(recognitionDefinition);
  assertEquals(result.draft.data, {
    primary: "临安/春雨/初霁",
    secondary: ["南宋都城, 今杭州", "雨后或雪后转晴"],
    topDim: ["临安春雨初霁"],
  });

  assertEquals(needValue(result, "puzzles.Puzzle.__origin__"), "recognition");
  assertEquals(needValue(result, "puzzles.Puzzle.primary"), "临安/春雨/初霁");
  assertEquals(needValue(result, "puzzles.Puzzle.secondary"), [
    "南宋都城, 今杭州",
    "雨后或雪后转晴",
  ]);
  assertEquals(needValue(result, "puzzles.Puzzle.top_dim"), ["临安春雨初霁"]);
  assertEquals(needValue(result, "puzzles.Puzzle.__hint__"), "");

  const expectedCapabilities: ViewNodeType[] = [
    "column",
    "divider",
    "heading",
    "self-rate",
    "tags",
    "text",
  ];
  assertEquals(instance.capabilities, expectedCapabilities);
});

Deno.test("recognition: 非空 __hint__ 生成手动展开提示", () => {
  const { result } = materialize({
    ...recognitionDefinition,
    __hint__: "回忆《临安春雨初霁》",
  });
  const reveals = nodesOfType(result.draft.view, "reveal");
  assertEquals(reveals.length, 1);
  assertEquals(reveals[0].label, "提示");
  assertEquals(reveals[0].open, "manual");
  const hint = reveals[0].children[0];
  assert(hint.type === "text");
  assertEquals(hint.role, "hint");
  assertEquals(hint.text, "回忆《临安春雨初霁》");
  assertEquals(
    needValue(result, "puzzles.Puzzle.__hint__"),
    "回忆《临安春雨初霁》",
  );
  assert(puzzleCapabilities(result.draft.view).includes("reveal"));
});

// ============================================================================
// cloze
// ============================================================================

Deno.test("cloze: 按分隔符挖空并给出正确答案", () => {
  const { result } = materialize(clozeDefinition);
  assertEquals(result.kind, "cloze");

  const grading = expectAutoGrading(result.draft.grading);
  assertEquals(grading.normalize, ["trim"]);
  assertEquals(grading.rating, { correct: 4, wrong: 2 });

  const clozeNode = clozeNodeOf(result);
  // 题面自身已经足够说明，不再生成“选词填空/原文”这类标题。
  assertEquals(nodesOfType(result.draft.view, "heading").length, 0);
  assertEquals(clozeNode.label, undefined);
  assertEquals(clozeNode.size, "md");
  // 3 个词、min_denominator=2 → floor(3 / 2) = 1 个空
  assertEquals(clozeBlankCount(result), 1);
  assertEquals(Object.keys(grading.expected).length, 1);

  // 还原分词：text token 原样、blank token 用答案回填
  const words: string[] = [];
  for (const token of clozeNode.tokens) {
    if (token.type === "text") {
      words.push(token.text);
      continue;
    }
    const answer = grading.expected[token.id];
    assert(typeof answer === "string");
    assertEquals(token.width, answer.length);
    words.push(answer);
  }
  assertEquals(words, ["临安", "春雨", "初霁"]);
});

Deno.test("cloze: 单空题不生成 bank（回退文本输入，避免唯一候选泄题）", () => {
  const { result } = materialize(clozeDefinition);
  assertEquals(clozeBlankCount(result), 1);
  const clozeNode = clozeNodeOf(result);
  assertEquals(clozeNode.bank, undefined);
  assertEquals(clozeNode.label, undefined);
});

Deno.test("cloze: 多空题词库只放答案词，顺序打乱且可复现", () => {
  const multi = {
    ...clozeDefinition,
    text: "临安/春雨/初霁/宋词/",
    min_denominator: 2,
  };
  const { result } = materialize(multi);
  assertEquals(clozeBlankCount(result), 2);
  const grading = expectAutoGrading(result.draft.grading);
  const clozeNode = clozeNodeOf(result);
  assert(clozeNode.bank !== undefined);
  const bank = clozeNode.bank;
  const answers = Object.values(grading.expected);
  assertEquals(bank.length, answers.length);
  assertEquals([...bank].sort(), [...answers].sort());
  const again = materialize(multi);
  assertEquals(clozeNodeOf(again.result).bank, bank);
});

Deno.test("cloze: 重复答案在 bank 里保留多份（按值使用次数占用）", () => {
  // 全部挖空：3 个空，答案是 ha / ha / ho —— 两个同答案空位必须都能完成。
  const { result, instance } = materialize({
    ...clozeDefinition,
    text: "ha/ha/ho/",
    min_denominator: 1,
  });
  assertEquals(clozeBlankCount(result), 3);
  const clozeNode = clozeNodeOf(result);
  assert(clozeNode.bank !== undefined);
  const counts = new Map<string, number>();
  for (const word of clozeNode.bank) {
    counts.set(word, (counts.get(word) ?? 0) + 1);
  }
  assertEquals(counts.get("ha"), 2);
  assertEquals(counts.get("ho"), 1);

  // 两个空都填 ha 也能判对（判分按 slot 独立比较，不要求 bank 下标唯一）。
  const grading = expectAutoGrading(instance.grading);
  const slots = Object.keys(grading.expected);
  const values: Record<string, string> = {
    [slots[0]]: "ha",
    [slots[1]]: "ha",
    [slots[2]]: "ho",
  };
  const outcome = gradePuzzle(instance, { mode: "auto", values });
  assertEquals(outcome.correct, true);
});

Deno.test("cloze: 挖空数按 min_denominator 计算并夹紧", () => {
  const text = "a/b/c/d/"; // 4 个词
  const one = materialize({ ...clozeDefinition, text, min_denominator: 7 });
  assertEquals(clozeBlankCount(one.result), 1); // floor(4/7)=0 → 夹到 1
  const two = materialize({ ...clozeDefinition, text, min_denominator: 2 });
  assertEquals(clozeBlankCount(two.result), 2);
  const all = materialize({ ...clozeDefinition, text, min_denominator: 1 });
  assertEquals(clozeBlankCount(all.result), 4); // 不会超过词数
  assertThrows(
    () => materialize({ ...clozeDefinition, min_denominator: 0 }),
    PuzzleError,
    "min_denominator",
  );
});

Deno.test("cloze: 全挖空时给可选上下文提示（避免无题面）", () => {
  const { result } = materialize(
    { ...clozeDefinition, text: "临安/春雨/初霁/", min_denominator: 1 },
    { payload: { translation: "临安春雨初霁" } },
  );
  const reveals = flatten(result.draft.view).filter((node) =>
    node.type === "reveal"
  );
  assertEquals(reveals.length, 1);
  assertEquals(
    reveals[0].type === "reveal" ? reveals[0].label : "",
    "上下文提示",
  );
  assertEquals(
    result.needs.find((need) => need.path === "payload.translation")?.value,
    "临安春雨初霁",
  );
});

Deno.test("cloze: 数字字段兼容字符串并保留原始 needs 值", () => {
  const { result } = materialize({
    ...clozeDefinition,
    text: "a/b/c/d/",
    min_denominator: " 2 ",
  });
  assertEquals(clozeBlankCount(result), 2);
  assertEquals(needValue(result, "puzzles.Puzzle.min_denominator"), " 2 ");
});

Deno.test("cloze: gradePuzzle 判分走 trim，正确 4 / 错误 2", () => {
  const { result, instance } = materialize(clozeDefinition);
  const grading = expectAutoGrading(result.draft.grading);
  const values: Record<string, string> = {};
  for (const [slot, answer] of Object.entries(grading.expected)) {
    assert(typeof answer === "string");
    values[slot] = ` ${answer} `; // 顺带验证 normalize: ["trim"]
  }

  const correct = gradePuzzle(instance, { mode: "auto", values });
  assertEquals(correct.correct, true);
  assertEquals(correct.rating, 4);

  const wrongSlot = Object.keys(values)[0];
  const wrong = gradePuzzle(instance, {
    mode: "auto",
    values: { ...values, [wrongSlot]: "错误答案" },
  });
  assertEquals(wrong.correct, false);
  assertEquals(wrong.rating, 2);
  assertEquals(wrong.details?.[wrongSlot], false);
});

Deno.test("cloze: data/needs/capabilities 完整", () => {
  const { result, instance } = materialize(clozeDefinition);
  assertEquals(result.draft.data, {
    text: "临安/春雨/初霁/",
    delimiter: "/",
    minDenominator: 2,
  });
  assertEquals(needValue(result, "puzzles.Puzzle.text"), "临安/春雨/初霁/");
  assertEquals(needValue(result, "puzzles.Puzzle.delimiter"), "/");
  assertEquals(needValue(result, "puzzles.Puzzle.min_denominator"), 2);

  const expectedCapabilities: ViewNodeType[] = [
    "actions",
    "button",
    "cloze",
    "column",
  ];
  assertEquals(instance.capabilities, expectedCapabilities);
});

Deno.test("cloze: 非空 __hint__ 生成提示并影响 capabilities", () => {
  const { result, instance } = materialize({
    ...clozeDefinition,
    __hint__: "想想《临安春雨初霁》",
  });
  const reveals = nodesOfType(result.draft.view, "reveal");
  assertEquals(reveals.length, 1);
  assertEquals(reveals[0].label, "提示");
  assert(instance.capabilities.includes("reveal"));
});

// ============================================================================
// mcq
// ============================================================================

Deno.test("mcq: 题数/选项 id/正确答案与 data 对应", () => {
  const { result } = materialize(mcqDefinition);
  assertEquals(result.kind, "mcq");

  const grading = expectAutoGrading(result.draft.grading);
  const choices = choicesOf(result);
  assertEquals(choices.length, 2); // max_riddles_num = 2
  assertEquals(choices.map((node) => node.slot), ["q0", "q1"]);

  const questionTexts = nodesOfType(result.draft.view, "text")
    .filter((node) => node.role === "primary")
    .map((node) => node.text);
  const data = result.draft.data;
  assert(data !== undefined);
  const questions = data["questions"];
  assert(Array.isArray(questions));
  assertEquals(questions.length, 2);

  for (const [index, node] of choices.entries()) {
    assertEquals(node.options.length, 4);
    const ids = node.options.map((option) => option.id);
    assertEquals(new Set(ids).size, 4);
    for (const [optionIndex, id] of ids.entries()) {
      assertEquals(id, `q${index}-opt-${optionIndex}`);
    }

    const correctId = grading.expected[`q${index}`];
    assert(typeof correctId === "string");
    const correctOption = node.options.find((option) =>
      option.id === correctId
    );
    assert(correctOption !== undefined);

    const record = questions[index];
    assert(isJsonObject(record));
    assertEquals(record["question"], questionTexts[index]);
    assertEquals(record["answer"], correctOption.label);
    assertEquals(record["answerOptionId"], correctId);
  }
});

Deno.test("mcq: max_riddles_num 夹紧到 1–5 且兼容字符串", () => {
  const base: JsonObject = {
    __origin__: "mcq",
    __hint__: "",
    mapping: { a: "1", b: "2", c: "3", d: "4", e: "5", f: "6" },
    jammer: [],
    max_riddles_num: "10",
    prefix: "",
  };
  assertEquals(choicesOf(materialize(base).result).length, 5); // 上限 5
  assertEquals(
    choicesOf(materialize({ ...base, max_riddles_num: 0 }).result).length,
    1, // 下限 1
  );
  assertEquals(
    choicesOf(materialize({ ...base, max_riddles_num: " 2 " }).result).length,
    2,
  );
});

Deno.test("mcq: 干扰池不足时重复填充到 4 个选项", () => {
  const definition: JsonObject = {
    __origin__: "mcq",
    __hint__: "",
    mapping: { a: "1", b: "2" },
    jammer: [],
    max_riddles_num: 1,
    prefix: "",
  };
  const { result } = materialize(definition);
  const choices = choicesOf(result)[0];
  assertEquals(choices.options.length, 4);

  const grading = expectAutoGrading(result.draft.grading);
  const correctId = grading.expected["q0"];
  assert(typeof correctId === "string");
  const distractorLabels = choices.options
    .filter((option) => option.id !== correctId)
    .map((option) => option.label);
  assertEquals(distractorLabels.length, 3);
  // 只有 1 个可用干扰项，剩下两个位置重复填充
  assertEquals(distractorLabels, [
    distractorLabels[0],
    distractorLabels[0],
    distractorLabels[0],
  ]);
});

Deno.test("mcq: 完全没有干扰项时抛 PuzzleError", () => {
  assertThrows(
    () =>
      materializeLegacyPuzzle(createContext({
        __origin__: "mcq",
        __hint__: "",
        mapping: { 临安: "南宋都城, 今杭州" },
        jammer: [],
        max_riddles_num: 1,
        prefix: "",
      })),
    PuzzleError,
    "干扰项",
  );
});

Deno.test("mcq: primary/__hint__ 进入视图，prefix 变成标题", () => {
  const { result, instance } = materialize(mcqDefinition);
  const view = expectColumn(result.draft.view);

  assertEquals(nodesOfType(view, "heading")[0].text, "选择正确项");
  const context = nodesOfType(view, "text").find((node) =>
    node.role === "secondary"
  );
  assert(context !== undefined);
  assertEquals(context.text, "临安/春雨/初霁");

  const reveals = nodesOfType(view, "reveal");
  assertEquals(reveals.length, 1);
  assertEquals(reveals[0].label, "提示");
  assertEquals(needValue(result, "puzzles.Puzzle.primary"), "临安/春雨/初霁");
  assert(instance.capabilities.includes("choices"));
  assert(instance.capabilities.includes("reveal"));
});

Deno.test("mcq: gradePuzzle 全对 4 / 有错 2", () => {
  const { result, instance } = materialize(mcqDefinition);
  const grading = expectAutoGrading(result.draft.grading);
  const answers: Record<string, string> = {};
  for (const [slot, optionId] of Object.entries(grading.expected)) {
    assert(typeof optionId === "string");
    answers[slot] = optionId;
  }
  const correct = gradePuzzle(instance, { mode: "auto", values: answers });
  assertEquals(correct.correct, true);
  assertEquals(correct.rating, 4);

  const wrongAnswers: Record<string, string> = {};
  for (const [index, node] of choicesOf(result).entries()) {
    const wrongOption = node.options.find(
      (option) => option.id !== answers[`q${index}`],
    );
    assert(wrongOption !== undefined);
    wrongAnswers[`q${index}`] = wrongOption.id;
  }
  const wrong = gradePuzzle(instance, { mode: "auto", values: wrongAnswers });
  assertEquals(wrong.correct, false);
  assertEquals(wrong.rating, 2);
});

// ============================================================================
// 确定性与上下文
// ============================================================================

Deno.test("legacy: 固定随机序列可复现题面", () => {
  const clozeFirst = materialize(clozeDefinition, { random: createRandom(42) });
  const clozeSecond = materialize(clozeDefinition, {
    random: createRandom(42),
  });
  assertEquals(clozeFirst.result.draft, clozeSecond.result.draft);
  assertEquals(clozeFirst.result.needs, clozeSecond.result.needs);

  const mcqFirst = materialize(mcqDefinition, { random: createRandom(7) });
  const mcqSecond = materialize(mcqDefinition, { random: createRandom(7) });
  assertEquals(mcqFirst.result.draft, mcqSecond.result.draft);
});

Deno.test("legacy: id/seed/kind 原样保留，上下文不被修改", () => {
  const context = Object.freeze(createContext(recognitionDefinition, {
    id: "临安春雨初霁:procession-0:3",
    seed: "session-seed",
  }));
  const result = materializeLegacyPuzzle(context);
  assertEquals(result.kind, "recognition");
  assertEquals(result.kind, recognitionDefinition["__origin__"]);

  const instance: PuzzleInstance = {
    irVersion: PUZZLE_IR_VERSION,
    materializerVersion: PUZZLE_MATERIALIZER_VERSION,
    id: context.id,
    kind: result.kind,
    seed: context.seed,
    needs: result.needs,
    data: result.draft.data ?? {},
    view: result.draft.view,
    grading: result.draft.grading,
    capabilities: puzzleCapabilities(result.draft.view),
  };
  assertPuzzleInstance(instance);
  assertEquals(instance.id, "临安春雨初霁:procession-0:3");
  assertEquals(instance.seed, "session-seed");

  // id/seed 只影响装配，不影响题面：同一 random 序列下题面一致
  const otherContext = createContext(recognitionDefinition, {
    id: "另一个:procession-9:1",
    seed: "another-seed",
    random: createRandom(1),
  });
  const baseline = materializeLegacyPuzzle(
    createContext(recognitionDefinition, { random: createRandom(1) }),
  );
  assertEquals(materializeLegacyPuzzle(otherContext).draft, baseline.draft);
});

// ============================================================================
// 字段校验
// ============================================================================

Deno.test("legacy: 缺字段/类型错误统一抛 PuzzleError", () => {
  const cases: { name: string; definition: JsonObject; includes: string }[] = [
    {
      name: "recognition 缺 primary",
      definition: { __origin__: "recognition", secondary: [], top_dim: [] },
      includes: "primary",
    },
    {
      name: "recognition secondary 不是数组",
      definition: {
        __origin__: "recognition",
        primary: "内容",
        secondary: "笔记",
        top_dim: [],
      },
      includes: "secondary",
    },
    {
      name: "cloze 缺 text",
      definition: { __origin__: "cloze", delimiter: "/", min_denominator: 2 },
      includes: "text",
    },
    {
      name: "cloze 空 text",
      definition: {
        __origin__: "cloze",
        text: "",
        delimiter: "/",
        min_denominator: 2,
      },
      includes: "分词后为空",
    },
    {
      name: "cloze 空 delimiter",
      definition: {
        __origin__: "cloze",
        text: "a/b",
        delimiter: "",
        min_denominator: 2,
      },
      includes: "delimiter",
    },
    {
      name: "cloze 非法 min_denominator",
      definition: {
        __origin__: "cloze",
        text: "a/b",
        delimiter: "/",
        min_denominator: "abc",
      },
      includes: "min_denominator",
    },
    {
      name: "mcq 缺 mapping",
      definition: {
        __origin__: "mcq",
        jammer: [],
        max_riddles_num: 1,
        prefix: "",
      },
      includes: "mapping",
    },
    {
      name: "mcq mapping 不是对象",
      definition: {
        __origin__: "mcq",
        mapping: [],
        jammer: [],
        max_riddles_num: 1,
        prefix: "",
      },
      includes: "mapping",
    },
    {
      name: "mcq mapping 值不是字符串",
      definition: {
        __origin__: "mcq",
        mapping: { 临安: 1 },
        jammer: [],
        max_riddles_num: 1,
        prefix: "",
      },
      includes: "临安",
    },
    {
      name: "mcq jammer 不是数组",
      definition: {
        __origin__: "mcq",
        mapping: { 临安: "南宋都城" },
        jammer: "干扰项",
        max_riddles_num: 1,
        prefix: "",
      },
      includes: "jammer",
    },
    {
      name: "mcq 空 mapping",
      definition: {
        __origin__: "mcq",
        mapping: {},
        jammer: [],
        max_riddles_num: 1,
        prefix: "",
      },
      includes: "为空",
    },
  ];

  for (const testCase of cases) {
    assertThrows(
      () => materializeLegacyPuzzle(createContext(testCase.definition)),
      PuzzleError,
      testCase.includes,
      testCase.name,
    );
  }
});
