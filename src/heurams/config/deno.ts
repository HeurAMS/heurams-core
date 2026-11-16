/**
 * Deno 侧的 LearningConfig 文件加载器
 *
 * 支持 `.json`（标准 JSON）和 `.toml`（作者更友好）；解析后统一走
 * `parseLearningConfig()` 严格校验。这里只做 I/O 和格式分派，不定义配置语义。
 * @module
 */

import { parse as parseToml } from "@std/toml";
import {
  DEFAULT_LEARNING_CONFIG,
  type LearningConfig,
  parseLearningConfigWithBase,
} from "./mod.ts";
import { ConfigError } from "./types.ts";

/** `loadLearningConfigFile` 选项 */
export interface LoadLearningConfigOptions {
  /**
   * 缺省字段的基线配置；省略时用 {@link DEFAULT_LEARNING_CONFIG}。
   *
   * 传入 `base` 时缺失字段沿用 base，`puzzleDefaults` 与 base 深合并
   * （文件里的键优先）。demo 配置用它保留 `scheduledNew=5` 与 cngk 的
   * puzzle 默认值。
   */
  base?: LearningConfig;
}

/** 从文件加载学习配置（扩展名 .json 用 JSON，其他按 TOML） */
export async function loadLearningConfigFile(
  path: string,
  options: LoadLearningConfigOptions = {},
): Promise<LearningConfig> {
  let text: string;
  try {
    text = await Deno.readTextFile(path);
  } catch (cause) {
    throw new ConfigError(`读取配置文件失败: ${path}`, { cause });
  }

  let value: unknown;
  try {
    value = path.toLowerCase().endsWith(".json")
      ? JSON.parse(text)
      : parseToml(text);
  } catch (cause) {
    throw new ConfigError(`配置文件格式非法: ${path}`, { cause });
  }

  try {
    return parseLearningConfigWithBase(
      value,
      options.base ?? DEFAULT_LEARNING_CONFIG,
    );
  } catch (error) {
    if (error instanceof ConfigError) {
      throw new ConfigError(`${path}: ${error.message}`, { cause: error });
    }
    throw error;
  }
}
