/**
 * tolerant_json 测试
 *
 * 覆盖：标准 JSON 全类型、字符串外裸 `Infinity` / `-Infinity` / `NaN`、
 * 字符串内同名文本原样保留、转义与 Unicode、字符串感知扫描、真实 cngk
 * algodata 片段、数字文法、坏 JSON、空输入、错误位置信息、`__proto__` 安全。
 *
 * @module
 */

import { assert, assertEquals, assertThrows } from "@std/assert";

import { parseTolerantJson, TolerantJsonError } from "./tolerant_json.ts";

/** 解析并断言结果是 number（省掉测试里到处出现的类型转换） */
function parseNumber(text: string): number {
  const value = parseTolerantJson(text);
  assert(typeof value === "number", "期望解析结果是 number");
  return value;
}

/** 解析并断言结果是 number 数组 */
function parseNumberArray(text: string): number[] {
  const value = parseTolerantJson(text);
  assert(Array.isArray(value), "期望解析结果是数组");
  return value as number[];
}

Deno.test("宽容 JSON: 标准 JSON 全类型正常解析", () => {
  const text = String.raw`{
    "null": null,
    "true": true,
    "false": false,
    "int": 42,
    "float": -3.5,
    "exp": 1.25e2,
    "string": "临安春雨初霁",
    "emptyArray": [],
    "emptyObject": {},
    "array": [1, "two", false, null, {"deep": [[]]}]
  }`;
  assertEquals(parseTolerantJson(text), {
    null: null,
    true: true,
    false: false,
    int: 42,
    float: -3.5,
    exp: 125,
    string: "临安春雨初霁",
    emptyArray: [],
    emptyObject: {},
    array: [1, "two", false, null, { deep: [[]] }],
  });
});

Deno.test("宽容 JSON: 嵌套对象与数组中的裸 Infinity", () => {
  const text = String.raw`{
    "top": Infinity,
    "nested": {
      "numbers": [1, Infinity, 2.5],
      "deeper": {"value": Infinity, "list": [[Infinity], {}]}
    }
  }`;
  assertEquals(parseTolerantJson(text), {
    top: Infinity,
    nested: {
      numbers: [1, Infinity, 2.5],
      deeper: { value: Infinity, list: [[Infinity], {}] },
    },
  });
});

Deno.test("宽容 JSON: 裸 -Infinity 且与 -0 区分", () => {
  const values = parseNumberArray("[-Infinity, -0, -42]");
  assertEquals(values[0], Number.NEGATIVE_INFINITY);
  assert(Object.is(values[1], -0), "负零必须保留符号");
  assertEquals(values[2], -42);

  assertEquals(parseNumber("-Infinity"), Number.NEGATIVE_INFINITY);
});

Deno.test("宽容 JSON: 裸 NaN 解析为 number NaN", () => {
  const values = parseNumberArray("[NaN, 1, NaN]");
  assert(Number.isNaN(values[0]));
  assertEquals(values[1], 1);
  assert(Number.isNaN(values[2]));

  assert(Number.isNaN(parseNumber("NaN")));
  assertEquals(parseTolerantJson('{"score": NaN}'), { score: NaN });
});

Deno.test("宽容 JSON: 顶层裸 Infinity / -Infinity / NaN", () => {
  assertEquals(parseNumber("Infinity"), Number.POSITIVE_INFINITY);
  assertEquals(parseNumber("  -Infinity\n"), Number.NEGATIVE_INFINITY);
  assert(Number.isNaN(parseNumber("\tNaN\r\n")));
});

Deno.test("宽容 JSON: 字符串内的 Infinity / NaN 原样保留", () => {
  const text = String.raw`{
    "Infinity": "NaN",
    "note": "裸 Infinity 与 -Infinity 都只是普通文本",
    "list": ["Infinity", "NaN", "-Infinity"]
  }`;
  assertEquals(parseTolerantJson(text), {
    Infinity: "NaN",
    note: "裸 Infinity 与 -Infinity 都只是普通文本",
    list: ["Infinity", "NaN", "-Infinity"],
  });
});

Deno.test("宽容 JSON: 转义、Unicode 与字符串感知扫描", () => {
  const text = String.raw`{
    "quote": "他说：\"Infinity 不是 NaN\"",
    "backslash": "C:\\path\\Infinity",
    "trailing": "反斜杠结尾\\",
    "newline": "第一行\n第二行",
    "unicode": "\u4e2d\u6587 \ud83d\ude00",
    "brace": "{\"a\": [1, 2, Infinity]}"
  }`;
  assertEquals(parseTolerantJson(text), {
    quote: '他说："Infinity 不是 NaN"',
    backslash: "C:\\path\\Infinity",
    trailing: "反斜杠结尾\\",
    newline: "第一行\n第二行",
    unicode: "中文 😀",
    brace: '{"a": [1, 2, Infinity]}',
  });
});

Deno.test("宽容 JSON: 真实 cngk algodata 风格片段", () => {
  // 片段取自 HeurAMS-Classic/data/repo/cngk-t/algodata.json 的前两条记录
  //（整份 950 条、376 处裸 Infinity，直接 JSON.parse 会失败）
  const text = `{
    "临安春雨初霁": {
        "NSP-0": {
            "real_rept": 0,
            "important": 0,
            "rept": 0,
            "interval": Infinity,
            "last_date": 20575,
            "next_date": Infinity,
            "is_activated": 1,
            "last_modify": 1777687299.4914656
        }
    },
    "世味年来薄似纱, 谁令骑马客京华.": {
        "NSP-0": {
            "real_rept": 0,
            "important": 0,
            "rept": 0,
            "interval": Infinity,
            "last_date": 20575,
            "next_date": Infinity,
            "is_activated": 1,
            "last_modify": 1777687299.4924672
        }
    }
  }`;

  // 先证明这段确实是"Python 能 dump 出来、JSON.parse 不认"的文本
  assertThrows(() => JSON.parse(text), SyntaxError);

  assertEquals(parseTolerantJson(text), {
    "临安春雨初霁": {
      "NSP-0": {
        real_rept: 0,
        important: 0,
        rept: 0,
        interval: Infinity,
        last_date: 20575,
        next_date: Infinity,
        is_activated: 1,
        last_modify: 1777687299.4914656,
      },
    },
    "世味年来薄似纱, 谁令骑马客京华.": {
      "NSP-0": {
        real_rept: 0,
        important: 0,
        rept: 0,
        interval: Infinity,
        last_date: 20575,
        next_date: Infinity,
        is_activated: 1,
        last_modify: 1777687299.4924672,
      },
    },
  });
});

Deno.test("宽容 JSON: 数字文法与 JSON.parse 一致", () => {
  // -0 必须保负零；指数溢出成 Infinity 与 JSON.parse 行为相同
  assert(Object.is(parseNumber("-0"), -0));
  assertEquals(parseNumber("1e400"), Number.POSITIVE_INFINITY);
  assertEquals(parseNumber("-1.5e-3"), -0.0015);
  assertEquals(parseNumber("9007199254740991"), Number.MAX_SAFE_INTEGER);
});

Deno.test("宽容 JSON: 坏 JSON 一律抛 TolerantJsonError", () => {
  const badCases: readonly (readonly [text: string, messagePart: string])[] = [
    ['{"a": 1,}', "尾随逗号"],
    ["[1, 2,]", "尾随逗号"],
    ['{"a": 1', "没有闭合"],
    ["[1, 2", "没有闭合"],
    ["{'a': 1}", "双引号"],
    ["{a: 1}", "双引号"],
    ['{"a": 1} 尾巴', "多余内容"],
    ['{"a": 01}', "前导零"],
    ['{"a": +1}', "无法识别"],
    ['{"a": .5}', "无法识别"],
    ['{"a" 1}', "冒号"],
    ['{"a": 1 "b": 2}', "缺少逗号"],
    ["[1 2]", "缺少逗号"],
    ['{"a": "没闭合}', "没有闭合"],
    ['{"a": "bad \\x escape"}', "转义序列"],
    ['{"a": "\\u12"}', "4 位十六进制"],
    ["Infinityx", "非法字符"],
    ["[NaNx]", "非法字符"],
    ["inf", "无法识别"],
    ["nan", "无法识别"],
    ['{"a": tru}', "无法识别"],
    ['{"a": Infinity,}', "尾随逗号"],
  ];

  for (const [text, messagePart] of badCases) {
    const error = assertThrows(
      () => parseTolerantJson(text),
      TolerantJsonError,
      messagePart,
    );
    assert(error instanceof TolerantJsonError);
    // 消息里必须带位置，字段也要有值
    assert(
      error.message.includes("字符位置"),
      `消息缺少位置: ${error.message}`,
    );
    assert(error.position >= 0);
    assertEquals(error.name, "TolerantJsonError");
  }
});

Deno.test("宽容 JSON: 空输入与纯空白抛 TolerantJsonError", () => {
  for (const text of ["", "   ", "\n\t\r\n", " \n "]) {
    assertThrows(() => parseTolerantJson(text), TolerantJsonError, "空");
  }
});

Deno.test("宽容 JSON: 错误带行、列与字符位置", () => {
  const text = '{\n  "a": 1,\n  "b": ?\n}';
  const position = text.indexOf("?");

  try {
    parseTolerantJson(text);
    throw new Error("含非法字符的文本应当解析失败");
  } catch (error) {
    assert(error instanceof TolerantJsonError);
    assertEquals(error.position, position);
    assertEquals(error.line, 3);
    assertEquals(error.column, 8);
    assert(error.message.includes("第 3 行第 8 列"), error.message);
    assert(error.message.includes(`字符位置 ${position}`), error.message);
  }
});

Deno.test("宽容 JSON: __proto__ 键不会污染原型", () => {
  const parsed = parseTolerantJson(
    '{"__proto__": {"polluted": true}, "ok": 1}',
  );
  assert(typeof parsed === "object" && parsed !== null, "顶层应是对象");
  assertEquals(Object.getPrototypeOf(parsed), Object.prototype);
  assert(Object.hasOwn(parsed, "__proto__"), "__proto__ 应作为普通数据键存在");
  assert(!("polluted" in {}), "Object.prototype 不应被污染");
});
