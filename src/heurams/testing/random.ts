/**
 * 属性测试用的确定性伪随机数生成器（PRNG）与 JSON 生成器
 *
 * 只给 `*_property_test.ts` 使用，**不是生产代码**：
 *
 * - **可复现**：xorshift128 + 固定默认 seed，不读 `Math.random` / 时间 / 环境变量；
 *   同一个 seed 的调用序列完全一致，失败时打印 seed 即可复现；
 * - **显式状态**：{@link Rng} 由调用方创建并传入，生成器之间不共享全局状态；
 * - **覆盖内核边界**：特殊数字（`NaN` / `±Infinity` / `-0`）、Unicode / 代理项 /
 *   控制字符、`__proto__` / `$num` / `$obj` 标签键、随机嵌套容器；
 * - **诊断友好**：{@link describeJson} 把任意 `JsonValue` 打成可读文本（保留
 *   `NaN` / `Infinity` / `-0`），{@link assertJsonEquivalent} 带首个差异路径。
 *
 * @module
 */

import { assert } from "@std/assert";
import type { JsonObject, JsonValue } from "../core/json.ts";

/** 属性测试的默认固定 seed：任何用例都从它出发，保证 CI 可复现 */
export const DEFAULT_PROPERTY_SEED = 0x51ed_270b;

/** xorshift128 状态；四个字段都是 32 位无符号整数 */
export interface Rng {
  a: number;
  b: number;
  c: number;
  d: number;
}

/** 创建 PRNG 状态：相同 seed（数字或字符串）得到相同序列 */
export function createRng(seed: number | string = DEFAULT_PROPERTY_SEED): Rng {
  let counter = typeof seed === "number" ? seed >>> 0 : hashString(seed);
  const next = (): number => {
    counter = (counter + 0x9e37_79b9) >>> 0;
    return splitmix32(counter);
  };
  const rng: Rng = { a: next(), b: next(), c: next(), d: next() };
  // xorshift128 的全零状态是吸收态，补一个非零位
  if ((rng.a | rng.b | rng.c | rng.d) === 0) rng.d = 1;
  return rng;
}

/** 推进 PRNG，返回一个 32 位无符号整数（xorshift128） */
export function nextUint32(rng: Rng): number {
  let t = rng.a;
  const s = rng.b;
  rng.a = s;
  t ^= t << 11;
  t ^= t >>> 8;
  rng.b = rng.c;
  rng.c = rng.d;
  rng.d = (rng.d ^ (rng.d >>> 19) ^ t ^ s) >>> 0;
  return rng.d;
}

/** 推进 PRNG，返回 [0, 1) 区间的浮点数 */
export function nextFloat(rng: Rng): number {
  return nextUint32(rng) / 0x1_0000_0000;
}

/** 两边界都包含的随机整数（要求安全整数且 min <= max） */
export function int(rng: Rng, min: number, max: number): number {
  if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || min > max) {
    throw new RangeError(`int() 参数非法: [${min}, ${max}]`);
  }
  const span = max - min + 1;
  return min + Math.floor(nextFloat(rng) * span);
}

/** 以给定概率返回 true（默认 0.5） */
export function chance(rng: Rng, probability = 0.5): boolean {
  return nextFloat(rng) < probability;
}

/** 从非空数组里等概率取一个元素 */
export function pick<T>(rng: Rng, items: readonly T[]): T {
  if (items.length === 0) throw new RangeError("pick() 不能用于空数组");
  return items[int(rng, 0, items.length - 1)];
}

/** 返回打乱后的新数组（Fisher-Yates，不改入参） */
export function shuffle<T>(rng: Rng, items: readonly T[]): T[] {
  const copy = [...items];
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const other = int(rng, 0, index);
    const swapped = copy[index];
    copy[index] = copy[other];
    copy[other] = swapped;
  }
  return copy;
}

/** 随机字符串参数 */
export interface StringOptions {
  /** 最短长度，默认 0 */
  minLength?: number;
  /** 最长长度，默认 12 */
  maxLength?: number;
  /** 是否只生成 ASCII 可打印字符，默认 false（含 Unicode / 控制字符 / 代理项） */
  asciiOnly?: boolean;
}

/** 随机字符串：覆盖 Unicode、emoji、控制字符、孤立代理项与标签文本 */
export function randomString(rng: Rng, options: StringOptions = {}): string {
  const minLength = options.minLength ?? 0;
  const maxLength = options.maxLength ?? 12;
  const length = int(rng, minLength, maxLength);
  let text = "";
  while (text.length < length) {
    const roll = nextFloat(rng);
    if (options.asciiOnly === true || roll < 0.34) {
      text += String.fromCharCode(int(rng, 0x20, 0x7e));
    } else if (roll < 0.42) {
      text += pick(rng, ['"', "\\", "\n", "\t", "\r", "/", "$", "{", "}", ":"]);
    } else if (roll < 0.52) {
      text += String.fromCodePoint(int(rng, 0x4e00, 0x9fff));
    } else if (roll < 0.6) {
      text += String.fromCodePoint(int(rng, 0x1f300, 0x1f5ff));
    } else if (roll < 0.68) {
      text += String.fromCodePoint(int(rng, 0x0300, 0x036f));
    } else if (roll < 0.76) {
      // 孤立高代理项：JSON.stringify 会转义成 \ud800，codec 必须能原样往返
      text += String.fromCharCode(int(rng, 0xd800, 0xdbff));
    } else if (roll < 0.84) {
      text += String.fromCharCode(int(rng, 0xdc00, 0xdfff));
    } else if (roll < 0.92) {
      text += String.fromCharCode(int(rng, 0, 0x1f));
    } else {
      // 让字符串里出现完整的标签文本，覆盖 decodeText 的快路径判断
      text += pick(rng, ["$num", "$obj", "__proto__", "Infinity", "NaN", "-0"]);
    }
  }
  return text;
}

/** 随机对象键：包含整数样键、空键、Unicode 与 codec 的标签键 */
export function randomKey(rng: Rng): string {
  return pick(rng, [
    "a",
    "b",
    "x",
    "id",
    "note",
    "content",
    "0",
    "2",
    "10",
    "",
    "__proto__",
    "$num",
    "$obj",
    "键",
    "😀",
    "constructor",
    "hasOwnProperty",
    "$num ",
    'quote"key',
  ]);
}

/** 随机特殊数字（NaN / ±Infinity / -0） */
export function randomSpecialNumber(rng: Rng): number {
  return pick(rng, [
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    -0,
  ]);
}

/** 随机普通数字：小整数、负数、小数、极大 / 极小数与安全整数边界 */
export function randomNumber(rng: Rng): number {
  switch (int(rng, 0, 6)) {
    case 0:
      return int(rng, 0, 1000);
    case 1:
      return -int(rng, 1, 1_000_000);
    case 2:
      return int(rng, -1_000_000, 1_000_000) / 1000;
    case 3:
      return 1e21;
    case 4:
      return Number.MIN_VALUE; // 5e-324
    case 5:
      return Number.MAX_SAFE_INTEGER;
    default:
      return int(rng, -100, 100) / 7;
  }
}

/** JSON 值生成参数 */
export interface JsonValueOptions {
  /** 最大嵌套深度，默认 4 */
  maxDepth?: number;
  /** 是否生成 NaN / ±Infinity / -0，默认 true */
  specialNumbers?: boolean;
  /** 是否生成 `$num` / `$obj` / `__proto__` 等标签冲突形状，默认 true */
  tagCollisions?: boolean;
  /** 容器最大长度，默认 4 */
  maxContainerLength?: number;
}

/** 生成随机 JSON 值（可能含特殊数字与标签冲突对象） */
export function randomJsonValue(
  rng: Rng,
  options: JsonValueOptions = {},
): JsonValue {
  return randomJsonAtDepth(rng, 0, options);
}

/** 生成随机 JSON 对象（一定是对象，可能为空） */
export function randomJsonObject(
  rng: Rng,
  options: JsonValueOptions = {},
): JsonObject {
  return randomJsonObjectAtDepth(rng, 0, options);
}

/** 生成随机 JSON 数组 */
export function randomJsonArray(
  rng: Rng,
  options: JsonValueOptions = {},
): JsonValue[] {
  return randomJsonArrayAtDepth(rng, 0, options);
}

/** 生成指定长度的随机数组（元素由 generate 决定） */
export function randomArray<T>(
  rng: Rng,
  length: number,
  generate: (rng: Rng, index: number) => T,
): T[] {
  const items: T[] = [];
  for (let index = 0; index < length; index += 1) {
    items.push(generate(rng, index));
  }
  return items;
}

/** 以 `__proto__` 的安全写法写入对象成员（与生产 codec 的 setEntry 同语义） */
export function setJsonEntry(
  target: JsonObject,
  key: string,
  value: JsonValue,
): void {
  if (key === "__proto__") {
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  } else {
    target[key] = value;
  }
}

// ============================================================================
// JSON 生成内部实现
// ============================================================================

function randomJsonAtDepth(
  rng: Rng,
  depth: number,
  options: JsonValueOptions,
): JsonValue {
  const maxDepth = options.maxDepth ?? 4;
  const maxContainerLength = options.maxContainerLength ?? 4;
  if (depth < maxDepth && chance(rng, 0.55)) {
    if (chance(rng)) {
      return randomJsonArrayAtDepth(rng, depth, options, maxContainerLength);
    }
    return randomJsonObjectAtDepth(rng, depth, options, maxContainerLength);
  }
  return randomLeaf(rng, options);
}

function randomJsonArrayAtDepth(
  rng: Rng,
  depth: number,
  options: JsonValueOptions,
  maxContainerLength = options.maxContainerLength ?? 4,
): JsonValue[] {
  const length = int(rng, 0, maxContainerLength);
  const items: JsonValue[] = [];
  for (let index = 0; index < length; index += 1) {
    items.push(randomJsonAtDepth(rng, depth + 1, options));
  }
  return items;
}

function randomJsonObjectAtDepth(
  rng: Rng,
  depth: number,
  options: JsonValueOptions,
  maxContainerLength = options.maxContainerLength ?? 4,
): JsonObject {
  const count = int(rng, 0, maxContainerLength);
  const object: JsonObject = {};
  const keys = new Set<string>();
  for (let index = 0; index < count; index += 1) {
    const key = uniqueKey(rng, keys);
    keys.add(key);
    setJsonEntry(object, key, randomJsonAtDepth(rng, depth + 1, options));
  }
  // 低概率强制加入 `__proto__` 键：让每个随机树都有机会覆盖原型污染路径
  if (options.tagCollisions !== false && chance(rng, 0.15)) {
    setJsonEntry(object, "__proto__", randomLeaf(rng, options));
  }
  return object;
}

function randomLeaf(rng: Rng, options: JsonValueOptions): JsonValue {
  const specialNumbers = options.specialNumbers !== false;
  const tagCollisions = options.tagCollisions !== false;
  switch (int(rng, 0, 9)) {
    case 0:
      return null;
    case 1:
      return chance(rng);
    case 2:
      return randomNumber(rng);
    case 3:
      return specialNumbers ? randomSpecialNumber(rng) : randomNumber(rng);
    case 4:
      return randomString(rng);
    case 5: {
      if (!tagCollisions) return randomString(rng);
      // { "$num": "Infinity" } 这类用户数据：编码时必须加一层 \$obj 转义
      const object: JsonObject = {};
      setJsonEntry(
        object,
        "$num",
        pick(rng, [
          "Infinity",
          "-Infinity",
          "NaN",
          "-0",
          "wat",
        ]),
      );
      return object;
    }
    case 6: {
      if (!tagCollisions) return randomNumber(rng);
      // 转义层本身也可能和用户数据冲突
      const object: JsonObject = {};
      setJsonEntry(
        object,
        "$obj",
        randomJsonValue(rng, {
          ...options,
          maxDepth: 1,
        }),
      );
      return object;
    }
    case 7: {
      if (!tagCollisions) return null;
      const object: JsonObject = {};
      setJsonEntry(
        object,
        "__proto__",
        randomJsonValue(rng, {
          ...options,
          maxDepth: 1,
        }),
      );
      return object;
    }
    case 8:
      return randomString(rng, { minLength: 1, maxLength: 4 });
    default:
      return randomSpecialNumber(rng);
  }
}

function uniqueKey(rng: Rng, seen: ReadonlySet<string>): string {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const key = randomKey(rng);
    if (!seen.has(key)) return key;
  }
  return `key-${seen.size}`;
}

// ============================================================================
// 诊断与断言工具
// ============================================================================

/** JSON 值的可读文本（保留 NaN / Infinity / -0；超长截断） */
export function describeJson(value: JsonValue, maxLength = 240): string {
  const full = formatJsonValue(value);
  if (full.length <= maxLength) return full;
  return `${full.slice(0, maxLength)}…（共 ${full.length} 字符）`;
}

/** 比较两个 JsonValue；相等返回 undefined，否则返回首个差异路径 */
export function describeJsonDifference(
  actual: JsonValue,
  expected: JsonValue,
  path = "$",
): string | undefined {
  if (actual === null || expected === null) {
    return actual === expected
      ? undefined
      : `${path}: 实际 ${formatJsonValue(actual)}，期望 ${
        formatJsonValue(expected)
      }`;
  }
  if (typeof actual === "number" || typeof expected === "number") {
    if (typeof actual !== "number" || typeof expected !== "number") {
      return `${path}: 类型不同（实际 ${typeof actual}，期望 ${typeof expected}）`;
    }
    // Object.is：NaN 等于 NaN，-0 不等于 0
    return Object.is(actual, expected)
      ? undefined
      : `${path}: 实际 ${formatJsonValue(actual)}，期望 ${
        formatJsonValue(expected)
      }`;
  }
  if (
    typeof actual === "string" || typeof expected === "string" ||
    typeof actual === "boolean" || typeof expected === "boolean"
  ) {
    return actual === expected
      ? undefined
      : `${path}: 实际 ${formatJsonValue(actual)}，期望 ${
        formatJsonValue(expected)
      }`;
  }
  if (Array.isArray(actual) || Array.isArray(expected)) {
    if (!Array.isArray(actual) || !Array.isArray(expected)) {
      return `${path}: 数组/对象类型不同`;
    }
    if (actual.length !== expected.length) {
      return `${path}.length: 实际 ${actual.length}，期望 ${expected.length}`;
    }
    for (let index = 0; index < actual.length; index += 1) {
      const difference = describeJsonDifference(
        actual[index],
        expected[index],
        `${path}[${index}]`,
      );
      if (difference !== undefined) return difference;
    }
    return undefined;
  }
  for (const key of Object.keys(expected)) {
    if (!Object.hasOwn(actual, key)) {
      return `${path}: 缺少键 ${JSON.stringify(key)}`;
    }
  }
  for (const key of Object.keys(actual)) {
    if (!Object.hasOwn(expected, key)) {
      return `${path}: 多出键 ${JSON.stringify(key)}`;
    }
  }
  for (const key of Object.keys(expected)) {
    const difference = describeJsonDifference(
      getOwn(actual, key),
      getOwn(expected, key),
      `${path}.${key}`,
    );
    if (difference !== undefined) return difference;
  }
  return undefined;
}

/** 断言两个 JsonValue 语义相等（NaN / -0 用 Object.is，对象键序不敏感） */
export function assertJsonEquivalent(
  actual: JsonValue,
  expected: JsonValue,
  label = "JSON 值",
): void {
  const difference = describeJsonDifference(actual, expected);
  assert(
    difference === undefined,
    `${label} 不相等: ${difference ?? ""}`,
  );
}

/**
 * 把 JsonValue 序列化成 Python `json.dump` 风格文本
 *
 * 特殊数字写成裸字面量（`Infinity` / `-Infinity` / `NaN` / `-0.0`），
 * 供 `parseTolerantJson` 的宽容解析属性测试使用。
 */
export function jsonToTolerantText(value: JsonValue): string {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (Number.isNaN(value)) return "NaN";
    if (value === Number.POSITIVE_INFINITY) return "Infinity";
    if (value === Number.NEGATIVE_INFINITY) return "-Infinity";
    if (Object.is(value, -0)) return "-0.0";
    return String(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(jsonToTolerantText).join(",")}]`;
  }
  const fields = Object.keys(value).map(
    (key) => `${JSON.stringify(key)}:${jsonToTolerantText(getOwn(value, key))}`,
  );
  return `{${fields.join(",")}}`;
}

// ============================================================================
// 内部工具
// ============================================================================

/** 字符串 seed → 32 位哈希（FNV-1a） */
function hashString(text: string): number {
  let hash = 0x811c_9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x0100_0193);
  }
  return hash >>> 0;
}

/** 32 位 splitmix 终混（用于把 seed 扩散成 xorshift128 的初始状态） */
function splitmix32(value: number): number {
  let word = value >>> 0;
  word = Math.imul(word ^ (word >>> 16), 0x21f0_aaad) >>> 0;
  word = Math.imul(word ^ (word >>> 15), 0x735a_2d97) >>> 0;
  return (word ^ (word >>> 15)) >>> 0;
}

/** 读取对象的自有属性（避免 `__proto__` 键读到原型） */
function getOwn(object: JsonObject, key: string): JsonValue {
  const descriptor = Object.getOwnPropertyDescriptor(object, key);
  return descriptor?.value as JsonValue;
}

/** 生成值 → 可读文本；对象按自有可枚举键输出 */
function formatJsonValue(value: JsonValue): string {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (Number.isNaN(value)) return "NaN";
    if (value === Number.POSITIVE_INFINITY) return "Infinity";
    if (value === Number.NEGATIVE_INFINITY) return "-Infinity";
    if (Object.is(value, -0)) return "-0";
    return String(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(formatJsonValue).join(", ")}]`;
  }
  const fields = Object.keys(value).map(
    (key) => `${JSON.stringify(key)}: ${formatJsonValue(getOwn(value, key))}`,
  );
  return `{${fields.join(", ")}}`;
}
