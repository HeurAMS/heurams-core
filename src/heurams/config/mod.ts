/**
 * 统一学习配置 (config)
 *
 * 纯 JSON 可序列化的学习策略配置：类型/错误在 types.ts，默认常量与选材派生在
 * defaults.ts，严格解析/构造/合并在 parse.ts。barrel 统一从本模块导出。
 *
 * 典型用法：
 *
 * ```ts
 * import { parseLearningConfig, resolveSelectionOptions } from "./config/mod.ts";
 * import { selectAtoms } from "./machine/selection.ts";
 *
 * const config = parseLearningConfig(JSON.parse(text)); // 严格校验 + 默认值
 * const result = selectAtoms(atoms, resolveSelectionOptions(config));
 * ```
 *
 * @module
 */

export * from "./types.ts";
export * from "./defaults.ts";
export * from "./parse.ts";
