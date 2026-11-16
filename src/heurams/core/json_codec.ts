/**
 * 内核唯一的纯 JSON codec
 *
 * 职责只有一件事：`JsonValue ↔ UTF-8 JSON 字节`。不 import 任何文件系统 / Deno /
 * 浏览器 API，所以 Deno、现代浏览器、Node、测试里的内存传输用的是同一份实现。
 *
 * 设计取舍（保持懒惰和可逆）：
 *
 * 1. **没有 magic / 版本头**：字节就是 UTF-8 JSON 文本，可直接读、可 diff、可被别的
 *    工具消费；格式版本属于快照层（快照自己带 `formatVersion`），codec 不掺和。
 *    将来要加二进制 codec（CBOR 等）时，实现同一个 {@link Codec} 接口，由调用方记录 id。
 * 2. **特殊数字**：JSON 表示不了 `NaN` / `±Infinity` / `-0`，编码成
 *    `{"$num":"Infinity"}` 这样的标签；如果用户数据恰好长成这种标签形状，编码时
 *    用 `{"$obj":...}` 转义一层，保证任何 `JsonValue` 都能原样往返。
 * 3. **顺序**：codec 不擅自排序；普通对象遵循 JS/JSON 的枚举语义，有序映射请用
 *    `Entry[]`（数组天然保序）。
 * 4. **零成本路径**：普通数字 / 字符串 / 布尔 / 数组直接透传，只有特殊数字和极少数
 *    标签冲突对象才多一层包装；编码只做一次树遍历 + 一次 JSON.stringify。
 * 5. **不做 schema 校验**：codec 只保证"是合法 JsonValue 且可逆"；字段/版本/迁移是
 *    快照层的责任。
 *
 * @module
 */

import type { JsonObject, JsonValue } from "./json.ts";

/** codec 接口：将来加二进制格式时实现同一个接口即可 */
export interface Codec<T extends JsonValue = JsonValue> {
  /** 格式标识，写进存储/传输层，便于将来区分 */
  readonly id: string;
  encode(value: T): Uint8Array;
  decode(bytes: Uint8Array): T;
}

/** 编码或解码失败 */
export class CodecError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "CodecError";
  }
}

/** 特殊数字的标签键 */
const TAG_NUMBER = "$num";
/** 对象转义层的标签键（用户数据恰好像特殊数字标签时使用） */
const TAG_OBJECT = "$obj";

/** 特殊数字的字符串名 */
const SPECIAL_NUMBERS: ReadonlySet<string> = new Set([
  "Infinity",
  "-Infinity",
  "NaN",
  "-0",
]);

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

/**
 * 内核唯一的 JSON codec
 *
 * ```ts
 * const bytes = jsonCodec.encode(snapshot); // Uint8Array，纯内存
 * const restored = jsonCodec.decode(bytes); // JsonValue
 * ```
 */
export const jsonCodec: Codec = {
  id: "json",
  encode(value: JsonValue): Uint8Array {
    return textEncoder.encode(JSON.stringify(toWire(value)));
  },
  decode(bytes: Uint8Array): JsonValue {
    let text: string;
    try {
      text = textDecoder.decode(bytes);
    } catch (cause) {
      throw new CodecError("不是有效的 JSON 字节流", { cause });
    }
    return decodeText(text);
  },
};

/**
 * 从 JSON 文本解码。
 *
 * 绝大多数内容包/配置不含特殊数字或转义标签，直接返回 `JSON.parse` 的结果，
 * 避免在 QuickJS 里对 950 条内容做一次完整树遍历。
 */
export function decodeText(text: string): JsonValue {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (cause) {
    throw new CodecError("不是有效的 JSON 文本", { cause });
  }
  if (
    !text.includes('"$num"') && !text.includes('"$obj"') &&
    !text.includes("\\u")
  ) {
    return parsed as JsonValue;
  }
  return fromWire(parsed);
}

// ============================================================================
// 编码：JsonValue -> JSON 可序列化的 wire 形状
// ============================================================================

function toWire(value: JsonValue): unknown {
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "string") return value;
  if (typeof value === "number") {
    const tag = numberTag(value);
    return tag === undefined ? value : { [TAG_NUMBER]: tag };
  }
  if (Array.isArray(value)) return value.map((item) => toWire(item));
  if (typeof value === "object") return objectToWire(value);
  // 类型上走不到；运行时兜底，避免 JSON.stringify 静默丢值（undefined / 函数 / BigInt）
  throw new CodecError(`不是 JSON 值，无法编码: ${typeof value}`);
}

function objectToWire(object: JsonObject): unknown {
  const keys = Object.keys(object);
  const needsEscape = keys.length === 1 &&
    (keys[0] === TAG_OBJECT ||
      (keys[0] === TAG_NUMBER &&
        SPECIAL_NUMBERS.has(String(object[TAG_NUMBER]))));

  const encoded: Record<string, unknown> = {};
  for (const key of keys) {
    setEntry(encoded, key, toWire(object[key]));
  }
  return needsEscape ? { [TAG_OBJECT]: encoded } : encoded;
}

/** 特殊数字 -> 标签名；普通数字返回 undefined（走零成本路径） */
function numberTag(value: number): string | undefined {
  if (Number.isFinite(value) && !Object.is(value, -0)) return undefined;
  if (Number.isNaN(value)) return "NaN";
  if (value === Number.POSITIVE_INFINITY) return "Infinity";
  if (value === Number.NEGATIVE_INFINITY) return "-Infinity";
  return "-0";
}

// ============================================================================
// 解码：JSON.parse 结果 -> JsonValue（还原特殊数字 / 转义层）
// ============================================================================

function fromWire(value: unknown): JsonValue {
  if (
    value === null || typeof value === "boolean" || typeof value === "string"
  ) {
    return value;
  }
  if (typeof value === "number") return value;
  if (Array.isArray(value)) return value.map((item) => fromWire(item));
  if (typeof value === "object") {
    return objectFromWire(value as Record<string, unknown>);
  }
  throw new CodecError(`JSON 解析出了非 JSON 值: ${typeof value}`);
}

function objectFromWire(object: Record<string, unknown>): JsonValue {
  const keys = Object.keys(object);
  if (keys.length === 1) {
    if (keys[0] === TAG_OBJECT) {
      const inner = object[TAG_OBJECT];
      if (!isPlainRecord(inner)) {
        throw new CodecError(`转义层 ${TAG_OBJECT} 必须包住一个对象`);
      }
      return decodePlainObject(inner);
    }
    if (keys[0] === TAG_NUMBER) {
      const special = untagNumber(object[TAG_NUMBER]);
      if (special !== undefined) return special;
    }
  }
  return decodePlainObject(object);
}

/**
 * 把 wire 对象原样解码回普通对象（不再识别它自身的标签）
 *
 * 转义层语义：`{"$obj": X}` 里的 X 是"用户本来就想表达的对象"，所以只看它的值，
 * 不把它自己的键当标签解释——否则转义就没有可逆性。
 */
function decodePlainObject(object: Record<string, unknown>): JsonObject {
  const result: JsonObject = {};
  for (const key of Object.keys(object)) {
    setEntry(result, key, fromWire(object[key]));
  }
  return result;
}

/** 标签名 -> 特殊数字；不是合法标签返回 undefined */
function untagNumber(value: unknown): number | undefined {
  switch (value) {
    case "Infinity":
      return Number.POSITIVE_INFINITY;
    case "-Infinity":
      return Number.NEGATIVE_INFINITY;
    case "NaN":
      return Number.NaN;
    case "-0":
      return -0;
    default:
      return undefined;
  }
}

// ============================================================================
// 工具
// ============================================================================

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 属性写入：只有 "__proto__" 需要走 defineProperty（赋值会改原型），其余直接赋值
 * 走快路径——这是编解码热路径上最划算的一行优化。
 */
function setEntry(
  target: Record<string, unknown> | JsonObject,
  key: string,
  value: unknown,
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
