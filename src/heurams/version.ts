/**
 * 内核展示版本。
 *
 * 源码/测试态没有构建信息，回退到 calver 主版本；`just bundle` 会把
 * `__HEURAMS_CORE_VERSION__` 替换为 `YY.MM.DD-g<短 sha>[-dirty]`。
 */

/** calver 主版本（`deno.json` 的 `version` 与此保持一致）。 */
export const CORE_VERSION = "26.11.28";

const BUILD_VERSION = "__HEURAMS_CORE_VERSION__";

export const CORE_VERSION_FULL = BUILD_VERSION.startsWith("__")
  ? CORE_VERSION
  : BUILD_VERSION;
