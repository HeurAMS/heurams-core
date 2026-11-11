/**
 * TOML 文本 ↔ JSON 值的桥接
 *
 * 仓库源文件用 TOML（作者体验好），但内核只认纯 `JsonValue`。这里负责：
 * - `@std/toml.parse` 之后把值正规化成 JsonValue；
 * - 明确拒绝 TOML 日期（会解析成 `Date`，没有无损的 JSON 表示）；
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

/** 把 JSON 对象序列化成 TOML 文本（保留结尾换行，去掉前导空行） */
export function stringifyTomlObject(value: JsonObject): string {
  const text = stringify(value as Record<string, unknown>);
  return `${text.replace(/^\n+/, "").trimEnd()}\n`;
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
