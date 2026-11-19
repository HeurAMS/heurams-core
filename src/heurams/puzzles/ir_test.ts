/**
 * Puzzle IR 校验测试
 *
 * 覆盖：可选枚举/布尔字段（role/level/gap/wrap/size/open/tone/multiple/...）
 * 的收紧、错误路径、以及合法 IR 不被误伤。
 * @module
 */

import { assert, assertEquals, assertThrows } from "@std/assert";

import type { JsonObject } from "../core/mod.ts";
import {
  assertPuzzleInstance,
  PUZZLE_IR_VERSION,
  PUZZLE_MATERIALIZER_VERSION,
  puzzleCapabilities,
  PuzzleError,
  type PuzzleGrading,
  type PuzzleInstance,
  type ViewNode,
} from "./ir.ts";

const SELF_GRADING: PuzzleGrading = { mode: "self" };

/** 用视图构造一份合法 IR（capabilities 与 view 一致） */
function instanceWith(view: ViewNode, data: JsonObject = {}): PuzzleInstance {
  return {
    irVersion: PUZZLE_IR_VERSION,
    materializerVersion: PUZZLE_MATERIALIZER_VERSION,
    id: "atom:0:0",
    kind: "test",
    seed: "seed-1",
    needs: [],
    data,
    view,
    grading: SELF_GRADING,
    capabilities: puzzleCapabilities(view),
  };
}

/** 断言某个视图字段非法时抛带路径的 PuzzleError */
function expectInvalid(view: unknown, pathFragment: string): void {
  const error = assertThrows(
    () =>
      assertPuzzleInstance(
        instanceWith(view as ViewNode) as unknown,
      ),
    PuzzleError,
  );
  assert(
    error.message.includes(pathFragment),
    `错误消息应包含 "${pathFragment}"，实际: ${error.message}`,
  );
}

Deno.test("IR 校验: 合法的可选枚举/布尔字段全部通过", () => {
  const view: ViewNode = {
    type: "column",
    gap: "md",
    children: [
      { type: "heading", text: "标题", level: 3 },
      { type: "text", text: "正文", role: "hint" },
      {
        type: "row",
        gap: "sm",
        wrap: true,
        children: [{ type: "text", text: "横排" }],
      },
      { type: "divider" },
      { type: "progress", current: 1, total: 3, label: "进度" },
      {
        type: "cloze",
        label: "填空",
        size: "lg",
        tokens: [
          { type: "text", text: "前缀" },
          { type: "blank", id: "b1", width: 4, placeholder: "____" },
          { type: "text", text: "与" },
          { type: "blank", id: "b2", width: 4 },
        ],
        bank: ["答案", "答案"],
      },
      {
        type: "choices",
        slot: "c1",
        label: "选择",
        multiple: true,
        options: [
          { id: "a", label: "甲", disabled: true },
          { id: "b", label: "乙" },
        ],
      },
      {
        type: "input",
        slot: "i1",
        label: "输入",
        placeholder: "请输入",
        multiline: true,
        maxLength: 20,
      },
      {
        type: "self-rate",
        label: "自评",
        options: [{
          rating: 5,
          label: "完美",
          tone: "success",
          shortcut: "5",
        }],
      },
      {
        type: "reveal",
        label: "答案",
        open: "after-submit",
        children: [{ type: "text", text: "解释", role: "explanation" }],
      },
      {
        type: "actions",
        children: [
          { type: "button", action: "submit", label: "提交", tone: "primary" },
          { type: "button", action: "reset", label: "重置", tone: "neutral" },
        ],
      },
      { type: "annotation", items: ["笔记"], label: "备注" },
      { type: "tags", items: ["宋词"], label: "维度" },
    ],
  };

  assertPuzzleInstance(instanceWith(view) as unknown);
  assertEquals(puzzleCapabilities(view).includes("progress"), true);
});

Deno.test("IR 校验: 非法枚举/布尔字段抛出带路径的 PuzzleError", () => {
  // text.role
  expectInvalid({ type: "text", text: "x", role: "fancy" }, "view.role");
  // heading.level
  expectInvalid({ type: "heading", text: "x", level: 9 }, "view.level");
  // column.gap
  expectInvalid(
    { type: "column", gap: "xl", children: [] },
    "view.gap",
  );
  // row.gap / row.wrap
  expectInvalid(
    { type: "row", gap: "tiny", children: [] },
    "view.gap",
  );
  expectInvalid(
    { type: "row", wrap: "yes", children: [] },
    "view.wrap",
  );
  // reveal.open
  expectInvalid(
    { type: "reveal", label: "答案", open: "always", children: [] },
    "view.open",
  );
  // cloze.size / label / blank.width
  expectInvalid(
    {
      type: "cloze",
      size: "xl",
      tokens: [{ type: "text", text: "x" }],
    },
    "view.size",
  );
  expectInvalid(
    {
      type: "cloze",
      label: 3,
      tokens: [{ type: "text", text: "x" }],
    },
    "view.label",
  );
  expectInvalid(
    { type: "cloze", tokens: [{ type: "blank", id: "b", width: 0 }] },
    "view.tokens[0].width",
  );
  expectInvalid(
    { type: "cloze", tokens: [{ type: "blank", id: "b", placeholder: 1 }] },
    "view.tokens[0].placeholder",
  );
  // choices.multiple / option.disabled / option.label
  expectInvalid(
    {
      type: "choices",
      slot: "s",
      multiple: "yes",
      options: [{ id: "a", label: "甲" }],
    },
    "view.multiple",
  );
  expectInvalid(
    {
      type: "choices",
      slot: "s",
      options: [{ id: "a", label: "甲", disabled: "no" }],
    },
    "view.options[0].disabled",
  );
  // button.tone
  expectInvalid(
    { type: "button", action: "submit", label: "提交", tone: "loud" },
    "view.tone",
  );
  // self-rate option.tone / shortcut
  expectInvalid(
    {
      type: "self-rate",
      options: [{ rating: 5, label: "完美", tone: "loud" }],
    },
    "view.options[0].tone",
  );
  expectInvalid(
    {
      type: "self-rate",
      options: [{ rating: 5, label: "完美", shortcut: 5 }],
    },
    "view.options[0].shortcut",
  );
  // input.multiline / maxLength
  expectInvalid(
    { type: "input", slot: "s", multiline: "yes" },
    "view.multiline",
  );
  expectInvalid(
    { type: "input", slot: "s", maxLength: 0 },
    "view.maxLength",
  );
  // progress.label
  expectInvalid(
    { type: "progress", current: 1, total: 2, label: 3 },
    "view.label",
  );
  // annotation.label / items
  expectInvalid(
    { type: "annotation", items: ["x"], label: 3 },
    "view.label",
  );
});

Deno.test("IR 校验: 合法字段为 undefined 时不受影响", () => {
  // 旧 IR 没有这些可选字段是合法的
  const view: ViewNode = {
    type: "column",
    children: [
      { type: "text", text: "没有 role" },
      { type: "heading", text: "没有 level" },
      { type: "cloze", tokens: [{ type: "blank", id: "b" }] },
    ],
  };
  assertPuzzleInstance(instanceWith(view) as unknown);
});

Deno.test("IR 校验: materializerVersion 缺失/过旧被拒绝，当前版本通过", () => {
  const view: ViewNode = { type: "text", text: "x" };
  const instance = instanceWith(view);
  assertEquals(instance.materializerVersion, PUZZLE_MATERIALIZER_VERSION);

  const missing: Record<string, unknown> = { ...instance };
  delete missing["materializerVersion"];
  assertThrows(
    () => assertPuzzleInstance(missing),
    PuzzleError,
    "materializerVersion 缺失",
  );

  assertThrows(
    () =>
      assertPuzzleInstance({
        ...instance,
        materializerVersion: PUZZLE_MATERIALIZER_VERSION - 1,
      }),
    PuzzleError,
    "题面物化版本过旧",
  );
});

Deno.test("IR 校验: bank 只允许多空且每个空位恰好一个词", () => {
  const blank = (id: string) => ({ type: "blank" as const, id });
  // 单空 + bank = 唯一候选泄题，物化器/前端契约都不允许
  assertThrows(
    () =>
      assertPuzzleInstance(
        instanceWith({
          type: "cloze",
          tokens: [blank("b1")],
          bank: ["答案"],
        }) as unknown,
      ),
    PuzzleError,
    "只允许出现在多空",
  );
  // 多空但 bank 数量与空位数不一致（例如重复答案被去重）也不合法
  assertThrows(
    () =>
      assertPuzzleInstance(
        instanceWith({
          type: "cloze",
          tokens: [blank("b1"), blank("b2")],
          bank: ["答案"],
        }) as unknown,
      ),
    PuzzleError,
    "每个空位恰好一个答案词",
  );
  // 重复答案按次数保留是合法语义
  assertPuzzleInstance(
    instanceWith({
      type: "cloze",
      tokens: [blank("b1"), blank("b2")],
      bank: ["答案", "答案"],
    }) as unknown,
  );
});
