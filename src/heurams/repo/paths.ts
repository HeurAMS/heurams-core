/**
 * 仓库文件名常量（平台无关）
 *
 * Deno fs 适配器、OPFS 适配器、转换器共用一份，避免两处写死。
 * @module
 */

/** v2 仓库文件名 */
export const V2_FILE_NAMES = {
  manifest: "manifest.toml",
  typedef: "typedef.toml",
  schedule: "schedule.toml",
  payload: "payload.toml",
  algodata: "algodata.json",
  snapshot: "repo.snapshot.json",
} as const;

/** 经典仓库文件名 */
export const CLASSIC_FILE_NAMES = {
  manifest: "manifest.toml",
  typedef: "typedef.toml",
  schedule: "schedule.toml",
  payload: "payload.toml",
  algodata: "algodata.json",
} as const;
