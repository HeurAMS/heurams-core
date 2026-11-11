/**
 * 遗留模板守卫
 *
 * v2 仓库只允许 `lisp:` 模板；`eval:`（经典 Python 表达式）必须在转换期迁移掉。
 * 解析/加载时扫一遍，发现遗留就报错——避免运行时静默把 `eval:` 当普通字符串。
 * @module
 */

import { isJsonObject, type JsonValue } from "../core/mod.ts";
import { RepoError } from "./types.ts";

/** 返回第一处遗留 `eval:` 字符串的路径；没有则返回 null */
export function findLegacyTemplate(
  value: JsonValue,
  path = "root",
): string | null {
  if (typeof value === "string") {
    return value.startsWith("eval:") ? path : null;
  }
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const found = findLegacyTemplate(value[index], `${path}[${index}]`);
      if (found !== null) return found;
    }
    return null;
  }
  if (isJsonObject(value)) {
    for (const [key, item] of Object.entries(value)) {
      const found = findLegacyTemplate(item, `${path}.${key}`);
      if (found !== null) return found;
    }
  }
  return null;
}

/** 若含遗留 `eval:` 模板则抛 RepoError */
export function assertNoLegacyTemplates(value: JsonValue, where: string): void {
  const path = findLegacyTemplate(value);
  if (path !== null) {
    throw new RepoError(
      `${where} 含遗留 eval: 模板 (${path})；v2 只支持 lisp:，请先迁移`,
    );
  }
}
