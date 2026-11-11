/**
 * JSON 值模型 —— 内核的通用导出/传输形状
 *
 * 约定（内核所有可导出数据都长这样，codec 只认它）：
 *
 * - 只用 JSON 原生类型：`null` / `boolean` / `number` / `string` / 数组 / 普通对象；
 * - `number` 包含 `NaN` / `±Infinity` / `-0`，保真由 json_codec 负责；
 * - **顺序有意义的映射用 {@link Entry}**（`[key, value][]`），不要用普通对象：
 *   JS 对象会把 `"0"`、`"1"` 这类整数样键排到前面，这个重排不受控；
 * - 普通对象 = 无序字典；`Entry[]` = 有序字典（payload / algodata 用后者）；
 * - 不出现 `undefined` / 函数 / `Map` / `Set` / `Date` / `BigInt` / 类实例 / 循环引用。
 *
 * @module
 */

/** 原始值 */
export type JsonPrimitive = null | boolean | number | string;

/** 任意 JSON 值 */
export type JsonValue = JsonPrimitive | JsonValue[] | {
  [key: string]: JsonValue;
};

/** 普通 JSON 对象 */
export type JsonObject = { [key: string]: JsonValue };

/** 有序键值对；作为有序字典的 wire 形状 */
export type Entry = [string, JsonValue];

/** 是否是 JSON 对象（而非数组 / null） */
export function isJsonObject(value: JsonValue): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
