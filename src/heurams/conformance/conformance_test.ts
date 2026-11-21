/**
 * conformance 测试集（真实 IR fixture + TUI/Web 双参考路径同一批断言）
 *
 * fixture 由 `fixture_sources.ts` 用真实物化管线生成、落盘在 `fixtures/*.json`，
 * 再由 heur codegen 复制给 KiriMemo 测试消费；本测试做两件事：
 *
 * 1. **fixture 真实性**：重新物化并与落盘 JSON 逐字段比对（防止 fixture 手改/漂移）；
 * 2. **双参考路径语义**：对同一份 fixture，TUI 参考渲染器（键盘）与 Web 参考
 *    渲染器（`web/model.ts` 纯逻辑 + `puzzles/bank.ts` 共享语义）必须产出
 *    **相同**的 `PuzzleInteraction` 与判分结果；单空题都回退文本输入，多空题
 *    都能点选完成，重复答案都能填满。注意：这里只能证明 core 内部两条参考路径
 *    自洽；真实客户端渲染由 KiriMemo 的 fixture 测试覆盖（ISS-041）。
 *
 * 覆盖 fixture：单空 / 多空唯一答案 / 多空重复答案 / 带 materials 的真实 repo。
 *
 * @module
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";

import { jsonCodec, type JsonValue } from "../core/mod.ts";
import type { KeyEvent } from "../lispite/line_editor.ts";
import {
  assignBankWord,
  bankAnswerValues,
  bankUsage,
  bankWordChoices,
  bankWordRemaining,
  type ClozeBankLayout,
  clozeBankLayout,
  firstEmptyBlankSlot,
  isBankComplete,
} from "../puzzles/bank.ts";
import { gradePuzzle } from "../puzzles/grade.ts";
import {
  assertPuzzleInstance,
  type ClozeViewNode,
  PUZZLE_MATERIALIZER_VERSION,
  type PuzzleInstance,
  type ViewNode,
} from "../puzzles/ir.ts";
import {
  collectViewComponents,
  renderPuzzleFrame,
  runPuzzleTui,
  type TuiTerminal,
} from "../puzzles/tui/mod.ts";
import { collectWidgets, hasClozeBank } from "../web/model.ts";
import { buildInteraction } from "../web/model.ts";
import {
  buildConformanceFixtures,
  CONFORMANCE_FIXTURE_NAMES,
  type ConformanceFixtureName,
  materialsFixtureRefCount,
} from "./fixture_sources.ts";

// ============================================================================
// fixture 加载
// ============================================================================

const FIXTURES_DIR = new URL("./fixtures/", import.meta.url);

/** 读取落盘 fixture（JSON → PuzzleInstance） */
function loadFixture(name: ConformanceFixtureName): PuzzleInstance {
  const text = Deno.readTextFileSync(new URL(name + ".json", FIXTURES_DIR));
  return jsonCodec.decode(
    new TextEncoder().encode(text),
  ) as unknown as PuzzleInstance;
}

/** 全部落盘 fixture */
function loadFixtures(): Record<ConformanceFixtureName, PuzzleInstance> {
  const fixtures = {} as Record<ConformanceFixtureName, PuzzleInstance>;
  for (const name of CONFORMANCE_FIXTURE_NAMES) {
    fixtures[name] = loadFixture(name);
  }
  return fixtures;
}

// ============================================================================
// 夹具断言小工具
// ============================================================================

/** 深度找第一个 cloze 节点 */
function findClozeNode(view: ViewNode): ClozeViewNode {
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
  if (found === undefined) throw new Error("fixture 里没有 cloze 节点");
  return found;
}

/** auto 判分 fixture 的 slot → 答案 */
function expectedAnswers(instance: PuzzleInstance): Record<string, string> {
  const grading = instance.grading;
  if (grading.mode !== "auto") throw new Error("fixture 必须是 auto 判分");
  const answers: Record<string, string> = {};
  for (const [slot, expected] of Object.entries(grading.expected)) {
    answers[slot] = Array.isArray(expected) ? expected[0] ?? "" : expected;
  }
  return answers;
}

/** 断言类型收窄：取多空 bank 布局 */
function requireBankLayout(instance: PuzzleInstance): ClozeBankLayout {
  const layout = clozeBankLayout(findClozeNode(instance.view));
  if (layout === null) throw new Error(instance.id + " 应该带词库布局");
  return layout;
}

/** 字符串数组排序副本（比较多重集合） */
function sorted(values: readonly string[]): string[] {
  return [...values].sort();
}

/** TUI 按键：字符序列 */
function charKeys(text: string): KeyEvent[] {
  return Array.from(text).map((char) => ({ type: "char", char }));
}

/** 可注入按键的测试终端（与 tui_test 的 FakeTerminal 同构，conformance 自足） */
class ScriptedTerminal implements TuiTerminal {
  readonly width = 100;
  readonly interactive = false;
  readonly writes: string[] = [];
  readonly #keys: readonly KeyEvent[];
  #cursor = 0;

  constructor(keys: readonly KeyEvent[]) {
    this.#keys = keys;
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

  get text(): string {
    return this.writes.join("");
  }
}

/** 词库里某个词的"可选值序号"（bankWordChoices 顺序，1-based 数字键） */
function bankChoiceKey(layout: ClozeBankLayout, word: string): number {
  const index = bankWordChoices(layout.bank).findIndex((choice) =>
    choice.word === word
  );
  if (index < 0) throw new Error("词库里没有 " + word);
  return index + 1;
}

/** 渲染一帧输入阶段（供渲染断言） */
function renderInputFrame(
  instance: PuzzleInstance,
  values: ReadonlyMap<string, string>,
): string {
  return renderPuzzleFrame(instance, {
    width: 100,
    color: false,
    phase: "input",
    focusIndex: 0,
    values,
    choices: new Map(),
    ratings: new Map(),
  });
}

// ============================================================================
// 1. fixture 真实性
// ============================================================================

Deno.test("conformance: 落盘 fixture 与当前物化管线逐字段一致", () => {
  const expected = buildConformanceFixtures();
  const persisted = loadFixtures();
  for (const name of CONFORMANCE_FIXTURE_NAMES) {
    // JsonValue 往返后再比：fixture 是 JSON 文件，不能依赖 undefined 字段
    const roundtrip = jsonCodec.decode(
      jsonCodec.encode(expected[name] as unknown as JsonValue),
    );
    assertEquals(persisted[name], roundtrip, name + " fixture 已漂移");
  }
});

Deno.test("conformance: fixture 都是当前物化版本的合法 IR", () => {
  failOnInvalidFixtures();
});

/** 校验全部 fixture；返回加载结果（测试内多处在用） */
function failOnInvalidFixtures(): Record<
  ConformanceFixtureName,
  PuzzleInstance
> {
  const fixtures = loadFixtures();
  for (const name of CONFORMANCE_FIXTURE_NAMES) {
    const instance = fixtures[name];
    assertPuzzleInstance(instance);
    assertEquals(instance.materializerVersion, PUZZLE_MATERIALIZER_VERSION);
    assertEquals(instance.kind, "cloze");
    assertEquals(instance.capabilities.includes("cloze"), true);
  }
  return fixtures;
}

Deno.test("conformance: materials fixture 的 ref 能从真实 repo 快照解析", () => {
  assert(materialsFixtureRefCount() > 0);
  const instance = loadFixture("cloze-with-materials");
  assertEquals(instance.id, "u/materials-cloze:0:0");
});

// ============================================================================
// 2. 单空 / 无 bank：两端都回退文本输入
// ============================================================================

Deno.test("conformance 单空: TUI/Web 都回退文本输入且判分一致", async () => {
  const instance = loadFixture("cloze-single-blank");
  const layout = clozeBankLayout(findClozeNode(instance.view));
  assertEquals(layout, null);

  // 渲染层：TUI 逐空位文本输入，Web 控件不是词库点选
  assertEquals(
    collectViewComponents(instance.view).map((component) => component.kind),
    ["blank"],
  );
  const widgets = collectWidgets(instance.view).filter((widget) =>
    widget.kind === "blank"
  );
  assertEquals(widgets.map((widget) => widget.slot.length > 0), [true]);
  assertEquals(widgets.every((widget) => !widget.hasBank), true);
  assertEquals(hasClozeBank(instance.view), false);

  const answers = expectedAnswers(instance);
  const slots = Object.keys(answers);
  assertEquals(slots.length, 1);
  const slot = slots[0];
  const answer = answers[slot];

  // TUI：打字 + Enter
  const tui = await runPuzzleTui(instance, {
    terminal: new ScriptedTerminal([...charKeys(answer), { type: "enter" }]),
  });
  // Web：文本草稿 → buildInteraction
  const web = buildInteraction(instance, { text: { [slot]: answer } });
  assertEquals(web.ok, true);
  if (!web.ok) return;

  assertEquals(tui.interaction, web.interaction);
  assertEquals(tui.outcome, gradePuzzle(instance, web.interaction));
  assertEquals(tui.outcome.correct, true);
  assertEquals(tui.outcome.rating, 4);

  // 渲染断言：没有"词库"行，空位以文本输入位呈现
  const frame = renderInputFrame(instance, new Map());
  assert(!frame.includes("词库"), "单空题不应渲染词库");
  assert(frame.includes("__"), "空位应渲染为文本输入位");
  assert(!frame.includes("hablo"), "单空题不应出现词库候选词");
});

// ============================================================================
// 3. 多空：TUI 点选与 Web 点击产出同一交互/判分
// ============================================================================

const BANK_FIXTURE_NAMES = [
  "cloze-multi-unique",
  "cloze-multi-duplicate",
  "cloze-with-materials",
] as const satisfies readonly ConformanceFixtureName[];

Deno.test("conformance 多空: TUI 点选与 Web 点击产出同一交互/判分", async () => {
  const fixtures = failOnInvalidFixtures();
  for (const name of BANK_FIXTURE_NAMES) {
    const instance = fixtures[name];
    const layout = requireBankLayout(instance);
    const answers = expectedAnswers(instance);
    assertEquals(
      sorted(layout.bank),
      sorted(Object.values(answers)),
      name + " bank 必须等于答案词多重集合",
    );

    // Web 路径：模拟点击词库（按空位顺序点答案词），统一走 bank 助手
    let webAnswers: Record<string, string> = {};
    for (const slot of layout.blankSlots) {
      const next = assignBankWord(layout, webAnswers, answers[slot]);
      assert(
        next !== null,
        name + " 的 " + answers[slot] + " 在词库里应该还有可用副本",
      );
      webAnswers = next;
    }
    assertEquals(isBankComplete(layout.blankSlots, webAnswers), true);
    assertEquals(
      bankUsage(webAnswers).size,
      new Set(layout.blankSlots.map(
        (slot) => answers[slot],
      )).size,
    );
    const web = buildInteraction(instance, {
      text: bankAnswerValues(layout.blankSlots, webAnswers),
    });
    assertEquals(web.ok, true);
    if (!web.ok) continue;

    // TUI 路径：数字键选词（词库去重顺序 → 1..N），填满后 Enter 提交
    const keys: KeyEvent[] = [];
    for (const slot of layout.blankSlots) {
      keys.push(
        ...charKeys(String(bankChoiceKey(layout, answers[slot]))),
      );
    }
    keys.push({ type: "enter" });
    const tui = await runPuzzleTui(instance, {
      terminal: new ScriptedTerminal(keys),
    });

    assertEquals(tui.interaction, web.interaction, name + " 交互不一致");
    assertEquals(tui.outcome, gradePuzzle(instance, web.interaction));
    assertEquals(tui.outcome.correct, true);
    assertEquals(tui.outcome.rating, 4);

    // TUI 渲染断言：词库行、答案词、重复词的 ×N 标记
    const frame = renderInputFrame(
      instance,
      new Map(layout.blankSlots.map((slot) => [slot, answers[slot]])),
    );
    assertStringIncludes(frame, "词库");
    for (const choice of bankWordChoices(layout.bank)) {
      assertStringIncludes(frame, choice.word);
      if (choice.total > 1) {
        assertStringIncludes(frame, "×" + String(choice.total));
      }
    }

    // Web 控件断言：空位都被标记为词库点选
    const blanks = collectWidgets(instance.view).filter((widget) =>
      widget.kind === "blank"
    );
    assertEquals(
      blanks.map((widget) => widget.slot.length > 0 ? widget.kind : "?"),
      layout.blankSlots.map(() => "blank"),
    );
    assertEquals(blanks.every((widget) => widget.hasBank), true);
    assertEquals(hasClozeBank(instance.view), true);
  }
});

// ============================================================================
// 4. 重复答案：占用按值的使用次数，不会卡死
// ============================================================================

Deno.test("conformance 重复答案: 同值多份可分别占用，清空后恢复可用", () => {
  const instance = loadFixture("cloze-multi-duplicate");
  const layout = requireBankLayout(instance);
  const answers = expectedAnswers(instance);

  // 找出出现多次的值（fixture = hablo ×2 / comes ×1）
  const duplicated = bankWordChoices(layout.bank).filter((choice) =>
    choice.total > 1
  );
  assertEquals(duplicated.length, 1);
  const word = duplicated[0].word;
  assertEquals(duplicated[0].total, 2);

  let filled: Record<string, string> = {};
  // 第一次占用：剩 1
  filled = assignBankWord(layout, filled, word) ?? {};
  assertEquals(bankWordRemaining(layout.bank, filled, word), 1);
  // 第二次占用：剩 0（两个同答案的空都能填）
  filled = assignBankWord(layout, filled, word) ?? {};
  assertEquals(bankWordRemaining(layout.bank, filled, word), 0);
  // 第三次占用：用完 → null（不是"按 bank 下标"导致的假可用）
  assertEquals(assignBankWord(layout, filled, word), null);
  // 清空一个空位后恢复 1 份可用
  const firstSlot = layout.blankSlots[0];
  const cleared: Record<string, string> = { ...filled };
  delete cleared[firstSlot];
  assertEquals(bankWordRemaining(layout.bank, cleared, word), 1);

  // 重复答案 fixture 的全部空位都能按答案填满并判对
  let all: Record<string, string> = {};
  for (const slot of layout.blankSlots) {
    const next = assignBankWord(layout, all, answers[slot]);
    assert(next !== null);
    all = next;
  }
  assertEquals(isBankComplete(layout.blankSlots, all), true);
  const outcome = gradePuzzle(instance, {
    mode: "auto",
    values: bankAnswerValues(layout.blankSlots, all),
  });
  assertEquals(outcome.correct, true);
  assertEquals(outcome.rating, 4);
  // 未填时 firstEmptyBlankSlot 指向最左空位
  assertEquals(
    firstEmptyBlankSlot(layout.blankSlots, {}),
    layout.blankSlots[0],
  );
});
