/**
 * Lispite 内容展开器测试
 *
 * 覆盖：算术模板、payload / nucleon / default 绑定、嵌套 list / dict 转换、
 * 与 Nucleon 组合的两阶段展开、前缀开关、符号转字符串、错误包装与预算刹车、
 * 解释器实例复用。
 * @module
 */

import {
  assert,
  assertEquals,
  assertStrictEquals,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";

import type { JsonObject, JsonValue } from "../../core/mod.ts";
import { LispiteBudgetError } from "../../lispite/budget.ts";
import { LispiteError, LispiteSyntaxError } from "../../lispite/index.ts";
import {
  createLispiteExpander,
  DEFAULT_EXPANDER_BUDGET,
} from "./lispite_expander.ts";
import { type ExpansionEnvironment, Nucleon } from "./nucleon.ts";
import { ParticleError } from "./types.ts";

// ============================================================================
// 测试替身
// ============================================================================

/** 构造测试环境：payload 与 nucleon 同引用（与 Nucleon 内部一致） */
function makeEnvironment(
  payload: JsonObject = {},
  defaults: JsonObject = {},
): ExpansionEnvironment {
  return { payload, nucleon: payload, default: defaults };
}

/** 新建展开器并展开单个值 */
function expand(
  value: JsonValue,
  environment: ExpansionEnvironment = makeEnvironment(),
): JsonValue {
  return createLispiteExpander()(value, environment);
}

// ============================================================================
// 基础遍历与求值
// ============================================================================

Deno.test("展开器: 算术模板求值，递归展开数组与对象", () => {
  const expanded = expand({
    sum: "lisp:(+ 1 2 3)",
    nested: ["lisp:(* 2 5)", { quotient: "lisp:(/ 9 3)" }],
    untouched: "普通字符串",
    count: 7,
    enabled: true,
    nothing: null,
  });

  assertEquals(expanded, {
    sum: 6,
    nested: [10, { quotient: 3 }],
    untouched: "普通字符串",
    count: 7,
    enabled: true,
    nothing: null,
  });
});

Deno.test("展开器: 模板可读取 payload / nucleon / default 绑定", () => {
  const payload: JsonObject = {
    title: "临安春雨初霁",
    meta: { author: "陆游", year: 1186 },
    nullable: null,
    active: true,
  };
  const environment = makeEnvironment(payload, {
    cloze: { blank: "____" },
    rating: 5,
  });

  assertEquals(
    expand('lisp:(get payload "title")', environment),
    "临安春雨初霁",
  );
  assertEquals(
    expand('lisp:(get (get payload "meta") "author")', environment),
    "陆游",
  );
  // JSON 里的 null / boolean 穿过模板时保持原值
  assertEquals(expand('lisp:(get payload "nullable")', environment), null);
  assertEquals(expand('lisp:(get payload "active")', environment), true);
  // nucleon 是 payload 的旧别名
  assertEquals(
    expand('lisp:(get nucleon "title")', environment),
    "临安春雨初霁",
  );
  // default 来自配置注入，可以是嵌套对象或数字
  assertEquals(
    expand('lisp:(get default "cloze")', environment),
    { blank: "____" },
  );
  assertEquals(expand('lisp:(get default "rating")', environment), 5);
});

Deno.test("展开器: 非前缀字符串与 JSON 原始值原样返回", () => {
  const environment = makeEnvironment();

  assertStrictEquals(expand("普通文本", environment), "普通文本");
  assertStrictEquals(expand("lisp 没有冒号", environment), "lisp 没有冒号");
  assertStrictEquals(expand("eval:(+ 1 2)", environment), "eval:(+ 1 2)");
  assertEquals(expand(3.5, environment), 3.5);
  assertEquals(expand(false, environment), false);
  assertEquals(expand(null, environment), null);
});

Deno.test("展开器: 自定义模板前缀", () => {
  const expander = createLispiteExpander({ prefix: "eval:" });
  const environment = makeEnvironment({ title: "临安" });

  assertEquals(expander("eval:(+ 1 2)", environment), 3);
  assertEquals(expander("lisp:(+ 1 2)", environment), "lisp:(+ 1 2)");
  assertEquals(expander({ t: 'eval:(get payload "title")' }, environment), {
    t: "临安",
  });
});

// ============================================================================
// 结果转换
// ============================================================================

Deno.test("展开器: 列表/字典结果转换为 JsonValue（含 NIL）", () => {
  const environment = makeEnvironment();
  const template =
    'lisp:(list 1 (dict "name" "临安" "tags" (list \'rain \'spring)))';

  assertEquals(expand(template, environment), [
    1,
    { name: "临安", tags: ["rain", "spring"] },
  ]);
  // NIL 与空列表都是空数组
  assertEquals(expand("lisp:(list)", environment), []);
  assertEquals(expand("lisp:nil", environment), []);
  // 前缀后为空等于空程序，同样返回 NIL
  assertEquals(expand("lisp:", environment), []);
});

Deno.test("展开器: LispiteSymbol 转为符号名字符串", () => {
  const environment = makeEnvironment();

  assertEquals(expand("lisp:'rain", environment), "rain");
  assertEquals(expand("lisp:(quote spring)", environment), "spring");
  // 符号嵌在列表里同样转字符串，便于模板返回枚举
  assertEquals(
    expand("lisp:(list 'cloze 'recognition)", environment),
    ["cloze", "recognition"],
  );
});

// ============================================================================
// 与 Nucleon 的组合（两阶段展开）
// ============================================================================

Deno.test("展开器: 与 Nucleon 组合完成两阶段展开（puzzles 引用展开后的主数据）", () => {
  const nucleon = new Nucleon(
    "cngk-t/0001",
    {
      title: 'lisp:(string-append "临安" "/" "春雨")',
      count: "lisp:(+ 40 2)",
      puzzles: {
        cloze: {
          hint: 'lisp:(string-append (get payload "title") " — " ' +
            '(number->string (get payload "count")))',
          fallback: 'lisp:(get default "cloze")',
        },
        literal: "保持原样",
      },
    },
    {},
    {
      expander: createLispiteExpander(),
      puzzleDefaults: { cloze: { blank: "____" } },
    },
  );

  // 第一阶段：主数据展开
  assertEquals(nucleon.get("title"), "临安/春雨");
  assertEquals(nucleon.get("count"), 42);
  // 第二阶段：puzzles 能读到展开后的主数据与注入的默认值
  assertEquals(nucleon.puzzles["cloze"], {
    hint: "临安/春雨 — 42",
    fallback: { blank: "____" },
  });
  assertEquals(nucleon.puzzles["literal"], "保持原样");
});

// ============================================================================
// 错误与预算
// ============================================================================

Deno.test("展开器: 非法模板包成 ParticleError 并保留 cause", () => {
  const expander = createLispiteExpander();
  const environment = makeEnvironment();

  // 语法错误（括号未闭合）
  const syntaxError = assertThrows(
    () => expander("lisp:(+ 1", environment),
    ParticleError,
  );
  assert(syntaxError.cause instanceof LispiteSyntaxError);
  assertStringIncludes(syntaxError.message, "lisp:(+ 1");

  // 运行期错误（car 需要表）
  const runtimeError = assertThrows(
    () => expander("lisp:(car 1)", environment),
    ParticleError,
  );
  assert(runtimeError.cause instanceof LispiteError);
  assertStringIncludes(runtimeError.message, "car");
});

Deno.test("展开器: 过程等不可序列化结果抛 ParticleError", () => {
  const expander = createLispiteExpander();
  const environment = makeEnvironment();

  assertThrows(
    () => expander("lisp:car", environment),
    ParticleError,
    "不可序列化",
  );
  assertThrows(
    () => expander("lisp:(lambda (x) x)", environment),
    ParticleError,
    "不可序列化",
  );
  // 嵌在容器里的过程同样无法转换
  assertThrows(
    () => expander("lisp:(list car)", environment),
    ParticleError,
    "不可序列化",
  );
});

Deno.test("展开器: 预算刹车终止 TCO 死循环", () => {
  assertEquals(DEFAULT_EXPANDER_BUDGET, {
    steps: 100_000,
    ms: 1_000,
    bytes: 4 * 1024 * 1024,
  });

  const expander = createLispiteExpander({ budget: { steps: 500, ms: 1_000 } });
  const budgetError = assertThrows(
    () =>
      expander(
        "lisp:(begin (define (loop) (loop)) (loop))",
        makeEnvironment(),
      ),
    ParticleError,
  );

  const cause = budgetError.cause;
  assert(cause instanceof LispiteBudgetError);
  assertEquals(cause.kind, "steps");
  assertStringIncludes(budgetError.message, "预算");
});

// ============================================================================
// 解释器复用
// ============================================================================

Deno.test("展开器: 复用单个解释器实例，每次求值重绑环境", () => {
  const expander = createLispiteExpander();
  const first = makeEnvironment({ name: "甲" }, { grade: 1 });
  const second = makeEnvironment({ name: "乙" }, { grade: 2 });

  assertEquals(expander('lisp:(get payload "name")', first), "甲");
  assertEquals(expander('lisp:(get default "grade")', first), 1);
  assertEquals(expander('lisp:(get payload "name")', second), "乙");
  assertEquals(expander('lisp:(get default "grade")', second), 2);

  // 上一次模板对全局绑定的修改不会泄漏到下一次求值
  assertEquals(expander("lisp:(define payload 0)", first), 0);
  assertEquals(expander('lisp:(get payload "name")', first), "甲");
});

Deno.test("展开器: define 不跨模板泄漏", () => {
  const expander = createLispiteExpander();
  const environment = makeEnvironment();

  assertEquals(
    expander("lisp:(begin (define helper 41) (+ helper 1))", environment),
    42,
  );
  // 下一个模板看不到上一个模板的 define（旧实现会返回 41）
  const leak = assertThrows(
    () => expander("lisp:helper", environment),
    ParticleError,
  );
  assertStringIncludes(leak.message, "未绑定");
  // 正常模板不受影响
  assertEquals(expander("lisp:(+ 2 3)", environment), 5);
});

Deno.test("展开器: 内建过程只读, set! 被拒且不污染后续求值", () => {
  const expander = createLispiteExpander();
  const environment = makeEnvironment();

  // 沙箱 v2: 内建是只读绑定, 模板改写内建会被拒 (旧实现允许并永久改写 car)
  const rejected = assertThrows(
    () => expander("lisp:(set! car 1)", environment),
    ParticleError,
  );
  assert(rejected.cause instanceof LispiteError);
  assertStringIncludes(rejected.message, "只读绑定");

  // 被拒后内置过程不受影响, 后续模板照常工作
  assertEquals(expander("lisp:(car (list 1 2))", environment), 1);
  assertEquals(expander("lisp:(procedure? car)", environment), true);
  // 同一模板内对用户变量的 define / set! 仍然生效（隔离的是跨模板与环境）
  assertEquals(
    expander("lisp:(begin (define local 1) (set! local 2) local)", environment),
    2,
  );
});

Deno.test("展开器: 一次性环境隔离模板 A 的 define / set!（沙箱 v2）", () => {
  const expander = createLispiteExpander();
  const environment = makeEnvironment();

  assertEquals(
    expander(
      "lisp:(begin (define helper 41) (set! helper 42) helper)",
      environment,
    ),
    42,
  );
  // 模板 B 看不到模板 A 的 define
  const leak = assertThrows(
    () => expander("lisp:helper", environment),
    ParticleError,
  );
  assertStringIncludes(leak.message, "未绑定");

  // 模板 A 的 set! 没有改到内置, 模板 B 的内置照常
  assertThrows(() => expander("lisp:(set! car 1)", environment), ParticleError);
  assertEquals(expander("lisp:(car (list 1 2))", environment), 1);
});

Deno.test("展开器: bytes 预算拦住一次性大分配模板", () => {
  const expander = createLispiteExpander({
    budget: { steps: 100_000, ms: 1_000, bytes: 512 },
  });
  const environment = makeEnvironment({ big: "x".repeat(1_000) });

  const budgetError = assertThrows(
    () =>
      expander(
        'lisp:(string-append (get payload "big") (get payload "big"))',
        environment,
      ),
    ParticleError,
  );
  assert(budgetError.cause instanceof LispiteBudgetError);
  assertEquals(budgetError.cause.kind, "bytes");
  assertStringIncludes(budgetError.message, "预算");
});
