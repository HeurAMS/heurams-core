/**
 * classic `eval:` → Lispite `lisp:` 模板迁移器测试
 *
 * 覆盖: cngk-t/typedef.toml 全部 `eval:` 模板逐条翻译、下标链 / `.replace` /
 * `.values()` / `list(...)` 恒等包装、Python 单双引号与转义、深度递归、键不变、
 * 输入不可变、不支持语法显式报错, 以及翻译结果在 Lispite 里的真实求值验证
 * (绑定 payload / nucleon / default).
 *
 * @module
 */

import {
  assert,
  assertEquals,
  assertStrictEquals,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";

import { isJsonObject, type JsonValue } from "../core/mod.ts";
import {
  Lispite,
  type LispiteDictionary,
  type LispiteValue,
  parse,
} from "../lispite/index.ts";
import {
  migrateTemplate,
  migrateTemplates,
  UnsupportedTemplateError,
} from "./migrate_templates.ts";

/** Lispite 前缀 (测试侧硬编码, 不依赖被测模块的内部常量) */
const LISPITE_PREFIX = "lisp:";

// ============================================================================
// 测试辅助
// ============================================================================

/** 断言翻译结果, 并确认去掉前缀后是合法的单个 Lispite 表达式 */
function assertMigrated(template: string, expected: string): void {
  const actual = migrateTemplate(template);
  assertEquals(actual, expected, `模板迁移结果不符: ${template}`);
  parse(actual.slice(LISPITE_PREFIX.length));
}

/** 断言迁移抛 UnsupportedTemplateError, 返回错误对象 */
function assertUnsupported(template: string): UnsupportedTemplateError {
  const error = assertThrows(() => migrateTemplate(template));
  if (!(error instanceof UnsupportedTemplateError)) {
    throw new Error(
      `应抛 UnsupportedTemplateError, 实际抛了: ${String(error)}`,
    );
  }
  assertStrictEquals(error.template, template);
  return error;
}

/** 在 JSON 数据里找第一处遗留 `eval:` 字符串; 没有则返回 null */
function findEvalTemplate(value: JsonValue, path = "root"): string | null {
  if (typeof value === "string") {
    return value.startsWith("eval:") ? path : null;
  }
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const found = findEvalTemplate(value[index], `${path}[${index}]`);
      if (found !== null) return found;
    }
    return null;
  }
  if (isJsonObject(value)) {
    for (const [key, item] of Object.entries(value)) {
      const found = findEvalTemplate(item, `${path}.${key}`);
      if (found !== null) return found;
    }
  }
  return null;
}

// ============================================================================
// cngk-t 真身数据: typedef.toml 的 13 处 eval: 模板
// ============================================================================

/**
 * cngk 求值环境里的内容数据
 *
 * 经典 Nucleon 里 `payload` 与 `nucleon` 都指向 `payload | common` 合并后的字典,
 * 这里沿用同一形态: `content` 等来自 payload, `delimiter` 来自 common.
 */
const CNGK_PAYLOAD: LispiteDictionary = {
  content: "临安/春雨/初霁/",
  keyword_note: {
    "临安": "南宋都城, 今杭州",
    "霁": "雨后或雪后转晴",
  },
  note: ["陆游〔宋代〕"],
  translation: "临安春雨初霁",
  delimiter: "/",
};

/** cngk 默认谜题参数 (对应经典 config 的 interface.puzzles) */
const CNGK_DEFAULTS: LispiteDictionary = {
  mcq: { max_riddles_num: 4 },
  cloze: { min_denominator: 1 },
};

/** cngk 模板用例: 原文 / 期望翻译 / 绑定环境后的求值期望 */
interface CngkTemplateCase {
  /** 在 typedef.toml 中的位置 */
  readonly where: string;
  /** 经典 `eval:` 模板原文 */
  readonly template: string;
  /** 期望的 `lisp:` 翻译结果 */
  readonly translation: string;
  /** 绑定 {@link CNGK_PAYLOAD} / {@link CNGK_DEFAULTS} 后的 Lispite 求值期望 */
  readonly evaluated: LispiteValue;
}

/**
 * cngk-t/typedef.toml 里实际出现的 **13 处** `eval:` 模板 (去重后 10 种表达式)
 *
 * 说明: 任务描述写的 "11 处" 与真实文件不符 —— 逐行扫描 typedef.toml 得到 13 处
 * (tts_text 1 + Recognition 4 + SelectMeaning 5 + FillBlank 3), 这里全部覆盖.
 */
const CNGK_CASES: readonly CngkTemplateCase[] = [
  {
    where: "[common].tts_text",
    template: "eval:payload['content'].replace('/', '')",
    translation: 'lisp:(string-replace (get payload "content") "/" "")',
    evaluated: "临安春雨初霁",
  },
  {
    where: 'puzzles."Recognition".primary',
    template: "eval:payload['content']",
    translation: 'lisp:(get payload "content")',
    evaluated: "临安/春雨/初霁/",
  },
  {
    where: 'puzzles."Recognition".secondary[0]',
    template: "eval:payload['keyword_note']",
    translation: 'lisp:(get payload "keyword_note")',
    evaluated: { "临安": "南宋都城, 今杭州", "霁": "雨后或雪后转晴" },
  },
  {
    where: 'puzzles."Recognition".secondary[1]',
    template: "eval:payload['note']",
    translation: 'lisp:(get payload "note")',
    evaluated: ["陆游〔宋代〕"],
  },
  {
    where: 'puzzles."Recognition".top_dim[0]',
    template: "eval:payload['translation']",
    translation: 'lisp:(get payload "translation")',
    evaluated: "临安春雨初霁",
  },
  {
    where: 'puzzles."SelectMeaning".__hint__',
    template: "eval:payload['content']",
    translation: 'lisp:(get payload "content")',
    evaluated: "临安/春雨/初霁/",
  },
  {
    where: 'puzzles."SelectMeaning".primary',
    template: "eval:payload['content']",
    translation: 'lisp:(get payload "content")',
    evaluated: "临安/春雨/初霁/",
  },
  {
    where: 'puzzles."SelectMeaning".mapping',
    template: "eval:payload['keyword_note']",
    translation: 'lisp:(get payload "keyword_note")',
    evaluated: { "临安": "南宋都城, 今杭州", "霁": "雨后或雪后转晴" },
  },
  {
    where: 'puzzles."SelectMeaning".jammer',
    template: "eval:list(payload['keyword_note'].values())",
    translation: 'lisp:(values (get payload "keyword_note"))',
    evaluated: ["南宋都城, 今杭州", "雨后或雪后转晴"],
  },
  {
    where: 'puzzles."SelectMeaning".max_riddles_num',
    template: "eval:default['mcq']['max_riddles_num']",
    translation: 'lisp:(get (get default "mcq") "max_riddles_num")',
    evaluated: 4,
  },
  {
    where: 'puzzles."FillBlank".text',
    template: "eval:payload['content']",
    translation: 'lisp:(get payload "content")',
    evaluated: "临安/春雨/初霁/",
  },
  {
    where: 'puzzles."FillBlank".delimiter',
    template: "eval:nucleon['delimiter']",
    translation: 'lisp:(get nucleon "delimiter")',
    evaluated: "/",
  },
  {
    where: 'puzzles."FillBlank".min_denominator',
    template: "eval:default['cloze']['min_denominator']",
    translation: 'lisp:(get (get default "cloze") "min_denominator")',
    evaluated: 1,
  },
];

/** 构造绑定 cngk 环境变量的 Lispite 解释器 */
function cngkLispite(): Lispite {
  return new Lispite({
    payload: CNGK_PAYLOAD,
    nucleon: CNGK_PAYLOAD,
    default: CNGK_DEFAULTS,
  });
}

// ============================================================================
// cngk-t 真身数据: 逐条翻译与真实求值
// ============================================================================

Deno.test("cngk-t: 13 处 eval: 模板逐一翻译", () => {
  assertEquals(CNGK_CASES.length, 13, "应覆盖 typedef.toml 全部 13 处模板");
  assertEquals(
    CNGK_CASES.filter(({ template }) => template === "eval:payload['content']")
      .length,
    4,
    "payload['content'] 在 typedef.toml 里出现 4 次",
  );

  for (const { where, template, translation } of CNGK_CASES) {
    const translated = migrateTemplate(template);
    assertEquals(translated, translation, `迁移结果不符 (${where})`);
    assertEquals(findEvalTemplate(translated), null, `${where} 不应残留 eval:`);
    parse(translated.slice(LISPITE_PREFIX.length));
  }
});

Deno.test("cngk-t: 13 处翻译结果在 Lispite 中求值正确", () => {
  const lispite = cngkLispite();
  for (const { where, template, evaluated } of CNGK_CASES) {
    const translated = migrateTemplate(template);
    const result = lispite.run(translated.slice(LISPITE_PREFIX.length));
    assertEquals(result, evaluated, `求值结果不符 (${where})`);
  }
});

// ============================================================================
// 前缀语义
// ============================================================================

Deno.test("migrateTemplate: 只认 eval: 前缀, 其余字符串原样返回", () => {
  const unchanged = [
    "",
    "普通字符串",
    'lisp:(get payload "content")',
    "eval",
    "evaluate:payload['content']",
    "前置 eval:payload['content']",
    "payload['content']",
    "EVAL:payload['content']",
    " eval:payload['content']",
  ];
  for (const value of unchanged) {
    assertStrictEquals(migrateTemplate(value), value);
  }
});

Deno.test("migrateTemplate: eval: 之后允许空白并输出规范前缀", () => {
  assertMigrated("eval:payload['content']", 'lisp:(get payload "content")');
  assertMigrated("eval:   payload['content']", 'lisp:(get payload "content")');
  assertMigrated("eval:\tpayload['content']  ", 'lisp:(get payload "content")');
  assertMigrated(
    "eval: default['mcq']['max_riddles_num'] ",
    'lisp:(get (get default "mcq") "max_riddles_num")',
  );
});

// ============================================================================
// 下标链
// ============================================================================

Deno.test("migrateTemplate: 连续下标翻译成嵌套 get", () => {
  assertMigrated(
    "eval:payload['a']['b']['c']",
    'lisp:(get (get (get payload "a") "b") "c")',
  );
  assertMigrated(
    "eval:default['x']['y']",
    'lisp:(get (get default "x") "y")',
  );
  assertMigrated("eval:nucleon['delimiter']", 'lisp:(get nucleon "delimiter")');
});

// ============================================================================
// Python 字符串字面量
// ============================================================================

Deno.test("migrateTemplate: 支持单双引号字符串字面量", () => {
  assertMigrated('eval:payload["content"]', 'lisp:(get payload "content")');
  assertMigrated("eval:payload['content']", 'lisp:(get payload "content")');
  assertMigrated(
    "eval:list(default['mode'].values())",
    'lisp:(values (get default "mode"))',
  );
});

Deno.test("migrateTemplate: Python 字符串转义正确解码并重新转义", () => {
  // 单引号内转义单引号 / 双引号内转义双引号
  assertMigrated(
    String.raw`eval:payload['it\'s']`,
    'lisp:(get payload "it\'s")',
  );
  assertMigrated(
    String.raw`eval:payload["say \"hi\""]`,
    String.raw`lisp:(get payload "say \"hi\"")`,
  );
  // 反斜杠
  assertMigrated(
    String.raw`eval:payload['a\\b']`,
    String.raw`lisp:(get payload "a\\b")`,
  );
  // 常见控制字符
  assertMigrated(
    String.raw`eval:payload['line\nnext']`,
    String.raw`lisp:(get payload "line\nnext")`,
  );
  assertMigrated(
    String.raw`eval:payload['tab\there']`,
    String.raw`lisp:(get payload "tab\there")`,
  );
  // \xhh / \uXXXX / \ooo
  assertMigrated(String.raw`eval:payload['\x41']`, 'lisp:(get payload "A")');
  assertMigrated(String.raw`eval:payload['\u4e2d']`, 'lisp:(get payload "中")');
  assertMigrated(String.raw`eval:payload['\102']`, 'lisp:(get payload "B")');
});

Deno.test("migrateTemplate: 不支持的转义序列抛错", () => {
  for (
    const template of [
      String.raw`eval:payload['\d']`,
      String.raw`eval:payload['\x4']`,
      String.raw`eval:payload['\N{DASH}']`,
      "eval:payload['未闭合",
      "eval:payload['a\\",
    ]
  ) {
    const error = assertUnsupported(template);
    assertStringIncludes(error.message, "不支持的 classic 模板");
  }
});

// ============================================================================
// 方法后缀: .replace / .values() / list(...)
// ============================================================================

Deno.test("migrateTemplate: .replace 翻译为 string-replace", () => {
  assertMigrated(
    "eval:payload['content'].replace('/', '')",
    'lisp:(string-replace (get payload "content") "/" "")',
  );
  assertMigrated(
    "eval:nucleon['delimiter'].replace('/', '|')",
    'lisp:(string-replace (get nucleon "delimiter") "/" "|")',
  );
  assertMigrated(
    String.raw`eval:default['a']['b'].replace("\n", " ")`,
    String.raw`lisp:(string-replace (get (get default "a") "b") "\n" " ")`,
  );
});

Deno.test("migrateTemplate: .values() 与 list(...values()) 翻译为 values", () => {
  assertMigrated(
    "eval:payload['keyword_note'].values()",
    'lisp:(values (get payload "keyword_note"))',
  );
  assertMigrated(
    "eval:list(payload['keyword_note'].values())",
    'lisp:(values (get payload "keyword_note"))',
  );
  assertMigrated(
    "eval:list(default['mode'].values())",
    'lisp:(values (get default "mode"))',
  );
});

Deno.test("migrateTemplate: list(EXPR) 是恒等包装", () => {
  assertMigrated(
    "eval:list(payload['keyword_note'])",
    'lisp:(get payload "keyword_note")',
  );
  assertMigrated(
    "eval:list(default['mcq']['max_riddles_num'])",
    'lisp:(get (get default "mcq") "max_riddles_num")',
  );
  assertMigrated(
    "eval:list(payload['content'].replace('/', ''))",
    'lisp:(string-replace (get payload "content") "/" "")',
  );
});

// ============================================================================
// 报错: 空表达式 / 不支持语法 / 错误对象
// ============================================================================

Deno.test("migrateTemplate: 空 eval: 表达式抛错", () => {
  for (const template of ["eval:", "eval:   ", "eval:\t\n"]) {
    const error = assertUnsupported(template);
    assertStringIncludes(error.message, "eval: 之后没有表达式");
  }
});

Deno.test("migrateTemplate: 不支持的 Python 语法一律抛错", () => {
  const unsupported = [
    "eval:payload.get('content')",
    "eval:payload['a'] + payload['b']",
    "eval:payload['a'] and payload['b']",
    "eval:1 + 2",
    "eval:[x for x in payload]",
    "eval:f\"payload['a']\"",
    "eval:unknown['x']",
    "eval:payload",
    "eval:payload[0]",
    "eval:payload['a']['b'",
    "eval:list()",
    "eval:list(list(payload['a']))",
    "eval:payload['a'].strip()",
    "eval:payload['a'].replace('x')",
    "eval:payload['a'].replace('x', 'y', 'z')",
    "eval:payload['a'].values",
    "eval:payload['a'].replace('x', 'y').replace('z', 'w')",
    "eval:payload['a'] if 1 else payload['b']",
  ];
  for (const template of unsupported) {
    const error = assertUnsupported(template);
    assertStringIncludes(error.message, "不支持的 classic 模板");
  }
});

Deno.test("UnsupportedTemplateError: 保留原始模板并在消息里带截断片段", () => {
  const template = `eval:${"payload['a']".repeat(20)}`;
  const error = assertUnsupported(template);

  assertStrictEquals(error.name, "UnsupportedTemplateError");
  assert(error instanceof Error);
  assertStringIncludes(error.message, "不支持的 classic 模板");
  assertStringIncludes(error.message, "payload['a']");
  // 长模板在消息里截断 (带省略号), 但错误对象仍保留完整原文
  assertStrictEquals(template.length > 80, true);
  assertStringIncludes(error.message, "…");
});

// ============================================================================
// 深度递归 / 数据安全
// ============================================================================

Deno.test("migrateTemplates: 非字符串原始值原样返回", () => {
  assertEquals(migrateTemplates(null), null);
  assertEquals(migrateTemplates(true), true);
  assertEquals(migrateTemplates(0), 0);
  assertEquals(migrateTemplates(""), "");
  assertEquals(
    migrateTemplates("eval:payload['content']"),
    'lisp:(get payload "content")',
  );
});

Deno.test("migrateTemplates: 递归迁移嵌套数组与对象", () => {
  const input: JsonValue = {
    a: [
      "eval:payload['content']",
      { b: ["eval:default['mcq']['max_riddles_num']"] },
    ],
    c: { d: { e: ["eval:nucleon['delimiter']"] } },
    count: 2,
    nothing: null,
  };
  const expected: JsonValue = {
    a: [
      'lisp:(get payload "content")',
      { b: ['lisp:(get (get default "mcq") "max_riddles_num")'] },
    ],
    c: { d: { e: ['lisp:(get nucleon "delimiter")'] } },
    count: 2,
    nothing: null,
  };
  assertEquals(migrateTemplates(input), expected);
});

Deno.test("migrateTemplates: 20 层交替嵌套仍逐层迁移", () => {
  let actual: JsonValue = "eval:payload['content']";
  let expected: JsonValue = 'lisp:(get payload "content")';
  for (let level = 0; level < 20; level += 1) {
    actual = level % 2 === 0 ? [actual] : { [`level_${level}`]: actual };
    expected = level % 2 === 0 ? [expected] : { [`level_${level}`]: expected };
  }
  assertEquals(migrateTemplates(actual), expected);
});

Deno.test("migrateTemplates: 对象键保持原样, 只迁移值", () => {
  const trickyKey = "eval:payload['content']";
  const input: JsonValue = { [trickyKey]: "eval:payload['note']", value: 1 };
  const migrated = migrateTemplates(input);

  assert(isJsonObject(migrated));
  assertEquals(Object.keys(migrated), [trickyKey, "value"]);
  assertEquals(migrated[trickyKey], 'lisp:(get payload "note")');
  assertEquals(migrated.value, 1);
});

Deno.test("migrateTemplates: 不修改输入数据", () => {
  const input: JsonValue = {
    template: "eval:payload['content']",
    nested: [
      "eval:default['mcq']['max_riddles_num']",
      { deep: "eval:nucleon['delimiter']" },
    ],
  };
  const snapshot = structuredClone(input);
  migrateTemplates(input);
  assertEquals(input, snapshot);
});

Deno.test('migrateTemplates: "__proto__" 键不会改写结果原型', () => {
  const input = Object.fromEntries([
    ["__proto__", "eval:payload['content']"],
  ]);
  const migrated = migrateTemplates(input);

  assert(isJsonObject(migrated));
  assertStrictEquals(Object.getPrototypeOf(migrated), Object.prototype);
  assertEquals(migrated["__proto__"], 'lisp:(get payload "content")');
});

Deno.test("migrateTemplates: cngk typedef 形状整体迁移后无 eval: 遗留", () => {
  const typedef: JsonValue = {
    annotation: {
      note: "笔记",
      keyword_note: "关键词翻译",
      translation: "语句翻译",
      delimiter: "分隔符",
      content: "内容",
      tts_text: "文本转语音文本",
    },
    common: {
      delimiter: "/",
      tts_text: "eval:payload['content'].replace('/', '')",
      puzzles: {
        Recognition: {
          __origin__: "recognition",
          __hint__: "",
          primary: "eval:payload['content']",
          secondary: [
            "eval:payload['keyword_note']",
            "eval:payload['note']",
          ],
          top_dim: ["eval:payload['translation']"],
        },
        SelectMeaning: {
          __origin__: "mcq",
          __hint__: "eval:payload['content']",
          primary: "eval:payload['content']",
          mapping: "eval:payload['keyword_note']",
          jammer: "eval:list(payload['keyword_note'].values())",
          max_riddles_num: "eval:default['mcq']['max_riddles_num']",
          prefix: "选择正确项: ",
        },
        FillBlank: {
          __origin__: "cloze",
          __hint__: "",
          text: "eval:payload['content']",
          delimiter: "eval:nucleon['delimiter']",
          min_denominator: "eval:default['cloze']['min_denominator']",
        },
      },
    },
  };

  const migrated = migrateTemplates(typedef);
  assertEquals(findEvalTemplate(migrated), null, "迁移后不应残留 eval: 模板");

  assert(isJsonObject(migrated));
  const common = migrated.common;
  assert(isJsonObject(common));
  assertEquals(
    common.tts_text,
    'lisp:(string-replace (get payload "content") "/" "")',
  );

  const puzzles = common.puzzles;
  assert(isJsonObject(puzzles));
  const selectMeaning = puzzles.SelectMeaning;
  assert(isJsonObject(selectMeaning));
  assertEquals(
    selectMeaning.jammer,
    'lisp:(values (get payload "keyword_note"))',
  );
  assertEquals(
    selectMeaning.max_riddles_num,
    'lisp:(get (get default "mcq") "max_riddles_num")',
  );

  const fillBlank = puzzles.FillBlank;
  assert(isJsonObject(fillBlank));
  assertEquals(fillBlank.delimiter, 'lisp:(get nucleon "delimiter")');
  assertEquals(
    fillBlank.min_denominator,
    'lisp:(get (get default "cloze") "min_denominator")',
  );
});

// ============================================================================
// 翻译结果在 Lispite 中的真实求值
// ============================================================================

Deno.test("翻译结果可被 Lispite 求值: 带转义的键名", () => {
  const payload: LispiteDictionary = {
    "it's": 1,
    'a"b': 2,
    "a\\b": 3,
    "line\nnext": 4,
    "A": 5,
    "中": 6,
    "B": 7,
  };
  const lispite = new Lispite({ payload });

  const cases: readonly (readonly [string, LispiteValue])[] = [
    [String.raw`eval:payload['it\'s']`, 1],
    [String.raw`eval:payload["a\"b"]`, 2],
    [String.raw`eval:payload['a\\b']`, 3],
    [String.raw`eval:payload['line\nnext']`, 4],
    [String.raw`eval:payload['\x41']`, 5],
    [String.raw`eval:payload['\u4e2d']`, 6],
    [String.raw`eval:payload['\102']`, 7],
  ];

  for (const [template, expected] of cases) {
    const translated = migrateTemplate(template);
    assertEquals(
      lispite.run(translated.slice(LISPITE_PREFIX.length)),
      expected,
      `转义求值不符: ${template}`,
    );
  }
});

Deno.test("翻译结果可被 Lispite 求值: list(...) 恒等与 values", () => {
  const lispite = cngkLispite();
  const cases: readonly (readonly [string, LispiteValue])[] = [
    ["eval:list(payload['note'])", ["陆游〔宋代〕"]],
    [
      "eval:payload['keyword_note'].values()",
      ["南宋都城, 今杭州", "雨后或雪后转晴"],
    ],
    [
      "eval:list(payload['keyword_note'].values())",
      ["南宋都城, 今杭州", "雨后或雪后转晴"],
    ],
    [
      "eval:list(payload['content'].replace('/', ''))",
      "临安春雨初霁",
    ],
    ["eval:list(default['mcq']['max_riddles_num'])", 4],
  ];

  for (const [template, expected] of cases) {
    const translated = migrateTemplate(template);
    assertEquals(
      lispite.run(translated.slice(LISPITE_PREFIX.length)),
      expected,
      `求值结果不符: ${template}`,
    );
  }
});
