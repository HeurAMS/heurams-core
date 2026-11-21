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
  DEFAULT_BUDGET,
  LispiteBudgetError,
  type LispiteBudgetOptions,
  validateBudget,
  withBudget,
} from "./budget.ts";
import { createNativeProcedure, Lispite } from "./index.ts";

/** 构造足够大的测试数据：旧实现下这些内建过程只花个位数步数 */
const BIG: number[] = Array.from({ length: 10_000 }, (_, index) => index);
const MATRIX: number[][] = BIG.map((value) => [value]);
const TEXT = "a,".repeat(10_000) + "a";
const BIG_DICT: Record<string, number> = Object.fromEntries(
  BIG.map((value) => [`k${value}`, value]),
);

/** 新建带大数据的解释器（每次测试独立，避免相互影响） */
function makeLispite(): Lispite {
  return new Lispite({
    big: BIG,
    matrix: MATRIX,
    text: TEXT,
    "big-dict": BIG_DICT,
  });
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

/** 断言源码在 bytes 预算下抛出分配字节错误 */
function expectBytesBudget(source: string): void {
  const lispite = makeLispite();
  const error = assertThrows(
    () =>
      withBudget(
        { steps: 1_000_000, ms: 5_000, bytes: 1_024 },
        () => lispite.run(source),
      ),
    LispiteBudgetError,
    undefined,
    `内建分配未计入 bytes 预算: ${source}`,
  );
  assertEquals(error.kind, "bytes", source);
}

Deno.test("预算: DEFAULT_BUDGET 保守默认值 (steps / ms / bytes)", () => {
  assertEquals(DEFAULT_BUDGET, {
    steps: 1_000_000,
    ms: 10_000,
    bytes: 64 * 1024 * 1024,
  });
  // 默认值本身必须能通过校验
  validateBudget(DEFAULT_BUDGET);
});

Deno.test("预算: validateBudget 校验 bytes 字段", () => {
  validateBudget({ steps: 1, ms: 1, bytes: 1 });
  for (const bytes of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assertThrows(
      () => validateBudget({ steps: 1, ms: 1, bytes }),
      RangeError,
      "分配字节数",
    );
  }
});

Deno.test("预算: 一次性大分配的内建过程按 bytes 上限拦截", () => {
  for (
    const source of [
      "(string-append text text)",
      "(string-upcase text)",
      "(string-downcase text)",
      '(string-replace text "a" "bb")',
      '(string-join (string-split text ",") "-")',
      '(string-split text "")',
      "(range 0 1000)",
      "(append big big)",
      "(map car matrix)",
      "(filter null? big)",
      "(reverse big)",
      "(keys big-dict)",
      "(values big-dict)",
    ]
  ) {
    expectBytesBudget(source);
  }
});

Deno.test("预算: bytes 计费在同一预算帧内累计", () => {
  const lispite = new Lispite();
  const budget = { steps: 1_000_000, ms: 5_000, bytes: 1_024 };
  // 单次 100 元素 range ≈ 800 字节, 在 1024 字节预算内
  assertEquals(
    withBudget(budget, () => lispite.run("(length (range 0 100))")),
    100,
  );
  // 两次累计 1600 字节超过上限
  const error = assertThrows(
    () =>
      withBudget(
        budget,
        () => lispite.run("(begin (range 0 100) (range 0 100))"),
      ),
    LispiteBudgetError,
  );
  assertEquals(error.kind, "bytes");
});

Deno.test("预算: 空 range 不分配, 不会被 bytes 预算误拦", () => {
  const lispite = new Lispite();
  assertEquals(
    withBudget(
      { steps: 1_000_000, ms: 5_000, bytes: 1_024 },
      () => lispite.run("(list (range 10 0) (range 0 10 -1))"),
    ),
    [[], []],
  );
});

Deno.test("预算: 小数据在默认 bytes 预算内正常工作", () => {
  const lispite = new Lispite();
  assertEquals(
    withBudget(
      DEFAULT_BUDGET,
      () => lispite.run('(string-append "a" (substring "bcd" 0 2))'),
    ),
    "abc",
  );
  assertEquals(
    withBudget(DEFAULT_BUDGET, () => lispite.run("(length (range 0 100))")),
    100,
  );
});

Deno.test("预算: 嵌套 withBudget 同时计入并检查所有外层预算", () => {
  const lispite = new Lispite();
  // 宿主原语里重入 Lisp 求值：内层预算再大也绕不过外层步数
  lispite.define(
    "reenter",
    createNativeProcedure(
      "reenter",
      0,
      0,
      () =>
        withBudget({ steps: 1_000_000, ms: 10_000 }, () =>
          lispite.run(
            "(define (loop n) (if (= n 0) 0 (loop (- n 1)))) (loop 100000)",
          )),
    ),
  );

  const error = assertThrows(
    () =>
      withBudget(
        { steps: 2_000, ms: 10_000, bytes: DEFAULT_BUDGET.bytes },
        () => lispite.run("(reenter)"),
      ),
    LispiteBudgetError,
  );
  assertEquals(error.kind, "steps");
  // 抛错后所有预算帧都已清理: 没有激活预算的求值不受影响
  assertEquals(lispite.run("(+ 1 2)"), 3);
});

Deno.test("预算: 嵌套预算的内层 bytes 上限同样生效", () => {
  const lispite = new Lispite({ text: "x".repeat(1000) });
  const error = assertThrows(
    () =>
      withBudget(
        { steps: 1_000_000, ms: 5_000, bytes: 1_000_000 },
        () =>
          withBudget({ bytes: 512 }, () =>
            lispite.run("(string-append text text)")),
      ),
    LispiteBudgetError,
  );
  assertEquals(error.kind, "bytes");
});

Deno.test("预算: 外层 bytes 上限对宿主重入的内层求值同样生效", () => {
  const lispite = new Lispite({ text: "x".repeat(1000) });
  lispite.define(
    "reenter-bytes",
    createNativeProcedure(
      "reenter-bytes",
      0,
      0,
      () =>
        withBudget(
          { bytes: 1_000_000 },
          () => lispite.run("(string-append text text)"),
        ),
    ),
  );
  const error = assertThrows(
    () =>
      withBudget(
        { steps: 1_000_000, ms: 5_000, bytes: 1_000 },
        () => lispite.run("(reenter-bytes)"),
      ),
    LispiteBudgetError,
  );
  assertEquals(error.kind, "bytes");
});
