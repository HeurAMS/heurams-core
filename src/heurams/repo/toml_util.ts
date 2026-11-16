/**
 * TOML 文本 ↔ JSON 值的桥接
 *
 * 仓库源文件用 TOML（作者体验好），但内核只认纯 `JsonValue`。这里负责：
 * - `@std/toml.parse` 之后把值正规化成 JsonValue；
 * - 明确拒绝 TOML 日期（会解析成 `Date`，没有无损的 JSON 表示）；
 * - 写回前深度校验"TOML 可表示"：`null` / `undefined` / 非有限数字直接抛
 *   {@link RepoError}（TOML 没有 null；静默丢字段会写出坏仓库）；
 * - `stringify` 后统一换行/去前导空行，便于写文件与 diff。
 * @module
 */

import { parse, stringify } from "@std/toml";
import { type JsonObject, type JsonValue } from "../core/mod.ts";
import { RepoError } from "./types.ts";

/** 解析 TOML 文件为纯 JSON 对象；遇到日期等不可映射值直接报错 */
export function parseTomlObject(text: string, source: string): JsonObject {
  let parsed: unknown;
  try {
    parsed = parse(text);
  } catch (cause) {
    throw new RepoError(`${source} 不是合法 TOML`, { cause });
  }
  if (!isPlainObject(parsed)) {
    throw new RepoError(`${source} 的顶层必须是表（对象）`);
  }
  const normalized = normalizeTomlValue(parsed, source);
  if (!isPlainObject(normalized)) {
    throw new RepoError(`${source} 的顶层必须是表（对象）`);
  }
  return normalized;
}

/**
 * 把 JSON 对象序列化成 TOML 文本（保留结尾换行，去掉前导空行）
 *
 * @throws RepoError 值里有 TOML 无法表示的成员（null/undefined/非有限数字等），
 *   错误信息带字段路径；绝不静默丢弃字段。
 */
export function stringifyTomlObject(value: JsonObject): string {
  assertTomlRepresentable(value, "");
  const text = stringify(value as Record<string, unknown>);
  return `${text.replace(/^\n+/, "").trimEnd()}\n`;
}

/**
 * 深度校验值能否无损写成 TOML
 *
 * TOML 没有 null，@std/toml 对 null 的序列化行为不可靠（会静默丢字段）；
 * `NaN` / `±Infinity` 也不是 TOML 数据模型的常规值，写出来无法保证再解析。
 */
function assertTomlRepresentable(value: unknown, path: string): void {
  const where = path === "" ? "(根对象)" : path;
  if (value === null) {
    throw new RepoError(`TOML 无法表示 null: ${where}`);
  }
  if (value === undefined) {
    throw new RepoError(`TOML 无法表示 undefined: ${where}`);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new RepoError(`TOML 无法表示非有限数字: ${where}`);
    }
    return;
  }
  if (typeof value === "string" || typeof value === "boolean") return;
  if (Array.isArray(value)) {
    value.forEach((item, index) =>
      assertTomlRepresentable(item, `${path}[${index}]`)
    );
    return;
  }
  if (isPlainObject(value)) {
    for (const [key, item] of Object.entries(value)) {
      assertTomlRepresentable(item, path === "" ? key : `${path}.${key}`);
    }
    return;
  }
  throw new RepoError(
    `TOML 无法表示 ${typeof value} 值: ${where}`,
  );
}

/** TOML parse 结果 → JsonValue；日期 / 未知值明确报错 */
function normalizeTomlValue(value: unknown, source: string): JsonValue {
  if (value === null) return null;
  if (
    typeof value === "string" || typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (value instanceof Date) {
    throw new RepoError(
      `${source} 含 TOML 日期类型，v2 暂不支持（请写成 ISO 字符串）`,
    );
  }
  if (Array.isArray(value)) {
    return value.map((item, index) =>
      normalizeTomlValue(item, `${source}[${index}]`)
    );
  }
  if (typeof value === "object") {
    const output: JsonObject = {};
    for (const [key, item] of Object.entries(value)) {
      Object.defineProperty(output, key, {
        value: normalizeTomlValue(item, `${source}.${key}`),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return output;
  }
  throw new RepoError(`${source} 含无法映射到 JSON 的值: ${typeof value}`);
}

function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
