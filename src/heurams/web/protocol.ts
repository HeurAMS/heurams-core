/**
 * Web IR 渲染器 ↔ Deno 服务端的协议
 *
 * 浏览器只拿 `PuzzleInstance`（IR）和 `PuzzleOutcome`；不执行 Lisp、不加载 repo/algodata。
 * 这个文件是可同时被浏览器 bundle 和 Deno 服务端 import 的纯类型/常量模块。
 * @module
 */

import type {
  PuzzleInstance,
  PuzzleInteraction,
  PuzzleOutcome,
} from "../puzzles/ir.ts";

/** 页面顶部展示的进度 */
export interface WebProgress {
  atom: string | null;
  phase: string;
  puzzleIndex: number;
  puzzleCount: number;
}

/** 当前页面状态 */
export interface WebPuzzleState {
  /** 当前谜题 IR；finished 时为 null */
  instance: PuzzleInstance | null;
  /** 顶部标题（repo/atom/阶段） */
  title: string;
  finished: boolean;
  progress: WebProgress;
}

/** 提交交互后的结果 + 服务端已推进到的新状态 */
export interface WebInteractionResponse {
  outcome: PuzzleOutcome;
  state: WebPuzzleState;
}

/** 服务端会话控制器（仅服务端使用；浏览器不 import 实现） */
export interface WebSessionController {
  state(): WebPuzzleState;
  submit(interaction: PuzzleInteraction): WebInteractionResponse;
  reset(): Promise<WebPuzzleState>;
}

/** API 错误响应 */
export interface WebErrorResponse {
  error: string;
}

/** API 路径 */
export const WEB_API = {
  state: "/api/state",
  interaction: "/api/interaction",
  reset: "/api/reset",
} as const;
