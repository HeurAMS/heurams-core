/**
 * Electron（电子）—— 算法状态粒子
 *
 * 包一条 algodata 记录（`algodata[ident]`，形如 `{"SM-2": {...}}`），把
 * "什么时候到期、下次间隔多久、评分后怎么迭代" 全部委托给注入的
 * {@link Algorithm}。Electron 自己**不实现任何算法**，只做三件事：
 *
 * 1. 维护 algodata 引用的写穿语义（算法更新直接回写共享的 algodata 对象）；
 * 2. 给上层（Atom / reactor）提供稳定的小接口；
 * 3. 提供零映射的 `snapshot()` / `fromSnapshot()`。
 *
 * 与经典 Python 实现的差异：已有但校验失败的算法数据**不再静默重置**，而是抛
 * {@link ParticleError}（避免悄悄丢状态）；字段缺失时才用算法 defaults 补齐。
 *
 * @module
 */

import { isJsonObject, type JsonObject } from "../../core/mod.ts";
import {
  type Clock,
  type Daystamp,
  ParticleError,
  type Rating,
  type Timestamp,
} from "./types.ts";

/** 单个算法在 algodata 里持有的那段数据（形状由算法定义） */
export type AlgorithmData = JsonObject;

/**
 * 算法端口
 *
 * 与经典 `BaseAlgorithm` 的接口一一对应，但去掉全局注册表：由调用方注入实例。
 */
export interface Algorithm {
  /** 算法名，同时是 algodata 里的键（如 "SM-2"） */
  readonly name: string;
  /** 生成新记录的默认值（含公共字段） */
  defaults(clock: Clock): AlgorithmData;
  /** 校验已有记录是否完整可读 */
  checkIntegrity(data: AlgorithmData): boolean;
  /** 根据评分迭代状态，返回新记录（不修改入参） */
  revise(
    data: AlgorithmData,
    rating: Rating,
    clock: Clock,
    isNewActivation: boolean,
  ): AlgorithmData;
  /** 是否到期 */
  isDue(data: AlgorithmData, clock: Clock): boolean;
  /** 下次复习日戳，-1 表示无计划 */
  nextDate(data: AlgorithmData): Daystamp;
  /** 展示用评分信息（如 "EF: 2.50"） */
  getRating(data: AlgorithmData): string;
}

/** Electron 构造选项 */
export interface ElectronOptions {
  clock: Clock;
  algorithm: Algorithm;
}

/** Electron 的可导出快照（algodata 引用，零映射） */
export type ElectronSnapshot = {
  ident: string;
  algorithm: string;
  algodata: JsonObject;
};

/** 激活标志同时兼容旧数据的 0/1 与新数据的 boolean */
function isActivatedFlag(value: unknown): boolean {
  return value === 1 || value === true;
}

/** 从算法数据里读数字字段；缺失/类型不对直接报错，不静默给默认值 */
function numberField(
  data: JsonObject,
  key: string,
  context: string,
): number {
  const value = data[key];
  if (typeof value !== "number") {
    throw new ParticleError(`${context} 缺少数字字段 "${key}"`);
  }
  return value;
}

/** 算法状态粒子 */
export class Electron {
  /** 记忆单元标识 */
  readonly ident: string;
  /** 共享的 algodata 记录引用（写穿；唯一可变状态就在这里） */
  readonly algodata: JsonObject;
  /** 注入的算法实现 */
  readonly algorithm: Algorithm;
  readonly #clock: Clock;

  constructor(ident: string, algodata: JsonObject, options: ElectronOptions) {
    this.ident = ident;
    this.algodata = algodata;
    this.algorithm = options.algorithm;
    this.#clock = options.clock;

    const algorithmName = this.algorithm.name;
    const existing = algodata[algorithmName];
    if (existing === undefined) {
      // 首次见到该算法：补默认值（旧实现也这么做，写入共享 algodata）
      algodata[algorithmName] = this.algorithm.defaults(this.#clock);
    } else if (
      !isJsonObject(existing) ||
      !this.algorithm.checkIntegrity(existing)
    ) {
      throw new ParticleError(
        `算法数据不完整: ident=${ident}, algorithm=${algorithmName}`,
      );
    }
  }

  /** 算法名（algodata 里的键） */
  get algorithmName(): string {
    return this.algorithm.name;
  }

  /** 当前算法数据（只读访问用；修改请走 revise） */
  get data(): JsonObject {
    const data = this.algodata[this.algorithm.name];
    if (!isJsonObject(data)) {
      throw new ParticleError(
        `算法数据丢失: ident=${this.ident}, algorithm=${this.algorithm.name}`,
      );
    }
    return data;
  }

  /** 是否已激活 */
  isActivated(): boolean {
    return isActivatedFlag(this.data["is_activated"]);
  }

  /** 标记为已激活（同时记录 last_modify） */
  activate(): void {
    const data = this.data;
    data["is_activated"] = 1;
    data["last_modify"] = this.#clock.timestamp();
  }

  /** 是否到期：已激活且算法认为到期 */
  isDue(): boolean {
    return this.isActivated() && this.algorithm.isDue(this.data, this.#clock);
  }

  /** 复习次数；`real = true` 取累计次数（含重学） */
  rept(real = false): number {
    return numberField(
      this.data,
      real ? "real_rept" : "rept",
      `Electron(ident=${this.ident})`,
    );
  }

  /** 展示用评分信息 */
  rating(): string {
    return this.algorithm.getRating(this.data);
  }

  /** 下次复习日戳 */
  nextDate(): Daystamp {
    return this.algorithm.nextDate(this.data);
  }

  /** 上次复习日戳 */
  lastDate(): Daystamp {
    return numberField(this.data, "last_date", `Electron(ident=${this.ident})`);
  }

  /** 最后修改的 UNIX 秒 */
  lastModified(): Timestamp {
    return numberField(
      this.data,
      "last_modify",
      `Electron(ident=${this.ident})`,
    );
  }

  /**
   * 用一次评分迭代状态；结果直接写回共享 algodata
   *
   * @param rating 0–5 的评分
   * @param isNewActivation 是否首次激活（决定算法是否重置部分状态）
   */
  revise(rating: Rating, isNewActivation: boolean): void {
    const next = this.algorithm.revise(
      this.data,
      rating,
      this.#clock,
      isNewActivation,
    );
    if (!isJsonObject(next)) {
      throw new ParticleError(
        `算法 ${this.algorithm.name} 的 revise 返回值必须是对象`,
      );
    }
    this.algodata[this.algorithm.name] = next;
  }

  /** 导出快照：algodata 引用 + 算法名，零拷贝 */
  snapshot(): ElectronSnapshot {
    return {
      ident: this.ident,
      algorithm: this.algorithm.name,
      algodata: this.algodata,
    };
  }

  /** 从快照重建；算法实例必须与快照记录一致 */
  static fromSnapshot(
    snapshot: ElectronSnapshot,
    options: ElectronOptions,
  ): Electron {
    if (snapshot.algorithm !== options.algorithm.name) {
      throw new ParticleError(
        `快照算法(${snapshot.algorithm}) 与注入算法(${options.algorithm.name}) 不一致`,
      );
    }
    return new Electron(snapshot.ident, snapshot.algodata, options);
  }
}
