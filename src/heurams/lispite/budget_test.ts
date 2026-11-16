/**
 * Lispite 执行预算测试
 *
 * 覆盖：步数预算能拦住"按输出规模工作"的内建过程（range / map / filter /
 * reduce / append / string-split / string-replace 等），且默认预算下的小数据
 * 不受影响。旧实现只在求值主循环 chargeStep，内建过程内部的大循环完全绕过预算。
 * @module
 */

import { assertEquals, assertThrows } from "@std/assert";

import {
  LispiteBudgetError,
  type LispiteBudgetOptions,
  withBudget,
} from "./budget.ts";
import { Lispite } from "./index.ts";

/** 构造足够大的测试数据：旧实现下这些内建过程只花个位数步数 */
const BIG: number[] = Array.from({ length: 10_000 }, (_, index) => index);
const MATRIX: number[][] = BIG.map((value) => [value]);
const TEXT = "a,".repeat(10_000) + "a";

/** 新建带大数据的解释器（每次测试独立，避免相互影响） */
function makeLispite(): Lispite {
  return new Lispite({ big: BIG, matrix: MATRIX, text: TEXT });
}

/** 断言源码在给定预算下抛出步数预算错误 */
function expectStepsBudget(
  source: string,
  budget: LispiteBudgetOptions = { steps: 500, ms: 5_000 },
): void {
  const lispite = makeLispite();
  const error = assertThrows(
    () => withBudget(budget, () => lispite.run(source)),
    LispiteBudgetError,
    undefined,
    `内建过程未计入步数预算: ${source}`,
  );
  assertEquals(error.kind, "steps", source);
}

Deno.test("预算: (range 0 2000000) 在 50 步预算下抛步数错误（旧实现可绕过）", () => {
  // 50 步远小于元素数：旧实现会直接分配 200 万个元素并正常返回
  expectStepsBudget("(range 0 2000000)", { steps: 50, ms: 5_000 });
});

Deno.test("预算: 循环型内建过程按元素数调用 chargeStep", () => {
  // 对照组：不迭代元素的内建调用在同样的 500 步预算下可以通过，
  // 说明下面这些源码是"内建过程内部循环"撑爆预算，而不是求值本身。
  const control = makeLispite();
  assertEquals(
    withBudget({ steps: 500, ms: 5_000 }, () =>
      control.run(
        "(begin (length big) (length matrix) (string-length text) 1)",
      )),
    1,
  );

  for (
    const source of [
      "(length (map car matrix))",
      "(length (filter null? big))",
      "(reduce + 0 big)",
      "(length (append big big))",
      "(begin (for-each car matrix) 0)",
      "(length (reverse big))",
      "(member? 999999 big)",
      '(length (string-split text ","))',
      '(string-replace text "a" "b")',
      '(string-join (string-split text ",") "-")',
    ]
  ) {
    expectStepsBudget(source);
  }
});

Deno.test("预算: 默认预算下正常小数据不受影响", () => {
  const lispite = new Lispite();

  assertEquals(lispite.run("(length (range 0 10))"), 10);
  assertEquals(lispite.run("(reduce + 0 (list 1 2 3))"), 6);
  assertEquals(lispite.run("(map car (list (list 1) (list 2)))"), [1, 2]);
  assertEquals(lispite.run("(filter null? (list (list 1) (list)))"), [
    [],
  ]);
  assertEquals(lispite.run("(append (list 1) (list 2 3))"), [1, 2, 3]);
  assertEquals(lispite.run('(string-split "a,b" ",")'), ["a", "b"]);
  assertEquals(lispite.run('(string-replace "a,b" "," "-")'), "a-b");
  assertEquals(lispite.run('(string-join (list "a" "b") "-")'), "a-b");
  assertEquals(lispite.run('(string-split "abc" "")'), ["a", "b", "c"]);
  assertEquals(lispite.run("(reverse (list 1 2 3))"), [3, 2, 1]);
  assertEquals(lispite.run("(member? 2 (list 1 2 3))"), true);
  assertEquals(lispite.run("(for-each + (list 1 2))"), []);
});
