/**
 * Web 渲染器纯逻辑测试（不依赖 DOM）
 *
 * 覆盖：
 * - 视图遍历提取可交互控件（含 reveal 展开语义）；
 * - 从草稿构造 `PuzzleInteraction`（auto/self、单选/多选、空值）；
 * - 判分反馈模型（文案、每个 slot 的正确答案/用户答案、rating）；
 * - 服务端 JSON 解析与边界校验；
 * - 进度/完成页文案。
 *
 * 运行：`deno test web/renderer_test.ts`
 * @module
 */

import { assertEquals, assertThrows } from "@std/assert";
import type { JsonObject } from "../core/mod.ts";
import {
  PUZZLE_IR_VERSION,
  PUZZLE_MATERIALIZER_VERSION,
  puzzleCapabilities,
  type PuzzleGrading,
  type PuzzleInstance,
  type ViewNode,
} from "../puzzles/ir.ts";
import {
  buildFeedback,
  buildFinishedMessage,
  buildInteraction,
  buildProgressText,
  type ChoicesWidgetSpec,
  collectWidgets,
  describeBlank,
  describeError,
  formatAnswerValue,
  formatChoiceAnswer,
  formatSlotAnswer,
  hasClozeBank,
  hasSubmitButton,
  parseInteractionResponse,
  parseWebPuzzleState,
  resolveRevealOpen,
  type WidgetSpec,
} from "./model.ts";

// ============================================================================
// 夹具
// ============================================================================

function makeInstance(
  view: ViewNode,
  grading: PuzzleGrading,
  data: JsonObject = {},
): PuzzleInstance {
  return {
    irVersion: PUZZLE_IR_VERSION,
    materializerVersion: PUZZLE_MATERIALIZER_VERSION,
    id: "test:0:0",
    kind: "test",
    seed: "seed-0",
    needs: [],
    data,
    view,
    grading,
    capabilities: puzzleCapabilities(view),
  };
}

function autoGrading(
  expected: Record<string, string | string[]>,
): PuzzleGrading {
  return {
    mode: "auto",
    expected,
    normalize: ["trim"],
    rating: { correct: 4, wrong: 2 },
  };
}

const SELF_GRADING: PuzzleGrading = { mode: "self" };

/** 只取控件 kind/slot，便于断言顺序 */
function kindsAndSlots(widgets: readonly WidgetSpec[]): string[] {
  return widgets.map((widget) =>
    widget.kind === "self-rate"
      ? `${widget.kind}`
      : `${widget.kind}:${widget.slot}`
  );
}

// ============================================================================
// 视图遍历
// ============================================================================

Deno.test("collectWidgets: 按视图遍历顺序提取控件并生成中文空位名", () => {
  const view: ViewNode = {
    type: "column",
    gap: "md",
    children: [
      { type: "heading", text: "填空题" },
      {
        type: "cloze",
        label: "古诗填空",
        tokens: [
          { type: "text", text: "床前明月光，" },
          { type: "blank", id: "blank-0", width: 4 },
          { type: "text", text: "。" },
          { type: "blank", id: "blank-1" },
        ],
      },
      {
        type: "row",
        gap: "sm",
        children: [
          { type: "input", slot: "answer", label: "你的答案" },
          {
            type: "choices",
            slot: "q0",
            multiple: true,
            options: [{ id: "a", label: "A" }, { id: "b", label: "B" }],
          },
        ],
      },
      {
        type: "grid",
        columns: 2,
        children: [
          { type: "self-rate", options: [{ rating: 5, label: "完美" }] },
          { type: "text", text: "无关节点" },
        ],
      },
    ],
  };

  const widgets = collectWidgets(view);
  assertEquals(kindsAndSlots(widgets), [
    "blank:blank-0",
    "blank:blank-1",
    "input:answer",
    "choices:q0",
    "self-rate",
  ]);

  const first = widgets[0];
  assertEquals(first?.kind === "blank" ? first.label : "", "古诗填空 第 1 空");
  const choices = widgets[3];
  assertEquals(
    choices?.kind === "choices" ? choices.multiple : false,
    true,
  );
  assertEquals(describeBlank(undefined, 2), "第 2 空");
});

Deno.test("collectWidgets: reveal 的展开语义（manual/auto/after-submit/override）", () => {
  const view: ViewNode = {
    type: "column",
    children: [
      {
        type: "reveal",
        label: "手动提示",
        open: "manual",
        children: [{ type: "input", slot: "manual" }],
      },
      {
        type: "reveal",
        label: "自动展开",
        open: "auto",
        children: [{ type: "input", slot: "auto" }],
      },
      {
        type: "reveal",
        label: "判分后展开",
        open: "after-submit",
        children: [{ type: "input", slot: "after" }],
      },
    ],
  };

  assertEquals(kindsAndSlots(collectWidgets(view)), ["input:auto"]);
  assertEquals(
    kindsAndSlots(collectWidgets(view, { phase: "feedback" })),
    ["input:auto", "input:after"],
  );
  assertEquals(
    kindsAndSlots(collectWidgets(view, { revealOverride: true })),
    ["input:manual", "input:auto", "input:after"],
  );
  assertEquals(
    kindsAndSlots(collectWidgets(view, { revealOverride: false })),
    [],
  );
});

Deno.test("resolveRevealOpen: override 优先，after-submit 依赖阶段", () => {
  const manual: ViewNode = {
    type: "reveal",
    label: "m",
    children: [],
  };
  const auto: ViewNode = {
    type: "reveal",
    label: "a",
    open: "auto",
    children: [],
  };
  const after: ViewNode = {
    type: "reveal",
    label: "s",
    open: "after-submit",
    children: [],
  };

  assertEquals(resolveRevealOpen(manual), false);
  assertEquals(resolveRevealOpen(auto), true);
  assertEquals(resolveRevealOpen(after), false);
  assertEquals(resolveRevealOpen(after, { phase: "feedback" }), true);
  assertEquals(resolveRevealOpen(manual, { revealOverride: true }), true);
  assertEquals(resolveRevealOpen(auto, { revealOverride: false }), false);
});

// ============================================================================
// 交互构造
// ============================================================================

Deno.test("buildInteraction(auto): 文本/填空/单选/多选按 slot 组装", () => {
  const view: ViewNode = {
    type: "column",
    children: [
      { type: "input", slot: "answer" },
      {
        type: "cloze",
        tokens: [
          { type: "text", text: "答案是 " },
          { type: "blank", id: "blank-0" },
        ],
      },
      {
        type: "choices",
        slot: "single",
        options: [{ id: "a", label: "A" }, { id: "b", label: "B" }],
      },
      {
        type: "choices",
        slot: "multi",
        multiple: true,
        options: [
          { id: "x", label: "X" },
          { id: "y", label: "Y" },
          { id: "z", label: "Z" },
        ],
      },
    ],
  };
  const instance = makeInstance(view, autoGrading({ answer: "42" }));

  const result = buildInteraction(instance, {
    text: { answer: " 42 ", "blank-0": "红" },
    choices: { single: ["b", "a"], multi: ["z", "x"] },
  });
  assertEquals(result.ok, true);
  if (!result.ok) return;
  assertEquals(result.interaction, {
    mode: "auto",
    values: {
      answer: " 42 ",
      "blank-0": "红",
      single: "b",
      multi: ["z", "x"],
    },
  });

  // 未填写的控件也要出现在 values 里（空字符串/空数组由服务端判错）
  const empty = buildInteraction(instance, {});
  assertEquals(empty.ok, true);
  if (!empty.ok) return;
  assertEquals(empty.interaction, {
    mode: "auto",
    values: { answer: "", "blank-0": "", single: "", multi: [] },
  });
});

Deno.test("buildInteraction(auto): 折叠 reveal 里的控件也会被收集", () => {
  const view: ViewNode = {
    type: "reveal",
    label: "答案区",
    open: "manual",
    children: [{ type: "input", slot: "hidden-answer" }],
  };
  const instance = makeInstance(view, autoGrading({ "hidden-answer": "x" }));
  const result = buildInteraction(instance, {
    text: { "hidden-answer": "x" },
  });
  assertEquals(result.ok, true);
  if (!result.ok) return;
  assertEquals(result.interaction, {
    mode: "auto",
    values: { "hidden-answer": "x" },
  });
});

Deno.test("buildInteraction(self): 已选 rating 直接提交，未选给出中文提示", () => {
  const view: ViewNode = {
    type: "column",
    children: [
      { type: "text", text: "回想一下" },
      {
        type: "self-rate",
        options: [
          { rating: 5, label: "完美回想" },
          { rating: 2, label: "错误但熟悉" },
        ],
      },
    ],
  };
  const instance = makeInstance(view, SELF_GRADING);

  const selected = buildInteraction(instance, { rating: 5 });
  assertEquals(selected, {
    ok: true,
    interaction: { mode: "self", rating: 5 },
  });

  const missing = buildInteraction(instance, {});
  assertEquals(missing.ok, false);
  if (missing.ok) return;
  assertEquals(missing.error.includes("记忆程度"), true);

  const missingNull = buildInteraction(instance, { rating: null });
  assertEquals(missingNull.ok, false);
});

Deno.test("buildInteraction(self): 无自评控件时倒底 rating 0，不阻塞提交", () => {
  const instance = makeInstance(
    { type: "column", children: [{ type: "text", text: "纯展示" }] },
    SELF_GRADING,
  );
  assertEquals(buildInteraction(instance, {}), {
    ok: true,
    interaction: { mode: "self", rating: 0 },
  });
});

Deno.test("collectWidgets: 多空 bank 空位标记 hasBank，单空/无 bank 为文本输入", () => {
  const bankView: ViewNode = {
    type: "cloze",
    label: "选词填空",
    tokens: [
      { type: "text", text: "Yo " },
      { type: "blank", id: "v1" },
      { type: "text", text: " y tú " },
      { type: "blank", id: "v2" },
    ],
    bank: ["hablo", "hablo"],
  };
  const blanks = collectWidgets(bankView).filter((widget) =>
    widget.kind === "blank"
  );
  assertEquals(blanks.map((worker) => worker.slot), ["v1", "v2"]);
  assertEquals(blanks.every((worker) => worker.hasBank), true);
  assertEquals(hasClozeBank(bankView), true);

  // 单空题即使（旧 IR）带 bank 也不点选：唯一候选=泄题
  const singleView: ViewNode = {
    type: "cloze",
    tokens: [{ type: "blank", id: "b1" }],
    bank: ["答案"],
  };
  const single = collectWidgets(singleView).filter((widget) =>
    widget.kind === "blank"
  );
  assertEquals(single.length, 1);
  assertEquals(single[0]?.kind === "blank" ? single[0].hasBank : true, false);
  assertEquals(hasClozeBank(singleView), false);

  // 没有 bank 的 cloze 也回退文本输入
  const plainView: ViewNode = {
    type: "cloze",
    tokens: [{ type: "blank", id: "b1" }, { type: "blank", id: "b2" }],
  };
  assertEquals(hasClozeBank(plainView), false);
});

Deno.test("buildInteraction(auto): 词库点选的作答按 slot 转录（重复答案）", () => {
  const view: ViewNode = {
    type: "cloze",
    tokens: [
      { type: "blank", id: "b1" },
      { type: "text", text: " / " },
      { type: "blank", id: "b2" },
    ],
    bank: ["hablo", "hablo"],
  };
  const instance = makeInstance(
    view,
    autoGrading({ b1: "hablo", b2: "hablo" }),
  );
  // Web 渲染器把点选结果并进 draft.text（与文本输入同一通道）
  const result = buildInteraction(instance, { text: { b1: "hablo" } });
  assertEquals(result.ok, true);
  if (!result.ok) return;
  assertEquals(result.interaction, {
    mode: "auto",
    values: { b1: "hablo", b2: "" },
  });
  const full = buildInteraction(instance, {
    text: { b1: "hablo", b2: "hablo" },
  });
  assertEquals(full.ok, true);
  if (!full.ok) return;
  assertEquals(full.interaction, {
    mode: "auto",
    values: { b1: "hablo", b2: "hablo" },
  });
});

Deno.test("buildInteraction(self): 折叠 reveal 里的自评控件也算存在", () => {
  const view: ViewNode = {
    type: "reveal",
    label: "评分",
    open: "manual",
    children: [
      { type: "self-rate", options: [{ rating: 4, label: "犹豫后正确" }] },
    ],
  };
  const instance = makeInstance(view, SELF_GRADING);
  assertEquals(buildInteraction(instance, {}).ok, false);
});

Deno.test("hasSubmitButton: 布局/折叠 reveal 内的 submit 按钮都能发现", () => {
  assertEquals(
    hasSubmitButton({
      type: "column",
      children: [
        { type: "text", text: "只有展示节点" },
        { type: "button", action: "reset", label: "重来" },
      ],
    }),
    false,
  );
  assertEquals(
    hasSubmitButton({
      type: "actions",
      children: [{ type: "button", action: "submit", label: "提交" }],
    }),
    true,
  );
  // 折叠 reveal 里的按钮也算（渲染器会渲染，展开后可用）
  assertEquals(
    hasSubmitButton({
      type: "reveal",
      label: "提示",
      open: "manual",
      children: [
        {
          type: "grid",
          columns: 2,
          children: [
            { type: "button", action: "submit", label: "确认" },
          ],
        },
      ],
    }),
    true,
  );
});

// ============================================================================
// 判分反馈
// ============================================================================

Deno.test("buildFeedback(auto): 全对时展示正确答案、用户答案与 rating", () => {
  const view: ViewNode = {
    type: "cloze",
    label: "填空",
    tokens: [
      { type: "text", text: "a" },
      { type: "blank", id: "blank-0" },
      { type: "text", text: "b" },
      { type: "blank", id: "blank-1" },
    ],
  };
  const instance = makeInstance(
    view,
    autoGrading({ "blank-0": "红", "blank-1": ["a", "b"] }),
  );
  const feedback = buildFeedback(
    instance,
    { mode: "auto", values: { "blank-0": "红", "blank-1": ["b", "a"] } },
    {
      correct: true,
      rating: 4,
      details: { "blank-0": true, "blank-1": true },
    },
  );

  assertEquals(feedback.title, "回答正确");
  assertEquals(feedback.tone, "success");
  assertEquals(feedback.correct, true);
  assertEquals(feedback.rating, 4);
  assertEquals(feedback.slots, [
    {
      slot: "blank-0",
      label: "填空 第 1 空",
      correct: true,
      actual: "红",
      expected: "红",
    },
    {
      slot: "blank-1",
      label: "填空 第 2 空",
      correct: true,
      actual: "b / a",
      expected: "a / b",
    },
  ]);
});

Deno.test("buildFeedback(auto): 有错时标红错误 slot 并回退 slot id 作为标签", () => {
  const instance = makeInstance(
    { type: "input", slot: "answer" },
    autoGrading({ answer: "42", "extra-slot": "隐式" }),
  );
  const feedback = buildFeedback(
    instance,
    { mode: "auto", values: { answer: "" } },
    {
      correct: false,
      rating: 2,
      details: { answer: false, "extra-slot": true },
    },
  );

  assertEquals(feedback.title, "回答有误");
  assertEquals(feedback.tone, "danger");
  assertEquals(feedback.rating, 2);
  assertEquals(feedback.slots.length, 2);
  assertEquals(feedback.slots[0], {
    slot: "answer",
    label: "answer",
    correct: false,
    actual: "（空）",
    expected: "42",
  });
  // 没有对应控件的 slot 回退成 slot id
  assertEquals(feedback.slots[1]?.label, "extra-slot");
  assertEquals(feedback.slots[1]?.actual, "（未作答）");
});

Deno.test("buildFeedback(auto): 选择题答案显示选项文案 + option id", () => {
  const view: ViewNode = {
    type: "column",
    children: [
      {
        type: "choices",
        slot: "single",
        label: "单选题",
        options: [
          { id: "opt-a", label: "选项 A" },
          { id: "opt-b", label: "选项 B" },
        ],
      },
      {
        type: "choices",
        slot: "multi",
        label: "多选题",
        multiple: true,
        options: [
          { id: "x", label: "甲" },
          { id: "z", label: "丙" },
        ],
      },
    ],
  };
  const instance = makeInstance(
    view,
    autoGrading({ single: "opt-b", multi: ["x", "z"] }),
  );
  const feedback = buildFeedback(
    instance,
    { mode: "auto", values: { single: "opt-b", multi: ["x", "z"] } },
    {
      correct: true,
      rating: 4,
      details: { single: true, multi: true },
    },
  );

  assertEquals(feedback.slots[0]?.label, "单选题");
  assertEquals(feedback.slots[0]?.actual, "选项 B（opt-b）");
  assertEquals(feedback.slots[0]?.expected, "选项 B（opt-b）");
  assertEquals(feedback.slots[1]?.actual, "甲（x） / 丙（z）");
});

Deno.test("formatChoiceAnswer: 未选择/未作答/未知 id 的容错", () => {
  const widget: ChoicesWidgetSpec = {
    kind: "choices",
    slot: "single",
    label: "单选题",
    multiple: false,
    options: [
      { id: "opt-a", label: "选项 A" },
      { id: "opt-b", label: "选项 B" },
    ],
  };
  assertEquals(formatChoiceAnswer(widget, "opt-b"), "选项 B（opt-b）");
  assertEquals(formatChoiceAnswer(widget, ""), "（未选择）");
  assertEquals(formatChoiceAnswer(widget, undefined), "（未作答）");
  assertEquals(formatChoiceAnswer(widget, "opt-unknown"), "opt-unknown");
  assertEquals(
    formatChoiceAnswer(
      { ...widget, options: [{ id: "opt-a", label: "opt-a" }] },
      "opt-a",
    ),
    "opt-a",
  );
});

Deno.test("formatSlotAnswer: 非选择题回退通用格式化", () => {
  assertEquals(formatSlotAnswer(undefined, undefined), "（未作答）");
  assertEquals(formatSlotAnswer(undefined, ""), "（空）");
  assertEquals(formatSlotAnswer(undefined, ["a", "b"]), "a / b");
});

Deno.test("buildFeedback(self): 只展示 rating，不展示 slot", () => {
  const instance = makeInstance(
    { type: "self-rate", options: [{ rating: 3, label: "困难地正确" }] },
    SELF_GRADING,
  );
  const feedback = buildFeedback(
    instance,
    { mode: "self", rating: 3 },
    { correct: null, rating: 3 },
  );
  assertEquals(feedback, {
    title: "已记录自评",
    tone: "neutral",
    correct: null,
    rating: 3,
    slots: [],
  });
});

Deno.test("formatAnswerValue: 未作答/空/未选择/多值格式", () => {
  assertEquals(formatAnswerValue(undefined), "（未作答）");
  assertEquals(formatAnswerValue(""), "（空）");
  assertEquals(formatAnswerValue("答案"), "答案");
  assertEquals(formatAnswerValue([]), "（未选择）");
  assertEquals(formatAnswerValue(["a", "b"]), "a / b");
});

// ============================================================================
// 进度 / 完成页
// ============================================================================

Deno.test("进度与完成页文案（puzzleIndex 是 0-based）", () => {
  assertEquals(
    buildProgressText({
      atom: "u/001",
      phase: "quick_review",
      puzzleIndex: 2,
      puzzleCount: 10,
    }),
    "第 3 / 10 题",
  );
  assertEquals(
    buildProgressText({
      atom: null,
      phase: "done",
      puzzleIndex: 0,
      puzzleCount: 0,
    }),
    "准备中",
  );

  const withAtom = buildFinishedMessage({
    atom: "u/001",
    phase: "done",
    puzzleIndex: 10,
    puzzleCount: 10,
  });
  assertEquals(withAtom.includes("u/001"), true);
  assertEquals(withAtom.includes("10 道谜题"), true);

  const noAtom = buildFinishedMessage({
    atom: null,
    phase: "done",
    puzzleIndex: 3,
    puzzleCount: 3,
  });
  assertEquals(noAtom.includes("3 道谜题"), true);
});

// ============================================================================
// 服务端 JSON 校验
// ============================================================================

Deno.test("parseWebPuzzleState: 合法状态（含 JSON 往返）解析成功", () => {
  const instance = makeInstance(
    { type: "text", text: "hi" },
    autoGrading({ answer: "hi" }),
  );
  const raw = JSON.parse(JSON.stringify({
    instance,
    title: "cngk-t · u/001 · quick_review",
    finished: false,
    progress: {
      atom: "u/001",
      phase: "quick_review",
      puzzleIndex: 0,
      puzzleCount: 5,
    },
  })) as unknown;

  const state = parseWebPuzzleState(raw);
  assertEquals(state.title, "cngk-t · u/001 · quick_review");
  assertEquals(state.finished, false);
  assertEquals(state.progress.puzzleIndex, 0);
  assertEquals(state.instance?.id, "test:0:0");
});

Deno.test("parseWebPuzzleState: finished 页无 instance；各种坏数据抛错", () => {
  const finished = parseWebPuzzleState({
    instance: null,
    title: "完成",
    finished: true,
    progress: { atom: null, phase: "done", puzzleIndex: 5, puzzleCount: 5 },
  });
  assertEquals(finished.instance, null);
  assertEquals(finished.finished, true);

  assertThrows(() => parseWebPuzzleState(null));
  assertThrows(() => parseWebPuzzleState({}));
  assertThrows(() =>
    parseWebPuzzleState({
      instance: null,
      title: "坏",
      finished: false,
      progress: { atom: null, phase: "x", puzzleIndex: 0, puzzleCount: 1 },
    })
  );
  assertThrows(() =>
    parseWebPuzzleState({
      instance: null,
      title: "坏",
      finished: false,
      progress: { atom: 1, phase: "x", puzzleIndex: 0, puzzleCount: 1 },
    })
  );
  const instance = makeInstance(
    { type: "text", text: "hi" },
    autoGrading({ answer: "hi" }),
  );
  assertThrows(() =>
    parseWebPuzzleState({
      instance,
      title: "坏",
      finished: true,
      progress: { atom: null, phase: "done", puzzleIndex: 1, puzzleCount: 1 },
    })
  );

  // IR 版本不认识 → 明确报错
  assertThrows(() =>
    parseWebPuzzleState({
      instance: { ...instance, irVersion: 2 },
      title: "坏",
      finished: false,
      progress: { atom: null, phase: "x", puzzleIndex: 0, puzzleCount: 1 },
    })
  );

  // 旧 / 缺 materializerVersion 的冻结题面必须重建，不能继续渲染
  const noMaterializer = { ...instance } as Record<string, unknown>;
  delete noMaterializer["materializerVersion"];
  for (
    const stale of [noMaterializer, { ...instance, materializerVersion: 1 }]
  ) {
    assertThrows(() =>
      parseWebPuzzleState({
        instance: stale,
        title: "坏",
        finished: false,
        progress: { atom: null, phase: "x", puzzleIndex: 0, puzzleCount: 1 },
      })
    );
  }
});

Deno.test("parseInteractionResponse: 合法响应 + 非法 outcome 校验", () => {
  const instance = makeInstance(
    { type: "text", text: "hi" },
    autoGrading({ answer: "hi" }),
  );
  const state = {
    instance,
    title: "t",
    finished: false,
    progress: { atom: null, phase: "p", puzzleIndex: 0, puzzleCount: 1 },
  };
  const response = parseInteractionResponse({
    outcome: { correct: false, rating: 2, details: { answer: false } },
    state,
  });
  assertEquals(response.outcome.rating, 2);
  assertEquals(response.outcome.details, { answer: false });

  assertThrows(() =>
    parseInteractionResponse({
      outcome: { correct: false, rating: 9 },
      state,
    })
  );
  assertThrows(() =>
    parseInteractionResponse({
      outcome: { correct: null, rating: 3, details: { answer: "yes" } },
      state,
    })
  );
  assertThrows(() =>
    parseInteractionResponse({ outcome: { correct: true, rating: 4 } })
  );
});

Deno.test("describeError: Error/字符串/未知值都有可读文案", () => {
  assertEquals(describeError(new Error("boom")), "boom");
  assertEquals(describeError("文本错误"), "文本错误");
  assertEquals(describeError(undefined), "未知错误");
  assertEquals(describeError({ code: 1 }), "未知错误");
});
