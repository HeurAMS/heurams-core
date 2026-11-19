/**
 * jsonCodec 属性测试（固定 seed 的确定性随机）
 *
 * 覆盖 core/json_codec 的可逆性契约：
 *
 * - 任意 `JsonValue`（含 NaN / ±Infinity / -0、Unicode / 孤立代理项 / 控制字符、
 *   `__proto__` 键、`$num` / `$obj` 标签冲突、任意嵌套）encode → decode 语义相等；
 * - 对象键序、数组 / Entry 顺序保持（整数样键也走 JS 自己的枚举语义）；
 * - 解码产物不污染原型，`__proto__` 保持普通自有数据键；
 * - 二次编码字节稳定；字节解码与文本解码结果一致；
 * - 编码不修改入参。
 *
 * 生成器见 `../testing/random.ts`；每个用例固定 seed，失败时打印 seed + 输入截断。
 *
 * @module
 */

import { assert, assertEquals } from "@std/assert";

import type { Entry, JsonObject, JsonValue } from "./json.ts";
import { decodeText, jsonCodec } from "./json_codec.ts";
import {
  assertJsonEquivalent,
  createRng,
  describeJson,
  int,
  randomJsonValue,
  randomKey,
  type Rng,
  setJsonEntry,
} from "../testing/random.ts";

/** 用例数：保持整套属性测试在毫秒级 */
const EXAMPLES = 300;

/** 固定 seed（改动生成器逻辑时才需要调整） */
const SEED = 0x0c0d_ec01;

/** 是否是普通对象（非数组 / null） */
function isPlainObject(value: JsonValue): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 读取自有属性值（`__proto__` 键不会被原型链偷走） */
function getOwn(object: JsonObject, key: string): JsonValue {
  const descriptor = Object.getOwnPropertyDescriptor(object, key);
  assert(descriptor !== undefined && "value" in descriptor);
  return descriptor.value as JsonValue;
}

/** 递归断言对象键序与数组顺序都和原始值一致 */
function assertSameKeyOrder(
  actual: JsonValue,
  expected: JsonValue,
  path: string,
): void {
  if (Array.isArray(actual) || Array.isArray(expected)) {
    assert(
      Array.isArray(actual) && Array.isArray(expected),
      `${path} 类型不同`,
    );
    assertEquals(actual.length, expected.length, `${path} 数组长度不同`);
    for (let index = 0; index < expected.length; index += 1) {
      assertSameKeyOrder(actual[index], expected[index], `${path}[${index}]`);
    }
    return;
  }
  if (!isPlainObject(actual) || !isPlainObject(expected)) return;
  assertEquals(
    Object.keys(actual),
    Object.keys(expected),
    `${path} 的对象键序被改变`,
  );
  for (const key of Object.keys(expected)) {
    assertSameKeyOrder(
      getOwn(actual, key),
      getOwn(expected, key),
      `${path}.${key}`,
    );
  }
}

/** 递归断言所有普通对象的原型都是 Object.prototype，`__proto__` 是自有数据键 */
function assertNoPrototypePollution(value: JsonValue, path: string): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) =>
      assertNoPrototypePollution(item, `${path}[${index}]`)
    );
    return;
  }
  if (!isPlainObject(value)) return;
  assertEquals(
    Object.getPrototypeOf(value),
    Object.prototype,
    `${path} 的对象原型被改写`,
  );
  for (const key of Object.keys(value)) {
    if (key === "__proto__") {
      const descriptor = Object.getOwnPropertyDescriptor(value, "__proto__");
      assert(
        descriptor !== undefined && "value" in descriptor &&
          descriptor.enumerable,
        `${path} 的 __proto__ 不是可枚举自有数据键`,
      );
    }
    assertNoPrototypePollution(getOwn(value, key), `${path}.${key}`);
  }
}

/** 值 → 入口（Entry[] 是有序字典的 wire 形状） */
function randomEntries(rng: Rng, count: number): Entry[] {
  const entries: Entry[] = [];
  for (let index = 0; index < count; index += 1) {
    entries.push([
      randomKey(rng),
      randomJsonValue(rng, { maxDepth: 2, maxContainerLength: 3 }),
    ]);
  }
  return entries;
}

/** 是否包含孤立代理项（JSON.stringify 会转义成 \\ud800，codec 必须保真） */
function hasLoneSurrogate(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        index += 1;
        continue;
      }
      return true;
    }
    if (code >= 0xdc00 && code <= 0xdfff) return true;
  }
  return false;
}

/** 随机生成器覆盖度自检：防止"属性测试悄悄只生成简单值" */
interface CodecCoverage {
  nan: boolean;
  positiveInfinity: boolean;
  negativeInfinity: boolean;
  negativeZero: boolean;
  protoKey: boolean;
  tagCollision: boolean;
  unicode: boolean;
  loneSurrogate: boolean;
  nestedArray: boolean;
}

function scanCoverage(value: JsonValue, coverage: CodecCoverage): void {
  if (typeof value === "number") {
    if (Number.isNaN(value)) coverage.nan = true;
    if (value === Number.POSITIVE_INFINITY) coverage.positiveInfinity = true;
    if (value === Number.NEGATIVE_INFINITY) coverage.negativeInfinity = true;
    if (Object.is(value, -0)) coverage.negativeZero = true;
    return;
  }
  if (typeof value === "string") {
    if (hasLoneSurrogate(value)) coverage.loneSurrogate = true;
    if ([...value].some((char) => (char.codePointAt(0) ?? 0) > 0x7f)) {
      coverage.unicode = true;
    }
    return;
  }
  if (Array.isArray(value)) {
    if (value.some((item) => Array.isArray(item))) coverage.nestedArray = true;
    for (const item of value) scanCoverage(item, coverage);
    return;
  }
  if (typeof value === "object" && value !== null) {
    if (Object.hasOwn(value, "__proto__")) coverage.protoKey = true;
    if (Object.hasOwn(value, "$num") || Object.hasOwn(value, "$obj")) {
      coverage.tagCollision = true;
    }
    for (const key of Object.keys(value)) {
      scanCoverage(getOwn(value, key), coverage);
    }
  }
}

Deno.test("codec 属性: 随机 JsonValue encode→decode 语义相等且键序保持", () => {
  const rng = createRng(SEED);
  const coverage: CodecCoverage = {
    nan: false,
    positiveInfinity: false,
    negativeInfinity: false,
    negativeZero: false,
    protoKey: false,
    tagCollision: false,
    unicode: false,
    loneSurrogate: false,
    nestedArray: false,
  };
  for (let index = 0; index < EXAMPLES; index += 1) {
    const value = randomJsonValue(rng, {
      maxDepth: 4,
      specialNumbers: true,
      tagCollisions: true,
      maxContainerLength: 4,
    });
    const label = `seed=0x${SEED.toString(16)} 第 ${index} 例 输入=${
      describeJson(value)
    }`;

    const bytes = jsonCodec.encode(value);
    const decoded = jsonCodec.decode(bytes);
    assertJsonEquivalent(decoded, value, label);
    assertSameKeyOrder(decoded, value, "$");
    // 文本解码必须和字节解码等价（decodeText 有 `$num` / `$obj` / \u 快路径）
    const text = new TextDecoder().decode(bytes);
    assertJsonEquivalent(decodeText(text), value, `${label}（decodeText）`);
    scanCoverage(value, coverage);
  }
  // 生成器覆盖度自检：任务要求的边界必须真的被随机到
  for (const [name, seen] of Object.entries(coverage)) {
    assert(
      seen,
      `随机生成器没有覆盖 ${name}（检查 testing/random.ts 的生成策略）`,
    );
  }
});

Deno.test("codec 属性: 解码不污染原型，__proto__ 键保真", () => {
  const rng = createRng(SEED + 1);
  for (let index = 0; index < 200; index += 1) {
    const marker = `polluted-${index}`;
    const source: JsonObject = {
      nested: randomJsonValue(rng, { maxDepth: 3 }),
      list: [randomJsonValue(rng, { maxDepth: 2 })],
    };
    // 显式构造一个 `__proto__` 自有数据键：解码后必须仍是普通键
    setJsonEntry(
      source,
      "__proto__",
      { polluted: marker, extra: randomJsonValue(rng, { maxDepth: 1 }) },
    );

    const decoded = jsonCodec.decode(jsonCodec.encode(source));
    assertJsonEquivalent(
      decoded,
      source,
      `seed=0x${SEED.toString(16)} 第 ${index} 例`,
    );
    assert(isPlainObject(decoded), "解码结果应为对象");
    assert(
      Object.hasOwn(decoded, "__proto__"),
      `第 ${index} 例丢失 __proto__ 键`,
    );
    assertNoPrototypePollution(decoded, "$");

    // 核心安全断言：污染标记不能通过原型链泄漏到新对象上
    const probe = {} as Record<string, unknown>;
    assertEquals(probe["polluted"], undefined, `第 ${index} 例原型被污染`);
    assertEquals(
      (Object.getPrototypeOf(probe) as Record<string, unknown>)["polluted"],
      undefined,
    );
  }
});

Deno.test("codec 属性: encode(decode(encode(x))) 字节稳定", () => {
  const rng = createRng(SEED + 2);
  for (let index = 0; index < 200; index += 1) {
    const value = randomJsonValue(rng, {
      maxDepth: 3,
      specialNumbers: true,
      tagCollisions: true,
    });
    const first = jsonCodec.encode(value);
    const second = jsonCodec.encode(jsonCodec.decode(first));
    assertEquals(
      second,
      first,
      `seed=0x${SEED.toString(16)} 第 ${index} 例 输入=${describeJson(value)}`,
    );
  }
});

Deno.test("codec 属性: 数组与 Entry 顺序保持", () => {
  const rng = createRng(SEED + 3);
  for (let index = 0; index < 200; index += 1) {
    const entries = randomEntries(rng, int(rng, 0, 6));
    const decoded = jsonCodec.decode(jsonCodec.encode(entries));
    assertJsonEquivalent(
      decoded,
      entries,
      `seed=0x${SEED.toString(16)} 第 ${index} 例`,
    );
    assert(Array.isArray(decoded));
    const decodedEntries = decoded as Entry[];
    assertEquals(
      decodedEntries.map(([key]) => key),
      entries.map(([key]) => key),
      "Entry[] 的键顺序必须保持",
    );
  }
});

Deno.test("codec 属性: 编码不修改入参（含特殊数字）", () => {
  const rng = createRng(SEED + 4);
  for (let index = 0; index < 200; index += 1) {
    const value = randomJsonValue(rng, {
      maxDepth: 3,
      specialNumbers: true,
      tagCollisions: true,
    });
    const before = structuredClone(value);
    jsonCodec.encode(value);
    assertJsonEquivalent(
      value,
      before,
      `seed=0x${SEED.toString(16)} 第 ${index} 例 入参被编码修改`,
    );
  }
});

Deno.test('codec 属性: 所有 "$" 写成 \\u0024 转义后解码结果不变', () => {
  const rng = createRng(SEED + 5);
  for (let index = 0; index < 200; index += 1) {
    const value = randomJsonValue(rng, {
      maxDepth: 2,
      specialNumbers: true,
      tagCollisions: true,
    });
    const text = new TextDecoder().decode(jsonCodec.encode(value));
    // 把文本里所有 "$" 改成 \\u0024：解析后的键仍是 "$num"/"$obj"，
    // 但原文不再包含字面量标签，必须靠 decodeText 的 "\\u" 快路径判断兜底。
    const escaped = text.replaceAll("$", "\\u0024");
    assertJsonEquivalent(
      decodeText(escaped),
      value,
      `seed=0x${SEED.toString(16)} 第 ${index} 例 输入=${describeJson(value)}`,
    );
  }
});
