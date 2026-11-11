/**
 * 谜题 IR / 物化 / 判分
 *
 * - `ir.ts`：IR v1 契约（UI 只依赖它）；
 * - `materialize.ts`：把 legacy/Lisp 定义物化成 PuzzleInstance；
 * - `grade.ts`：core 权威判分；
 * - `library.ts` / `rng.ts`：Lisp 谜题库与确定性随机。
 * @module
 */

export * from "./ir.ts";
export * from "./grade.ts";
export * from "./rng.ts";
export * from "./library.ts";
export * from "./materialize.ts";
export * from "./legacy.ts";
export * from "./lisp.ts";
