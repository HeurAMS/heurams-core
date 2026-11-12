/**
 * Deno 侧的 LearningConfig 文件加载器
 *
 * 支持 `.json`（标准 JSON）和 `.toml`（作者更友好）；解析后统一走
 * `parseLearningConfig()` 严格校验。这里只做 I/O 和格式分派，不定义配置语义。
 * @module
 */

import { parse as parseToml } from "@std/toml";
import { type LearningConfig, parseLearningConfig } from "./mod.ts";
import { ConfigError } from "./types.ts";

/** 从文件加载学习配置（扩展名 .json 用 JSON，其他按 TOML） */
export async function loadLearningConfigFile(
  path: string,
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
    return parseLearningConfig(value);
  } catch (error) {
    if (error instanceof ConfigError) {
      throw new ConfigError(`${path}: ${error.message}`, { cause: error });
    }
    throw error;
  }
}
