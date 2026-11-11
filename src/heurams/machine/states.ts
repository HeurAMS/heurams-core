/**
 * 三层学习状态机的状态常量
 *
 * 与经典 Python/TS 实现保持同样的字符串值（`quick_review` 等），便于数据/日志兼容。
 * @module
 */

/** 路由器状态：全局复习阶段 */
export const RouterState = {
  UNSURE: "unsure",
  QUICK_REVIEW: "quick_review",
  RECOGNITION: "recognition",
  FINAL_REVIEW: "final_review",
  FINISHED: "finished",
} as const;

export type RouterStateType = typeof RouterState[keyof typeof RouterState];

/** 队列状态：单阶段进度 */
export const ProcessionState = {
  ACTIVE: "active",
  FINISHED: "finished",
} as const;

export type ProcessionStateType =
  typeof ProcessionState[keyof typeof ProcessionState];

/** 展开器状态：单原子谜题序列 */
export const ExpanderState = {
  EXAMMODE: "exammode",
  RETRONLY: "retronly",
} as const;

export type ExpanderStateType =
  typeof ExpanderState[keyof typeof ExpanderState];
