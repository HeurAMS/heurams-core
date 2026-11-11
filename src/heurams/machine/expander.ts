/**
 * Expander —— 单原子的谜题展开器（exammode → retronly）
 *
 * 按原子的轨道策略把"这个原子这轮要出哪些谜题"一次性展开成 {@link PuzzlePlan} 列表，
 * 然后逐题前进；全部答完后进入 retronly（回溯）阶段，由上层用整轮最低分决定原子质量。
 *
 * 与经典的差异：展开结果、游标、每题最低分、状态全部进快照，所以中断恢复后
 * **不会重新随机展开**（保证同一轮谜题序列不变）；随机源只在创建时用一次。
 * @module
 */

import { isJsonObject } from "../core/mod.ts";
import type { SchedulableAtom } from "../models/particles/mod.ts";
import {
  ExpanderState,
  type ExpanderStateType,
  type RouterStateType,
} from "./states.ts";
import {
  type ExpanderSnapshot,
  MachineError,
  type PuzzlePlan,
  RECOGNITION_PLAN,
} from "./types.ts";

/** 按轨道策略展开谜题计划：整数部分强制重复，小数部分按概率出现 */
function expandPlan(
  atom: SchedulableAtom,
  route: RouterStateType,
  random: () => number,
): PuzzlePlan[] {
  const plans: PuzzlePlan[] = [];
  if (route === "finished") return plans;

  const schedule = atom.orbital.routes[route];
  if (schedule === undefined) return plans;

  for (const [alia, possibilityRaw] of schedule) {
    let possibility = Number(possibilityRaw);
    if (Number.isNaN(possibility)) possibility = 0;

    // 整数部分 = 强制重复次数
    while (possibility > 1) {
      pushPlan(plans, atom, alia);
      possibility -= 1;
    }
    // 小数部分 = 出现概率（与经典实现一样包含 `random() <= 0` 的边界）
    if (random() <= possibility) pushPlan(plans, atom, alia);
  }
  return plans;
}

/**
 * 追加一个谜题计划
 *
 * 支持两种定义：
 * - legacy 表：取 `__origin__` 作为 puzzleType；
 * - Lisp 引用：字符串直接作为 puzzle 名（typedef 只引用 repo/puzzles/<name>.lisp）。
 *
 * 缺失定义时跳过（与经典实现一致，避免出无法物化的题）。
 */
function pushPlan(
  plans: PuzzlePlan[],
  atom: SchedulableAtom,
  alia: string,
): void {
  const definition = atom.puzzlesConfig[alia];

  if (isJsonObject(definition)) {
    const origin = definition["__origin__"];
    plans.push({
      puzzleType: typeof origin === "string" ? origin : alia,
      alia,
    });
    return;
  }

  if (typeof definition === "string" && definition.length > 0) {
    plans.push({ puzzleType: definition, alia });
  }
}

/** 单个原子的谜题序列状态机 */
export class Expander {
  readonly atom: SchedulableAtom;
  readonly route: RouterStateType;
  /** 展开后的谜题计划（快照后不变） */
  readonly puzzles: PuzzlePlan[];
  /** 每题的最低评分，初始 Infinity */
  readonly minRatings: number[];
  cursor: number;
  state: ExpanderStateType;

  private constructor(
    atom: SchedulableAtom,
    route: RouterStateType,
    puzzles: PuzzlePlan[],
    minRatings: number[],
    cursor: number,
    state: ExpanderStateType,
  ) {
    this.atom = atom;
    this.route = route;
    this.puzzles = puzzles;
    this.minRatings = minRatings;
    this.cursor = cursor;
    this.state = state;
  }

  /** 创建并展开一个原子的谜题序列 */
  static create(
    atom: SchedulableAtom,
    route: RouterStateType,
    random: () => number = Math.random,
  ): Expander {
    const puzzles = expandPlan(atom, route, random);
    return new Expander(
      atom,
      route,
      puzzles,
      puzzles.map(() => Number.POSITIVE_INFINITY),
      0,
      ExpanderState.EXAMMODE,
    );
  }

  /** 从快照恢复（不重新展开、不消耗随机源） */
  static fromSnapshot(
    atom: SchedulableAtom,
    snapshot: ExpanderSnapshot,
  ): Expander {
    if (snapshot.atom !== atom.ident) {
      throw new MachineError(
        `Expander 快照原子(${snapshot.atom}) 与传入原子(${atom.ident}) 不一致`,
      );
    }
    if (
      !Array.isArray(snapshot.puzzles) || !Array.isArray(snapshot.minRatings)
    ) {
      throw new MachineError("Expander 快照缺少 puzzles/minRatings");
    }
    if (snapshot.puzzles.length !== snapshot.minRatings.length) {
      throw new MachineError(
        `Expander 快照长度不一致: puzzles=${snapshot.puzzles.length}, minRatings=${snapshot.minRatings.length}`,
      );
    }
    if (!Number.isInteger(snapshot.cursor) || snapshot.cursor < 0) {
      throw new MachineError(`Expander 快照游标非法: ${snapshot.cursor}`);
    }
    if (
      snapshot.state !== ExpanderState.EXAMMODE &&
      snapshot.state !== ExpanderState.RETRONLY
    ) {
      throw new MachineError(
        `Expander 快照状态非法: ${String(snapshot.state)}`,
      );
    }

    const puzzles: PuzzlePlan[] = snapshot.puzzles.map((plan) => {
      if (
        !isJsonObject(plan) || typeof plan["alia"] !== "string" ||
        typeof plan["puzzleType"] !== "string"
      ) {
        throw new MachineError("Expander 快照里的谜题计划格式非法");
      }
      return {
        puzzleType: plan["puzzleType"] as string,
        alia: plan["alia"] as string,
      };
    });
    const minRatings = snapshot.minRatings.map((rating) => {
      if (typeof rating !== "number") {
        throw new MachineError("Expander 快照里的评分不是数字");
      }
      return rating;
    });

    return new Expander(
      atom,
      snapshot.route,
      puzzles,
      minRatings,
      snapshot.cursor,
      snapshot.state,
    );
  }

  /** 当前谜题：回溯模式固定返回识别题，exam 模式取游标处（越界时兜底） */
  get currentPuzzle(): PuzzlePlan {
    if (this.state === ExpanderState.RETRONLY) return RECOGNITION_PLAN;
    return this.puzzles[this.cursor] ?? RECOGNITION_PLAN;
  }

  /** 报告当前谜题的评分（同一题取历史最低分） */
  report(rating: number): void {
    if (this.puzzles.length === 0) return;
    if (this.cursor < 0 || this.cursor >= this.minRatings.length) return;
    this.minRatings[this.cursor] = Math.min(
      rating,
      this.minRatings[this.cursor],
    );
  }

  /**
   * 前进；走完最后一个谜题时进入 retronly
   *
   * 注意：这里只切状态，不负责"收尾原子"——那由机器层在观察到 retronly 后处理。
   */
  forward(step = 1): void {
    this.cursor += step;
    if (this.cursor >= this.puzzles.length) {
      if (this.state !== ExpanderState.RETRONLY) {
        this.state = ExpanderState.RETRONLY;
      }
    }
  }

  /** 本轮质量：所有谜题的最低分；只在 retronly 可用 */
  get quality(): number {
    if (this.state !== ExpanderState.RETRONLY) {
      throw new MachineError("quality 只在 retronly 状态可用");
    }
    if (this.minRatings.length === 0) return 5;
    return Math.min(5, ...this.minRatings);
  }

  /** 谜题是否都答完了 */
  get isFinishedPuzzles(): boolean {
    return this.state === ExpanderState.RETRONLY;
  }

  /** 导出快照（全部是 JsonValue，可直接进 codec） */
  snapshot(): ExpanderSnapshot {
    return {
      atom: this.atom.ident,
      route: this.route,
      puzzles: this.puzzles.map((plan) => ({ ...plan })),
      cursor: this.cursor,
      minRatings: [...this.minRatings],
      state: this.state,
    };
  }
}
