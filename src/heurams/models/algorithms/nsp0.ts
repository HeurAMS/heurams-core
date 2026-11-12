/**
 * NSP-0 算法（Non-Spaced repetition filter，非间隔重复调度器）
 *
 * 快速筛选用算法：低分项目保持每日复习，高分项目标记为已掌握（间隔无限）。
 * 移植自经典 Python 实现
 * （`HeurAMS-Classic/src/heurams/kernel/algorithms/nsp0.py` 的 `revisor` /
 * `is_due` / `get_rating` / `nextdate`），并参考旧 TS 实现
 * （`HeurAMS-Core/src/algorithms/nsp0.ts`）。
 *
 * 字段保持 snake_case，可直接读写经典 algodata：
 * `real_rept` / `rept` / `important` / `interval` / `last_date` /
 * `next_date` / `is_activated` / `last_modify`。
 *
 * 语义（与经典 Python 一致）：
 *
 * - 评分 ≤ 3 → `interval = 1`（每日复习），并且一旦低分就把 `important`
 *   置 1（经典实现只升不降，标记过的项目一直是重要项）；
 * - 评分 > 3 → `interval = Infinity`（已掌握，不再安排复习），
 *   `important` 保持原值；
 * - `last_date = 注入时钟的日戳`，`next_date = last_date + interval`，
 *   `last_modify = 注入时钟的 UNIX 秒`；
 * - `isDue` 只比较 `next_date <= 当前日戳`：`Infinity` 恒不满足，因此已掌握
 *   项目不会到期；是否激活由 `Electron.isDue()` 负责，算法层不看激活标志；
 * - `revise` 是纯函数：返回新记录、不修改入参；`is_activated` 原样保留
 *   （由 `Electron.activate()` 维护），迭代时统一成经典 int 0/1。
 *
 * 与经典实现的已知差异（均已在本文件实现中注明）：
 *
 * 1. 经典 Python 的 `NSP0Algorithm.revisor` 不维护复习计数（`real_rept` /
 *    `rept` 永远停在默认值，历史遗留）；这里按旧 TS 实现的约定，每次
 *    `revise` 递增 `real_rept`（总复习次数），`rept` 保持原值——NSP-0 没有
 *    "连续成功" 语义，故不递增；
 * 2. 经典 Python 的 `feedback == -1`（跳过更新）不在 `Algorithm` 端口里出现：
 *    端口评分固定为 0–5，跳过由上层决定是否调用 `revise`；
 * 3. 经典 Python 的 `defaults.last_modify` 在模块导入时求值一次，这里按
 *    `Algorithm` 端口约定由注入时钟在 `defaults(clock)` 时求值；
 * 4. 经典 `get_rating` 直接返回 `str(important)`；这里沿用旧 TS 的可读文案
 *    （`Important` / `Mastered`）。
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

/** NSP-0 的算法名，同时是 algodata 里的键 */
export const NSP0_NAME = "NSP-0";

/** 低分阈值：评分 ≤ 该值时保持每日复习并标记为重要 */
export const NSP0_FAILURE_THRESHOLD = 3;

/** 低分项目的间隔（天）：每日复习 */
export const NSP0_DAILY_INTERVAL = 1;

/** 已掌握项目的间隔：无穷大（不再安排复习） */
export const NSP0_MASTERED_INTERVAL = Number.POSITIVE_INFINITY;

/** NSP-0 算法数据结构（snake_case，兼容经典 algodata） */
export type NSP0Data = {
  /** 累计复习次数（经典实现不维护；本移植按旧 TS 约定递增） */
  real_rept: number;
  /** 当前连续成功次数（NSP-0 无此语义，保持原值） */
  rept: number;
  /** 当前间隔（天）：1 或 Infinity（已掌握） */
  interval: number;
  /** 重要标记：经典 int 0/1，旧数据可能是 boolean */
  important: 0 | 1;
  /** 上次复习日戳 */
  last_date: Daystamp;
  /** 下次复习日戳；间隔为 Infinity 时也是 Infinity */
  next_date: Daystamp;
  /** 激活标志（经典 int 0/1；旧数据可能是 boolean，迭代后统一成 0/1） */
  is_activated: 0 | 1;
  /** 最后修改的 UNIX 秒 */
  last_modify: Timestamp;
};

/** algodata 里的单个字段值（含缺失时的 `undefined`） */
type JsonField = AlgorithmData[string] | undefined;

/** 是否是有限数字（排除 NaN / ±Infinity / 非数字） */
function isFiniteNumber(value: JsonField): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** 读取必须为有限数字的字段；缺失/类型不对直接报错，不静默补默认值 */
function finiteField(data: AlgorithmData, key: string): number {
  const value = data[key];
  if (!isFiniteNumber(value)) {
    throw new ParticleError(`NSP-0 数据缺少有效数字字段 "${key}"`);
  }
  return value;
}

/**
 * 读取间隔或下次日期：允许有限数字或正无穷
 *
 * 经典 algodata 里已掌握项目的 `interval` / `next_date` 是 Python 的
 * `float("inf")`（JSON 里写作裸 `Infinity`），所以这两个字段必须兼容无穷。
 */
function nonNegativeInfinityField(data: AlgorithmData, key: string): number {
  const value = data[key];
  if (typeof value !== "number" || Number.isNaN(value)) {
    throw new ParticleError(`NSP-0 数据缺少有效数字字段 "${key}"`);
  }
  if (value === Number.POSITIVE_INFINITY) return value;
  if (!Number.isFinite(value)) {
    throw new ParticleError(`NSP-0 字段 "${key}" 不接受负无穷`);
  }
  return value;
}

/**
 * 读取 0/1 风格标志（兼容旧数据的 boolean）
 *
 * 经典 Python 数据是 int 0/1，旧 TS 数据可能是 boolean；两种都接受，
 * 输出统一成 0/1。
 */
function flagField(data: AlgorithmData, key: string): 0 | 1 {
  const value = data[key];
  if (value === 1 || value === true) return 1;
  if (value === 0 || value === false) return 0;
  throw new ParticleError(`NSP-0 数据缺少有效标志字段 "${key}"`);
}

/** 校验一份 algodata 是否是可用的 NSP-0 记录（不修改数据） */
export function checkIntegrity(data: AlgorithmData): boolean {
  // real_rept / rept / last_date / last_modify 必须是有限数字
  for (const key of ["real_rept", "rept", "last_date", "last_modify"]) {
    if (!isFiniteNumber(data[key])) return false;
  }

  // interval / next_date 允许有限数字或 +Infinity（已掌握），不允许 NaN / -Infinity
  for (const key of ["interval", "next_date"]) {
    const value = data[key];
    if (typeof value !== "number" || Number.isNaN(value)) return false;
    if (value === Number.NEGATIVE_INFINITY) return false;
  }

  // important / is_activated 兼容经典的 int 0/1 与旧数据的 boolean
  for (const key of ["important", "is_activated"]) {
    const value = data[key];
    const valid = value === 0 || value === 1 || typeof value === "boolean";
    if (!valid) return false;
  }

  return true;
}

/**
 * NSP-0 算法实例
 *
 * 无状态纯策略：所有状态都在传入的 algodata 里，可直接注入给
 * `Electron` / `Atom`（见 `models/particles/electron.ts` 的 `Algorithm` 端口）。
 */
export const nsp0Algorithm: Algorithm = {
  name: NSP0_NAME,

  defaults(clock: Clock): NSP0Data {
    return {
      real_rept: 0,
      rept: 0,
      interval: 0,
      important: 0,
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
    _isNewActivation: boolean,
  ): AlgorithmData {
    // 端口约定：不修改入参，返回新记录；数据不完整时直接报错而不是静默重置
    if (!checkIntegrity(data)) {
      throw new ParticleError("NSP-0 数据不完整，无法执行 revise");
    }

    const realRept = finiteField(data, "real_rept") + 1;
    const rept = finiteField(data, "rept");
    // 经典实现只升不降：一旦标记重要，之后一直重要
    const wasImportant = flagField(data, "important") === 1;
    const activated = flagField(data, "is_activated");

    // 低分（≤3）→ 每日复习并标记重要；高分 → 视为已掌握（间隔无限）
    const isDifficult = rating <= NSP0_FAILURE_THRESHOLD;
    const interval = isDifficult ? NSP0_DAILY_INTERVAL : NSP0_MASTERED_INTERVAL;
    const important: 0 | 1 = wasImportant || isDifficult ? 1 : 0;

    const today = clock.daystamp();
    return {
      ...data,
      real_rept: realRept,
      rept,
      interval,
      important,
      last_date: today,
      next_date: today + interval,
      // is_activated 由 Electron 负责（activate()），这里原样保留并统一成 0/1
      is_activated: activated,
      last_modify: clock.timestamp(),
    };
  },

  isDue(data: AlgorithmData, clock: Clock): boolean {
    // 只判断日期，不判断激活状态：是否激活由 Electron.isDue() 负责；
    // Infinity <= daystamp 恒为 false，因此已掌握项目永不到期
    return nonNegativeInfinityField(data, "next_date") <= clock.daystamp();
  },

  nextDate(data: AlgorithmData): Daystamp {
    return nonNegativeInfinityField(data, "next_date");
  },

  getRating(data: AlgorithmData): string {
    // 与旧 TS 实现保持一致的展示文案：重要 / 已掌握
    return flagField(data, "important") === 1 ? "Important" : "Mastered";
  },
};
