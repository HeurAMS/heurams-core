/**
 * 默认学习配置与选材选项派生
 *
 * 这里放"不会失败"的纯默认值：常量全部冻结，构造/解析/合并产生的配置都是
 * 深拷贝（见 parse.ts），保证调用方拿到的对象可以放心修改而不会污染默认值。
 *
 * @module
 */

import type { JsonObject } from "../core/mod.ts";
import {
  DEFAULT_SCHEDULED_NEW,
  type ResolvedSelectionOptions,
} from "../machine/selection.ts";
import { LEARNING_CONFIG_VERSION, type LearningConfig } from "./types.ts";

/** 默认选材选项：全部 due + 最多 35 个 fresh，不选 notDue（经典行为） */
export const DEFAULT_SELECTION_OPTIONS: Readonly<ResolvedSelectionOptions> =
  Object.freeze({
    scheduledNew: DEFAULT_SCHEDULED_NEW,
    includeDue: true,
    includeNew: true,
    includeNotDue: false,
  });

/**
 * 默认学习配置
 *
 * - 算法 `SM-2`（当前最稳定的经典算法）；
 * - 新原子上限 35（经典 `scheduled_num`）；
 * - 选材默认值即经典行为；
 * - `puzzleDefaults` 为空对象（puzzle 自己决定默认绑定）。
 *
 * 常量本身（含嵌套对象）被冻结；需要可修改副本请用 `createLearningConfig()`。
 */
export const DEFAULT_LEARNING_CONFIG: LearningConfig = Object.freeze({
  version: LEARNING_CONFIG_VERSION,
  algorithm: "SM-2",
  scheduledNew: DEFAULT_SCHEDULED_NEW,
  selection: Object.freeze({ ...DEFAULT_SELECTION_OPTIONS }),
  puzzleDefaults: Object.freeze({} as JsonObject),
});

/**
 * 从配置解析出**完整**选材选项
 *
 * 规则：
 *
 * - `scheduledNew` 以顶层字段为唯一真源（同步派生；`selection.scheduledNew` 里的
 *   陈旧值被忽略——需要严格校验外部 JSON 请走 `parseLearningConfig`）；
 * - 三个 include 布尔缺失时回落到默认值；
 * - 返回新对象，不修改 `config`。
 *
 * 返回类型是 `ResolvedSelectionOptions`（四字段必填），可直接喂给 `selectAtoms`。
 */
export function resolveSelectionOptions(
  config: LearningConfig,
): ResolvedSelectionOptions {
  return {
    scheduledNew: config.scheduledNew,
    includeDue: config.selection.includeDue ??
      DEFAULT_SELECTION_OPTIONS.includeDue,
    includeNew: config.selection.includeNew ??
      DEFAULT_SELECTION_OPTIONS.includeNew,
    includeNotDue: config.selection.includeNotDue ??
      DEFAULT_SELECTION_OPTIONS.includeNotDue,
  };
}
