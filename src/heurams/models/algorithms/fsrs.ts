/**
 * FSRS 算法（Free Spaced Repetition Scheduler）
 *
 * 基于 `npm:ts-fsrs`（当前解析到 **4.7.1**，算法版本 **FSRS-5.0**）实现
 * `particles/electron.ts` 的 {@link Algorithm} 端口，algodata 字段与经典
 * Python 适配器（`HeurAMS-Classic/src/heurams/kernel/algorithms/fsrs.py`，
 * 基于 py-fsrs 6.3.1）保持同名兼容：
 *
 * - FSRS 特有：`fsrs_state` / `fsrs_step` / `fsrs_stability` / `fsrs_difficulty`；
 * - 公共字段：`real_rept` / `rept` / `interval` / `last_date` / `next_date` /
 *   `is_activated` / `last_modify`。
 *
 * ## 调度参数（ts-fsrs 默认值，升级依赖时以此为准）
 *
 * `fsrs()` 不传参，使用 ts-fsrs 的默认参数：
 *
 * - `request_retention = 0.9`（目标保留率）
 * - `maximum_interval = 36500`（天）
 * - `enable_fuzz = false`（关闭随机抖动 → 调度确定）
 * - `enable_short_term = true`（启用短期间隔：Again/Hard 走分钟级重试）
 * - `w = [0.40255, 1.18385, 3.173, 15.69105, 7.1949, 0.5345, 1.4604,
 *   0.0046, 1.54575, 0.1192, 1.01925, 1.9395, 0.11, 0.29605, 2.2698,
 *   0.2315, 2.9898, 0.51655, 0.6621]`（FSRS-5 的 19 个权重）
 *
 * 与经典实现的差异：经典适配器把 Scheduler 状态持久化到全局文件
 * `fsrs_scheduler_state.json`；这里**不读写任何全局文件**，每次都用上面这组
 * 确定性的默认参数（`enable_fuzz=false`，因此没有随机源）。
 *
 * ## 评分映射（与经典一致）
 *
 * feedback 0–5 → ts-fsrs Rating：`<= 2` → Again，`3` → Hard，`4` → Good，
 * `5` → Easy。`real_rept` 每次 +1；`rating >= 3`（成功回忆）时 `rept` +1，
 * 与经典适配器一致（Again 不重置 `rept`）。
 *
 * ## 状态 / 日期映射
 *
 * - `fsrs_state`：ts-fsrs `State` 数值（0=New、1=Learning、2=Review、
 *   3=Relearning）。经典 py-fsrs 6 **没有 New 状态**（Learning=1、Review=2、
 *   Relearning=3），所以 1/2/3 的数值天然兼容；只有 New=0 是新状态。
 *   为兼容经典默认记录，`defaults()` 仍写 `fsrs_state = 1`（Learning）+
 *   `fsrs_step = 0`；此时 `fsrs_stability = fsrs_difficulty = 0` 表示“记忆参数
 *   尚未计算”，读取时按空卡（`State.New`）处理，避免把 0 当成已计算的内存量。
 * - `fsrs_step`：**ts-fsrs 4.7.1 的 `Card` 没有 step 字段**（它的短期调度不维护
 *   学习步索引，而是固定 5/10 分钟重试）。该字段仅作经典数据兼容占位：读取时
 *   校验合法性、不参与调度；写入时 Review 状态记 `-1`、其余状态记 `0`。
 * - `fsrs_stability`：ts-fsrs 的单位是**天**（保留率 90% 对应的间隔），而经典
 *   py-fsrs 6 的是**秒**；字段名兼容但数值语义不同（见下方“已知差异”）。
 * - `fsrs_difficulty`：难度，ts-fsrs 取值 `[1, 10]`；`0` 表示尚未计算。
 * - `last_date` / `next_date`：日戳（自 1970-01-01 UTC 起的天数），分别由
 *   `Card.last_review` / `Card.due` 按 UTC 整天向下取整换算；
 *   `last_modify` 取注入时钟的 UNIX 秒。
 * - `interval = max(0, next_date - last_date)`（与经典一致，以天计）。
 * - `is_activated` 由 Electron 维护，这里只原样保留并兼容 0/1 与 boolean。
 *
 * ## 已知差异 / 局限
 *
 * 1. ts-fsrs 4.7.1 的 `Card` 没有 `step`（见上），`fsrs_step` 只能是兼容占位；
 *    经典数据的 step 不参与调度。
 * 2. 经典 py-fsrs 与 ts-fsrs 的短期调度语义不同（经典是 learning_steps 索引，
 *    ts-fsrs 4.7.1 是固定重试间隔），因此升级历史数据后学习阶段的间隔序列会与
 *    经典不完全一致。
 * 3. daystamp 只有天粒度：分钟级学习步（Again/Hard 的 5/10 分钟重试）折算后
 *    `next_date` 仍是当天，`Electron.isDue()` 可能当天再次判定到期；这与经典
 *   适配器用日戳判断的行为一致，属于已知粒度限制。
 * 4. 新激活（`isNewActivation`）从空卡开始，但 `real_rept` / `rept` 不重置
 *    （继续在旧记录上累加），与经典适配器一致。
 * 5. 没有保存 `Card.reps` / `lapses`：它们不影响 ts-fsrs 4.7.1 的间隔计算
 *    （fuzz 关闭时 `reps` 只用于 seed），所以每次映射时按 0 传入。
 *
 * `revise` 是纯函数：不修改入参 `data`，不读写全局状态，返回全新记录。
 *
 * @module
 */

// 任务约定：deno.json 的 import map 由 Lead 统一收口，本模块先直接使用 npm: 说明符。
// deno-lint-ignore no-import-prefix -- import map 由 Lead 统一维护，暂不改 deno.json
import * as tsFsrs from "npm:ts-fsrs@4";

import type { Algorithm, AlgorithmData } from "../particles/electron.ts";
import {
  type Clock,
  type Daystamp,
  ParticleError,
  type Rating,
  type Timestamp,
} from "../particles/types.ts";

/** FSRS 的算法名，同时是 algodata 里的键 */
export const FSRS_NAME = "FSRS";

/** 一天的毫秒数（日戳 ↔ UTC Date 换算） */
const MS_PER_DAY = 86_400_000;

/** FSRS 算法数据结构（snake_case，兼容经典 algodata） */
export type FSRSData = {
  /** ts-fsrs 状态：0=New、1=Learning、2=Review、3=Relearning */
  fsrs_state: number;
  /** 学习步索引：ts-fsrs 4.7.1 无此概念，仅经典兼容占位（Review 为 -1） */
  fsrs_step: number;
  /** 稳定性（天）；0 表示尚未计算 */
  fsrs_stability: number;
  /** 难度；0 表示尚未计算，计算后落在 [1, 10] */
  fsrs_difficulty: number;
  /** 累计复习次数（含重学） */
  real_rept: number;
  /** 成功回忆次数（评分 ≥ 3） */
  rept: number;
  /** 当前间隔（天） */
  interval: number;
  /** 上次复习日戳 */
  last_date: Daystamp;
  /** 下次复习日戳，-1 表示无计划 */
  next_date: Daystamp;
  /** 激活标志（经典 int 0/1；旧数据可能是 boolean，迭代后统一成 0/1） */
  is_activated: 0 | 1;
  /** 最后修改的 UNIX 秒 */
  last_modify: Timestamp;
};

/** 必须是非负整数的计数字段 */
const COUNT_FIELDS = ["real_rept", "rept", "interval"] as const;

/** 默认调度器：只读参数、无状态（fuzz 关闭，因此调度完全确定） */
const DEFAULT_SCHEDULER = tsFsrs.fsrs();

/** algodata 里的单个字段值（含缺失时的 `undefined`） */
type JsonField = AlgorithmData[string] | undefined;

/** 是否是有限数字（排除 NaN / ±Infinity / 非数字） */
function isFiniteNumber(value: JsonField): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** 从算法数据里读有效数字字段；缺失/类型不对直接报错，不静默给默认值 */
function numberField(data: AlgorithmData, key: string): number {
  const value = data[key];
  if (!isFiniteNumber(value)) {
    throw new ParticleError(`FSRS 数据缺少有效数字字段 "${key}"`);
  }
  return value;
}

/** 从算法数据里读整数字段，并检查下界；失败直接报错 */
function integerField(data: AlgorithmData, key: string, min: number): number {
  const value = data[key];
  if (!isFiniteNumber(value) || !Number.isInteger(value) || value < min) {
    throw new ParticleError(`FSRS 数据缺少有效整数字段 "${key}"`);
  }
  return value;
}

/**
 * 读取 ts-fsrs 状态枚举值
 *
 * 0/1/2/3 分别对应 New/Learning/Review/Relearning；越界值直接报错。
 */
function stateField(data: AlgorithmData): tsFsrs.State {
  const value = integerField(data, "fsrs_state", 0);
  switch (value) {
    case tsFsrs.State.New:
    case tsFsrs.State.Learning:
    case tsFsrs.State.Review:
    case tsFsrs.State.Relearning:
      return value;
    default:
      throw new ParticleError(`FSRS 数据的状态值非法: ${value}`);
  }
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
  throw new ParticleError(`FSRS 数据缺少有效激活标志 "is_activated"`);
}

/** 日戳 → UTC 零点 Date */
function daystampToDate(daystamp: Daystamp): Date {
  return new Date(daystamp * MS_PER_DAY);
}

/** Date → 日戳（按 UTC 整天向下取整，与经典 `_datetime_to_daystamp` 一致） */
function dateToDaystamp(date: Date): Daystamp {
  return Math.floor(date.getTime() / MS_PER_DAY);
}

/**
 * feedback 0–5 → ts-fsrs Rating
 *
 * 经典映射（与 `fsrs.py::_feedback_to_rating` 一致）：
 * `<=2` Again、`3` Hard、`4` Good、`5` Easy。
 */
function feedbackToGrade(rating: Rating): tsFsrs.Grade {
  if (rating <= 2) return tsFsrs.Rating.Again;
  if (rating === 3) return tsFsrs.Rating.Hard;
  if (rating === 4) return tsFsrs.Rating.Good;
  return tsFsrs.Rating.Easy;
}

/**
 * 把 algodata 映射成 ts-fsrs `Card`
 *
 * 经典 py-fsrs 6 没有 New 状态：未复习过的经典记录是 state=1(Learning)、
 * step=0，且 stability / difficulty 都是 0（记忆参数尚未计算）。这种记录按
 * 空卡处理，否则短期调度器会把 0 当作已计算的内存参数。
 *
 * ts-fsrs 4.7.1 的 `Card` 没有 step 字段，`fsrs_step` 不参与调度。
 */
function dataToCard(data: AlgorithmData, reviewDate: Date): tsFsrs.Card {
  const stability = numberField(data, "fsrs_stability");
  const difficulty = numberField(data, "fsrs_difficulty");

  // 记忆参数未计算：等价于经典实现里的“新卡”
  if (stability === 0 && difficulty === 0) {
    return tsFsrs.createEmptyCard(reviewDate);
  }

  const lastDate = integerField(data, "last_date", 0);
  const nextDate = integerField(data, "next_date", -1);

  return {
    due: nextDate > 0 ? daystampToDate(nextDate) : reviewDate,
    stability,
    difficulty,
    elapsed_days: 0,
    scheduled_days: 0,
    reps: 0,
    lapses: 0,
    state: stateField(data),
    last_review: lastDate > 0 ? daystampToDate(lastDate) : undefined,
  };
}

/**
 * 校验一份 algodata 是否是可用的 FSRS 记录（不修改数据）
 *
 * 严格校验字段类型 / 整数性 / 取值范围；允许额外扩展字段。跨字段一致性
 * （如 state 与记忆参数是否匹配）不做要求，以兼容经典数据与旧记录。
 */
function checkIntegrity(data: AlgorithmData): boolean {
  // 状态必须是 0..3 的整数
  const state = data["fsrs_state"];
  if (
    !isFiniteNumber(state) || !Number.isInteger(state) || state < 0 || state > 3
  ) {
    return false;
  }

  // 学习步：ts-fsrs 无此概念，只要求是 >= -1 的整数（-1 表示 Review 无步进）
  const step = data["fsrs_step"];
  if (!isFiniteNumber(step) || !Number.isInteger(step) || step < -1) {
    return false;
  }

  // 稳定性：有限且非负（0 = 尚未计算）
  const stability = data["fsrs_stability"];
  if (!isFiniteNumber(stability) || stability < 0) {
    return false;
  }

  // 难度：有限且在 [0, 10]（0 = 尚未计算）
  const difficulty = data["fsrs_difficulty"];
  if (!isFiniteNumber(difficulty) || difficulty < 0 || difficulty > 10) {
    return false;
  }

  // 公共计数字段必须是非负整数
  for (const key of COUNT_FIELDS) {
    const value = data[key];
    if (!isFiniteNumber(value) || !Number.isInteger(value) || value < 0) {
      return false;
    }
  }

  // 日戳必须是非负整数；next_date 额外允许 -1（无计划）
  const lastDate = data["last_date"];
  if (
    !isFiniteNumber(lastDate) || !Number.isInteger(lastDate) || lastDate < 0
  ) {
    return false;
  }
  const nextDate = data["next_date"];
  if (
    !isFiniteNumber(nextDate) || !Number.isInteger(nextDate) || nextDate < -1
  ) {
    return false;
  }

  // last_modify 是 UNIX 秒，允许小数，但必须是有限数字
  if (!isFiniteNumber(data["last_modify"])) return false;

  // 激活标志：兼容经典的 int 0/1 与旧数据的 boolean
  const activated = data["is_activated"];
  return activated === 0 || activated === 1 || typeof activated === "boolean";
}

/**
 * FSRS 算法实例
 *
 * 无状态纯策略：所有状态都在传入的 algodata 里，可直接注入给
 * `Electron` / `Atom`（见 `models/particles/electron.ts` 的 `Algorithm` 端口）。
 */
export const fsrsAlgorithm: Algorithm = {
  name: FSRS_NAME,

  defaults(clock: Clock): FSRSData {
    // 兼容经典 defaults：state=1(Learning)/step=0，记忆参数为 0（表示未计算），
    // 读取时会按空卡处理（见 dataToCard）。
    return {
      fsrs_state: 1,
      fsrs_step: 0,
      fsrs_stability: 0,
      fsrs_difficulty: 0,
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
      throw new ParticleError("FSRS 数据不完整，无法执行 revise");
    }

    // 归一化激活标志（true → 1），并一次性取时钟，保证纯函数内时间一致
    const activated = activationFlag(data);
    const now = clock.timestamp();
    const reviewDate = new Date(now * 1000);
    const grade = feedbackToGrade(rating);

    // 新激活从空卡开始（经典实现同样是 Card()），普通复习从 algodata 恢复
    const card = isNewActivation
      ? tsFsrs.createEmptyCard(reviewDate)
      : dataToCard(data, reviewDate);
    const { card: nextCard } = DEFAULT_SCHEDULER.next(card, reviewDate, grade);

    // 日戳：last_date 取本次复习日（Card.last_review），next_date 取到期日；
    // 分钟级学习步折算后仍是同一天，interval 因此可能为 0（天粒度限制）
    const lastDate = nextCard.last_review
      ? dateToDaystamp(nextCard.last_review)
      : numberField(data, "last_date");
    const nextDate = dateToDaystamp(nextCard.due);

    // 连续成功次数：与经典一致，Again（<=2）不重置、只不累加
    const rept = numberField(data, "rept") + (rating >= 3 ? 1 : 0);

    return {
      // 保留扩展字段（兼容旧数据里的附加键）
      ...data,
      fsrs_state: nextCard.state,
      // ts-fsrs 4.7.1 没有 step：Review 记 -1（经典约定），其余状态记 0
      fsrs_step: nextCard.state === tsFsrs.State.Review ? -1 : 0,
      fsrs_stability: nextCard.stability,
      fsrs_difficulty: nextCard.difficulty,
      real_rept: numberField(data, "real_rept") + 1,
      rept,
      interval: Math.max(0, nextDate - lastDate),
      last_date: lastDate,
      next_date: nextDate,
      // is_activated 由 Electron 负责（activate()），这里原样保留并统一成 0/1
      is_activated: activated,
      last_modify: now,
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
    // 与经典 fsrs.py::get_rating 一致：直接返回 difficulty 的十进制字符串
    return String(numberField(data, "fsrs_difficulty"));
  },
};
