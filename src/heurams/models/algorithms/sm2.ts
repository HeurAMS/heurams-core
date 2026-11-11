/**
 * SM-2 算法（SuperMemo 2, 1987）
 *
 * 忠实移植经典 Python 实现（`HeurAMS-Classic/src/heurams/kernel/algorithms/sm2.py`）：
 *
 * - 字段保持 snake_case（`real_rept` / `rept` / `interval` / `last_date` /
 *   `next_date` / `is_activated` / `last_modify` / `efactor`），可直接读写经典
 *   algodata；
 * - 评分 0–5；评分 < 3 视为失败，重置 `rept` / `interval`；
 * - 每次评分都按公式更新难度因子 `efactor`，并夹到下限 1.3；
 * - 首次激活（`isNewActivation`）时把 `rept` / `efactor` 重置回新记录水平；
 * - 间隔由**更新后的** `rept` 决定：0 → 1 天，1 → 6 天，其余取
 *   `round(interval * efactor)`；
 * - `last_date` 取注入时钟的日戳，`next_date = last_date + interval`，
 *   `last_modify` 取注入时钟的 UNIX 秒；
 * - `revise` 是纯函数：返回新记录、不修改入参；`is_activated` 由
 *   Electron 负责维护（`Electron.activate()`），这里只原样保留。
 *
 * @module
 */

import type { Algorithm, AlgorithmData } from "../particles/electron.ts";
import {
  type Clock,
  type Daystamp,
  ParticleError,
  type Rating,
  type Timestamp,
} from "../particles/types.ts";

/** SM-2 的算法名，同时是 algodata 里的键 */
export const SM2_NAME = "SM-2";

/** 新记录 / 新激活时的默认难度因子 */
export const SM2_DEFAULT_EFACTOR = 2.5;

/** 难度因子下限（对应经典实现的 `max(1.3, ...)`） */
export const SM2_MIN_EFACTOR = 1.3;

/** SM-2 算法数据结构（snake_case，兼容经典 algodata） */
export type SM2Data = {
  /** 难度因子，恒 ≥ 1.3 */
  efactor: number;
  /** 累计复习次数（含重学） */
  real_rept: number;
  /** 当前连续成功次数 */
  rept: number;
  /** 当前间隔（天） */
  interval: number;
  /** 上次复习日戳 */
  last_date: Daystamp;
  /** 下次复习日戳 */
  next_date: Daystamp;
  /** 激活标志（经典 int 0/1；旧数据可能是 boolean，迭代后统一成 0/1） */
  is_activated: 0 | 1;
  /** 最后修改的 UNIX 秒 */
  last_modify: Timestamp;
};

/** 除 `efactor` 外必须为有限数字的字段 */
const NUMERIC_FIELDS = [
  "real_rept",
  "rept",
  "interval",
  "last_date",
  "next_date",
  "last_modify",
] as const;

/** algodata 里的单个字段值（含缺失时的 `undefined`） */
type JsonField = AlgorithmData[string] | undefined;

/** 是否是有限数字（排除 NaN / ±Infinity / 非数字） */
function isFiniteNumber(value: JsonField): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * 从算法数据里读数值字段
 *
 * 字段缺失或类型不对时直接抛错，不静默补默认值（与 particles 层的严格风格一致）。
 */
function numberField(data: AlgorithmData, key: string): number {
  const value = data[key];
  if (!isFiniteNumber(value)) {
    throw new ParticleError(`SM-2 数据缺少有效数字字段 "${key}"`);
  }
  return value;
}

/**
 * 读取激活标志
 *
 * 经典 Python 数据是 int 0/1，旧 TS 数据可能是 boolean；两种都接受，
 * 输出统一成 0/1。
 */
function activationFlag(data: AlgorithmData): 0 | 1 {
  const value = data["is_activated"];
  if (value === 1 || value === true) return 1;
  if (value === 0 || value === false) return 0;
  throw new ParticleError(`SM-2 数据缺少有效激活标志 "is_activated"`);
}

/** 校验一份 algodata 是否是可用的 SM-2 记录（不修改数据） */
function checkIntegrity(data: AlgorithmData): boolean {
  // efactor 必须有限且不低于下限（对应经典实现的 max(1.3, ...)）
  const efactor = data["efactor"];
  if (!isFiniteNumber(efactor) || efactor < SM2_MIN_EFACTOR) return false;

  for (const key of NUMERIC_FIELDS) {
    if (!isFiniteNumber(data[key])) return false;
  }

  // 激活标志：兼容经典的 int 0/1 与旧数据的 boolean
  const activated = data["is_activated"];
  return activated === 0 || activated === 1 || typeof activated === "boolean";
}

/**
 * SuperMemo-2 算法实例
 *
 * 无状态纯策略：所有状态都在传入的 algodata 里，可直接注入给
 * `Electron` / `Atom`（见 `models/particles/electron.ts` 的 `Algorithm` 端口）。
 */
export const sm2Algorithm: Algorithm = {
  name: SM2_NAME,

  defaults(clock: Clock): SM2Data {
    return {
      efactor: SM2_DEFAULT_EFACTOR,
      real_rept: 0,
      rept: 0,
      interval: 0,
      last_date: 0,
      next_date: 0,
      is_activated: 0,
      last_modify: clock.timestamp(),
    };
  },

  checkIntegrity(data: AlgorithmData): boolean {
    return checkIntegrity(data);
  },

  revise(
    data: AlgorithmData,
    rating: Rating,
    clock: Clock,
    isNewActivation: boolean,
  ): AlgorithmData {
    // 端口约定：不修改入参，返回新记录；数据不完整时直接报错而不是静默重置
    if (!checkIntegrity(data)) {
      throw new ParticleError("SM-2 数据不完整，无法执行 revise");
    }

    let efactor = numberField(data, "efactor");
    let rept = numberField(data, "rept");
    let interval = numberField(data, "interval");
    const realRept = numberField(data, "real_rept") + 1;
    const activated = activationFlag(data);

    // 1. 更新难度因子：EF' = EF + (0.1 - (5-q) * (0.08 + (5-q) * 0.02))
    efactor = Math.max(
      SM2_MIN_EFACTOR,
      efactor + 0.1 - (5 - rating) * (0.08 + (5 - rating) * 0.02),
    );

    // 2. 失败（< 3）重置连续成功次数与间隔；成功则累加
    if (rating < 3) {
      rept = 0;
      interval = 0;
    } else {
      rept += 1;
    }

    // 3. 新激活：回到新记录状态（经典实现在这里重置 rept / efactor）
    if (isNewActivation) {
      rept = 0;
      efactor = SM2_DEFAULT_EFACTOR;
    }

    // 4. 按更新后的 rept 决定间隔：0 → 1 天，1 → 6 天，其余按 efactor 放大
    if (rept === 0) {
      interval = 1;
    } else if (rept === 1) {
      interval = 6;
    } else {
      interval = Math.round(interval * efactor);
    }

    // 5. 日期字段：日戳与 UNIX 秒都来自注入的时钟
    const today = clock.daystamp();
    return {
      ...data,
      efactor,
      real_rept: realRept,
      rept,
      interval,
      last_date: today,
      next_date: today + interval,
      // is_activated 由 Electron 负责（activate()），这里原样保留并统一成 0/1
      is_activated: activated,
      last_modify: clock.timestamp(),
    };
  },

  isDue(data: AlgorithmData, clock: Clock): boolean {
    // 只判断日期，不判断激活状态：是否激活由 Electron.isDue() 负责
    return numberField(data, "next_date") <= clock.daystamp();
  },

  nextDate(data: AlgorithmData): Daystamp {
    return numberField(data, "next_date");
  },

  getRating(data: AlgorithmData): string {
    return `EF: ${numberField(data, "efactor").toFixed(2)}`;
  },
};
