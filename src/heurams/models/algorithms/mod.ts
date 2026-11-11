/**
 * 算法模块入口
 *
 * 每个算法都是实现 particles 层 `Algorithm` 端口的无状态纯策略对象；
 * 这里只做重导出，不维护全局注册表（由调用方显式注入）。
 *
 * @module
 */

export * from "./sm2.ts";
