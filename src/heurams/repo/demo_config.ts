/**
 * Demo 用的 LearningConfig 组装
 *
 * 核心配置契约在 `config/`；这里只是把 cngk demo 需要的 puzzleDefaults 收口到一处，
 * 避免 review_demo / web controller / showcase 各自复制一份常量。
 *
 * 真实宿主应该从用户配置文件加载（`config/deno.ts`）；demo 默认值仅用于本地体验。
 * @module
 */

import type { JsonObject } from "../core/mod.ts";
import { loadLearningConfigFile } from "../config/deno.ts";
import { createLearningConfig, type LearningConfig } from "../config/mod.ts";

/** cngk 的谜题默认值（来自经典 config 的 interface.puzzles） */
export const CNGK_PUZZLE_DEFAULTS: JsonObject = {
  cloze: { min_denominator: " 2" },
  mcq: { max_riddles_num: "2" },
};

/** 本地 demo 默认配置：SM-2、单次 5 个新原子、cngk puzzle defaults */
export const DEFAULT_DEMO_CONFIG: LearningConfig = createLearningConfig({
  algorithm: "SM-2",
  scheduledNew: 5,
  puzzleDefaults: CNGK_PUZZLE_DEFAULTS,
});

/**
 * 加载 demo 配置
 *
 * - 无配置文件 → {@link DEFAULT_DEMO_CONFIG}；
 * - 有配置文件 → 以 {@link DEFAULT_DEMO_CONFIG} 为缺省值严格解析：
 *   `scheduledNew` 等字段缺失时保留 demo 默认值（不会从 5 变回全局默认 35），
 *   `puzzleDefaults` 深合并，这样只写 `algorithm = "NSP-0"` 的配置也不会丢掉
 *   cngk 的 puzzle 默认值。
 */
export async function loadDemoConfig(
  path?: string,
): Promise<LearningConfig> {
  if (path === undefined) return DEFAULT_DEMO_CONFIG;
  return await loadLearningConfigFile(path, { base: DEFAULT_DEMO_CONFIG });
}
