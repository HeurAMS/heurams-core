/**
 * Puzzle IR TUI 参考前端测试
 *
 * 全部用 FakeTerminal 注入按键序列、捕获输出，不依赖真实 TTY：
 *
 * - 三型真实 legacy IR（materializePuzzle 造 recognition / cloze / mcq）；
 * - 键盘流程：Tab/↑↓ 焦点、字符/Backspace、数字/左右选择、空格多选；
 * - h 提示、r 重置、q / Ctrl-C 中止、空输入判错；
 * - autoInteraction（--auto / headless）不读键盘；
 * - 通用新视图组合、未知节点降级、self 题缺控件不崩溃；
 * - 中文宽度折行与标题渲染。
 *
 * @module
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";

import type { JsonObject } from "../../core/mod.ts";
import type { KeyEvent } from "../../lispite/line_editor.ts";
import { stringWidth } from "../../lispite/line_editor.ts";
import type { Orbital, SchedulableAtom } from "../../models/particles/mod.ts";
import { bankWordChoices } from "../bank.ts";
import {
  type ChoicesViewNode,
  type ClozeViewNode,
  PUZZLE_IR_VERSION,
  PUZZLE_MATERIALIZER_VERSION,
  puzzleCapabilities,
  type PuzzleGrading,
  type PuzzleInstance,
  type PuzzleInteraction,
  type ViewNode,
} from "../ir.ts";
import { PuzzleLibrary } from "../library.ts";
import { materializePuzzle } from "../materialize.ts";
import {
  collectViewComponents,
  DenoTerminal,
  renderPuzzleFrame,
  runPuzzleTui,
  stripAnsi,
  type TuiTerminal,
} from "./mod.ts";

// ============================================================================
// 假终端与按键
// ============================================================================

/** 可注入按键、捕获输出的 TuiTerminal 测试替身 */
class FakeTerminal implements TuiTerminal {
  readonly width: number;
  readonly interactive: boolean;
  readonly writes: string[] = [];
  readonly rawModes: boolean[] = [];
  readonly #keys: readonly KeyEvent[];
  #cursor = 0;

  constructor(
    keys: readonly KeyEvent[] = [],
    options: { width?: number; interactive?: boolean } = {},
  ) {
    this.#keys = keys;
    this.width = options.width ?? 80;
    this.interactive = options.interactive ?? false;
  }

  write(text: string): void {
    this.writes.push(text);
  }

  readKey(): Promise<KeyEvent | null> {
    const key = this.#keys[this.#cursor];
    if (key === undefined) return Promise.resolve(null);
    this.#cursor += 1;
    return Promise.resolve(key);
  }

  setRawMode(enabled: boolean): void {
    this.rawModes.push(enabled);
  }

  /** 所有输出拼接后的纯文本（已去 ANSI） */
  get text(): string {
    return stripAnsi(this.writes.join(""));
  }

  /** 已消费的按键数 */
  get readCount(): number {
    return this.#cursor;
  }
}

const ENTER: KeyEvent = { type: "enter" };
const TAB: KeyEvent = { type: "char", char: "\t" };
const SPACE: KeyEvent = { type: "char", char: " " };
const BACKSPACE: KeyEvent = { type: "backspace" };
const RIGHT: KeyEvent = { type: "right" };
const UP: KeyEvent = { type: "up" };
const DOWN: KeyEvent = { type: "down" };
const CTRL_C: KeyEvent = { type: "interrupt" };

/** 把一段文本拆成逐字符按键（中文按码点） */
function charKeys(text: string): KeyEvent[] {
  return Array.from(text).map((char) => ({ type: "char", char }));
}

// ============================================================================
// 真实 legacy IR 夹具（引用 materialize_test.ts 的构造方式）
// ============================================================================

function makeAtom(
  ident: string,
  puzzles: JsonObject,
  alia: string,
): SchedulableAtom {
  let activated = false;
  const runtime = {
    locked: false,
    minRate: Number.POSITIVE_INFINITY,
    newActivation: true,
  };
  return {
    ident,
    content: { puzzles },
    puzzlesConfig: puzzles,
    orbital: makeOrbital(alia),
    runtime,
    isActivated: () => activated,
    activate(): void {
      activated = true;
    },
    revise(): void {
      if (runtime.locked && Number.isFinite(runtime.minRate)) {
        runtime.newActivation = false;
      }
    },
    lock(locked = true): boolean {
      runtime.locked = locked;
      return locked;
    },
    minimize(rating: number): void {
      runtime.minRate = Math.min(runtime.minRate, rating);
    },
  };
}

function makeOrbital(alia: string): Orbital {
  return {
    schedule: ["recognition", "final_review"],
    routes: {
      recognition: [[alia, 1]],
      final_review: [[alia, 1]],
    },
  };
}

/** 用真实 dispatcher 物化一份 legacy 谜题 */
function materializeLegacy(
  definition: JsonObject,
  alia: string,
): PuzzleInstance {
  return materializePuzzle({
    atom: makeAtom("u1", { [alia]: definition }, alia),
    alia,
    puzzleType: String(definition["__origin__"] ?? "legacy"),
    library: PuzzleLibrary.fromSources([]),
    id: "u1:0:0",
    seed: "seed-1",
  });
}

function recognitionDefinition(hint: string): JsonObject {
  return {
    __origin__: "recognition",
    __hint__: hint,
    primary: "临安春雨初霁",
    secondary: ["南宋都城, 今杭州", "雨后或雪后转晴"],
    top_dim: ["临安春雨初霁"],
  };
}

function clozeDefinition(): JsonObject {
  return {
    __origin__: "cloze",
    __hint__: "提示：答案和天气有关",
    text: "临安/春雨/初霁/",
    delimiter: "/",
    min_denominator: 2,
  };
}

function mcqDefinition(): JsonObject {
  return {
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
}

/** 取一个 auto 判分实例的唯一/首个 slot 与正确答案 */
function firstExpected(
  instance: PuzzleInstance,
): { slot: string; answer: string } {
  const grading = instance.grading;
  assert(grading.mode === "auto", "期望 auto 判分");
  const entry = Object.entries(grading.expected)[0];
  assert(entry !== undefined, "auto 判分至少有一个 expected slot");
  const [slot, raw] = entry;
  return { slot, answer: Array.isArray(raw) ? raw[0] ?? "" : raw };
}

/** 按 slot 找 choices 节点（测试断言用） */
function findChoices(view: ViewNode, slot: string): ChoicesViewNode {
  let found: ChoicesViewNode | undefined;
  const visit = (node: ViewNode): void => {
    if (found !== undefined) return;
    if (node.type === "choices" && node.slot === slot) {
      found = node;
      return;
    }
    if (
      node.type === "column" || node.type === "row" || node.type === "grid" ||
      node.type === "actions" || node.type === "reveal"
    ) {
      for (const child of node.children) visit(child);
    }
  };
  visit(view);
  assert(found !== undefined, `找不到 slot=${slot} 的 choices 节点`);
  return found;
}

/** 取视图里的第一个 cloze 节点（TUI bank 测试用） */
function findCloze(view: ViewNode): ClozeViewNode {
  let found: ClozeViewNode | undefined;
  const visit = (node: ViewNode): void => {
    if (found !== undefined) return;
    if (node.type === "cloze") {
      found = node;
      return;
    }
    if (
      node.type === "column" || node.type === "row" || node.type === "grid" ||
      node.type === "actions" || node.type === "reveal"
    ) {
      for (const child of node.children) visit(child);
    }
  };
  visit(view);
  assert(found !== undefined, "找不到 cloze 节点");
  return found;
}

/** 词库里某个词对应的数字键（去重顺序 + 1；同值取第一个） */
function bankDigit(instance: PuzzleInstance, word: string): number {
  const bank = findCloze(instance.view).bank;
  assert(bank !== undefined, "期望带 bank 的 cloze");
  const index = bankWordChoices(bank).findIndex((choice) =>
    choice.word === word
  );
  assert(index >= 0, `词库里没有 ${word}`);
  return index + 1;
}

/** 全部挖空的重复答案 cloze：hablo / hablo / comes */
function duplicateClozeDefinition(): JsonObject {
  return {
    __origin__: "cloze",
    __hint__: "",
    text: "hablo/hablo/comes/",
    delimiter: "/",
    min_denominator: 1,
  };
}

/** 两个空、词库计数 ha=1 / ho=2（测试"已用完"提示） */
function unevenClozeDefinition(): JsonObject {
  return {
    __origin__: "cloze",
    __hint__: "",
    text: "ha/ho/ho/",
    delimiter: "/",
    min_denominator: 1,
  };
}

/** 手写一份通用（非 legacy）IR 实例，用来验证前端不针对具体题型写死 */
function customInstance(
  view: ViewNode,
  grading: PuzzleGrading,
): PuzzleInstance {
  return {
    irVersion: PUZZLE_IR_VERSION,
    materializerVersion: PUZZLE_MATERIALIZER_VERSION,
    id: "custom:0:0",
    kind: "custom",
    seed: "seed-custom",
    needs: [],
    data: {},
    view,
    grading,
    capabilities: puzzleCapabilities(view),
  };
}

/** 两个文本输入 + 总计 4 分的 auto 判分题（Tab/上下键焦点测试） */
function twoInputInstance(): PuzzleInstance {
  const view: ViewNode = {
    type: "column",
    gap: "md",
    children: [
      { type: "heading", text: "默写两个词", level: 2 },
      { type: "input", slot: "first", label: "第一个" },
      { type: "input", slot: "second", label: "第二个" },
    ],
  };
  const grading: PuzzleGrading = {
    mode: "auto",
    expected: { first: "你好", second: "世界" },
    normalize: ["trim"],
    rating: { correct: 4, wrong: 2 },
  };
  return customInstance(view, grading);
}

// ============================================================================
// 三型 legacy IR：真实键盘流程
// ============================================================================

Deno.test("TUI recognition：h 展开提示、未选自评给警告、数字 5 提交、Enter 返回", async () => {
  const instance = materializeLegacy(
    recognitionDefinition("陆游写于临安"),
    "Recognition",
  );
  assertEquals(instance.kind, "recognition");
  const terminal = new FakeTerminal(
    [
      { type: "char", char: "h" },
      ENTER,
      ...charKeys("5"),
      ENTER,
    ],
    { interactive: true },
  );

  const result = await runPuzzleTui(instance, {
    terminal,
    title: "cngk-t · u/1 · quick_review",
  });

  assertEquals(result.aborted, false);
  assertEquals(result.interaction, { mode: "self", rating: 5 });
  assertEquals(result.outcome.rating, 5);
  assertEquals(result.outcome.correct, null);
  // 标题、自评选项、h 展开后的提示、未选择警告都渲染过
  assertStringIncludes(terminal.text, "cngk-t · u/1 · quick_review");
  assertStringIncludes(terminal.text, "完美回想");
  assertStringIncludes(terminal.text, "陆游写于临安");
  assertStringIncludes(terminal.text, "请先按 0–5 选择记忆程度");
  // raw 模式由 run 管理：进入 true、退出 false
  assertEquals(terminal.rawModes, [true, false]);
});

Deno.test("TUI cloze：输入中文 + Backspace 后提交，rating=4", async () => {
  const instance = materializeLegacy(clozeDefinition(), "FillBlank");
  assertEquals(instance.kind, "cloze");
  const { slot, answer } = firstExpected(instance);
  const terminal = new FakeTerminal([
    ...charKeys(answer),
    ...charKeys("x"),
    BACKSPACE,
    ENTER,
    ENTER,
  ]);

  const result = await runPuzzleTui(instance, { terminal });

  assertEquals(result.aborted, false);
  assertEquals(result.interaction.mode, "auto");
  if (result.interaction.mode !== "auto") return;
  assertEquals(result.interaction.values[slot], answer);
  assertEquals(result.outcome.correct, true);
  assertEquals(result.outcome.rating, 4);
  assertStringIncludes(terminal.text, "✓ 正确");
  assertStringIncludes(terminal.text, "rating: 4");
  assertStringIncludes(terminal.text, `正确答案 ${answer}`);
});

Deno.test("TUI cloze：空输入提交直接判错 rating=2，不崩溃", async () => {
  const instance = materializeLegacy(clozeDefinition(), "FillBlank");
  const terminal = new FakeTerminal([ENTER, ENTER]);

  const result = await runPuzzleTui(instance, { terminal });

  assertEquals(result.aborted, false);
  assertEquals(result.outcome.correct, false);
  assertEquals(result.outcome.rating, 2);
  assertStringIncludes(terminal.text, "✗ 错误");
  assertStringIncludes(terminal.text, "rating: 2");
});

Deno.test("TUI 词库：多空点选（含重复答案）可完成，渲染词库与占用量", async () => {
  const instance = materializeLegacy(duplicateClozeDefinition(), "FillBlank");
  const cloze = findCloze(instance.view);
  assert(cloze.bank !== undefined);
  assertEquals(cloze.bank.length, 3);
  const hablo = String(bankDigit(instance, "hablo"));
  const comes = String(bankDigit(instance, "comes"));
  // hablo 在词库里有 2 份：同一个值选两次应该分别填入两个空位。
  const terminal = new FakeTerminal([
    ...charKeys(hablo),
    ...charKeys(hablo),
    ...charKeys(comes),
    ENTER,
    ENTER,
  ]);

  const result = await runPuzzleTui(instance, { terminal });

  assertEquals(result.aborted, false);
  assertEquals(result.interaction, {
    mode: "auto",
    values: { "blank-0": "hablo", "blank-1": "hablo", "blank-2": "comes" },
  });
  assertEquals(result.outcome.correct, true);
  assertEquals(result.outcome.rating, 4);
  assertStringIncludes(terminal.text, "词库");
  assertStringIncludes(terminal.text, "hablo×2");
  assertStringIncludes(terminal.text, "1–9 选词");
  assertStringIncludes(terminal.text, "正确答案 hablo");
});

Deno.test("TUI 词库：Backspace 撤回最后空位后可以换词完成", async () => {
  const instance = materializeLegacy(duplicateClozeDefinition(), "FillBlank");
  const hablo = String(bankDigit(instance, "hablo"));
  const comes = String(bankDigit(instance, "comes"));
  // hablo → 第 1 空；comes → 第 2 空；Backspace 撤回 comes；再选 hablo/comes。
  const terminal = new FakeTerminal([
    ...charKeys(hablo),
    ...charKeys(comes),
    BACKSPACE,
    ...charKeys(hablo),
    ...charKeys(comes),
    ENTER,
    ENTER,
  ]);

  const result = await runPuzzleTui(instance, { terminal });

  assertEquals(result.interaction, {
    mode: "auto",
    values: { "blank-0": "hablo", "blank-1": "hablo", "blank-2": "comes" },
  });
  assertEquals(result.outcome.correct, true);
});

Deno.test("TUI 词库：值用完时给提示，不占用其他词", async () => {
  const instance = materializeLegacy(unevenClozeDefinition(), "FillBlank");
  const ha = String(bankDigit(instance, "ha"));
  const ho = String(bankDigit(instance, "ho"));
  const terminal = new FakeTerminal([
    ...charKeys(ha),
    ...charKeys(ha), // ha 只有 1 份 → 提示已用完
    ...charKeys(ho),
    ...charKeys(ho),
    ENTER,
    ENTER,
  ]);

  const result = await runPuzzleTui(instance, { terminal });

  assertStringIncludes(terminal.text, "在词库里已用完");
  assertEquals(result.interaction, {
    mode: "auto",
    values: { "blank-0": "ha", "blank-1": "ho", "blank-2": "ho" },
  });
  assertEquals(result.outcome.correct, true);
});

Deno.test("TUI 单空 cloze：不生成 bank，回退文本输入（不渲染词库）", async () => {
  const instance = materializeLegacy(clozeDefinition(), "FillBlank");
  assertEquals(findCloze(instance.view).bank, undefined);
  assertEquals(
    collectViewComponents(instance.view).map((component) => component.kind),
    ["blank"],
  );
  const { answer } = firstExpected(instance);
  const terminal = new FakeTerminal([...charKeys(answer), ENTER, ENTER]);
  const result = await runPuzzleTui(instance, { terminal });
  assertEquals(result.outcome.correct, true);
  assert(!terminal.text.includes("词库"), "单空题不应出现词库行");
});

Deno.test("TUI 单空旧 IR 带 bank：防御性回退文本输入（不点选）", async () => {
  // materializerVersion 1 的旧题面可能单空也带 bank；前端不能把唯一候选
  // 当成点选词库，否则等于直接显示答案。
  const view: ViewNode = {
    type: "cloze",
    tokens: [{ type: "blank", id: "b1" }],
    bank: ["答案"],
  };
  const instance = customInstance(view, {
    mode: "auto",
    expected: { b1: "答案" },
    normalize: ["trim"],
    rating: { correct: 4, wrong: 2 },
  });
  assertEquals(
    collectViewComponents(instance.view).map((component) => component.kind),
    ["blank"],
  );
  const terminal = new FakeTerminal([...charKeys("答案"), ENTER, ENTER]);
  const result = await runPuzzleTui(instance, { terminal });
  assertEquals(result.outcome.correct, true);
  assert(!terminal.text.includes("词库"), "单空旧 IR 不应渲染词库");
});

Deno.test("TUI mcq：数字选择 + Tab 换焦点后全部答对，rating=4", async () => {
  const instance = materializeLegacy(mcqDefinition(), "SelectMeaning");
  assertEquals(instance.kind, "mcq");
  const grading = instance.grading;
  assert(grading.mode === "auto", "mcq 必须是 auto 判分");
  const slots = Object.keys(grading.expected);
  assertEquals(slots.length, 2);

  const keys: KeyEvent[] = [];
  const chosen: Record<string, string> = {};
  for (const [index, slot] of slots.entries()) {
    if (index > 0) keys.push(TAB);
    const raw = grading.expected[slot];
    const answerId = Array.isArray(raw) ? raw[0] ?? "" : raw;
    const choices = findChoices(instance.view, slot);
    const optionIndex = choices.options.findIndex((option) =>
      option.id === answerId
    );
    assert(optionIndex >= 0, "正确答案必须是一个选项");
    keys.push(...charKeys(String(optionIndex + 1)));
    chosen[slot] = answerId;
  }
  keys.push(ENTER, ENTER);

  const terminal = new FakeTerminal(keys);
  const result = await runPuzzleTui(instance, { terminal });

  assertEquals(result.aborted, false);
  assertEquals(result.interaction, { mode: "auto", values: chosen });
  assertEquals(result.outcome.correct, true);
  assertEquals(result.outcome.rating, 4);
  assertStringIncludes(terminal.text, "✓ 正确");
});

// ============================================================================
// 通用 IR（非 legacy 视图组合）
// ============================================================================

Deno.test("TUI 通用视图：多个 input + 多选 choices + annotation/tags/reveal", async () => {
  const view: ViewNode = {
    type: "column",
    gap: "md",
    children: [
      { type: "heading", text: "通用组合题", level: 2 },
      { type: "text", role: "secondary", text: "按顺序填写两个词" },
      { type: "input", slot: "first", label: "第一个" },
      {
        type: "input",
        slot: "second",
        label: "第二个",
        placeholder: "第二个词",
      },
      {
        type: "choices",
        slot: "picks",
        multiple: true,
        label: "多选",
        options: [
          { id: "a", label: "甲" },
          { id: "b", label: "乙" },
          { id: "c", label: "丙" },
        ],
      },
      {
        type: "reveal",
        label: "提示",
        open: "manual",
        children: [{ type: "text", role: "hint", text: "提示内容：天干" }],
      },
      { type: "annotation", items: ["笔记一", "笔记二"] },
      { type: "tags", items: ["标签A", "标签B"] },
      {
        type: "actions",
        children: [{
          type: "button",
          action: "submit",
          label: "提交",
          tone: "primary",
        }],
      },
    ],
  };
  const grading: PuzzleGrading = {
    mode: "auto",
    expected: { first: "你好", second: "世界", picks: ["a", "c"] },
    normalize: ["trim"],
    rating: { correct: 4, wrong: 2 },
  };
  const instance = customInstance(view, grading);

  const terminal = new FakeTerminal([
    ...charKeys("你好"),
    TAB,
    ...charKeys("世界"),
    TAB,
    SPACE,
    RIGHT,
    RIGHT,
    SPACE,
    ENTER,
    ENTER,
  ]);
  const result = await runPuzzleTui(instance, { terminal });

  assertEquals(result.aborted, false);
  assertEquals(result.interaction, {
    mode: "auto",
    values: { first: "你好", second: "世界", picks: ["a", "c"] },
  });
  assertEquals(result.outcome.correct, true);
  assertEquals(result.outcome.rating, 4);
  // tags / annotation / actions 都渲染了；manual reveal 默认折叠
  assertStringIncludes(terminal.text, "笔记一");
  assertStringIncludes(terminal.text, "标签A");
  assertStringIncludes(terminal.text, "[提交]");
  assertStringIncludes(terminal.text, "▸ 提示（按 h 展开）");
  assert(!terminal.text.includes("提示内容：天干"));
});

Deno.test("TUI choices 单选：←/→ 移动即选择，rating=4", async () => {
  const view: ViewNode = {
    type: "column",
    children: [
      {
        type: "choices",
        slot: "pick",
        label: "单选",
        options: [
          { id: "a", label: "甲" },
          { id: "b", label: "乙" },
          { id: "c", label: "丙" },
        ],
      },
    ],
  };
  const instance = customInstance(view, {
    mode: "auto",
    expected: { pick: "b" },
    rating: { correct: 4, wrong: 2 },
  });

  const terminal = new FakeTerminal([RIGHT, ENTER, ENTER]);
  const result = await runPuzzleTui(instance, { terminal });

  assertEquals(result.interaction, { mode: "auto", values: { pick: "b" } });
  assertEquals(result.outcome.correct, true);
  assertEquals(result.outcome.rating, 4);
});

Deno.test("TUI Tab 切换焦点：字符只进当前 input", async () => {
  const terminal = new FakeTerminal([
    ...charKeys("你好"),
    TAB,
    ...charKeys("世界"),
    ENTER,
    ENTER,
  ]);
  const result = await runPuzzleTui(twoInputInstance(), { terminal });

  assertEquals(result.interaction, {
    mode: "auto",
    values: { first: "你好", second: "世界" },
  });
  assertEquals(result.outcome.correct, true);
  assertEquals(result.outcome.rating, 4);
});

Deno.test("TUI ↑/↓ 切换焦点：下行后输入进第二个 input，上行回到第一个", async () => {
  const terminal = new FakeTerminal([
    ...charKeys("你好"),
    DOWN,
    ...charKeys("世界"),
    ENTER,
    ENTER,
  ]);
  const result = await runPuzzleTui(twoInputInstance(), { terminal });

  assertEquals(result.interaction, {
    mode: "auto",
    values: { first: "你好", second: "世界" },
  });
  assertEquals(result.outcome.rating, 4);

  // ↑ 从第二个 input 回到第一个：退格删掉“好”，再输入“呢”
  const secondTerminal = new FakeTerminal([
    ...charKeys("你好"),
    DOWN,
    ...charKeys("世界"),
    UP,
    BACKSPACE,
    ...charKeys("呢"),
    ENTER,
    ENTER,
  ]);
  const secondResult = await runPuzzleTui(twoInputInstance(), {
    terminal: secondTerminal,
  });
  assertEquals(secondResult.interaction, {
    mode: "auto",
    values: { first: "你呢", second: "世界" },
  });
  assertEquals(secondResult.outcome.rating, 2);
});

// ============================================================================
// autoInteraction（--auto / headless）
// ============================================================================

Deno.test("TUI autoInteraction：自动填充判分渲染，不读键盘", async () => {
  const instance = materializeLegacy(clozeDefinition(), "FillBlank");
  const { slot, answer } = firstExpected(instance);
  const terminal = new FakeTerminal([{ type: "char", char: "q" }]);
  const interaction: PuzzleInteraction = {
    mode: "auto",
    values: { [slot]: answer },
  };

  const result = await runPuzzleTui(instance, {
    terminal,
    autoInteraction: interaction,
  });

  assertEquals(result.aborted, false);
  assertEquals(result.interaction, interaction);
  assertEquals(result.outcome.correct, true);
  assertEquals(result.outcome.rating, 4);
  assertEquals(terminal.readCount, 0);
  assertEquals(terminal.rawModes, []);
  assertStringIncludes(terminal.text, "✓ 正确");
  assertStringIncludes(terminal.text, "rating: 4");
});

Deno.test("TUI autoInteraction：self 题直接记录自评 rating", async () => {
  const instance = materializeLegacy(
    recognitionDefinition("陆游写于临安"),
    "Recognition",
  );
  const terminal = new FakeTerminal();
  const result = await runPuzzleTui(instance, {
    terminal,
    autoInteraction: { mode: "self", rating: 3 },
  });

  assertEquals(result.aborted, false);
  assertEquals(result.outcome.rating, 3);
  assertEquals(result.outcome.correct, null);
  assertEquals(terminal.readCount, 0);
  assertStringIncludes(terminal.text, "自评已记录：rating 3");
});

// ============================================================================
// 中止 / 重置 / reveal
// ============================================================================

Deno.test("TUI q 中止：返回 aborted=true 且不进入判分反馈", async () => {
  const instance = materializeLegacy(
    recognitionDefinition("陆游写于临安"),
    "Recognition",
  );
  const terminal = new FakeTerminal([{ type: "char", char: "q" }]);
  const result = await runPuzzleTui(instance, { terminal });

  assertEquals(result.aborted, true);
  assertEquals(result.interaction, { mode: "self", rating: 0 });
  assertEquals(terminal.rawModes, [true, false]);
  assertStringIncludes(terminal.text, "已中止");
});

Deno.test("TUI Ctrl-C 中止：文本输入聚焦时也能中止", async () => {
  const instance = materializeLegacy(clozeDefinition(), "FillBlank");
  const terminal = new FakeTerminal([...charKeys("临"), CTRL_C]);
  const result = await runPuzzleTui(instance, { terminal });

  assertEquals(result.aborted, true);
  assertEquals(result.outcome.rating, 2); // 中止时按当前内容尽力判分
  assertStringIncludes(terminal.text, "已中止");
});

Deno.test("TUI r 重置：清空已选答案与焦点", async () => {
  const instance = materializeLegacy(mcqDefinition(), "SelectMeaning");
  const grading = instance.grading;
  assert(grading.mode === "auto", "mcq 必须是 auto 判分");
  const slots = Object.keys(grading.expected);

  const keys: KeyEvent[] = [];
  for (const [index, slot] of slots.entries()) {
    if (index > 0) keys.push(TAB);
    const raw = grading.expected[slot];
    const answerId = Array.isArray(raw) ? raw[0] ?? "" : raw;
    const optionIndex = findChoices(instance.view, slot).options.findIndex(
      (option) => option.id === answerId,
    );
    keys.push(...charKeys(String(optionIndex + 1)));
  }
  // 两题都选对后重置，再空提交 → 判错
  keys.push({ type: "char", char: "r" }, ENTER, ENTER);

  const terminal = new FakeTerminal(keys);
  const result = await runPuzzleTui(instance, { terminal });

  assertEquals(result.aborted, false);
  assertEquals(result.outcome.correct, false);
  assertEquals(result.outcome.rating, 2);
  assertStringIncludes(terminal.text, "✗ 错误");
});

Deno.test("TUI reveal：after-submit 在判分后自动展开", async () => {
  const view: ViewNode = {
    type: "column",
    children: [
      { type: "text", role: "primary", text: "题面" },
      {
        type: "reveal",
        label: "答案",
        open: "after-submit",
        children: [{
          type: "text",
          role: "explanation",
          text: "判分后展开的答案",
        }],
      },
    ],
  };
  const instance = customInstance(view, {
    mode: "auto",
    expected: {},
    rating: { correct: 4, wrong: 2 },
  });
  const terminal = new FakeTerminal();
  const result = await runPuzzleTui(instance, {
    terminal,
    autoInteraction: { mode: "auto", values: {} },
  });

  assertEquals(result.outcome.correct, true);
  assertStringIncludes(terminal.text, "判分后展开的答案");
});

// ============================================================================
// 降级 / 健壮性
// ============================================================================

Deno.test("TUI 渲染: 非法 role 等未知样式值安全降级，不产生 undefinedm", () => {
  const view = {
    type: "column",
    children: [
      { type: "text", text: "未知角色的文本", role: "fancy" },
      { type: "text", text: "正常提示", role: "hint" },
    ],
  } as unknown as ViewNode;
  const instance = customInstance(view, { mode: "self" });
  const frame = renderPuzzleFrame(instance, {
    width: 80,
    color: true,
    phase: "input",
    focusIndex: 0,
    values: new Map(),
    choices: new Map(),
    ratings: new Map(),
  });

  assert(!frame.includes("undefinedm"), "不应产出 undefined SGR 参数");
  assert(!frame.includes("\x1b[undefined"));
  // 非法 role 按纯文本输出，合法 role 仍正常着色
  assertStringIncludes(stripAnsi(frame), "未知角色的文本");
  assertStringIncludes(frame, "\x1b[33m正常提示\x1b[0m");
});

Deno.test("TUI 未知节点降级为文本，不影响整帧渲染", async () => {
  const unknownNode = {
    type: "mystery-widget",
    text: "神秘内容",
  } as unknown as ViewNode;
  const view: ViewNode = {
    type: "column",
    children: [
      { type: "heading", text: "未知节点", level: 2 },
      unknownNode,
      { type: "text", text: "正常文本" },
    ],
  };
  const instance = customInstance(view, {
    mode: "auto",
    expected: {},
    rating: { correct: 4, wrong: 2 },
  });
  const terminal = new FakeTerminal();
  const result = await runPuzzleTui(instance, {
    terminal,
    autoInteraction: { mode: "auto", values: {} },
  });

  assertEquals(result.aborted, false);
  assertEquals(result.outcome.correct, true);
  assertStringIncludes(terminal.text, "未知组件 mystery-widget");
  assertStringIncludes(terminal.text, "神秘内容");
  assertStringIncludes(terminal.text, "正常文本");
});

Deno.test("TUI self 题缺少 self-rate 控件：不崩溃，Enter 用 rating 0 兜底", async () => {
  const view: ViewNode = {
    type: "column",
    children: [{ type: "text", role: "primary", text: "只有题面" }],
  };
  const instance = customInstance(view, { mode: "self" });
  const terminal = new FakeTerminal([ENTER, ENTER]);
  const result = await runPuzzleTui(instance, { terminal });

  assertEquals(result.aborted, false);
  assertEquals(result.interaction, { mode: "self", rating: 0 });
  assertEquals(result.outcome.rating, 0);
  assertEquals(result.outcome.correct, null);
  assertStringIncludes(terminal.text, "自评已记录：rating 0");
});

Deno.test("TUI self 题已选控件但未选择：Enter 给警告不提交，随后 0–5 提交", async () => {
  const view: ViewNode = {
    type: "column",
    children: [
      { type: "text", role: "primary", text: "回想一下" },
      {
        type: "self-rate",
        options: [
          { rating: 5, label: "完美回想", shortcut: "5" },
          { rating: 2, label: "错误但熟悉", shortcut: "2" },
        ],
      },
    ],
  };
  const instance = customInstance(view, { mode: "self" });
  const terminal = new FakeTerminal([ENTER, ...charKeys("2"), ENTER]);
  const result = await runPuzzleTui(instance, { terminal });

  assertEquals(result.outcome.rating, 2);
  assertStringIncludes(terminal.text, "请先按 0–5 选择记忆程度");
});

// ============================================================================
// 中文宽度 / 折行 / 终端实现
// ============================================================================

Deno.test("TUI 中文宽度：所有行不超过终端列数，宽字符不被切开", async () => {
  const instance = materializeLegacy(
    recognitionDefinition("陆游写于临安"),
    "Recognition",
  );
  const terminal = new FakeTerminal([], { width: 10 });
  await runPuzzleTui(instance, {
    terminal,
    title: "中文宽度测试",
    autoInteraction: { mode: "self", rating: 5 },
  });

  const lines = terminal.text.split("\n");
  for (const line of lines) {
    assert(
      stringWidth(line) <= 10,
      `行宽超过 10 列: ${JSON.stringify(line)} (${stringWidth(line)})`,
    );
  }
  // 宽字符整体折行（“临安春雨初”恰好 10 列，剩下的“霁”另起一行）
  assertStringIncludes(terminal.text, "临安春雨初\n霁");
  assertEquals(stripAnsi("\x1b[1;36m中文\x1b[0m"), "中文");
});

Deno.test("TUI 终端：DenoTerminal 接受宽度覆盖且不产生终端副作用", () => {
  const terminal = new DenoTerminal({ width: 42 });
  assertEquals(terminal.width, 42);
  assertEquals(typeof terminal.interactive, "boolean");
  // 只用接口能力，不调用 readKey/setRawMode（避免碰真实 TTY）
  assertEquals(typeof terminal.setRawMode, "function");
});
