/**
 * 算法模块入口
 *
 * 每个算法都是实现 particles 层 `Algorithm` 端口的无状态纯策略对象；
 * `registry.ts` 提供可注入的"名字 → 算法"索引（不是全局单例）。
 *
 * 这里只显式导出算法对象/名字/数据类型，避免各算法内部的 helper 重名冲突。
 * @module
 */

export {
  SM2_DEFAULT_EFACTOR,
  SM2_MIN_EFACTOR,
  SM2_NAME,
  sm2Algorithm,
} from "./sm2.ts";
export type { SM2Data } from "./sm2.ts";

export { NSP0_NAME, nsp0Algorithm } from "./nsp0.ts";
export type { NSP0Data } from "./nsp0.ts";

export { SM15M_NAME, sm15mAlgorithm } from "./sm15m.ts";

export { FSRS_NAME, fsrsAlgorithm } from "./fsrs.ts";
export type { FSRSData } from "./fsrs.ts";

export * from "./registry.ts";
