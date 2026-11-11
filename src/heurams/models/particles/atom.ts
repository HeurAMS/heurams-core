/**
 * Atom（原子）—— 运行时组装体
 *
 * 把内容 (Nucleon)、算法状态 (Electron)、策略 (Orbital) 组装成调度层可以直接
 * 操作的对象；自己只维护会话内的瞬态 runtime（locked / minRate / newActivation）。
 *
 * 生命周期与写模型：
 *
 * - 内容与策略只读；
 * - algodata 是唯一可变状态，Electron 直接写穿共享记录；
 * - runtime 是会话瞬态，不参与持久化（但可以进快照方便回放/调试）。
 *
 * 导出：`snapshot()` 只返回纯 `JsonValue` 引用（payload/common、algodata、orbital、
 * runtime），零映射，可以直接交给 core/json_codec。导入时用 `Atom.fromSnapshot()`
 * 重新展开内容、重新绑定算法与时钟。
 *
 * @module
 */

import type { JsonObject } from "../../core/mod.ts";
import { type Algorithm, Electron, type ElectronOptions } from "./electron.ts";
import {
  type ContentExpander,
  Nucleon,
  type NucleonOptions,
} from "./nucleon.ts";
import {
  type AtomRuntime,
  type Clock,
  type Orbital,
  ParticleError,
  type Rating,
  type SchedulableAtom,
} from "./types.ts";

/** Atom 的可导出快照（纯 JsonValue，零映射） */
export type AtomSnapshot = {
  ident: string;
  nucleon: {
    payload: JsonObject;
    common: JsonObject;
  };
  electron: {
    algorithm: string;
    algodata: JsonObject;
  };
  orbital: Orbital;
  runtime: AtomRuntime;
};

/** 从仓库数据组装一个 Atom 所需的输入（repo 层负责喂数据） */
export type AtomSource = {
  ident: string;
  payload: JsonObject;
  common: JsonObject;
  algodata: JsonObject;
  orbital: Orbital;
  /** 使用哪个算法（来自 repo 配置） */
  algorithm: string;
};

/** 组装/恢复 Atom 的注入依赖 */
export interface AtomDeps {
  clock: Clock;
  /** 算法表：repo 配置决定用哪一个，这里显式注入 */
  algorithms: ReadonlyMap<string, Algorithm>;
  /** 内容展开器（缺省恒等；未来接 Lispite） */
  expander?: ContentExpander;
  /** 谜题默认值（来自配置） */
  puzzleDefaults?: JsonObject;
}

/** 运行时原子 */
export class Atom implements SchedulableAtom {
  readonly ident: string;
  readonly nucleon: Nucleon;
  readonly electron: Electron;
  readonly orbital: Orbital;
  readonly runtime: AtomRuntime;

  constructor(nucleon: Nucleon, electron: Electron, orbital: Orbital) {
    if (nucleon.ident !== electron.ident) {
      throw new ParticleError(
        `粒子标识不一致: nucleon=${nucleon.ident}, electron=${electron.ident}`,
      );
    }
    this.ident = nucleon.ident;
    this.nucleon = nucleon;
    this.electron = electron;
    this.orbital = orbital;
    this.runtime = {
      locked: false,
      minRate: Number.POSITIVE_INFINITY,
      newActivation: !electron.isActivated(),
    };
  }

  /** 内容里的谜题定义表 */
  get puzzlesConfig(): JsonObject {
    return this.nucleon.puzzles;
  }

  /** 展开后的内容（只读） */
  get content(): JsonObject {
    return this.nucleon.data;
  }

  /** 是否已激活 */
  isActivated(): boolean {
    return this.electron.isActivated();
  }

  /**
   * 标记激活（algodata 写穿）
   *
   * 注意：**不清除** `runtime.newActivation`——它记录的是"这次会话开始时该原子
   * 还未激活"，要留到 `revise()` 时传给算法做首次激活重置；`revise()` 消费后清零。
   */
  activate(): void {
    this.electron.activate();
  }

  /** 是否到期 */
  isDue(): boolean {
    return this.electron.isDue();
  }

  /** 读取或设置锁定状态；无参时返回当前状态 */
  lock(locked?: boolean): boolean {
    if (locked === undefined) return this.runtime.locked;
    this.runtime.locked = locked;
    return locked;
  }

  /** 记录会话中的最低评分 */
  minimize(rating: number): void {
    this.runtime.minRate = Math.min(rating, this.runtime.minRate);
  }

  /**
   * 应用会话最低评分到算法
   *
   * 只有 `locked` 且 minRate 有限（至少评过一次）才生效；评分四舍五入并夹到 0–5。
   * 与经典实现一致：这一步就是"会话结束统一回写 algodata"的裁决点。
   */
  revise(): void {
    if (!this.runtime.locked) return;
    if (!Number.isFinite(this.runtime.minRate)) return;

    const rating = Math.round(
      Math.max(0, Math.min(5, this.runtime.minRate)),
    ) as Rating;
    this.electron.revise(rating, this.runtime.newActivation);
    this.runtime.newActivation = false;
  }

  /** 导出快照：全部是引用/浅拷贝，零映射成本 */
  snapshot(): AtomSnapshot {
    return {
      ident: this.ident,
      nucleon: this.nucleon.snapshot(),
      electron: this.electron.snapshot(),
      orbital: this.orbital,
      runtime: { ...this.runtime },
    };
  }

  /** 从快照恢复：重新展开内容、重新绑定算法与时钟 */
  static fromSnapshot(snapshot: AtomSnapshot, deps: AtomDeps): Atom {
    const algorithm = requireAlgorithm(snapshot.electron.algorithm, deps);
    const nucleonOptions: NucleonOptions = {
      expander: deps.expander,
      puzzleDefaults: deps.puzzleDefaults,
    };
    const electronOptions: ElectronOptions = {
      clock: deps.clock,
      algorithm,
    };

    const atom = new Atom(
      Nucleon.fromSnapshot(
        { ident: snapshot.ident, ...snapshot.nucleon },
        nucleonOptions,
      ),
      Electron.fromSnapshot(
        { ident: snapshot.ident, ...snapshot.electron },
        electronOptions,
      ),
      snapshot.orbital,
    );
    atom.runtime.locked = snapshot.runtime.locked;
    atom.runtime.minRate = snapshot.runtime.minRate;
    atom.runtime.newActivation = snapshot.runtime.newActivation;
    return atom;
  }
}

/**
 * 从仓库数据组装一个运行时 Atom
 *
 * 这就是 repo → 运行时对象的那一步：repo 层只提供纯数据 + 配置好的算法名，
 * 这里负责构造三个粒子并校验不变量。
 */
export function assembleAtom(source: AtomSource, deps: AtomDeps): Atom {
  const algorithm = requireAlgorithm(source.algorithm, deps);
  const nucleonOptions: NucleonOptions = {
    expander: deps.expander,
    puzzleDefaults: deps.puzzleDefaults,
  };

  return new Atom(
    new Nucleon(source.ident, source.payload, source.common, nucleonOptions),
    new Electron(source.ident, source.algodata, {
      clock: deps.clock,
      algorithm,
    }),
    source.orbital,
  );
}

/** 从依赖里取算法；找不到直接报错，不猜默认算法 */
function requireAlgorithm(name: string, deps: AtomDeps): Algorithm {
  const algorithm = deps.algorithms.get(name);
  if (algorithm === undefined) {
    throw new ParticleError(`未注入算法: ${name}`);
  }
  return algorithm;
}
