/**
 * Router —— 全局阶段路由器
 *
 * 按"新/旧原子"切出三层队列（初始复习 / 新记忆 / 总体复习），并把当前阶段同步到
 * `state`。全部队列走完后执行一次最终收尾：锁定并 `revise()` 所有原子。
 *
 * 收尾是**幂等**的（快照恢复后重复调用不会二次评分），这是可中断恢复的前提之一。
 * @module
 */

import type { SchedulableAtom } from "../models/particles/mod.ts";
import { Procession } from "./procession.ts";
import {
  ProcessionState,
  RouterState,
  type RouterStateType,
} from "./states.ts";
import {
  MachineError,
  type ProcessionSnapshot,
  type RouterSnapshot,
} from "./types.ts";

/** 全局阶段路由器 */
export class Router {
  readonly atoms: SchedulableAtom[];
  readonly processions: Procession[];
  state: RouterStateType;
  #finalized: boolean;

  private constructor(
    atoms: SchedulableAtom[],
    processions: Procession[],
    state: RouterStateType,
    finalized: boolean,
  ) {
    this.atoms = atoms;
    this.processions = processions;
    this.state = state;
    this.#finalized = finalized;
  }

  /** 按新/旧原子构造三层队列（与经典实现一致） */
  static create(atoms: readonly SchedulableAtom[]): Router {
    const all = [...atoms];
    const newAtoms = all.filter((atom) => !atom.isActivated());
    const oldAtoms = all.filter((atom) => atom.isActivated());

    const processions: Procession[] = [];
    if (oldAtoms.length > 0) {
      processions.push(
        Procession.create(oldAtoms, RouterState.QUICK_REVIEW, "初始复习"),
      );
    }
    if (newAtoms.length > 0) {
      processions.push(
        Procession.create(newAtoms, RouterState.RECOGNITION, "新记忆"),
      );
    }
    if (all.length > 0) {
      processions.push(
        Procession.create([...all], RouterState.FINAL_REVIEW, "总体复习"),
      );
    }
    return new Router(all, processions, RouterState.UNSURE, false);
  }

  /** 从快照恢复；原子由调用方按 ident 提供 */
  static fromSnapshot(
    snapshot: RouterSnapshot,
    atomsById: ReadonlyMap<string, SchedulableAtom>,
  ): Router {
    if (!Array.isArray(snapshot.atoms)) {
      throw new MachineError("Router 快照缺少 atoms");
    }
    if (!Array.isArray(snapshot.processions)) {
      throw new MachineError("Router 快照缺少 processions");
    }

    const atoms = snapshot.atoms.map((ident) => {
      if (typeof ident !== "string") {
        throw new MachineError("Router 快照里的原子 ident 必须是字符串");
      }
      const atom = atomsById.get(ident);
      if (atom === undefined) {
        throw new MachineError(`Router 快照引用了不存在的原子: ${ident}`);
      }
      return atom;
    });

    const router = new Router(atoms, [], snapshot.state, snapshot.finalized);
    for (const processionSnapshot of snapshot.processions) {
      router.processions.push(
        restoreProcession(processionSnapshot, atomsById),
      );
    }
    return router;
  }

  /**
   * 当前未完成的队列；全部完成时执行一次最终收尾并返回 null
   *
   * 注意：与经典实现不同，这里保证最终 revise 只发生一次。
   */
  currentProcession(): Procession | null {
    for (const procession of this.processions) {
      if (procession.state !== ProcessionState.FINISHED) {
        this.state = procession.route;
        return procession;
      }
    }

    this.#finalize();
    return null;
  }

  /** 所有队列是否已结束（最终收尾之后） */
  get isFinished(): boolean {
    return this.#finalized;
  }

  /** 是否已经执行过最终收尾 */
  get finalized(): boolean {
    return this.#finalized;
  }

  /** 导出快照（原子只存 ident） */
  snapshot(): RouterSnapshot {
    return {
      state: this.state,
      finalized: this.#finalized,
      atoms: this.atoms.map((atom) => atom.ident),
      processions: this.processions.map((procession) => procession.snapshot()),
    };
  }

  /** 最终收尾：锁定 + 评分全部原子；幂等 */
  #finalize(): void {
    if (this.#finalized) return;
    this.state = RouterState.FINISHED;
    for (const atom of this.atoms) {
      atom.lock(true);
      atom.revise();
    }
    this.#finalized = true;
  }
}

/** 恢复单个队列：把 ident 列表解析回原子引用 */
function restoreProcession(
  snapshot: ProcessionSnapshot,
  atomsById: ReadonlyMap<string, SchedulableAtom>,
): Procession {
  if (!Array.isArray(snapshot.atoms)) {
    throw new MachineError(`队列 ${snapshot.name} 快照缺少 atoms`);
  }
  const atoms = snapshot.atoms.map((ident) => {
    if (typeof ident !== "string") {
      throw new MachineError(`队列 ${snapshot.name} 的原子 ident 必须是字符串`);
    }
    const atom = atomsById.get(ident);
    if (atom === undefined) {
      throw new MachineError(
        `队列 ${snapshot.name} 引用了不存在的原子: ${ident}`,
      );
    }
    return atom;
  });
  return Procession.fromSnapshot(snapshot, atoms);
}
