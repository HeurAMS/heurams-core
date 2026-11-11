/**
 * Puzzle IR 的 TUI 参考前端
 *
 * 一个通用的 IR v1 前端：只解析 `view` 抽象组件树，不执行 Lisp、不针对任何
 * 具体题型写死；只新增视图组合的题型无需修改本目录。
 *
 * ```ts
 * import { DenoTerminal, runPuzzleTui } from "./tui/mod.ts";
 *
 * const result = await runPuzzleTui(instance, {
 *   terminal: new DenoTerminal(),
 *   title: "cngk-t · u/xxx · quick_review",
 * });
 * if (!result.aborted) machine.reportInteraction(result.interaction);
 * ```
 *
 * @module
 */

export * from "./terminal.ts";
export * from "./render.ts";
export * from "./controller.ts";
