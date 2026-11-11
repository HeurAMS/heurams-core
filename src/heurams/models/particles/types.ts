/**
 * 运行时粒子 (particles) 的公共类型
 *
 * 设计原则（承接序列化讨论）：
 *
 * - **数据是纯 `JsonValue`**：内容、algodata、轨道都能直接进 core/json_codec，
 *   导出零映射；运行时对象只是薄包装 + 行为；
 * - **算法/时钟/模板引擎都注入**：particles 不 import 全局单例、不碰文件系统；
 * - 旧 Python/TS 数据里的字段名保持 snake_case（`is_activated` / `real_rept` …），
 *   这样能直接读经典 algodata，迁移时不用改写数据；
 * - 运行时对象本身不导出：导出走各对象的 `snapshot()`（见 atom.ts）。
 *
 * @module
 */

import type { JsonObject } from "../../core/mod.ts";

/** 评分（0–5 的整数） */
export type Rating = 0 | 1 | 2 | 3 | 4 | 5;

/** UNIX 秒（可带小数） */
export type Timestamp = number;

/** 日戳：自 1970-01-01 起的天数 */
export type Daystamp = number;

/** 时钟端口：显式注入，测试可固定 */
export interface Clock {
  /** 当前 UNIX 秒 */
  timestamp(): Timestamp;
  /** 当前日戳 */
  daystamp(): Daystamp;
}

/** 轨道中的一个谜题条目：[谜题别名, 概率系数] */
export type OrbitalRouteItem = [string, number];

/**
 * 轨道（策略）：阶段顺序 + 每阶段的谜题配方
 *
 * 整数部分 = 强制重复次数，小数部分 = 出现概率；与经典实现一致。
 */
export type Orbital = {
  schedule: string[];
  routes: Record<string, OrbitalRouteItem[]>;
};

/** 谜题定义（来自 typedef，形状由谜题实现决定） */
export type PuzzleDef = JsonObject;

/** Atom 的瞬态运行时标志（不持久化，导出时可忽略或保留） */
export type AtomRuntime = {
  locked: boolean;
  /** 会话中记录的最低评分；Infinity 表示尚未评分 */
  minRate: number;
  newActivation: boolean;
};

/**
 * 调度层（未来的 reactor/machine）需要的最小 Atom 接口
 *
 * particles 先把这个契约定下来，machine 层只依赖接口、不依赖具体类。
 */
export interface SchedulableAtom {
  readonly ident: string;
  /** 展开后的内容数据（谜题物化需要；也是 payload/nucleon 的来源） */
  readonly content: JsonObject;
  readonly orbital: Orbital;
  readonly puzzlesConfig: JsonObject;
  readonly runtime: AtomRuntime;
  isActivated(): boolean;
  activate(): void;
  /** 应用会话中的最低评分（仅在 locked 时生效） */
  revise(): void;
  /** 读取或设置锁定状态 */
  lock(locked?: boolean): boolean;
  /** 记录一次评分，取最小值 */
  minimize(rating: number): void;
}

/** 粒子层错误（内容展开、标识不一致、算法数据不完整等） */
export class ParticleError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ParticleError";
  }
}
