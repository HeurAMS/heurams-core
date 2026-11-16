/**
 * json codec 测试
 *
 * 覆盖：普通值往返、特殊数字、标签冲突转义、有序 entries、__proto__ 安全、
 * 错误诊断、输入不被修改、快照形状即 wire 形状。
 * @module
 */

import { assert, assertEquals, assertThrows } from "@std/assert";

import { type Entry, type JsonValue } from "./json.ts";
import { CodecError, decodeText, jsonCodec } from "./json_codec.ts";

/** 走一遍 encode -> decode */
function roundTrip(value: JsonValue): JsonValue {
  return jsonCodec.decode(jsonCodec.encode(value));
}

/** 文本 -> 字节（仅测试用） */
function bytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

Deno.test("codec: 基本类型与嵌套结构往返", () => {
  const value: JsonValue = {
    nullValue: null,
    bool: true,
    number: 42.5,
    string: "临安/春雨/初霁/",
    array: [1, "two", false, null, []],
    nested: { a: { b: [{}] } },
  };
  assertEquals(roundTrip(value), value);
});

Deno.test("codec: 空值与空容器", () => {
  assertEquals(roundTrip(null), null);
  assertEquals(roundTrip([]), []);
  assertEquals(roundTrip({}), {});
  assertEquals(roundTrip(""), "");
  assertEquals(roundTrip(0), 0);
});

Deno.test("codec: 特殊数字 NaN / ±Infinity / -0 保真", () => {
  const decoded = roundTrip([
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    -0,
  ]) as number[];

  assert(Number.isNaN(decoded[0]));
  assertEquals(decoded[1], Number.POSITIVE_INFINITY);
  assertEquals(decoded[2], Number.NEGATIVE_INFINITY);
  assert(Object.is(decoded[3], -0));

  // 这些值进 JSON.stringify 会被静默破坏，必须靠标签层保住
  assert(
    JSON.parse(new TextDecoder().decode(jsonCodec.encode(Number.NaN))) !== null,
  );
});

Deno.test("codec: 普通数字零成本透传", () => {
  const encoded = new TextDecoder().decode(
    jsonCodec.encode([0, 1, -1, 3.14, 1e21, 5e-324, Number.MAX_SAFE_INTEGER]),
  );
  assertEquals(
    encoded,
    "[0,1,-1,3.14,1e+21,5e-324,9007199254740991]",
  );
});

Deno.test("codec: 字符串转义与 Unicode 往返", () => {
  const strings = [
    '引号"与反斜杠\\',
    "换行\n制表\t回车\r",
    "emoji 😀 中文 临安",
    "lone surrogate: \ud800", // 不配对的代理项也要能往返
  ];
  for (const value of strings) {
    assertEquals(roundTrip(value), value, `往返失败: ${JSON.stringify(value)}`);
  }
});

Deno.test("codec: 有序 entries 保持顺序", () => {
  const entries: Entry[] = [
    ["b", 1],
    ["a", 2],
    ["10", 3],
    ["2", 4],
  ];
  const decoded = roundTrip(entries) as Entry[];
  assertEquals(decoded, entries);
  assertEquals(decoded.map(([key]) => key), ["b", "a", "10", "2"]);
});

Deno.test("codec: 用户数据恰好是特殊数字标签时用转义层可逆", () => {
  const collisions: JsonValue[] = [
    { $num: "Infinity" },
    { $num: "NaN" },
    { $obj: 1 },
    { $obj: { $num: "NaN" } },
    { $obj: { $obj: { $num: "-0" } } },
    [{ $num: "-Infinity" }, { $obj: ["nested"] }],
  ];
  for (const value of collisions) {
    assertEquals(roundTrip(value), value);
  }
});

Deno.test("codec: 非特殊名的 $num 对象按普通对象处理", () => {
  const value = { $num: "wat" };
  assertEquals(roundTrip(value), value);
});

Deno.test("codec: 外部普通 JSON 可以直接解码", () => {
  const decoded = jsonCodec.decode(bytes('{"a":[1,2,{"b":true}],"c":null}'));
  assertEquals(decoded, { a: [1, 2, { b: true }], c: null });
});

Deno.test("codec: 外部 JSON 的 Unicode 转义也能还原特殊数字标签", () => {
  // JSON 允许把 \u0024 写成 "$"：文本里没有字面量 "$num"，但解析后是标签对象。
  // 快路径必须识别 \u 转义，否则会把它当普通对象返回。
  assertEquals(
    decodeText('{"\\u0024num":"Infinity"}'),
    Number.POSITIVE_INFINITY,
  );
  assertEquals(decodeText('{"\\u0024num":"-0"}'), -0);
  // 转义层同样有效：{"$obj": {"a": 1}} 应解出内层对象
  assertEquals(decodeText('{"\\u0024obj":{"a":1}}'), { a: 1 });
  // 普通字符串值里出现 \u0024 不受影响
  assertEquals(decodeText('[1,"\\u0024num"]'), [1, "$num"]);
});

Deno.test("codec: __proto__ 键不会污染原型", () => {
  const source = JSON.parse(
    '{"__proto__":{"polluted":true},"x":1}',
  ) as JsonValue;
  const sourceObject = source as Record<string, unknown>;
  const decoded = roundTrip(source) as Record<string, unknown>;

  assert(Object.hasOwn(decoded, "__proto__"));
  assert(Object.hasOwn(sourceObject, "__proto__"));
  assertEquals(decoded["x"], 1);
  // 解码产物不能通过 "__proto__" 改到 Object.prototype
  assertEquals(({} as Record<string, unknown>)["polluted"], undefined);
  assertEquals(decoded["__proto__"], { polluted: true });
});

Deno.test("codec: 快照形状直接就是 wire 形状（零映射）", () => {
  type RepoSnapshot = {
    formatVersion: 1;
    payload: Entry[];
    algodata: Entry[];
  };

  const snapshot: RepoSnapshot = {
    formatVersion: 1,
    payload: [
      ["cngk-t/0001", { content: "临安/春雨/初霁/", puzzles: {} }],
    ],
    algodata: [
      ["cngk-t/0001", { "SM-2": { efactor: 2.5, interval: 0 } }],
    ],
  };

  // 这一行同时是编译期断言：快照类型必须可赋给 JsonValue
  const wire: JsonValue = snapshot;
  assertEquals(jsonCodec.decode(jsonCodec.encode(wire)), wire);
});

Deno.test("codec: 编码不修改入参", () => {
  const source: JsonValue = {
    a: [1, -0, Number.NaN],
    b: { nested: { $num: "Infinity" } },
  };
  const before = structuredClone(source);
  jsonCodec.encode(source);
  // 用 structuredClone 对比（NaN / -0 不会像 JSON 那样被归一化）
  assertEquals(source, before);
  assert(Number.isNaN((source as { a: number[] }).a[2]));
});

Deno.test("codec: encode(decode(encode(x))) 幂等", () => {
  const value: JsonValue = { a: [Number.POSITIVE_INFINITY, -0, { $obj: 1 }] };
  const first = jsonCodec.encode(value);
  const second = jsonCodec.encode(jsonCodec.decode(first));
  assertEquals(second, first);
});

Deno.test("codec: 错误输入抛 CodecError", () => {
  assertThrows(
    () => jsonCodec.decode(new Uint8Array([0xff, 0xfe])),
    CodecError,
    "不是有效的 JSON",
  );
  assertThrows(
    () => jsonCodec.decode(bytes("{")),
    CodecError,
    "不是有效的 JSON",
  );
  assertThrows(
    () => jsonCodec.decode(bytes('{"$obj": 5}')),
    CodecError,
    "必须包住一个对象",
  );
});

Deno.test("codec: 非 JSON 值在运行时也会被拒绝", () => {
  // 类型系统禁止，但 JS 调用方可能传进来；不能静默丢值
  assertThrows(
    () => jsonCodec.encode([undefined] as unknown as JsonValue),
    CodecError,
    "不是 JSON 值",
  );
  assertThrows(
    () => jsonCodec.encode({ fn: () => 1 } as unknown as JsonValue),
    CodecError,
    "不是 JSON 值",
  );
});
