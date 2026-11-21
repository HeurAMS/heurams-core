/**
 * Lisp 谜题 DSL 编译器测试
 *
 * 覆盖：完整新题型物化、全部视图原语与嵌套顺序、数据依赖 needs（payload /
 * default 嵌套 / atom / keys 遍历 / nucleon 别名）、random 可复现、self-rate
 * 默认选项、reveal / tags / annotation、Lisp 值转换（list / dict / symbol）、
 * 非法源码与非法原语参数、预算刹车、define 状态不跨物化泄漏、确定性与错误包装。
 * @module
 */

import {
  assert,
  assertEquals,
  assertNotEquals,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";

import type { JsonObject } from "../core/mod.ts";
import {
  DEFAULT_SELF_RATE_OPTIONS,
  puzzleCapabilities,
  PuzzleError,
  type ViewNode,
  type ViewNodeType,
} from "./ir.ts";
import {
  type LispPuzzleContext,
  type LispPuzzleResult,
  materializeLispPuzzle,
} from "./lisp.ts";

// ============================================================================
// 测试辅助
// ============================================================================

/** 构造测试上下文（缺省值可覆盖） */
function makeContext(
  overrides: Partial<LispPuzzleContext> = {},
): LispPuzzleContext {
  return {
    payload: {},
    defaults: {},
    atom: { ident: "atom-1" },
    random: () => 0.5,
    seed: "test-seed",
    ...overrides,
  };
}

/** 物化一段源码 */
function materialize(
  source: string,
  context: Partial<LispPuzzleContext> = {},
  name = "test-puzzle",
): LispPuzzleResult {
  return materializeLispPuzzle({ name, source }, makeContext(context));
}

/** 断言物化抛 PuzzleError（可检查消息片段） */
function expectPuzzleError(
  source: string,
  messageIncludes?: string,
  context: Partial<LispPuzzleContext> = {},
  name = "bad-puzzle",
): PuzzleError {
  const error = assertThrows(
    () => materializeLispPuzzle({ name, source }, makeContext(context)),
    PuzzleError,
  );
  if (messageIncludes !== undefined) {
    assertStringIncludes(error.message, messageIncludes);
  }
  return error;
}

/** 断言根节点是 column 并返回它 */
function rootColumn(result: LispPuzzleResult) {
  const view = result.draft.view;
  assert(view.type === "column", `根节点应为 column，实际 ${view.type}`);
  return view;
}

/** 根 column 的子节点 */
function rootChildren(result: LispPuzzleResult): ViewNode[] {
  return rootColumn(result).children;
}

/** 生成可复现的随机序列（循环使用） */
function sequenceRandom(values: readonly number[]): () => number {
  let index = 0;
  return () => {
    const value = values[index % values.length];
    index += 1;
    return value;
  };
}

/** needs 转成 path 列表 */
function needPaths(result: LispPuzzleResult): string[] {
  return result.needs.map((need) => need.path);
}

// ============================================================================
// 完整题型
// ============================================================================

Deno.test("Lisp 谜题: 默写题型完整物化（text + input + submit + auto-grade）", () => {
  const source = `(puzzle
    (column
      (heading (get payload "title") 1)
      (text (get payload "prompt") 'secondary)
      (input "answer" "你的答案" #t)
      (actions (button "submit" "提交")))
    (auto-grade
      (dict "answer" (get default "answer"))
      4
      2))`;

  const result = materialize(source, {
    payload: {
      title: "默写",
      prompt: "请默写《临安春雨初霁》的下一句",
    },
    defaults: { answer: "小楼一夜听春雨" },
    atom: { ident: "poem:001" },
    seed: "seed-42",
  });

  assertEquals(result.kind, "test-puzzle");
  assertEquals(result.draft.data, undefined);
  assertEquals(result.draft.view, {
    type: "column",
    children: [
      { type: "heading", text: "默写", level: 1 },
      {
        type: "text",
        text: "请默写《临安春雨初霁》的下一句",
        role: "secondary",
      },
      {
        type: "input",
        slot: "answer",
        label: "你的答案",
        multiline: true,
      },
      {
        type: "actions",
        children: [{ type: "button", action: "submit", label: "提交" }],
      },
    ],
  });
  assertEquals(result.draft.grading, {
    mode: "auto",
    expected: { answer: "小楼一夜听春雨" },
    normalize: ["trim"],
    rating: { correct: 4, wrong: 2 },
  });
  assertEquals(result.needs, [
    { path: "payload.title", value: "默写" },
    { path: "payload.prompt", value: "请默写《临安春雨初霁》的下一句" },
    { path: "default.answer", value: "小楼一夜听春雨" },
  ]);
});

Deno.test("Lisp 谜题: 全部视图原语、嵌套与 children 顺序稳定", () => {
  const source = `(puzzle
    (column
      (heading "标题" 2)
      (row (text "左") (text "右" 'muted) (dict "gap" "sm" "wrap" #t))
      (grid 2 (text "1") (text "2") (text "3"))
      (divider)
      (progress 1 3 "进度")
      (cloze "临安" (blank "b1" 4 "请输入") "春雨"
             (dict "label" "填空" "size" "md"))
      (choices "pick" (option "a" "甲") (option "b" "乙" #t) "选择")
      (self-rate
        (rate 5 "完美" 'success "5")
        (rate 1 "不会" 'danger "1")
        (dict "label" "自评"))
      (reveal "提示" (text "提示内容") (dict "open" "manual"))
      (annotation "注一" "注二" (dict "label" "注释"))
      (tags (list "标签1" "标签2") (dict "label" "标签")))
    (self-grade))`;

  const result = materialize(source);
  const children = rootChildren(result);

  assertEquals(
    children.map((child) => child.type),
    [
      "heading",
      "row",
      "grid",
      "divider",
      "progress",
      "cloze",
      "choices",
      "self-rate",
      "reveal",
      "annotation",
      "tags",
    ],
  );

  assertEquals(children[0], { type: "heading", text: "标题", level: 2 });
  assertEquals(children[1], {
    type: "row",
    children: [
      { type: "text", text: "左" },
      { type: "text", text: "右", role: "muted" },
    ],
    gap: "sm",
    wrap: true,
  });
  assertEquals(children[2], {
    type: "grid",
    columns: 2,
    children: [
      { type: "text", text: "1" },
      { type: "text", text: "2" },
      { type: "text", text: "3" },
    ],
  });
  assertEquals(children[3], { type: "divider" });
  assertEquals(children[4], {
    type: "progress",
    current: 1,
    total: 3,
    label: "进度",
  });
  assertEquals(children[5], {
    type: "cloze",
    tokens: [
      { type: "text", text: "临安" },
      { type: "blank", id: "b1", width: 4, placeholder: "请输入" },
      { type: "text", text: "春雨" },
    ],
    label: "填空",
    size: "md",
  });
  assertEquals(children[6], {
    type: "choices",
    slot: "pick",
    options: [
      { id: "a", label: "甲" },
      { id: "b", label: "乙", disabled: true },
    ],
    label: "选择",
  });
  assertEquals(children[7], {
    type: "self-rate",
    options: [
      { rating: 5, label: "完美", tone: "success", shortcut: "5" },
      { rating: 1, label: "不会", tone: "danger", shortcut: "1" },
    ],
    label: "自评",
  });
  assertEquals(children[8], {
    type: "reveal",
    label: "提示",
    children: [{ type: "text", text: "提示内容" }],
    open: "manual",
  });
  assertEquals(children[9], {
    type: "annotation",
    items: ["注一", "注二"],
    label: "注释",
  });
  assertEquals(children[10], {
    type: "tags",
    items: ["标签1", "标签2"],
    label: "标签",
  });

  // capabilities 由 ir.ts 的权威函数计算，必须与视图树一致
  const expectedCapabilities: ViewNodeType[] = [
    "annotation",
    "choices",
    "cloze",
    "column",
    "divider",
    "grid",
    "heading",
    "progress",
    "reveal",
    "row",
    "self-rate",
    "tags",
    "text",
  ];
  assertEquals(puzzleCapabilities(result.draft.view), expectedCapabilities);
  assertEquals(result.needs, []);
});

// ============================================================================
// 数据依赖 needs
// ============================================================================

Deno.test("Lisp 谜题: needs 记录 payload / 嵌套 default / atom 元信息", () => {
  const source = `(puzzle
    (column
      (text (get payload "content"))
      (text (number->string (get (get default "cloze") "min_denominator")))
      (text (get atom "ident")))
    (self-grade))`;

  const result = materialize(source, {
    payload: { content: "临安/春雨/初霁/" },
    defaults: {
      cloze: { min_denominator: 5, delimiter: "/" },
    },
    atom: { ident: "poem:007", group: "cngk" },
  });

  assertEquals(result.draft.view, {
    type: "column",
    children: [
      { type: "text", text: "临安/春雨/初霁/" },
      { type: "text", text: "5" },
      { type: "text", text: "poem:007" },
    ],
  });
  assertEquals(result.needs, [
    { path: "payload.content", value: "临安/春雨/初霁/" },
    {
      path: "default.cloze",
      value: { min_denominator: 5, delimiter: "/" },
    },
    { path: "default.cloze.min_denominator", value: 5 },
    { path: "atom.ident", value: "poem:007" },
  ]);
});

Deno.test("Lisp 谜题: keys 遍历整表记录父路径且去重", () => {
  const source = `(let ((meta (get payload "meta")))
    (puzzle
      (column
        (text (string-join (keys meta) ","))
        (text (string-join (keys meta) ";")))
      (self-grade)))`;

  const result = materialize(source, {
    payload: { meta: { zeta: 1, alpha: 2 } },
  });

  assertEquals(rootChildren(result), [
    { type: "text", text: "zeta,alpha" },
    { type: "text", text: "zeta;alpha" },
  ]);
  // get 与两次 keys 都读到同一张表：needs 只记录一次父路径
  assertEquals(result.needs, [
    { path: "payload.meta", value: { zeta: 1, alpha: 2 } },
  ]);
});

Deno.test("Lisp 谜题: nucleon 是 payload 别名，needs 记录到 payload 名下", () => {
  const source = `(puzzle (text (get nucleon "content")) (self-grade))`;
  const result = materialize(source, { payload: { content: "临安" } });

  assertEquals(result.draft.view, { type: "text", text: "临安" });
  assertEquals(result.needs, [{ path: "payload.content", value: "临安" }]);
});

Deno.test("Lisp 谜题: 数组索引路径与 Proxy 值还原（可 structuredClone）", () => {
  const source = `(puzzle
    (column
      (text (list-ref (get payload "lines") 1))
      (text (string-join (get payload "lines") "/")))
    (self-grade))`;
  const result = materialize(source, {
    payload: { lines: ["临安", "春雨", "初霁"] },
  });

  assertEquals(result.draft.view, {
    type: "column",
    children: [
      { type: "text", text: "春雨" },
      { type: "text", text: "临安/春雨/初霁" },
    ],
  });
  // needs 里的值已还原成普通 JSON：代理对象无法被 structuredClone
  const cloned = structuredClone(result.needs);
  assertEquals(cloned, result.needs);
  assert(needPaths(result).includes("payload.lines"));
  assert(needPaths(result).includes("payload.lines[0]"));
  assert(needPaths(result).includes("payload.lines[2]"));
});

// ============================================================================
// 随机与确定性
// ============================================================================

Deno.test("Lisp 谜题: random 固定可复现，随机源不同结果不同", () => {
  const source = `(puzzle
    (column
      (text (number->string (random)))
      (text (number->string (random-int 100)))
      (text (number->string (random-int -5 5))))
    (self-grade))`;

  const first = materialize(source, {
    random: sequenceRandom([0.123, 0.5, 0.999]),
  });
  const second = materialize(source, {
    random: sequenceRandom([0.123, 0.5, 0.999]),
  });
  assertEquals(first, second);
  assertEquals(first.draft.view, {
    type: "column",
    children: [
      { type: "text", text: "0.123" },
      { type: "text", text: "50" },
      { type: "text", text: "4" },
    ],
  });

  const different = materialize(source, {
    random: sequenceRandom([0.4, 0.2, 0.1]),
  });
  assertNotEquals(different.draft.view, first.draft.view);
});

Deno.test("Lisp 谜题: shuffle / pick 使用注入随机并可复现", () => {
  const source = `(puzzle
    (column
      (text (string-join (shuffle (list "a" "b" "c")) ","))
      (text (pick (list "x" "y"))))
    (self-grade))`;

  const result = materialize(source, { random: sequenceRandom([0.5]) });
  assertEquals(rootChildren(result), [
    { type: "text", text: "a,c,b" },
    { type: "text", text: "y" },
  ]);
  assertEquals(materialize(source, { random: sequenceRandom([0.5]) }), result);

  expectPuzzleError(
    `(puzzle (text (pick (list))) (self-grade))`,
    "pick 不能作用于空表",
  );
});

Deno.test("Lisp 谜题: 同一 source/context/seed/random 完全确定", () => {
  const source = `(puzzle
    (column
      (heading (get payload "title") 1)
      (text (number->string (random)))
      (tags (get payload "tags")))
    (auto-grade (dict "answer" (get default "answer"))))`;
  // 每次物化都注入一条全新的确定性随机序列，结果必须完全一致
  const first = materialize(source, {
    payload: { title: "标题", tags: ["a", "b"] },
    defaults: { answer: "x" },
    random: sequenceRandom([0.1, 0.2, 0.3]),
    seed: "fixed",
  });
  const second = materialize(source, {
    payload: { title: "标题", tags: ["a", "b"] },
    defaults: { answer: "x" },
    random: sequenceRandom([0.1, 0.2, 0.3]),
    seed: "fixed",
  });
  assertEquals(first, second);
  assertEquals(JSON.stringify(first), JSON.stringify(second));
});

// ============================================================================
// 自评与 reveal / tags / annotation
// ============================================================================

Deno.test("Lisp 谜题: self-rate 无参时使用默认 6 档自评选项", () => {
  const result = materialize(
    `(puzzle (column (self-rate)) (self-grade))`,
  );
  const selfRate = rootChildren(result)[0];
  assert(selfRate.type === "self-rate");
  assertEquals(selfRate.options, DEFAULT_SELF_RATE_OPTIONS);
  assertEquals(result.draft.grading, { mode: "self" });
});

Deno.test("Lisp 谜题: reveal 的 open 支持位置参数与配置字典", () => {
  const source = `(puzzle
    (column
      (reveal "提示一" (text "a") #t)
      (reveal "提示二" (text "b") #f)
      (reveal "提示三" (text "c") 'after-submit)
      (reveal "提示四" (text "d") (dict "open" "manual")))
    (self-grade))`;
  const children = rootChildren(materialize(source));
  assertEquals(children.map((child) => child.type), [
    "reveal",
    "reveal",
    "reveal",
    "reveal",
  ]);
  assertEquals(
    children.map((child) => child.type === "reveal" ? child.open : undefined),
    ["auto", "manual", "after-submit", "manual"],
  );
});

Deno.test("Lisp 谜题: tags / annotation 把列表与符号展开成字符串条目", () => {
  const source = `(puzzle
    (column
      (tags 'alpha 'beta (list 1 2 (list "内层")))
      (annotation "注" '符号 3))
    (self-grade))`;
  const children = rootChildren(materialize(source));
  assertEquals(children[0], {
    type: "tags",
    items: ["alpha", "beta", "1", "2", "内层"],
  });
  assertEquals(children[1], {
    type: "annotation",
    items: ["注", "符号", "3"],
  });
});

// ============================================================================
// Lisp 值转换
// ============================================================================

Deno.test("Lisp 谜题: list / dict / symbol 转换（DATA 与 expected）", () => {
  const source = `(puzzle
    (column (text "值转换"))
    (auto-grade
      (dict
        "multi" (list 'a 'b 3)
        "single" "答案"))
    (dict
      "origin" 'lisp
      "order" (list 1 #t "x")
      "nested" (dict "k" (list))
      "kind" "typing"))`;

  const result = materialize(source);
  assertEquals(result.draft.data, {
    origin: "lisp",
    order: [1, true, "x"],
    nested: { k: [] },
    kind: "typing",
  });
  assertEquals(result.draft.grading, {
    mode: "auto",
    expected: { multi: ["a", "b", "3"], single: "答案" },
    normalize: ["trim"],
    rating: { correct: 4, wrong: 2 },
  });
});

Deno.test("Lisp 谜题: DATA 缺省时 draft 无 data 字段，非法 DATA 抛错", () => {
  const withoutData = materialize(`(puzzle (text "x") (self-grade))`);
  assertEquals("data" in withoutData.draft, false);

  expectPuzzleError(
    `(puzzle (text "x") (self-grade) (list 1 2))`,
    "必须是 JSON 对象",
  );
  expectPuzzleError(
    `(puzzle (text "x") (self-grade) 42)`,
    "必须是 JSON 对象",
  );
});

// ============================================================================
// 非法源码
// ============================================================================

Deno.test("Lisp 谜题: 非法 source（语法错 / 空 / 多表达式 / 缺 puzzle / 半截）", () => {
  expectPuzzleError(`(puzzle (column`, "缺少右括号");
  expectPuzzleError(`   `, "没有可求值的表达式");
  expectPuzzleError(
    `(puzzle (text "a") (self-grade)) (puzzle (text "b") (self-grade))`,
    "只能包含一个顶层表达式",
  );
  expectPuzzleError(`(text "hi")`, "顶层表达式必须求值为");
  expectPuzzleError(`(puzzle (text "x"))`, "参数");
  expectPuzzleError(`(blank "b1")`, "blank 标记");
  expectPuzzleError(
    `(puzzle (get payload "view") (self-grade))`,
    "必须是视图原语",
  );
});

Deno.test("Lisp 谜题: 非法视图参数（标记误用 / 角色 / 等级 / 配置）", () => {
  expectPuzzleError(
    `(puzzle (column (option "a" "A")) (self-grade))`,
    "option 标记",
  );
  expectPuzzleError(
    `(puzzle (text "x" 'bogus) (self-grade))`,
    "必须是 primary",
  );
  expectPuzzleError(`(puzzle (heading "x" 9) (self-grade))`, "不能大于 3");
  expectPuzzleError(
    `(puzzle (cloze (option "a" "A")) (self-grade))`,
    "必须是字符串或 (blank ...) 标记",
  );
  expectPuzzleError(
    `(puzzle (choices "slot") (self-grade))`,
    "至少需要一个 (option ...)",
  );
  expectPuzzleError(
    `(puzzle (text "x" (dict "foo" 1)) (self-grade))`,
    '未知配置项 "foo"',
  );
  expectPuzzleError(
    `(puzzle (grid 0 (text "x")) (self-grade))`,
    "不能小于 1",
  );
});

Deno.test("Lisp 谜题: 非法判分规格（非原语 / expected / rating / normalize）", () => {
  expectPuzzleError(
    `(puzzle (text "x") 42)`,
    "必须是 (auto-grade ...) 或 (self-grade) 的结果",
  );
  expectPuzzleError(
    `(puzzle (text "x") (dict "mode" "self"))`,
    "必须是 (auto-grade ...) 或 (self-grade) 的结果",
  );
  expectPuzzleError(
    `(puzzle (text "x") (auto-grade "答案"))`,
    "第一个参数必须是",
  );
  expectPuzzleError(
    `(puzzle (text "x") (auto-grade (dict "a" "b") 9))`,
    "不能大于 5",
  );
  expectPuzzleError(
    `(puzzle (text "x") (auto-grade (dict "a" (list 1 (dict "k" 2)))))`,
    "必须是字符串",
  );
  expectPuzzleError(
    `(puzzle (text "x") (auto-grade (dict "a" "b") (dict "normalize" (list "bogus"))))`,
    "trim / collapse-whitespace / lowercase",
  );
});

// ============================================================================
// 安全：预算、状态隔离、错误包装
// ============================================================================

Deno.test("Lisp 谜题: 预算刹车（尾递归死循环）抛 PuzzleError", () => {
  const error = expectPuzzleError(
    `(puzzle ((lambda (f) (f f)) (lambda (f) (f f))) (self-grade))`,
    "预算",
    { budget: { steps: 1_000, ms: 5_000 } },
  );
  assertStringIncludes(error.message, "bad-puzzle");
});

Deno.test("Lisp 谜题: 非法预算配置抛 PuzzleError", () => {
  expectPuzzleError(
    `(puzzle (text "x") (self-grade))`,
    "预算配置非法",
    { budget: { steps: 0 } },
  );
  expectPuzzleError(
    `(puzzle (text "x") (self-grade))`,
    "预算配置非法",
    { budget: { ms: -5 } },
  );
  expectPuzzleError(
    `(puzzle (text "x") (self-grade))`,
    "预算配置非法",
    { budget: { bytes: 0 } },
  );
});

Deno.test("Lisp 谜题: define 状态不跨物化泄漏", () => {
  const context = { payload: {} };
  const first = materialize(
    `(begin
      (define leaked 41)
      (puzzle (text (number->string (+ leaked 1))) (self-grade)))`,
    context,
  );
  assertEquals(first.draft.view, { type: "text", text: "42" });

  const error = assertThrows(
    () =>
      materializeLispPuzzle(
        {
          name: "leak",
          source: `(puzzle (text (number->string leaked)) (self-grade))`,
        },
        makeContext(context),
      ),
    PuzzleError,
  );
  assertStringIncludes(error.message, "未绑定的变量: leaked");
});

Deno.test("Lisp 谜题: 错误消息带谜题名与源码片段", () => {
  const error = expectPuzzleError(
    `(puzzle (text "x" 'bogus) (self-grade))`,
    "谜题",
    {},
    "my-puzzle",
  );
  assertStringIncludes(error.message, '"my-puzzle"');
  assertStringIncludes(error.message, "源码片段");
  assertEquals(error.name, "PuzzleError");
});

Deno.test("Lisp 谜题: random 注入非法返回值与预算同源错误包装", () => {
  expectPuzzleError(
    `(puzzle (text (number->string (random))) (self-grade))`,
    "random 返回值必须落在 [0, 1) 区间",
    { random: () => 7 },
  );
  expectPuzzleError(
    `(puzzle (text (number->string (random))) (self-grade))`,
    "random 必须返回有限数字",
    { random: () => Number.NaN },
  );
});

Deno.test("Lisp 谜题: choices 的 multiple / input 的 placeholder 配置生效", () => {
  const source = `(puzzle
    (column
      (choices "pick" (option "a" "甲") (dict "multiple" #t "label" "多选"))
      (input "answer" (dict "placeholder" "请输入" "max-length" 24)))
    (auto-grade (dict "pick" (list "a"))))`;
  const result = materialize(source);
  assertEquals(rootChildren(result)[0], {
    type: "choices",
    slot: "pick",
    options: [{ id: "a", label: "甲" }],
    label: "多选",
    multiple: true,
  });
  assertEquals(rootChildren(result)[1], {
    type: "input",
    slot: "answer",
    placeholder: "请输入",
    maxLength: 24,
  });
});

Deno.test("Lisp 谜题: payload 中 JSON null 原样进入 Lisp（不被误判为缺失）", () => {
  const result = materialize(
    `(puzzle (text (if (get payload "flag") "有值" "缺失")) (self-grade))`,
    { payload: { flag: null } as JsonObject },
  );
  // Lispite 只有 #f 与 () 为假，JSON null 按原样穿过（真值）
  assertEquals(result.draft.view, { type: "text", text: "有值" });
  assertEquals(result.needs, [{ path: "payload.flag", value: null }]);
});
