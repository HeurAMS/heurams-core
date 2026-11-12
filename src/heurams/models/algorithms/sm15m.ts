/**
 * SM-15M 算法（基于 sm.js 的 SM-15 间隔重复调度器）
 *
 * 忠实移植经典 Python 实现
 * （`HeurAMS-Classic/src/heurams/kernel/algorithms/sm15m.py`，835 行）：
 * 包括指数回归 / 线性回归 / 幂律回归、遗忘曲线矩阵（ForgettingCurves）、
 * FI-G 评分图（FI_G）、R-Factor 矩阵（RFM）、O-Factor 矩阵（OFM）与
 * 单卡状态机（Item）的完整推导，以及 `SM15MAlgorithm.revisor` 的调度流程。
 *
 * 字段保持 snake_case，与经典 algodata defaults 对齐：
 * `lapse` / `repetition` / `of_val` / `optimum_interval_days` / `afs` / `af` /
 * `real_rept` / `rept` / `interval` / `last_date` / `next_date` /
 * `is_activated` / `last_date_ms` / `next_date_ms` / `last_modify`。
 *
 * ## 从全局实例到纯算法端口的映射（重要）
 *
 * 经典实现用模块级全局 `SM` 实例（`_get_global_sm()`）+ 状态文件
 * `sm15m_global_state.json` 保存跨卡共享的模型历史；`Algorithm` 端口没有
 * 全局单例、也不能碰文件系统。这里把**该卡片自身需要的全部模型历史**
 * 序列化进 algodata，并增加两个字段（经典记录缺失时自动回落到默认值）：
 *
 * - `fi_g_points`：FI-G 评分图样点（经典全局 `SM.fi_g`，含默认两点）；
 * - `forgetting_curve_points`：该卡片登记过的遗忘曲线样点，稀疏存成
 *   `{"repetition,af_index": [[uf, marker], ...]}`（经典全局
 *   `SM.forgetting_curves` 矩阵；未登记的单元格由确定性公式补默认样点）。
 *
 * 其余全局参数在纯算法里固定为经典默认常量（见
 * {@link SM15M_REQUESTED_FI} / {@link SM15M_INTERVAL_BASE_MS} 等）。
 * 经典 `SM.q` 复习队列属于调度层，不在算法端口内（到期顺序由
 * `Electron.isDue()` / `nextDate()` 表达）。
 *
 * ## 与经典实现的已知差异
 *
 * 1. **跨卡共享 → 单卡隔离**：经典全局模型会吸收所有卡片的学习历史；
 *    纯算法只能序列化本卡片自己的历史（这是保持纯函数 + 可序列化的唯一
 *    安全表达）。单卡序列与经典完全一致；多卡时不再有跨卡统计学习。
 * 2. **时间来源**：经典 `revisor` 用 `datetime.datetime.now()`（本地时区）
 *    计算模型时间，只有日戳/时间戳服务受配置覆盖；本移植统一使用注入
 *    `Clock` 的 UNIX 秒（换算成 UTC 毫秒），因此可确定性测试。
 * 3. **毫秒精度丢失的忠实保留**：经典 algodata 只保存
 *    `optimum_interval_days`（天，四舍五入），每次 `revisor` 都从 algodata
 *    重建 Item，因此 < 1 天的最优间隔在多次复习之间会退化回
 *    `interval_base`；本移植按同样的"每次从 algodata 重建"流程实现，
 *    行为与经典一致（不额外保存隐藏字段）。
 * 4. 经典 `feedback == -1`（跳过）在端口评分 0–5 中不可达；跳过由上层
 *    决定是否调用 `revise`。全局状态文件的读写被移除（无 fs）。
 *
 * @module
 */

import type { JsonValue } from "../../core/mod.ts";
import type { Algorithm, AlgorithmData } from "../particles/electron.ts";
import {
  type Clock,
  type Daystamp,
  ParticleError,
  type Rating,
  type Timestamp,
} from "../particles/types.ts";

// ============================================================================
// 常量（对应经典 sm15m.py 顶部 Constants）
// ============================================================================

/** SM-15M 的算法名，同时是 algodata 里的键 */
export const SM15M_NAME = "SM-15M";

/** 请求遗忘指数（经典全局 `SM.requested_fi` 默认值） */
export const SM15M_REQUESTED_FI = 10.0;

/** 基准间隔（毫秒）：经典 `SM.interval_base` 默认 3 小时 */
export const SM15M_INTERVAL_BASE_MS = 3 * 60 * 60 * 1000;

/** A-Factor 索引范围（对应经典 `RANGE_AF`） */
export const SM15M_RANGE_AF = 20;

/** 重复次数（遗忘曲线行）范围（对应经典 `RANGE_REPETITION`） */
export const SM15M_RANGE_REPETITION = 20;

/** A-Factor 最小值（对应经典 `MIN_AF`） */
export const SM15M_MIN_AF = 1.2;

/** A-Factor 步长（对应经典 `NOTCH_AF`） */
export const SM15M_NOTCH_AF = 0.3;

/** A-Factor 最大值（对应经典 `MAX_AF`，1.2 + 0.3 * 19 = 6.9） */
export const SM15M_MAX_AF = SM15M_MIN_AF +
  SM15M_NOTCH_AF * (SM15M_RANGE_AF - 1);

/** 评分上限（对应经典 `MAX_GRADE`） */
export const SM15M_MAX_GRADE = 5;

/** 回忆成功阈值：评分 ≥ 该值算成功（对应经典 `THRESHOLD_RECALL`） */
export const SM15M_THRESHOLD_RECALL = 3;

/** 一天的毫秒数（日戳换算用） */
const DAY_MS = 24 * 60 * 60 * 1000;

/** FI-G 评分图最大样点数（对应经典 `FI_G.MAX_POINTS_COUNT`） */
const MAX_FI_GRADE_POINTS = 5000;

/** 单条遗忘曲线最大样点数（对应经典 `ForgettingCurve.MAX_POINTS_COUNT`） */
const MAX_CURVE_POINTS = 500;

/** A-Factor 历史最大长度（对应经典 `Item.MAX_AFS_COUNT`） */
const MAX_AFS_COUNT = 30;

/** 遗忘曲线里"未记住"的标记值（对应经典 `FORGOTTEN`） */
const CURVE_FORGOTTEN = 1;

/** 遗忘曲线里"记住"的标记值（对应经典 `REMEMBERED` = 100 + FORGOTTEN） */
const CURVE_REMEMBERED = 100 + CURVE_FORGOTTEN;

/** 默认遗忘曲线每条曲线除 [0, 101] 外的样点数（经典 `range(21)`） */
const DEFAULT_CURVE_POINTS_COUNT = 21;

/** O-Factor 矩阵的初始重复值（对应经典 `OFM.INITIAL_REP_VALUE`） */
const OFM_INITIAL_REP_VALUE = 1;

// ============================================================================
// 公共数据类型
// ============================================================================

/** 回归 / 遗忘曲线样点 `[x, y]` */
export type SM15MPoint = [number, number];

/** 遗忘曲线稀疏历史：键为 `"repetition,af_index"`，值为该单元格登记过的样点 */
export type SM15MCurvePoints = { [cell: string]: SM15MPoint[] };

/** SM-15M 算法数据结构（snake_case，兼容经典 algodata） */
export type SM15MData = {
  /** 遗忘（评分 < 3）次数，最大 19 */
  lapse: number;
  /** 连续重复次数，-1 表示尚未成功回忆，最大 19 */
  repetition: number;
  /** O-Factor：上次复习的实际间隔 / 最优间隔修正后的因子，恒 ≥ 1 */
  of_val: number;
  /** 最优间隔（天，四舍五入；经典实现只保留天精度） */
  optimum_interval_days: number;
  /** A-Factor 历史（最近 30 个估计值） */
  afs: number[];
  /** 当前 A-Factor；0 表示尚未估计（经典写入 0.0） */
  af: number;
  /** 累计复习次数（含失败） */
  real_rept: number;
  /** 累计成功复习次数（含重学） */
  rept: number;
  /** 天精度间隔（日戳差） */
  interval: number;
  /** 上次复习日戳（失败后保留旧值，与经典一致） */
  last_date: Daystamp;
  /** 下次复习日戳（自 1970-01-01 起的天数） */
  next_date: Daystamp;
  /** 激活标志（经典 int 0/1；旧数据可能是 boolean，迭代后统一成 0/1） */
  is_activated: 0 | 1;
  /** 上次复习的 UNIX 毫秒 */
  last_date_ms: number;
  /** 下次复习的 UNIX 毫秒（毫秒精度，优先于日戳） */
  next_date_ms: number;
  /** 最后修改的 UNIX 秒 */
  last_modify: Timestamp;
  /** 移植新增：FI-G 评分图样点（经典全局 `SM.fi_g` 的快照） */
  fi_g_points: SM15MPoint[];
  /** 移植新增：本卡片登记过的遗忘曲线样点（经典全局矩阵的稀疏快照） */
  forgetting_curve_points: SM15MCurvePoints;
};

/** algodata 里的单个字段值（含缺失时的 `undefined`） */
type JsonField = AlgorithmData[string] | undefined;

// ============================================================================
// 基础校验 / 读取工具
// ============================================================================

/** 是否是有限数字（排除 NaN / ±Infinity / 非数字） */
function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** 是否是整数（有限且无小数部分） */
function isInteger(value: unknown): value is number {
  return isFiniteNumber(value) && Number.isInteger(value);
}

/** 是否是激活标志（兼容经典 int 0/1 与旧数据 boolean） */
function isActivationFlag(value: unknown): value is 0 | 1 | boolean {
  return value === 0 || value === 1 || typeof value === "boolean";
}

/** 是否是 `[number, number]` 样点 */
function isPoint(value: JsonValue): value is SM15MPoint {
  return Array.isArray(value) &&
    value.length === 2 &&
    isFiniteNumber(value[0]) &&
    isFiniteNumber(value[1]);
}

/** 是否是样点数组 */
function isPointArray(value: unknown): value is SM15MPoint[] {
  return Array.isArray(value) && value.every(isPoint);
}

/** 是否是 `{ "r,a": 样点数组 }` 形状 */
function isCurvePoints(value: unknown): value is SM15MCurvePoints {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  return Object.values(value).every(isPointArray);
}

/** 读取必须存在的数字字段；缺失/类型不对直接报错，不静默补默认值 */
function numberField(data: AlgorithmData, key: string): number {
  const value = data[key];
  if (!isFiniteNumber(value)) {
    throw new ParticleError(`SM-15M 数据缺少有效数字字段 "${key}"`);
  }
  return value;
}

/** 读取整数数字字段 */
function integerField(data: AlgorithmData, key: string): number {
  const value = numberField(data, key);
  if (!Number.isInteger(value)) {
    throw new ParticleError(`SM-15M 字段 "${key}" 必须是整数`);
  }
  return value;
}

/** 读取激活标志（经典 int 0/1 或旧数据 boolean），输出统一成 0/1 */
function activationFlag(data: AlgorithmData): 0 | 1 {
  const value = data["is_activated"];
  if (value === 1 || value === true) return 1;
  if (value === 0 || value === false) return 0;
  throw new ParticleError(`SM-15M 数据缺少有效激活标志 "is_activated"`);
}

/** 读取数字数组（`afs`） */
function numberArrayField(data: AlgorithmData, key: string): number[] {
  const value = data[key];
  if (!Array.isArray(value) || !value.every(isFiniteNumber)) {
    throw new ParticleError(`SM-15M 数据缺少有效数字数组 "${key}"`);
  }
  return [...value];
}

/** 读取 FI-G 样点；字段缺失（经典数据）时回落到经典默认两点 */
function readFiGradePoints(data: AlgorithmData): SM15MPoint[] {
  const value = data["fi_g_points"];
  if (value === undefined) return defaultFiGradePoints();
  if (!isPointArray(value)) {
    throw new ParticleError('SM-15M 字段 "fi_g_points" 形状无效');
  }
  return value.map((point): SM15MPoint => [point[0], point[1]]);
}

/** 读取遗忘曲线稀疏历史；字段缺失（经典数据）时视为空历史 */
function readCurvePoints(data: AlgorithmData): SM15MCurvePoints {
  const value = data["forgetting_curve_points"];
  if (value === undefined) return {};
  if (!isCurvePoints(value)) {
    throw new ParticleError('SM-15M 字段 "forgetting_curve_points" 形状无效');
  }
  const result: SM15MCurvePoints = {};
  for (const [cell, points] of Object.entries(value)) {
    result[cell] = points.map((point): SM15MPoint => [point[0], point[1]]);
  }
  return result;
}

/** 经典 FI_G 的初始样点：`[0, MAX_GRADE + 1]` 与 `[100, 0 + 1]` */
function defaultFiGradePoints(): SM15MPoint[] {
  return [[0, SM15M_MAX_GRADE + 1], [100, 0 + 1]];
}

/**
 * 校验一份 algodata 是否是可用的 SM-15M 记录（不修改数据）
 *
 * 严格校验经典新增字段（类型 + 常见不变量）；移植新增的两个历史字段
 * 允许缺失（兼容经典记录），存在时也严格校验形状。
 */
export function checkIntegrity(data: AlgorithmData): boolean {
  // 整数基础字段
  const integerKeys = [
    "lapse",
    "repetition",
    "optimum_interval_days",
    "real_rept",
    "rept",
    "interval",
    "last_date",
    "next_date",
    "last_date_ms",
    "next_date_ms",
  ] as const;
  for (const key of integerKeys) {
    if (!isInteger(data[key])) return false;
  }

  // 范围不变量（与经典实现的截断/夹取逻辑一致）
  const lapse = data["lapse"];
  const repetition = data["repetition"];
  const optimumDays = data["optimum_interval_days"];
  const realRept = data["real_rept"];
  const rept = data["rept"];
  const interval = data["interval"];
  const lastDate = data["last_date"];
  const nextDate = data["next_date"];
  const lastDateMs = data["last_date_ms"];
  const nextDateMs = data["next_date_ms"];
  if (
    !isFiniteNumber(lapse) || lapse < 0 || lapse > SM15M_RANGE_AF - 1 ||
    !isFiniteNumber(repetition) || repetition < -1 ||
    repetition > SM15M_RANGE_REPETITION - 1 ||
    !isFiniteNumber(optimumDays) || optimumDays < 0 ||
    !isFiniteNumber(realRept) || realRept < 0 ||
    !isFiniteNumber(rept) || rept < 0 ||
    !isFiniteNumber(interval) || interval < 0 ||
    !isFiniteNumber(lastDate) || lastDate < 0 ||
    !isFiniteNumber(nextDate) || nextDate < 0 ||
    !isFiniteNumber(lastDateMs) || lastDateMs < 0 ||
    !isFiniteNumber(nextDateMs) || nextDateMs < 0
  ) {
    return false;
  }

  // O-Factor：经典实现恒取 max(1.0, ...)，因此必须 ≥ 1
  const ofValue = data["of_val"];
  if (!isFiniteNumber(ofValue) || ofValue < 1.0) return false;

  // A-Factor：0 表示尚未估计；否则应落在 [MIN_AF, MAX_AF] 网格附近
  const af = data["af"];
  if (!isFiniteNumber(af) || af < 0) return false;
  if (
    af !== 0 &&
    (af < SM15M_MIN_AF - 1e-9 || af > SM15M_MAX_AF + 1e-9)
  ) {
    return false;
  }

  // A-Factor 历史：有限数字数组，长度有上限
  const afs = data["afs"];
  if (!Array.isArray(afs) || afs.length > MAX_AFS_COUNT) return false;
  if (!afs.every(isFiniteNumber)) return false;

  // 最后修改时间 / 激活标志
  if (!isFiniteNumber(data["last_modify"])) return false;
  if (!isActivationFlag(data["is_activated"])) return false;

  // 移植新增的模型历史：缺失合法，存在则形状必须正确
  const fiGradePoints = data["fi_g_points"];
  if (fiGradePoints !== undefined && !isPointArray(fiGradePoints)) {
    return false;
  }
  const curvePoints = data["forgetting_curve_points"];
  if (curvePoints !== undefined && !isCurvePoints(curvePoints)) {
    return false;
  }

  return true;
}

// ============================================================================
// 数学 helper（对应经典 sm15m.py 的 Math Helpers）
// ============================================================================

/** 从左到右求和（与 Python `sum()` 的累加顺序一致） */
function sum(values: readonly number[]): number {
  let total = 0;
  for (const value of values) total += value;
  return total;
}

/**
 * Python 风格的四舍五入（round-half-to-even，银行家舍入）
 *
 * 经典实现大量使用 Python `round()`（.5 向偶数取整），而 JS `Math.round`
 * 对 .5 一律向上取整；移植必须保持一致，否则间隔会在边界值上出现 1 天偏差。
 */
function pythonRound(value: number): number {
  const floor = Math.floor(value);
  const diff = value - floor;
  if (diff < 0.5) return floor;
  if (diff > 0.5) return floor + 1;
  return floor % 2 === 0 ? floor : floor + 1;
}

/** 回归模型 `y = f(x)` 及其反函数 `x = f⁻¹(y)`（对应经典 helper 的返回值） */
type RegressionModel = {
  readonly y: (x: number) => number;
  readonly x: (y: number) => number;
  readonly a: number;
  readonly b: number;
};

/**
 * 指数回归 `y = a * exp(b * x)`（对应经典 exponential_regression）
 *
 * 先对 y 取对数做最小二乘线性回归，再还原 `a = exp(a_coeff)`。
 */
function exponentialRegression(
  points: readonly SM15MPoint[],
): RegressionModel {
  const n = points.length;
  const xs = points.map((point) => point[0]);
  const ys = points.map((point) => point[1]);
  const logYs = ys.map((y) => Math.log(y));
  const sqXs = xs.map((x) => x * x);

  const sumLogY = sum(logYs);
  const sumSqX = sum(sqXs);
  const sumX = sum(xs);
  const sumXLogY = sum(xs.map((x, index) => x * logYs[index]));
  const sqSumX = sumX * sumX;

  const denom = n * sumSqX - sqSumX;
  const aCoeff = denom === 0 ? 0 : (sumLogY * sumSqX - sumX * sumXLogY) / denom;
  const bCoeff = denom === 0 ? 0 : (n * sumXLogY - sumX * sumLogY) / denom;
  const a = Math.exp(aCoeff);

  return {
    y: (x: number): number => a * Math.exp(bCoeff * x),
    x: (y: number): number =>
      bCoeff === 0 ? 0 : (-aCoeff + Math.log(y)) / bCoeff,
    a,
    b: bCoeff,
  };
}

/** 线性回归 `y = a + b * x`（对应经典 linear_regression） */
function linearRegression(points: readonly SM15MPoint[]): RegressionModel {
  const n = points.length;
  const xs = points.map((point) => point[0]);
  const ys = points.map((point) => point[1]);

  const sumX = sum(xs);
  const sumY = sum(ys);
  const sumXY = sum(xs.map((x, index) => x * ys[index]));
  const sumSqX = sum(xs.map((x) => x * x));
  const sqSumX = sumX * sumX;

  const denom = n * sumSqX - sqSumX;
  const a = denom === 0 ? 0 : (sumY * sumSqX - sumX * sumXY) / denom;
  const b = denom === 0 ? 0 : (n * sumXY - sumX * sumY) / denom;

  return {
    y: (x: number): number => a + b * x,
    x: (y: number): number => b === 0 ? 0 : (y - a) / b,
    a,
    b,
  };
}

/** 幂律模型 `y = a * x^b`（对应经典 power_law_model） */
function powerLawModel(a: number, b: number): RegressionModel {
  return {
    y: (x: number): number => a * (x ** b),
    x: (y: number): number => (a === 0 || b === 0) ? 0 : (y / a) ** (1.0 / b),
    a,
    b,
  };
}

/**
 * 过定点 `(p, q)` 的幂律回归 `y = q * (x / p)^b`（对应经典
 * fixed_point_power_law_regression）
 *
 * 两边取对数后变成过原点的线性回归，只有斜率一个未知量。
 */
function fixedPointPowerLawRegression(
  points: readonly SM15MPoint[],
  fixedPoint: readonly [number, number],
): RegressionModel {
  const p = fixedPoint[0];
  const q = fixedPoint[1];
  const logQ = Math.log(q);

  const xs = points.map((point) => Math.log(point[0] / p));
  const ys = points.map((point) => Math.log(point[1]) - logQ);

  const sumXY = sum(xs.map((x, index) => x * ys[index]));
  const sumSqX = sum(xs.map((x) => x * x));
  const b = sumSqX === 0 ? 0 : sumXY / sumSqX;

  return powerLawModel(q / (p ** b), b);
}

// ============================================================================
// 遗忘曲线 / FI-G / R-Factor / O-Factor（对应经典同名类）
// ============================================================================

/**
 * 单条遗忘曲线（对应经典 ForgettingCurve）
 *
 * 样点 `[uf, marker]`：marker 是 1（忘记）或 101（记住）。用指数回归拟合
 * `marker = a * exp(b * uf)`，从而互推 "给定 U-Factor 的保留率" 与
 * "给定保留率需要的 U-Factor"。
 */
class ForgettingCurveModel {
  points: SM15MPoint[];
  #curve: RegressionModel | null = null;

  constructor(points: readonly SM15MPoint[]) {
    this.points = points.map((point): SM15MPoint => [point[0], point[1]]);
  }

  /** 登记一次复习结果（uf 来自复习时的 U-Factor） */
  registerPoint(grade: number, uf: number): void {
    const remembered = grade >= SM15M_THRESHOLD_RECALL;
    this.points.push([
      uf,
      remembered ? CURVE_REMEMBERED : CURVE_FORGOTTEN,
    ]);
    if (this.points.length > MAX_CURVE_POINTS) {
      this.points = this.points.slice(-MAX_CURVE_POINTS);
    }
    this.#curve = null;
  }

  /** 给定 U-Factor 的保留率（对应经典 `retention`） */
  retention(uf: number): number {
    if (this.points.length === 0) return 50.0;
    const curve = this.#fittedCurve();
    const clamped = Math.max(
      CURVE_FORGOTTEN,
      Math.min(curve.y(uf), CURVE_REMEMBERED),
    );
    return clamped - CURVE_FORGOTTEN;
  }

  /** 给定保留率需要的 U-Factor（对应经典 `uf`） */
  uf(retention: number): number {
    if (this.points.length === 0) return 1.0;
    const curve = this.#fittedCurve();
    return Math.max(0.0, curve.x(retention + CURVE_FORGOTTEN));
  }

  /** 惰性拟合指数回归（对应经典 `_curve` 缓存） */
  #fittedCurve(): RegressionModel {
    if (this.#curve === null) {
      this.#curve = exponentialRegression(this.points);
    }
    return this.#curve;
  }
}

/** 构造某单元格的默认样点（对应经典 ForgettingCurves.__init__ 的公式分支） */
function defaultCurvePoints(repetition: number, afIndex: number): SM15MPoint[] {
  const points: SM15MPoint[] = [[0, CURVE_REMEMBERED]];
  for (let i = 0; i < DEFAULT_CURVE_POINTS_COUNT; i += 1) {
    const afValue = SM15M_MIN_AF + SM15M_NOTCH_AF * i;
    let y: number;
    if (repetition > 0) {
      // 经典公式：exp(-(r+1)/200 * (i - a*sqrt(2/(r+1))))
      y = Math.exp(
        -(repetition + 1) / 200 *
          (i - afIndex * Math.sqrt(2.0 / (repetition + 1))),
      ) * (CURVE_REMEMBERED - SM15M_REQUESTED_FI);
    } else {
      // 经典公式：exp(-1/(10 + 1*(a+1)) * (i - a**0.6))
      y = Math.exp(
        -1.0 / (10 + 1 * (afIndex + 1)) * (i - Math.pow(afIndex, 0.6)),
      ) * (CURVE_REMEMBERED - SM15M_REQUESTED_FI);
    }
    points.push([afValue, Math.min(CURVE_REMEMBERED, y)]);
  }
  return points;
}

/** 遗忘曲线单元格键（`"repetition,af_index"`） */
function curveCellKey(repetition: number, afIndex: number): string {
  return `${repetition},${afIndex}`;
}

/**
 * 遗忘曲线矩阵（对应经典 ForgettingCurves）
 *
 * 经典实现是 `RANGE_REPETITION × RANGE_AF` 的全局矩阵；这里从"默认样点 +
 * 本卡片登记过的稀疏样点"确定性重建。未登记单元格完全由公式生成，
 * 因此不需要序列化整张矩阵。
 */
class ForgettingCurvesModel {
  /** `RANGE_REPETITION × RANGE_AF` 单元格矩阵 */
  readonly cells: ForgettingCurveModel[][];
  readonly #registered: SM15MCurvePoints;

  constructor(registered: SM15MCurvePoints) {
    this.#registered = {};
    for (const [cell, points] of Object.entries(registered)) {
      this.#registered[cell] = points.map(
        (point): SM15MPoint => [point[0], point[1]],
      );
    }

    this.cells = [];
    for (
      let repetition = 0;
      repetition < SM15M_RANGE_REPETITION;
      repetition += 1
    ) {
      const row: ForgettingCurveModel[] = [];
      for (let afIndex = 0; afIndex < SM15M_RANGE_AF; afIndex += 1) {
        const extra = this.#registered[curveCellKey(repetition, afIndex)] ??
          [];
        // 经典实现里默认样点在前、登记样点在后，超出上限时裁掉最老的样点
        const merged = [...defaultCurvePoints(repetition, afIndex), ...extra]
          .slice(-MAX_CURVE_POINTS);
        row.push(new ForgettingCurveModel(merged));
      }
      this.cells.push(row);
    }
  }

  /** 登记一次复习：按当前卡片状态定位单元格（对应经典 `register_point`） */
  registerPoint(grade: number, item: ItemState, nowMs: number): void {
    const afIndex = item.repetition > 0 ? itemAfIndex(item) : item.lapse;
    const uf = itemUf(item, nowMs);
    const cell = this.cells[item.repetition][afIndex];
    cell.registerPoint(grade, uf);

    const key = curveCellKey(item.repetition, afIndex);
    const points = this.#registered[key] ?? [];
    points.push([
      uf,
      grade >= SM15M_THRESHOLD_RECALL ? CURVE_REMEMBERED : CURVE_FORGOTTEN,
    ]);
    if (points.length > MAX_CURVE_POINTS) {
      points.splice(0, points.length - MAX_CURVE_POINTS);
    }
    this.#registered[key] = points;
  }

  /** 导出本卡片登记过的稀疏样点（用于序列化） */
  snapshot(): SM15MCurvePoints {
    const result: SM15MCurvePoints = {};
    for (const [cell, points] of Object.entries(this.#registered)) {
      result[cell] = points.map((point): SM15MPoint => [point[0], point[1]]);
    }
    return result;
  }
}

/** FI-G 评分图（对应经典 FI_G）：评分 → 期望遗忘指数 */
class FiGradeModel {
  points: SM15MPoint[];
  #graph: RegressionModel | null = null;

  constructor(points: readonly SM15MPoint[]) {
    this.points = points.map((point): SM15MPoint => [point[0], point[1]]);
  }

  /** 登记一个"期望遗忘指数 vs 评分"样点（评分偏移 +1，与经典一致） */
  update(grade: number, item: ItemState, nowMs: number): void {
    const expectedFi = (itemUf(item, nowMs) / item.of) * SM15M_REQUESTED_FI;
    this.#registerPoint(expectedFi, grade);
  }

  /** 给定评分，回归得到期望遗忘指数（夹到 0–100） */
  fi(grade: number): number {
    if (this.points.length === 0) return 50.0;
    const graph = this.#fittedGraph();
    return Math.max(0.0, Math.min(100.0, graph.x(grade + 1)));
  }

  /** 导出样点（用于序列化） */
  snapshot(): SM15MPoint[] {
    return this.points.map((point): SM15MPoint => [point[0], point[1]]);
  }

  #registerPoint(fi: number, grade: number): void {
    this.points.push([fi, grade + 1]);
    if (this.points.length > MAX_FI_GRADE_POINTS) {
      this.points = this.points.slice(-MAX_FI_GRADE_POINTS);
    }
    this.#graph = null;
  }

  #fittedGraph(): RegressionModel {
    if (this.#graph === null) {
      this.#graph = exponentialRegression(this.points);
    }
    return this.#graph;
  }
}

/** R-Factor 矩阵（对应经典 RFM）：遗忘曲线矩阵在目标保留率处的反查 */
class RfmModel {
  readonly #curves: ForgettingCurvesModel;

  constructor(curves: ForgettingCurvesModel) {
    this.#curves = curves;
  }

  /** `rf(repetition, af_index)` = 该单元格在 100 - requested_fi 保留率下的 U-Factor */
  rf(repetition: number, afIndex: number): number {
    return this.#curves.cells[repetition][afIndex].uf(
      100 - SM15M_REQUESTED_FI,
    );
  }
}

/**
 * O-Factor 矩阵（对应经典 OFM）
 *
 * 从 R-Factor 矩阵按重复次数轴拟合幂律衰减，再由 A-Factor 轴线性回归
 * 得到每个 A-Factor 的 O-Factor 幂律模型；重复次数 0 单独用指数回归。
 */
class OfmModel {
  /** 每个 A-Factor 索引对应的 O-Factor 模型（输入为重复次数索引） */
  #models: RegressionModel[] = [];
  /** 重复次数 0 的 O-Factor 模型（输入为 A-Factor 索引） */
  #model0: RegressionModel | null = null;

  constructor(rfm: RfmModel) {
    this.update(rfm);
  }

  /** 重新拟合全部 O-Factor 模型（对应经典 `update`） */
  update(rfm: RfmModel): void {
    const afFromIndex = (a: number): number =>
      a * SM15M_NOTCH_AF + SM15M_MIN_AF;
    const repFromIndex = (r: number): number => r + OFM_INITIAL_REP_VALUE;

    // D-factor：沿重复次数轴对每个 A-Factor 做定点幂律回归的斜率
    const dfs: number[] = [];
    for (let afIndex = 0; afIndex < SM15M_RANGE_AF; afIndex += 1) {
      const points: SM15MPoint[] = [];
      for (
        let repetition = 1;
        repetition < SM15M_RANGE_REPETITION;
        repetition += 1
      ) {
        points.push([repFromIndex(repetition), rfm.rf(repetition, afIndex)]);
      }
      const fixedPoint: SM15MPoint = [
        repFromIndex(1),
        afFromIndex(afIndex),
      ];
      dfs.push(fixedPointPowerLawRegression(points, fixedPoint).b);
    }

    // D-factor 变换后按 A-Factor 索引做线性回归
    const decayPoints: SM15MPoint[] = dfs.map((d, afIndex) => [
      afIndex,
      afFromIndex(afIndex) / (2.0 ** d),
    ]);
    const decay = linearRegression(decayPoints);

    // 为每个 A-Factor 构建幂律 O-Factor 模型
    const models: RegressionModel[] = [];
    for (let afIndex = 0; afIndex < SM15M_RANGE_AF; afIndex += 1) {
      const af = afFromIndex(afIndex);
      const dY = decay.y(afIndex);
      const b = dY === 0 ? 0 : Math.log(af / dY) / Math.log(repFromIndex(1));
      const model = powerLawModel(af / (repFromIndex(1) ** b), b);
      models.push({
        y: (repetition: number): number => model.y(repFromIndex(repetition)),
        x: (ofValue: number): number =>
          model.x(ofValue) - OFM_INITIAL_REP_VALUE,
        a: model.a,
        b: model.b,
      });
    }
    this.#models = models;

    // 重复次数 0 的 O-Factor：A-Factor 索引上的指数回归
    const ofm0Points: SM15MPoint[] = [];
    for (let afIndex = 0; afIndex < SM15M_RANGE_AF; afIndex += 1) {
      ofm0Points.push([afIndex, rfm.rf(0, afIndex)]);
    }
    this.#model0 = exponentialRegression(ofm0Points);
  }

  /** 给定重复次数与 A-Factor 索引的 O-Factor（对应经典 `of`） */
  of(repetition: number, afIndex: number): number {
    if (repetition === 0) {
      const model0 = this.#model0;
      if (model0 === null) {
        throw new ParticleError("SM-15M O-Factor 模型尚未初始化");
      }
      return model0.y(afIndex);
    }
    return this.#models[afIndex].y(repetition);
  }

  /**
   * 给定重复次数与 O-Factor，反查最接近的 A-Factor（对应经典 `af`）
   *
   * 先精确匹配（< 1e-10），否则取最近的 A-Factor 网格值。
   */
  af(repetition: number, ofValue: number): number {
    for (let afIndex = 0; afIndex < SM15M_RANGE_AF; afIndex += 1) {
      if (Math.abs(this.of(repetition, afIndex) - ofValue) < 1e-10) {
        return afIndex * SM15M_NOTCH_AF + SM15M_MIN_AF;
      }
    }
    let best = Number.POSITIVE_INFINITY;
    let bestAfIndex = 0;
    for (let afIndex = 0; afIndex < SM15M_RANGE_AF; afIndex += 1) {
      const distance = Math.abs(this.of(repetition, afIndex) - ofValue);
      if (distance < best) {
        best = distance;
        bestAfIndex = afIndex;
      }
    }
    return bestAfIndex * SM15M_NOTCH_AF + SM15M_MIN_AF;
  }
}

// ============================================================================
// Item 状态机（对应经典 Item）
// ============================================================================

/** 单卡状态（对应经典 Item 的可序列化部分） */
type ItemState = {
  /** 遗忘次数 */
  lapse: number;
  /** 连续重复次数 */
  repetition: number;
  /** O-Factor */
  of: number;
  /** 最优间隔（毫秒） */
  optimumIntervalMs: number;
  /** 下次到期时刻（UNIX 毫秒） */
  dueMs: number;
  /** 上次复习时刻（UNIX 毫秒）；null 表示无上次 */
  previousMs: number | null;
  /** A-Factor 历史 */
  afs: number[];
  /** 当前 A-Factor；null 表示尚未估计 */
  af: number | null;
};

/** 从 algodata 重建 Item（对应经典 `_algodata_to_item`） */
function itemFromData(data: AlgorithmData): ItemState {
  const item: ItemState = {
    lapse: integerField(data, "lapse"),
    repetition: integerField(data, "repetition"),
    of: numberField(data, "of_val"),
    optimumIntervalMs: 0,
    dueMs: 0,
    previousMs: null,
    afs: numberArrayField(data, "afs"),
    af: null,
  };

  const af = numberField(data, "af");
  if (af > 0) itemSetAf(item, af);
  if (item.afs.length > 0 && item.af === null) {
    itemSetAf(item, sum(item.afs) / item.afs.length);
  }

  // 最优间隔只保留天精度（经典 algodata 语义）
  const optimumDays = integerField(data, "optimum_interval_days");
  item.optimumIntervalMs = optimumDays > 0
    ? optimumDays * DAY_MS
    : SM15M_INTERVAL_BASE_MS;

  // 毫秒精度优先，退化至天精度
  const lastDateMs = integerField(data, "last_date_ms");
  if (lastDateMs !== 0) {
    item.previousMs = lastDateMs;
  } else {
    const lastDate = integerField(data, "last_date");
    item.previousMs = lastDate > 0 ? lastDate * DAY_MS : null;
  }

  const nextDateMs = integerField(data, "next_date_ms");
  if (nextDateMs !== 0) {
    item.dueMs = nextDateMs;
  } else {
    const nextDate = integerField(data, "next_date");
    item.dueMs = nextDate > 0 ? nextDate * DAY_MS : 0;
  }

  return item;
}

/** 新激活重置（对应经典 `revisor` 里的 is_new_activation 分支） */
function resetItem(item: ItemState): void {
  item.repetition = -1;
  item.lapse = 0;
  item.of = 1.0;
  item.optimumIntervalMs = SM15M_INTERVAL_BASE_MS;
  item.previousMs = null;
  item.dueMs = 0;
  item.afs = [];
  item.af = null;
  itemSetAf(item, 2.5);
}

/** 设置 A-Factor：吸附到 [MIN_AF, MAX_AF] 网格（对应经典 `Item.af(value)`） */
function itemSetAf(item: ItemState, value: number): void {
  const notch = pythonRound((value - SM15M_MIN_AF) / SM15M_NOTCH_AF);
  item.af = Math.max(
    SM15M_MIN_AF,
    Math.min(SM15M_MAX_AF, SM15M_MIN_AF + notch * SM15M_NOTCH_AF),
  );
}

/** 当前 A-Factor 最近的网格索引（对应经典 `Item.af_index`） */
function itemAfIndex(item: ItemState): number {
  const target = item.af ?? SM15M_MIN_AF;
  let best = Number.POSITIVE_INFINITY;
  let bestIndex = 0;
  for (let afIndex = 0; afIndex < SM15M_RANGE_AF; afIndex += 1) {
    const distance = Math.abs(
      target - (SM15M_MIN_AF + afIndex * SM15M_NOTCH_AF),
    );
    if (distance < best) {
      best = distance;
      bestIndex = afIndex;
    }
  }
  return bestIndex;
}

/** 距离上次复习的毫秒数（对应经典 `Item.interval`） */
function itemInterval(item: ItemState, nowMs: number): number {
  if (item.previousMs === null) return SM15M_INTERVAL_BASE_MS;
  return nowMs - item.previousMs;
}

/** U-Factor：实际间隔 / 修正后的最优间隔（对应经典 `Item.uf`） */
function itemUf(item: ItemState, nowMs: number): number {
  const adjusted = item.optimumIntervalMs / item.of;
  return adjusted === 0 ? 0 : itemInterval(item, nowMs) / adjusted;
}

/** 成功复习后更新 A-Factor（对应经典 `Item._update_af`） */
function itemUpdateAf(
  item: ItemState,
  grade: number,
  nowMs: number,
  state: SM15MState,
): void {
  const estimatedFi = Math.max(1.0, state.fiGrade.fi(grade));
  const correctedUf = itemUf(item, nowMs) * (SM15M_REQUESTED_FI / estimatedFi);

  let estimatedAf: number;
  if (item.repetition > 0) {
    estimatedAf = state.ofm.af(item.repetition, correctedUf);
  } else {
    estimatedAf = Math.max(
      SM15M_MIN_AF,
      Math.min(SM15M_MAX_AF, correctedUf),
    );
  }
  item.afs.push(estimatedAf);
  if (item.afs.length > MAX_AFS_COUNT) {
    item.afs = item.afs.slice(-MAX_AFS_COUNT);
  }

  // 带权平均：越新的估计权重越大（权重 1, 2, 3 ...）
  const afs = item.afs;
  const weightedSum = sum(afs.map((af, index) => af * (index + 1)));
  const weightTotal = (afs.length * (afs.length + 1)) / 2;
  itemSetAf(item, weightTotal === 0 ? estimatedAf : weightedSum / weightTotal);
}

/** 成功复习后更新间隔 / O-Factor / 到期时间（对应经典 `Item._I`） */
function itemIntervalUpdate(
  item: ItemState,
  nowMs: number,
  ofm: OfmModel,
): void {
  const afIndex = item.repetition === 0 ? item.lapse : itemAfIndex(item);
  const ofValue = ofm.of(item.repetition, afIndex);
  item.of = Math.max(
    1.0,
    (ofValue - 1) * (itemInterval(item, nowMs) / item.optimumIntervalMs) + 1,
  );
  item.optimumIntervalMs = pythonRound(item.optimumIntervalMs * item.of);
  item.previousMs = nowMs;
  item.dueMs = nowMs + item.optimumIntervalMs;
}

/** 单次评分后的 Item 状态迭代（对应经典 `Item.answer`） */
function itemAnswer(
  item: ItemState,
  grade: number,
  nowMs: number,
  state: SM15MState,
): void {
  if (item.repetition >= 0) {
    itemUpdateAf(item, grade, nowMs, state);
  }

  if (grade >= SM15M_THRESHOLD_RECALL) {
    if (item.repetition < SM15M_RANGE_REPETITION - 1) {
      item.repetition += 1;
    }
    itemIntervalUpdate(item, nowMs, state.ofm);
  } else {
    if (item.lapse < SM15M_RANGE_AF - 1) {
      item.lapse += 1;
    }
    item.optimumIntervalMs = SM15M_INTERVAL_BASE_MS;
    item.previousMs = null;
    item.dueMs = nowMs;
    item.repetition = -1;
  }
}

// ============================================================================
// 调度器模型状态（对应经典全局 SM 实例里与单卡相关的部分）
// ============================================================================

/** 纯算法内的 "SM 模型" 状态：全部可由 algodata 重建 */
type SM15MState = {
  fiGrade: FiGradeModel;
  curves: ForgettingCurvesModel;
  rfm: RfmModel;
  ofm: OfmModel;
};

/** 从 algodata 重建模型状态（对应经典 `_get_global_sm()` 的加载路径） */
function buildState(data: AlgorithmData): SM15MState {
  const fiGrade = new FiGradeModel(readFiGradePoints(data));
  const curves = new ForgettingCurvesModel(readCurvePoints(data));
  const rfm = new RfmModel(curves);
  const ofm = new OfmModel(rfm);
  return { fiGrade, curves, rfm, ofm };
}

/**
 * 对应经典 `SM._update`：卡片已有重复历史时，先把本次复习结果登记进
 * 遗忘曲线与 FI-G 图，再迭代卡片状态。
 */
function updateModel(
  state: SM15MState,
  grade: number,
  item: ItemState,
  nowMs: number,
): void {
  if (item.repetition < 0) return;
  state.curves.registerPoint(grade, item, nowMs);
  state.ofm.update(state.rfm);
  state.fiGrade.update(grade, item, nowMs);
}

// ============================================================================
// 序列化（对应经典 `_item_to_algodata`）
// ============================================================================

/** UNIX 毫秒 → 日戳（自 1970-01-01 UTC 的整数天，向下取整） */
function daystampFromMs(ms: number): Daystamp {
  return Math.floor(ms / DAY_MS);
}

/** 把内部 Item 状态与模型历史写回 algodata（不修改入参） */
function itemToData(
  data: AlgorithmData,
  item: ItemState,
  state: SM15MState,
  rating: Rating,
  clock: Clock,
): SM15MData {
  // 失败后 previous_date 为空：经典实现保留旧 last_date / last_date_ms
  let lastDateMs = integerField(data, "last_date_ms");
  let lastDate = integerField(data, "last_date");
  if (item.previousMs !== null) {
    lastDateMs = Math.trunc(item.previousMs);
    lastDate = daystampFromMs(item.previousMs);
  }

  const nextDateMs = Math.trunc(item.dueMs);
  const nextDate = daystampFromMs(item.dueMs);
  const interval = Math.max(0, nextDate - lastDate);

  return {
    // 保留 algodata 里其它（未知）字段，与经典"就地更新"语义一致
    ...data,
    lapse: item.lapse,
    repetition: item.repetition,
    of_val: item.of,
    optimum_interval_days: pythonRound(
      Math.max(item.optimumIntervalMs, 0) / DAY_MS,
    ),
    afs: [...item.afs],
    af: item.af ?? 0.0,
    real_rept: integerField(data, "real_rept") + 1,
    rept: integerField(data, "rept") +
      (rating >= SM15M_THRESHOLD_RECALL ? 1 : 0),
    interval,
    last_date: lastDate,
    next_date: nextDate,
    // is_activated 由 Electron 负责（activate()），这里原样保留并统一成 0/1
    is_activated: activationFlag(data),
    last_date_ms: lastDateMs,
    next_date_ms: nextDateMs,
    last_modify: clock.timestamp(),
    fi_g_points: state.fiGrade.snapshot(),
    forgetting_curve_points: state.curves.snapshot(),
  };
}

/** 数字格式化为 Python `str(float)` 风格（整数补 `.0`） */
function pythonFloatString(value: number): string {
  return Number.isInteger(value) ? value.toFixed(1) : String(value);
}

// ============================================================================
// Algorithm 端口实现
// ============================================================================

/**
 * SM-15M 算法实例
 *
 * 无状态纯策略：所有状态（含经典实现里跨回复用的模型历史）都在传入的
 * algodata 里，可直接注入给 `Electron` / `Atom`（见
 * `models/particles/electron.ts` 的 `Algorithm` 端口）。
 */
export const sm15mAlgorithm: Algorithm = {
  name: SM15M_NAME,

  defaults(clock: Clock): SM15MData {
    return {
      lapse: 0,
      repetition: -1,
      of_val: 1.0,
      optimum_interval_days: 0,
      afs: [],
      af: 0.0,
      real_rept: 0,
      rept: 0,
      interval: 0,
      last_date: 0,
      next_date: 0,
      is_activated: 0,
      last_date_ms: 0,
      next_date_ms: 0,
      last_modify: clock.timestamp(),
      fi_g_points: defaultFiGradePoints(),
      forgetting_curve_points: {},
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
      throw new ParticleError("SM-15M 数据不完整，无法执行 revise");
    }

    const nowMs = clock.timestamp() * 1000;
    const item = itemFromData(data);
    if (isNewActivation) resetItem(item);

    const state = buildState(data);
    // 对齐经典 SM.answer 的顺序：_update（登记模型）→ item.answer
    updateModel(state, rating, item, nowMs);
    itemAnswer(item, rating, nowMs, state);

    return itemToData(data, item, state, rating, clock);
  },

  isDue(data: AlgorithmData, clock: Clock): boolean {
    // 只判断日期，不判断激活状态：是否激活由 Electron.isDue() 负责
    const nextDateMs = integerField(data, "next_date_ms");
    if (nextDateMs !== 0) {
      // 毫秒精度优先（经典实现同样如此）
      return nextDateMs <= Math.trunc(clock.timestamp() * 1000);
    }
    // 退化至天精度
    return integerField(data, "next_date") <= clock.daystamp();
  },

  nextDate(data: AlgorithmData): Daystamp {
    return integerField(data, "next_date");
  },

  getRating(data: AlgorithmData): string {
    // 经典实现返回 str(af)；这里保持 Python 浮点数格式化风格
    return pythonFloatString(numberField(data, "af"));
  },
};
