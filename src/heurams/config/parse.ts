/**
 * 统一学习配置的严格解析、构造与合并
 *
 * 三件事：
 *
 * - `createLearningConfig`：程序内构造（默认值 + Partial 覆盖，立即校验）；
 * - `parseLearningConfig`：解析外部 JSON 对象（严格：类型/范围/未知字段全部报错，
 *   缺省字段回落默认值），返回全新对象；
 * - `parseLearningConfigWithBase`：同上，但缺省字段回落到调用方给的 base；
 *   `puzzleDefaults` 与 base 深合并（文件值优先）；
 * - `mergeLearningConfig`：在已有配置上做增量覆盖，`puzzleDefaults` 深合并。
 *
 * 校验统一抛 {@link ConfigError}，`message` 带字段路径、`path` 保留裸路径。
 * 本模块纯内存、无 Deno / 文件系统 / 网络依赖，可直接在浏览器与测试里复用。
 *
 * @module
 */

import { isJsonObject, type JsonObject, type JsonValue } from "../core/mod.ts";
import type {
  ResolvedSelectionOptions,
  SelectionOptions,
} from "../machine/selection.ts";
import {
  DEFAULT_LEARNING_CONFIG,
  DEFAULT_SELECTION_OPTIONS,
} from "./defaults.ts";
import {
  ConfigError,
  LEARNING_CONFIG_VERSION,
  type LearningConfig,
  type LearningConfigOverrides,
} from "./types.ts";

// ============================================================================
// 字段白名单
// ============================================================================

/** 允许出现在 `LearningConfig` 顶层的字段 */
const TOP_LEVEL_KEYS: ReadonlySet<string> = new Set([
  "version",
  "algorithm",
  "scheduledNew",
  "selection",
  "puzzleDefaults",
]);

/** 允许出现在 `selection` 里的字段（`scheduledNew` 是派生字段，只校验不采纳） */
const SELECTION_KEYS: ReadonlySet<string> = new Set([
  "scheduledNew",
  "includeDue",
  "includeNew",
  "includeNotDue",
]);

/** 宽松 JSON 记录（校验阶段的原始输入形态） */
type JsonRecord = Record<string, unknown>;

// ============================================================================
// 对外 API
// ============================================================================

/**
 * 用默认值 + 覆盖项构造学习配置
 *
 * ```ts
 * const config = createLearningConfig({ scheduledNew: 20 });
 * // → { version: 1, algorithm: "SM-2", scheduledNew: 20, ... }
 * ```
 *
 * 覆盖项与 `parseLearningConfig` 走同一套严格校验：未知字段、非法类型/范围都会
 * 立刻抛 {@link ConfigError}，不会返回半合法配置。`selection.scheduledNew` 由顶层
 * `scheduledNew` 派生；返回对象全部是新建的（可自由修改）。
 *
 * @throws {ConfigError} 覆盖项不是 JSON 对象或字段非法时
 */
export function createLearningConfig(
  overrides?: LearningConfigOverrides,
): LearningConfig {
  return normalizeLearningConfig(
    overrides === undefined ? {} : overrides,
    DEFAULT_LEARNING_CONFIG,
  );
}

/**
 * 严格解析外部配置（通常是 `JSON.parse` 的结果）
 *
 * - 顶层必须是 JSON 对象；未知顶层字段报错（原型阶段宁严勿松）；
 * - 缺省字段使用默认值；显式 `undefined` 视同缺省（方便传 Partial 对象）；
 * - `version` 只接受 `1`；`algorithm` 必须非空字符串；`scheduledNew` 必须是有限
 *   非负整数；`selection` 内只允许四个已知字段且开关必须是布尔；
 * - `puzzleDefaults` 必须是 JSON 对象，内部允许任意 JSON（嵌套对象/数组/null/
 *   字符串/布尔/有限数字）；`NaN` / `±Infinity` 等 JSON 不支持的值报错；
 * - 返回**全新对象**（输入不会被修改，返回值也不会与输入共享引用）。
 *
 * @throws {ConfigError} 结构非法或字段校验失败时（错误带字段路径）
 */
export function parseLearningConfig(value: unknown): LearningConfig {
  return normalizeLearningConfig(value, DEFAULT_LEARNING_CONFIG);
}

/**
 * 以 `base` 为缺省值严格解析外部配置
 *
 * 与 {@link parseLearningConfig} 相同的严格校验，但缺省字段回落到 `base`：
 *
 * - `algorithm` / `scheduledNew` / `selection` 缺失时沿用 `base`；
 * - `puzzleDefaults` 缺失时深拷贝 `base.puzzleDefaults`，出现时与 `base`
 *   **深合并**（文件里的键优先）——这样只写部分 puzzle 默认值的配置文件不会
 *   丢掉 base 里的其它默认值。
 *
 * `base` 必须是已经过校验的配置（如 {@link createLearningConfig} 的返回值）。
 *
 * @throws {ConfigError} 结构非法或字段校验失败时（错误带字段路径）
 */
export function parseLearningConfigWithBase(
  value: unknown,
  base: LearningConfig,
): LearningConfig {
  return normalizeLearningConfig(value, base, { mergePuzzleDefaults: true });
}

/**
 * 在已有配置上做增量覆盖
 *
 * 语义：
 *
 * - 顶层字段：`overrides` 里出现的字段覆盖 `base`，缺省保留 `base`；
 * - `selection`：逐字段合并（未覆盖的开关保留 `base`），`scheduledNew` 仍由顶层
 *   派生（`overrides.scheduledNew` 优先，否则沿用 `base.scheduledNew`）；
 * - `puzzleDefaults`：**深合并**——两边都是对象时递归合并，否则用覆盖值替换；
 * - 不修改 `base`，返回全新对象。
 *
 * @throws {ConfigError} `base` 或 `overrides` 非法时
 */
export function mergeLearningConfig(
  base: LearningConfig,
  overrides?: LearningConfigOverrides,
): LearningConfig {
  // 先规范化 base：顺带校验它、把派生字段同步好，并深拷贝出安全底座
  const normalizedBase = normalizeLearningConfig(base, DEFAULT_LEARNING_CONFIG);
  const updates = requireConfigObject(
    overrides === undefined ? {} : overrides,
  );

  for (const key of Object.keys(updates)) {
    if (!TOP_LEVEL_KEYS.has(key)) {
      throw new ConfigError(`未知的学习配置字段: ${key}`, { path: key });
    }
  }

  const scheduledNew = updates["scheduledNew"] === undefined
    ? normalizedBase.scheduledNew
    : requireScheduledNew(updates["scheduledNew"], "scheduledNew");

  const selection = normalizeSelection(
    updates["selection"],
    normalizedBase.selection,
    scheduledNew,
  );

  const puzzleDefaults = updates["puzzleDefaults"] === undefined
    ? normalizedBase.puzzleDefaults
    : mergeJsonObjects(
      normalizedBase.puzzleDefaults,
      requireJsonObject(updates["puzzleDefaults"], "puzzleDefaults"),
    );

  return normalizeLearningConfig(
    {
      version: updates["version"] ?? normalizedBase.version,
      algorithm: updates["algorithm"] ?? normalizedBase.algorithm,
      scheduledNew,
      selection,
      puzzleDefaults,
    },
    normalizedBase,
  );
}

// ============================================================================
// 整体规范化
// ============================================================================

/** 规范化选项 */
interface NormalizeOptions {
  /**
   * 输入里的 `puzzleDefaults` 是否与 `base.puzzleDefaults` 深合并。
   *
   * 默认 false（沿用 `base` 的缺省语义：出现即整体替换）；只有
   * {@link parseLearningConfigWithBase} 与 demo 配置加载需要保留 base 的默认值。
   */
  mergePuzzleDefaults?: boolean;
}

/**
 * 把任意输入规范化成合法配置
 *
 * `base` 提供缺省字段；返回全新对象（深拷贝 puzzleDefaults / 复制 selection）。
 * 这是 create / parse / merge 共用的唯一校验入口。
 */
function normalizeLearningConfig(
  value: unknown,
  base: LearningConfig,
  options: NormalizeOptions = {},
): LearningConfig {
  const record = requireConfigObject(value);

  for (const key of Object.keys(record)) {
    if (!TOP_LEVEL_KEYS.has(key)) {
      throw new ConfigError(`未知的学习配置字段: ${key}`, { path: key });
    }
  }

  const version = record["version"] === undefined
    ? base.version
    : requireVersion(record["version"]);
  const algorithm = record["algorithm"] === undefined
    ? base.algorithm
    : requireAlgorithm(record["algorithm"]);
  const scheduledNew = record["scheduledNew"] === undefined
    ? base.scheduledNew
    : requireScheduledNew(record["scheduledNew"], "scheduledNew");
  const selection = normalizeSelection(
    record["selection"],
    base.selection,
    scheduledNew,
  );
  const rawPuzzleDefaults = record["puzzleDefaults"];
  const puzzleDefaults = rawPuzzleDefaults === undefined
    ? cloneJsonObject(base.puzzleDefaults)
    : options.mergePuzzleDefaults === true
    ? mergeJsonObjects(
      base.puzzleDefaults,
      requireJsonObject(rawPuzzleDefaults, "puzzleDefaults"),
    )
    : requireJsonObject(rawPuzzleDefaults, "puzzleDefaults");

  return { version, algorithm, scheduledNew, selection, puzzleDefaults };
}

// ============================================================================
// 字段校验
// ============================================================================

/** 输入必须是 JSON 对象（普通对象，非数组 / null / 类实例） */
function requireConfigObject(value: unknown): JsonRecord {
  if (!isPlainObject(value)) {
    throw new ConfigError(
      `学习配置必须是 JSON 对象，收到: ${formatValue(value)}`,
    );
  }
  return value;
}

/** `version` 只接受当前版本 1 */
function requireVersion(value: unknown): typeof LEARNING_CONFIG_VERSION {
  if (value !== LEARNING_CONFIG_VERSION) {
    throw new ConfigError(
      `只支持 version ${LEARNING_CONFIG_VERSION}，收到: ${formatValue(value)}`,
      { path: "version" },
    );
  }
  return LEARNING_CONFIG_VERSION;
}

/** `algorithm` 必须是非空字符串（全空白视为空） */
function requireAlgorithm(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new ConfigError(
      `算法名必须是非空字符串，收到: ${formatValue(value)}`,
      { path: "algorithm" },
    );
  }
  return value;
}

/** `scheduledNew` 必须是有限非负整数（0 合法，表示不选新原子） */
function requireScheduledNew(value: unknown, path: string): number {
  if (
    typeof value !== "number" || !Number.isFinite(value) ||
    !Number.isInteger(value) || value < 0
  ) {
    throw new ConfigError(
      `scheduledNew 必须是有限非负整数，收到: ${formatValue(value)}`,
      { path },
    );
  }
  return value;
}

/**
 * 规范化 `selection`
 *
 * - 缺省时用 `base` 的开关 + 顶层 `scheduledNew` 派生；
 * - `scheduledNew` 是派生字段：出现时只做类型/范围校验，最终写成顶层值；
 * - 未知字段、非布尔开关都报错（错误路径带 `selection.` 前缀）。
 */
function normalizeSelection(
  value: unknown,
  base: SelectionOptions,
  scheduledNew: number,
): ResolvedSelectionOptions {
  if (value === undefined) {
    return fallbackSelection(base, scheduledNew);
  }
  if (!isPlainObject(value)) {
    throw new ConfigError(
      `selection 必须是 JSON 对象，收到: ${formatValue(value)}`,
      { path: "selection" },
    );
  }
  for (const key of Object.keys(value)) {
    if (!SELECTION_KEYS.has(key)) {
      throw new ConfigError(
        `未知的 selection 字段: ${key}（只支持 scheduledNew / includeDue / includeNew / includeNotDue）`,
        { path: joinPath("selection", key) },
      );
    }
  }
  if (value["scheduledNew"] !== undefined) {
    // 派生字段：只校验合法性，最终以顶层为准（调用方不需要手动同步）
    requireScheduledNew(value["scheduledNew"], "selection.scheduledNew");
  }

  return {
    scheduledNew,
    includeDue: requireSelectionFlag(
      value["includeDue"],
      "selection.includeDue",
      base.includeDue ?? DEFAULT_SELECTION_OPTIONS.includeDue,
    ),
    includeNew: requireSelectionFlag(
      value["includeNew"],
      "selection.includeNew",
      base.includeNew ?? DEFAULT_SELECTION_OPTIONS.includeNew,
    ),
    includeNotDue: requireSelectionFlag(
      value["includeNotDue"],
      "selection.includeNotDue",
      base.includeNotDue ?? DEFAULT_SELECTION_OPTIONS.includeNotDue,
    ),
  };
}

/** 用 `base` 的开关 + 派生的 `scheduledNew` 补齐选材选项 */
function fallbackSelection(
  base: SelectionOptions,
  scheduledNew: number,
): ResolvedSelectionOptions {
  return {
    scheduledNew,
    includeDue: base.includeDue ?? DEFAULT_SELECTION_OPTIONS.includeDue,
    includeNew: base.includeNew ?? DEFAULT_SELECTION_OPTIONS.includeNew,
    includeNotDue: base.includeNotDue ??
      DEFAULT_SELECTION_OPTIONS.includeNotDue,
  };
}

/** 开关字段：缺省取 fallback，出现则必须是布尔 */
function requireSelectionFlag(
  value: unknown,
  path: string,
  fallback: boolean,
): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") {
    throw new ConfigError("必须是布尔值", { path });
  }
  return value;
}

// ============================================================================
// JSON 值校验 / 克隆 / 深合并
// ============================================================================

/** 输入必须是 JSON 对象，返回其深拷贝（含内部 JSON 值校验） */
function requireJsonObject(value: unknown, path: string): JsonObject {
  if (!isPlainObject(value)) {
    throw new ConfigError(
      `必须是 JSON 对象，收到: ${formatValue(value)}`,
      { path },
    );
  }
  return normalizeJsonObject(value, path);
}

/** 校验并深拷贝任意 JSON 值 */
function normalizeJsonValue(value: unknown, path: string): JsonValue {
  if (
    value === null || typeof value === "boolean" || typeof value === "string"
  ) {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new ConfigError(
        "必须是有限数字（JSON 不支持 NaN / ±Infinity）",
        { path },
      );
    }
    return value;
  }
  if (Array.isArray(value)) {
    const items: readonly unknown[] = value;
    const result: JsonValue[] = [];
    for (let index = 0; index < items.length; index += 1) {
      if (!(index in items)) {
        throw new ConfigError("JSON 数组不能有空洞", {
          path: `${path}[${index}]`,
        });
      }
      result.push(
        normalizeJsonValue(items[index], `${path}[${index}]`),
      );
    }
    return result;
  }
  if (isPlainObject(value)) {
    return normalizeJsonObject(value, path);
  }
  throw new ConfigError(
    `只允许 JSON 值（null / 布尔 / 有限数字 / 字符串 / 数组 / 对象），收到: ${
      formatValue(value)
    }`,
    { path },
  );
}

/** 校验并深拷贝 JSON 对象 */
function normalizeJsonObject(record: JsonRecord, path: string): JsonObject {
  const result: JsonObject = {};
  for (const [key, item] of Object.entries(record)) {
    setOwn(result, key, normalizeJsonValue(item, joinPath(path, key)));
  }
  return result;
}

/** 深拷贝已校验过的 JSON 值（用于 base 配置，不再重复校验） */
function cloneJsonValue(value: JsonValue): JsonValue {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => cloneJsonValue(item));
  return cloneJsonObject(value);
}

/** 深拷贝 JSON 对象 */
function cloneJsonObject(object: JsonObject): JsonObject {
  const result: JsonObject = {};
  for (const [key, item] of Object.entries(object)) {
    setOwn(result, key, cloneJsonValue(item));
  }
  return result;
}

/**
 * 深合并两个 JSON 对象（`override` 优先）
 *
 * 两边同一 key 都是对象时递归合并；否则 `override` 的值覆盖（数组整体替换）。
 * 使用 `Object.defineProperty` 写入，避免 `__proto__` 这类键触发原型 setter。
 */
function mergeJsonObjects(
  base: JsonObject,
  override: JsonObject,
): JsonObject {
  const result = cloneJsonObject(base);
  for (const [key, value] of Object.entries(override)) {
    const current: JsonValue | undefined = Object.hasOwn(result, key)
      ? result[key]
      : undefined;
    if (isJsonObject(value) && current !== undefined && isJsonObject(current)) {
      setOwn(result, key, mergeJsonObjects(current, value));
    } else {
      setOwn(result, key, cloneJsonValue(value));
    }
  }
  return result;
}

// ============================================================================
// 小工具
// ============================================================================

/** 普通 JSON 对象（非数组 / null / 类实例；允许 `Object.create(null)`） */
function isPlainObject(value: unknown): value is JsonRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** 拼字段路径：顶层字段不带前缀 */
function joinPath(prefix: string, key: string): string {
  return prefix === "" ? key : `${prefix}.${key}`;
}

/** 安全地写入自有属性（防御 `__proto__` 之类的特殊键） */
function setOwn(
  object: JsonObject,
  key: string,
  value: JsonValue,
): void {
  Object.defineProperty(object, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

/** 错误信息里的值描述：尽量短且能看出类型 */
function formatValue(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  if (Array.isArray(value)) return `数组(长度 ${value.length})`;
  if (isPlainObject(value)) return `对象(${Object.keys(value).length} 个字段)`;
  return typeof value;
}
