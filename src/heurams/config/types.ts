/**
 * 统一学习配置（LearningConfig）—— 类型与错误
 *
 * 把散落在经典 HeurAMS 各处的学习策略收拢成一个**纯 JSON 可序列化**的配置对象：
 *
 * - `algorithm`：用哪个算法（经典 repo.config["algorithm"] 的升级版，名字即 key）；
 * - `scheduledNew`：单次会话最多选多少个新原子（经典 `scheduled_num`）；
 * - `selection`：选材开关；其中 `scheduledNew` 是从顶层派生出来的同步字段；
 * - `puzzleDefaults`：注入 Lisp puzzle 的 `default` 绑定（对应经典 `interface.puzzles`）。
 *
 * 这一层不依赖 Deno / 文件系统 / 网络，只依赖 JSON 值模型与选材类型；
 * 解析、校验、合并分别在 parse.ts / defaults.ts，barrel 见 mod.ts。
 *
 * @module
 */

import type { JsonObject } from "../core/mod.ts";
import type { SelectionOptions } from "../machine/selection.ts";

/** 学习配置当前的格式版本 */
export const LEARNING_CONFIG_VERSION = 1 as const;

/** 学习配置格式版本号（目前只有 1） */
export type LearningConfigVersion = typeof LEARNING_CONFIG_VERSION;

/**
 * 统一学习配置
 *
 * 所有字段都必须能直接进 `JSON.stringify` / `core/json_codec`；`puzzleDefaults`
 * 内部允许任意 JSON 结构（嵌套对象 / 数组 / null / 有限数字 / 字符串 / 布尔）。
 */
export interface LearningConfig {
  /** 配置格式版本；当前只支持 1，用于将来迁移 */
  version: LearningConfigVersion;
  /** 算法名，如 "SM-2" / "NSP-0" / "SM-15M" / "FSRS"；非空字符串 */
  algorithm: string;
  /** 单次会话最多选取的新原子数（经典 `scheduled_num`）；有限非负整数 */
  scheduledNew: number;
  /**
   * 选材选项
   *
   * 其中 `scheduledNew` 是**派生字段**：以顶层 {@link LearningConfig.scheduledNew}
   * 为准，创建/解析/合并时保持同步；单独改这里不会影响顶层。
   */
  selection: SelectionOptions;
  /** 注入 Lisp puzzle 的 default 绑定（任意 JSON 对象，深合并） */
  puzzleDefaults: JsonObject;
}

/** 构造/合并配置时可省略任意字段（缺省值来自 {@link DEFAULT_LEARNING_CONFIG}） */
export type LearningConfigOverrides = Partial<LearningConfig>;

/**
 * 学习配置错误
 *
 * `message` 前会自动拼上字段路径（如 `scheduledNew: 必须是有限非负整数`），
 * 方便从用户配置/JSON 里定位问题；`path` 保留裸字段路径（顶层字段就是字段名，
 * 嵌套字段用点号连接，如 `selection.includeDue`，根对象错误为空串）。
 */
export class ConfigError extends Error {
  /** 出错的字段路径；根对象错误为空串 */
  readonly path: string;

  constructor(
    message: string,
    options?: { path?: string; cause?: unknown },
  ) {
    const path = options?.path ?? "";
    super(
      path === "" ? message : `${path}: ${message}`,
      options?.cause === undefined ? undefined : { cause: options.cause },
    );
    this.name = "ConfigError";
    this.path = path;
  }
}
