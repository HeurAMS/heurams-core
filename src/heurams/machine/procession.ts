/**
 * Procession —— 单阶段队列
 *
 * 持有一个顺序的原子列表 + 游标；回忆失败的原子会被 append 回队尾（同一轮稍后重来）。
 * 快照只存 ident 列表，恢复时由调用方按 ident 重新绑定运行时原子对象。
 * @module
 */

import type { SchedulableAtom } from "../models/particles/mod.ts";
import {
  ProcessionState,
  type ProcessionStateType,
  type RouterStateType,
} from "./states.ts";
import { MachineError, type ProcessionSnapshot } from "./types.ts";

/** 单阶段队列 */
export class Procession {
  readonly atoms: SchedulableAtom[];
  readonly route: RouterStateType;
  readonly name: string;
  cursor: number;
  state: ProcessionStateType;

  private constructor(
    atoms: SchedulableAtom[],
    route: RouterStateType,
    name: string,
    cursor: number,
    state: ProcessionStateType,
  ) {
    this.atoms = atoms;
    this.route = route;
    this.name = name;
    this.cursor = cursor;
    this.state = state;
  }

  /** 创建队列（不复制 atoms 引用） */
  static create(
    atoms: SchedulableAtom[],
    route: RouterStateType,
    name = "",
  ): Procession {
    return new Procession(
      atoms,
      route,
      name,
      0,
      ProcessionState.ACTIVE,
    );
  }

  /** 从快照恢复；atoms 由调用方按 ident 绑定 */
  static fromSnapshot(
    snapshot: ProcessionSnapshot,
    atoms: SchedulableAtom[],
  ): Procession {
    if (!Number.isInteger(snapshot.cursor) || snapshot.cursor < 0) {
      throw new MachineError(`Procession 快照游标非法: ${snapshot.cursor}`);
    }
    if (
      snapshot.state !== ProcessionState.ACTIVE &&
      snapshot.state !== ProcessionState.FINISHED
    ) {
      throw new MachineError(
        `Procession 快照状态非法: ${String(snapshot.state)}`,
      );
    }
    return new Procession(
      atoms,
      snapshot.route,
      snapshot.name,
      snapshot.cursor,
      snapshot.state,
    );
  }

  /** 当前原子；游标越界返回 null */
  get currentAtom(): SchedulableAtom | null {
    return this.atoms[this.cursor] ?? null;
  }

  /** 剩余原子数（含当前） */
  get remaining(): number {
    return Math.max(0, this.atoms.length - this.cursor);
  }

  /** 队列总长度（会因 append 增长） */
  get totalLength(): number {
    return this.atoms.length;
  }

  /** 是否已走完 */
  get isFinished(): boolean {
    return this.state === ProcessionState.FINISHED;
  }

  /**
   * 游标前进；越过队尾进入 finished
   *
   * @returns 是否仍在进行中
   */
  forward(step = 1): boolean {
    this.cursor += step;
    if (this.cursor >= this.atoms.length) {
      this.state = ProcessionState.FINISHED;
      return false;
    }
    this.state = ProcessionState.ACTIVE;
    return true;
  }

  /** 把回忆失败的原子追加到队尾；默认追加当前原子 */
  append(atom?: SchedulableAtom): void {
    const target = atom ?? this.currentAtom;
    if (target === null) return;
    const last = this.atoms[this.atoms.length - 1];
    if (this.atoms.length <= 1 || last !== target) {
      this.atoms.push(target);
    }
  }

  /** 导出快照（原子只存 ident） */
  snapshot(): ProcessionSnapshot {
    return {
      route: this.route,
      name: this.name,
      cursor: this.cursor,
      state: this.state,
      atoms: this.atoms.map((atom) => atom.ident),
    };
  }
}
