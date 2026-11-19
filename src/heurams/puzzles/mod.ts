/**
 * 谜题 IR / 物化 / 判分
 *
 * - `ir.ts`：IR v1 契约（UI 只依赖它）与 `materializerVersion` 语义版本；
 * - `bank.ts`：cloze 词库（bank）的跨前端共享语义（单空回退/占用按值次数）；
 * - `materialize.ts`：把 legacy/Lisp 定义物化成 PuzzleInstance；
 * - `grade.ts`：core 权威判分；
 * - `library.ts` / `rng.ts`：Lisp 谜题库与确定性随机；
 * - `conformance/`：真实 IR fixture 与 TUI/Web 跨前端断言。
 * @module
 */

export * from "./ir.ts";
export * from "./bank.ts";
export * from "./grade.ts";
export * from "./rng.ts";
export * from "./library.ts";
export * from "./materialize.ts";
export * from "./legacy.ts";
export * from "./lisp.ts";
