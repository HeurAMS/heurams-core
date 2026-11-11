/**
 * 运行时粒子 (particles)
 *
 * 数据是纯 `JsonValue`，运行时对象是薄包装 + 注入依赖的行为；
 * `snapshot()` 零映射，可直接交给 core/json_codec。
 * @module
 */

export * from "./types.ts";
export * from "./nucleon.ts";
export * from "./electron.ts";
export * from "./atom.ts";
export * from "./lispite_expander.ts";
