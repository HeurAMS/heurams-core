/**
 * 学习状态机的公共类型与快照
 *
 * 快照全部是纯 `JsonValue`（引用级拼装），可以直接走 core/json_codec：
 * 中断后把 `LearningMachine.snapshot()` 编码存下来，恢复时重新组装 particles
 * 再 `LearningMachine.fromSnapshot()` 即可继续。
 *
 * @module
 */

import type { AtomRuntime } from "../models/particles/mod.ts";
import type { PuzzleInstance } from "../puzzles/ir.ts";
import type {
  ExpanderStateType,
  ProcessionStateType,
  RouterStateType,
} from "./states.ts";

/** 一处谜题计划（展开后的最小执行信息） */
export type PuzzlePlan = {
  /** 谜题类型/程序名（legacy 为 `__origin__`，Lisp 为 puzzle 名） */
  puzzleType: string;
  /** 谜题别名（轨道 routes 里的键） */
  alia: string;
};

/** 回溯模式展示的识别题 */
export const RECOGNITION_PLAN: PuzzlePlan = {
  puzzleType: "recognition",
  alia: "Recognition",
};

/** Expander 的可导出快照 */
export type ExpanderSnapshot = {
  atom: string;
  route: RouterStateType;
  puzzles: PuzzlePlan[];
  cursor: number;
  minRatings: number[];
  state: ExpanderStateType;
};

/** Procession 的可导出快照 */
export type ProcessionSnapshot = {
  route: RouterStateType;
  name: string;
  cursor: number;
  state: ProcessionStateType;
  atoms: string[];
};

/** Router 的可导出快照 */
export type RouterSnapshot = {
  state: RouterStateType;
  finalized: boolean;
  atoms: string[];
  processions: ProcessionSnapshot[];
};

/** 学习机快照：中断恢复的全部机器状态 */
export type MachineSnapshot = {
  formatVersion: 1;
  router: RouterSnapshot;
  position: {
    /** 当前队列下标；-1 表示已结束 */
    procession: number;
    atom: string | null;
    expander: ExpanderSnapshot | null;
    /**
     * 当前谜题实例（物化后的 IR）
     *
     * 存在快照里而不是恢复时重新生成：题面/选项顺序/挖空位置必须和中断前完全一致。
     * 旧快照可能没有该字段（undefined），恢复时会按 seed 重新物化。
     *
     * 题面自带 `materializerVersion`；恢复时版本不是当前值（含旧快照的
     * undefined）会按 `(seed, 题 id)` 确定性重建题面而不是继续渲染旧语义。
     */
    puzzle?: PuzzleInstance | null;
  };
  /** 每个原子的瞬态 runtime（locked / minRate / newActivation） */
  runtime: Record<string, AtomRuntime>;
  /**
   * 仓库内容指纹（可选，由 repo 层传入）
   *
   * 机器层不依赖 repo 层，只把它当不透明字符串原样保存；恢复时由 repo/session
   * 层对比仓库的 `contentHash`，防止换了仓库还套旧进度。
   */
  repoContentHash: string | null;
  /**
   * 会话随机种子
   *
   * 旧快照可能没有；恢复时生成一个新 seed。谜题物化的随机由 (seed, 题 id) 派生，
   * 当前题实例本身也在 position.puzzle 里冻结，所以恢复不受影响。
   */
  seed?: string;
};

/** 机器层错误（快照不一致、状态非法等） */
export class MachineError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "MachineError";
  }
}
