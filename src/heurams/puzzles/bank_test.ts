/**
 * cloze 词库（bank）共享语义测试
 *
 * 覆盖 TUI/Web 两端共用的占用/填充/清空规则，尤其是：
 * - 单空题不允许 bank（clozeBankLayout 返回 null → 回退文本输入）；
 * - 去重后的 bank（长度与空位不一致）也回退，避免"填不满"卡死；
 * - 占用按**值的使用次数**而不是 bank 下标。
 *
 * @module
 */

import { assertEquals } from "@std/assert";

import {
  assignBankWord,
  bankAnswerValues,
  bankUsage,
  bankWordChoices,
  bankWordRemaining,
  bankWordTotal,
  clearBankBlank,
  clearLastFilledBlank,
  type ClozeBankLayout,
  clozeBankLayout,
  firstEmptyBlankSlot,
  isBankComplete,
  isBankWordAvailable,
} from "./bank.ts";
import type { ClozeViewNode } from "./ir.ts";

/** 两空 + 重复答案的词库布局 */
const LAYOUT: ClozeBankLayout = {
  blankSlots: ["b1", "b2"],
  bank: ["hablo", "hablo"],
};

/** 构造一个 cloze 节点 */
function clozeNode(
  bank: string[] | undefined,
  blankCount: number,
): ClozeViewNode {
  const tokens = [];
  const slots: string[] = [];
  for (let index = 0; index < blankCount; index += 1) {
    const id = "b" + String(index + 1);
    slots.push(id);
    tokens.push({ type: "blank" as const, id });
  }
  return {
    type: "cloze",
    tokens,
    ...(bank === undefined ? {} : { bank }),
  };
}

Deno.test("clozeBankLayout: 单空/无 bank/去重 bank 都回退文本输入", () => {
  assertEquals(clozeBankLayout(clozeNode(undefined, 2)), null);
  // 单空旧 IR 带 bank：唯一候选=泄题，不能点选
  assertEquals(clozeBankLayout(clozeNode(["答案"], 1)), null);
  // 两空但 bank 被去重成 1 个（历史卡死场景）：回退，不按有点选
  assertEquals(clozeBankLayout(clozeNode(["hablo"], 2)), null);
  assertEquals(clozeBankLayout(clozeNode(["a", "b"], 2)), {
    blankSlots: ["b1", "b2"],
    bank: ["a", "b"],
  });
});

Deno.test("bankUsage: 只统计非空作答（值 → 次数）", () => {
  assertEquals(bankUsage({}), new Map());
  assertEquals(bankUsage({ b1: "", b2: undefined }), new Map());
  assertEquals(
    bankUsage({ b1: "a", b2: "a", b3: "b" }),
    new Map([
      ["a", 2],
      ["b", 1],
    ]),
  );
});

Deno.test("bankWordChoices/Total: 同值去重但保留总次数与首次出现顺序", () => {
  assertEquals(bankWordChoices(["b", "a", "b", "b"]), [
    { word: "b", total: 3 },
    { word: "a", total: 1 },
  ]);
  assertEquals(bankWordTotal(["b", "a", "b"], "b"), 2);
  assertEquals(bankWordTotal(["b", "a", "b"], "missing"), 0);
});

Deno.test("bankWordRemaining: 占用按值次数，重复答案可分别使用", () => {
  const answers = { b1: "hablo" };
  assertEquals(bankWordRemaining(LAYOUT.bank, {}, "hablo"), 2);
  assertEquals(bankWordRemaining(LAYOUT.bank, answers, "hablo"), 1);
  assertEquals(
    bankWordRemaining(LAYOUT.bank, { b1: "hablo", b2: "hablo" }, "hablo"),
    0,
  );
  assertEquals(isBankWordAvailable(LAYOUT.bank, {}, "hablo"), true);
  assertEquals(
    isBankWordAvailable(LAYOUT.bank, { b1: "hablo", b2: "hablo" }, "hablo"),
    false,
  );
});

Deno.test("firstEmptyBlankSlot/isBankComplete: 从前往后填空", () => {
  assertEquals(firstEmptyBlankSlot(["b1", "b2"], {}), "b1");
  assertEquals(firstEmptyBlankSlot(["b1", "b2"], { b1: "x" }), "b2");
  assertEquals(
    firstEmptyBlankSlot(["b1", "b2"], { b1: "x", b2: "y" }),
    undefined,
  );
  assertEquals(isBankComplete(["b1", "b2"], { b1: "x" }), false);
  assertEquals(isBankComplete(["b1", "b2"], { b1: "x", b2: "y" }), true);
});

Deno.test("assignBankWord: 填第一个空位、不改入参、用完/填满返回 null", () => {
  const first = assignBankWord(LAYOUT, {}, "hablo");
  assertEquals(first, { b1: "hablo" });
  const second = assignBankWord(LAYOUT, first ?? {}, "hablo");
  assertEquals(second, { b1: "hablo", b2: "hablo" });
  // 两份都用完 → 不可再选
  assertEquals(assignBankWord(LAYOUT, second ?? {}, "hablo"), null);
  // 空位已满 → null
  assertEquals(assignBankWord(LAYOUT, { b1: "x", b2: "y" }, "hablo"), null);
  // 不可用值 → null
  assertEquals(assignBankWord(LAYOUT, {}, "missing"), null);
});

Deno.test("clearBankBlank/clearLastFilledBlank: 清空后释放占用", () => {
  assertEquals(clearBankBlank({ b1: "a", b2: "b" }, "b1"), { b2: "b" });
  assertEquals(clearBankBlank({ b1: "a" }, "missing"), { b1: "a" });
  // 清空最后面（视图顺序）已填的空位
  assertEquals(
    clearLastFilledBlank(["b1", "b2"], { b1: "a", b2: "b" }),
    { b1: "a" },
  );
  assertEquals(
    clearLastFilledBlank(["b1", "b2"], { b1: "a" }),
    {},
  );
  assertEquals(clearLastFilledBlank(["b1", "b2"], {}), {});
  // 清空后同一值重新可用
  const freed = clearLastFilledBlank(LAYOUT.blankSlots, {
    b1: "hablo",
    b2: "hablo",
  });
  assertEquals(bankWordRemaining(LAYOUT.bank, freed, "hablo"), 1);
});

Deno.test("bankAnswerValues: 所有空位都有 slot（未填为空串）", () => {
  assertEquals(bankAnswerValues(["b1", "b2"], { b1: "x" }), {
    b1: "x",
    b2: "",
  });
});
