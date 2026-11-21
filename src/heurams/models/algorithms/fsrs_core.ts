/**
 * FSRS-5 调度核心（本地实现，去掉 `npm:ts-fsrs` 运行时依赖）
 *
 * 本文件是 **ts-fsrs 4.7.1**（FSRS-5.0）调度路径的逐函数移植，只保留 heurams
 * 适配器实际使用的部分：默认参数下的 `next(card, now, grade)` 卡片调度，
 * 以及 `createEmptyCard`。不包含 library 接口（repeat/rollback/forget/
 * reschedule）、日志对象与可配置参数。
 *
 * 移植来源（Deno 缓存 `npm:ts-fsrs@4.7.1` 的 sourcemap 原始 TS）：
 *
 * - `src/fsrs/models.ts`（State / Rating / Card）
 * - `src/fsrs/default.ts`（默认参数 / createEmptyCard / 权重）
 * - `src/fsrs/help.ts`（date_diff / date_scheduler / dateDiffInDays / clamp）
 * - `src/fsrs/algorithm.ts`（init_* / next_* 公式）
 * - `src/fsrs/abstract_scheduler.ts`、`src/fsrs/impl/basic_scheduler.ts`
 *   （init / review / newState / learningState / reviewState 的卡片部分）
 *
 * 默认参数（原 `fsrs()` 无参调用的等价取值）：
 * `request_retention = 0.9`、`maximum_interval = 36500`、
 * `enable_fuzz = false`（无随机源，调度确定）、`enable_short_term = true`
 * （启用 BasicScheduler：Again/Hard 走 5/10 分钟短期重试）。
 *
 * 与原实现的差异：只返回新卡片（不含 ReviewLog）；原实现在 `reviewState`
 * 会先把四档评分都算一遍再取其一，本移植只计算请求的评分——四档卡片互相
 * 独立，结果逐值相同（差分测试覆盖全部状态 × 评分 × 边界数据的全组合）。
 *
 * 迁移迁移约定：`models/algorithms/fsrs.ts` 的 algodata 字段/映射不变；
 * 本文件只替换调度计算来源，升级 FSRS 版本时需同步 `fsrs_test.ts` 的 golden。
 *
 * 原库许可证（MIT）：
 *
 * MIT License
 *
 * Copyright (c) 2025 Open Spaced Repetition
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 *
 * @module
 */

// ============================================================================
// 类型（对应 ts-fsrs src/fsrs/models.ts）
// ============================================================================

/** 卡片状态（数值与 ts-fsrs / 经典 py-fsrs 1–3 兼容） */
export enum State {
  New = 0,
  Learning = 1,
  Review = 2,
  Relearning = 3,
}

/** 评分（0 为 Manual，本适配器不会使用；1–4 对应 Again/Hard/Good/Easy） */
export enum Rating {
  Manual = 0,
  Again = 1,
  Hard = 2,
  Good = 3,
  Easy = 4,
}

/** 可调度评分：Again / Hard / Good / Easy */
export type Grade = Exclude<Rating, Rating.Manual>;

/** 调度卡片（字段与 ts-fsrs `Card` 相同；只保留调度需要的字段） */
export interface Card {
  /** 到期时间 */
  due: Date;
  /** 稳定性（保留率 90% 对应的间隔，单位天） */
  stability: number;
  /** 难度（[1, 10]；0 表示尚未计算） */
  difficulty: number;
  /** 距上次复习经过的天数（调度时按 UTC 整天差计算） */
  elapsed_days: number;
  /** 本次排期的天数 */
  scheduled_days: number;
  /** 复习次数（本适配器不持久化，恒按 0 注入后 +1） */
  reps: number;
  /** 遗忘次数（本适配器不持久化，恒按 0 注入） */
  lapses: number;
  /** 卡片状态 */
  state: State;
  /** 上次复习时间；从未复习为 undefined */
  last_review?: Date;
}

// ============================================================================
// 固定参数（对应 ts-fsrs src/fsrs/default.ts 的默认值）
// ============================================================================

/**
 * FSRS-5 的 19 个权重（ts-fsrs `default_w`）
 *
 * 原实现会对参数做 `CLAMP_PARAMETERS` 夹取；这组默认值全部落在合法区间内，
 * 夹取是恒等变换（差分测试逐值确认），因此这里直接使用常量，避免把整张
 * 夹取表搬进内核。
 */
const W: readonly number[] = Object.freeze([
  0.40255,
  1.18385,
  3.173,
  15.69105,
  7.1949,
  0.5345,
  1.4604,
  0.0046,
  1.54575,
  0.1192,
  1.01925,
  1.9395,
  0.11,
  0.29605,
  2.2698,
  0.2315,
  2.9898,
  0.51655,
  0.6621,
]);

/** 目标保留率（ts-fsrs `default_request_retention`） */
const REQUEST_RETENTION = 0.9;

/** 最大间隔（天；ts-fsrs `default_maximum_interval`） */
const MAXIMUM_INTERVAL = 36500;

/** 稳定性下界（ts-fsrs `S_MIN`） */
const S_MIN = 0.01;

/** 遗忘曲线衰减率（ts-fsrs `DECAY`） */
const DECAY = -0.5;

/** 遗忘曲线缩放因子（ts-fsrs `FACTOR` = 19 / 81） */
const FACTOR = 19 / 81;

/**
 * 间隔修正系数：`(request_retention^(1/DECAY) - 1) / FACTOR`
 *
 * 默认保留率下等于 1（原实现用 `toFixed(8)` 计算并缓存）。
 */
const INTERVAL_MODIFIER = +((Math.pow(REQUEST_RETENTION, 1 / DECAY) - 1) /
  FACTOR).toFixed(8);

/** 一天的毫秒数 */
const MS_PER_DAY = 86_400_000;

/** 一分钟的毫秒数 */
const MS_PER_MINUTE = 60_000;

// ============================================================================
// 基础工具（对应 ts-fsrs src/fsrs/help.ts 的 clamp/date_*）
// ============================================================================

/** 夹取到 [min, max] */
function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

/**
 * 日期偏移：`isDay` 为 true 按天，否则按分钟（ts-fsrs `date_scheduler`）
 */
function date_scheduler(now: Date, t: number, isDay?: boolean): Date {
  return new Date(
    now.getTime() + (isDay ? t * 24 * 60 * 60 * 1000 : t * MS_PER_MINUTE),
  );
}

/**
 * 两个 UTC 日期的整天差（ts-fsrs `dateDiffInDays`：先丢弃时分秒）
 */
function date_diff_in_days(last: Date, cur: Date): number {
  const utc1 = Date.UTC(
    last.getUTCFullYear(),
    last.getUTCMonth(),
    last.getUTCDate(),
  );
  const utc2 = Date.UTC(
    cur.getUTCFullYear(),
    cur.getUTCMonth(),
    cur.getUTCDate(),
  );
  return Math.floor((utc2 - utc1) / MS_PER_DAY);
}

// ============================================================================
// 版本常量
// ============================================================================

/** 本实现对应的 FSRS 算法版本（与 ts-fsrs 4.7.1 的 `FSRSVersion` 对应） */
export const FSRS_VERSION = "FSRS-5.0";

// ============================================================================
// 记忆公式（对应 ts-fsrs src/fsrs/algorithm.ts，逐函数移植）
// ============================================================================

/**
 * 遗忘曲线 R(t,S) = (1 + FACTOR * t / S)^DECAY
 *
 * 原实现返回 `+Math.pow(...).toFixed(8)`（8 位小数）。
 */
function forgetting_curve(elapsed_days: number, stability: number): number {
  return +Math.pow(1 + (FACTOR * elapsed_days) / stability, DECAY).toFixed(8);
}

/**
 * 初始稳定性 S_0(G) = max(w[G-1], 0.1)
 */
function init_stability(g: Grade): number {
  return Math.max(W[g - 1], 0.1);
}

/**
 * 难度夹取：`min(max(+D.toFixed(8), 1), 10)`
 */
function constrain_difficulty(difficulty: number): number {
  return Math.min(Math.max(+difficulty.toFixed(8), 1), 10);
}

/**
 * 初始难度 D_0(G) = constrain(w_4 - e^((G-1)*w_5) + 1)
 */
function init_difficulty(g: Grade): number {
  return constrain_difficulty(W[4] - Math.exp((g - 1) * W[5]) + 1);
}

/**
 * 间隔：`min(max(1, round(S * intervalModifier)), maximum_interval)`
 *
 * 原实现的 `apply_fuzz` 在 `enable_fuzz=false` 时只做 `Math.round(ivl)`，
 * 这里内联等价逻辑（结果恒相同）。
 */
function next_interval(s: number, _elapsed_days: number): number {
  const newInterval = Math.min(
    Math.max(1, Math.round(s * INTERVAL_MODIFIER)),
    MAXIMUM_INTERVAL,
  );
  return Math.round(newInterval);
}

/**
 * 线性阻尼：`delta_d * (10 - old_d) / 9`（8 位小数）
 */
function linear_damping(delta_d: number, old_d: number): number {
  return +((delta_d * (10 - old_d)) / 9).toFixed(8);
}

/**
 * 难度均值回归：`w_7 * init + (1 - w_7) * current`（8 位小数）
 */
function mean_reversion(init: number, current: number): number {
  return +(W[7] * init + (1 - W[7]) * current).toFixed(8);
}

/**
 * 下次难度：`D' = constrain(mean_reversion(D_0(Easy), D + linear_damping(...)))`
 */
function next_difficulty(d: number, g: Grade): number {
  const delta_d = -W[6] * (g - 3);
  const next_d = d + linear_damping(delta_d, d);
  return constrain_difficulty(
    mean_reversion(init_difficulty(Rating.Easy), next_d),
  );
}

/**
 * 成功回忆后的稳定性（8 位小数，夹取到 [S_MIN, 36500]）
 */
function next_recall_stability(
  d: number,
  s: number,
  r: number,
  g: Grade,
): number {
  const hard_penalty = Rating.Hard === g ? W[15] : 1;
  const easy_bound = Rating.Easy === g ? W[16] : 1;
  return +clamp(
    s *
      (1 +
        Math.exp(W[8]) *
          (11 - d) *
          Math.pow(s, -W[9]) *
          (Math.exp((1 - r) * W[10]) - 1) *
          hard_penalty *
          easy_bound),
    S_MIN,
    36500.0,
  ).toFixed(8);
}

/**
 * 遗忘后的稳定性（8 位小数，夹取到 [S_MIN, 36500]）
 */
function next_forget_stability(d: number, s: number, r: number): number {
  return +clamp(
    W[11] *
      Math.pow(d, -W[12]) *
      (Math.pow(s + 1, W[13]) - 1) *
      Math.exp((1 - r) * W[14]),
    S_MIN,
    36500.0,
  ).toFixed(8);
}

/**
 * 短期稳定性（8 位小数，夹取到 [S_MIN, 36500]）
 */
function next_short_term_stability(s: number, g: Grade): number {
  return +clamp(
    s * Math.exp(W[17] * (g - 3 + W[18])),
    S_MIN,
    36500.0,
  ).toFixed(8);
}

// ============================================================================
// 卡片调度（对应 abstract_scheduler.ts + impl/basic_scheduler.ts）
// ============================================================================

/**
 * 创建空卡（对应 ts-fsrs `createEmptyCard`）
 *
 * `due = now`、state = New、记忆参数为 0；`last_review` 为 undefined。
 */
export function create_empty_card(now: Date): Card {
  return {
    due: now,
    stability: 0,
    difficulty: 0,
    elapsed_days: 0,
    scheduled_days: 0,
    reps: 0,
    lapses: 0,
    state: State.New,
    last_review: undefined,
  };
}

/** BasicScheduler.newState：New 状态卡片按评分首次排期 */
function new_state(
  current: Card,
  now: Date,
  grade: Grade,
): Card {
  const next: Card = { ...current };
  next.difficulty = init_difficulty(grade);
  next.stability = init_stability(grade);

  switch (grade) {
    case Rating.Again:
      next.scheduled_days = 0;
      next.due = date_scheduler(now, 1);
      next.state = State.Learning;
      break;
    case Rating.Hard:
      next.scheduled_days = 0;
      next.due = date_scheduler(now, 5);
      next.state = State.Learning;
      break;
    case Rating.Good:
      next.scheduled_days = 0;
      next.due = date_scheduler(now, 10);
      next.state = State.Learning;
      break;
    case Rating.Easy: {
      const easy_interval = next_interval(
        next.stability,
        current.elapsed_days,
      );
      next.scheduled_days = easy_interval;
      next.due = date_scheduler(now, easy_interval, true);
      next.state = State.Review;
      break;
    }
    default:
      throw new Error("Invalid grade");
  }
  return next;
}

/** BasicScheduler.learningState：Learning / Relearning 状态卡片按评分短期调度 */
function learning_state(
  last: Card,
  current: Card,
  now: Date,
  grade: Grade,
): Card {
  const { state, difficulty, stability } = last;
  const next: Card = { ...current };
  const interval = current.elapsed_days;
  next.difficulty = next_difficulty(difficulty, grade);
  next.stability = next_short_term_stability(stability, grade);

  switch (grade) {
    case Rating.Again:
      next.scheduled_days = 0;
      next.due = date_scheduler(now, 5);
      next.state = state;
      break;
    case Rating.Hard:
      next.scheduled_days = 0;
      next.due = date_scheduler(now, 10);
      next.state = state;
      break;
    case Rating.Good: {
      const good_interval = next_interval(next.stability, interval);
      next.scheduled_days = good_interval;
      next.due = date_scheduler(now, good_interval, true);
      next.state = State.Review;
      break;
    }
    case Rating.Easy: {
      const good_stability = next_short_term_stability(
        stability,
        Rating.Good,
      );
      const good_interval = next_interval(good_stability, interval);
      const easy_interval = Math.max(
        next_interval(next.stability, interval),
        good_interval + 1,
      );
      next.scheduled_days = easy_interval;
      next.due = date_scheduler(now, easy_interval, true);
      next.state = State.Review;
      break;
    }
    default:
      throw new Error("Invalid grade");
  }
  return next;
}

/** 计算 Review 状态卡片四档里某一档的稳定性（BasicScheduler.next_ds） */
function review_next_stability(
  last: Card,
  retrievability: number,
  grade: Grade,
): number {
  const { difficulty, stability } = last;
  if (grade === Rating.Again) {
    const next_s_min = stability / Math.exp(W[17] * W[18]);
    const s_after_fail = next_forget_stability(
      difficulty,
      stability,
      retrievability,
    );
    return clamp(+next_s_min.toFixed(8), S_MIN, s_after_fail);
  }
  return next_recall_stability(difficulty, stability, retrievability, grade);
}

/**
 * BasicScheduler.reviewState：Review 状态卡片按评分调度
 *
 * 原实现会计算四档评分再取请求档；四档卡片互相独立，只算请求档结果相同。
 */
function review_state(
  last: Card,
  current: Card,
  now: Date,
  grade: Grade,
): Card {
  const interval = current.elapsed_days;
  const retrievability = forgetting_curve(interval, last.stability);
  const next: Card = { ...current };
  next.difficulty = next_difficulty(last.difficulty, grade);
  next.stability = review_next_stability(last, retrievability, grade);

  switch (grade) {
    case Rating.Again: {
      next.scheduled_days = 0;
      next.due = date_scheduler(now, 5);
      next.state = State.Relearning;
      next.lapses += 1;
      break;
    }
    case Rating.Hard: {
      let hard_interval = next_interval(next.stability, interval);
      const good_interval = next_interval(
        next_recall_stability(
          last.difficulty,
          last.stability,
          retrievability,
          Rating.Good,
        ),
        interval,
      );
      hard_interval = Math.min(hard_interval, good_interval);
      next.scheduled_days = hard_interval;
      next.due = date_scheduler(now, hard_interval, true);
      next.state = State.Review;
      break;
    }
    case Rating.Good: {
      let hard_interval = next_interval(
        next_recall_stability(
          last.difficulty,
          last.stability,
          retrievability,
          Rating.Hard,
        ),
        interval,
      );
      let good_interval = next_interval(next.stability, interval);
      hard_interval = Math.min(hard_interval, good_interval);
      good_interval = Math.max(good_interval, hard_interval + 1);
      next.scheduled_days = good_interval;
      next.due = date_scheduler(now, good_interval, true);
      next.state = State.Review;
      break;
    }
    case Rating.Easy: {
      const hard_interval = Math.min(
        next_interval(
          next_recall_stability(
            last.difficulty,
            last.stability,
            retrievability,
            Rating.Hard,
          ),
          interval,
        ),
        next_interval(
          next_recall_stability(
            last.difficulty,
            last.stability,
            retrievability,
            Rating.Good,
          ),
          interval,
        ),
      );
      const good_interval = Math.max(
        next_interval(
          next_recall_stability(
            last.difficulty,
            last.stability,
            retrievability,
            Rating.Good,
          ),
          interval,
        ),
        hard_interval + 1,
      );
      const easy_interval = Math.max(
        next_interval(next.stability, interval),
        good_interval + 1,
      );
      next.scheduled_days = easy_interval;
      next.due = date_scheduler(now, easy_interval, true);
      next.state = State.Review;
      break;
    }
    default:
      throw new Error("Invalid grade");
  }
  return next;
}

/**
 * 用一次评分调度卡片（等价于 ts-fsrs 4.7.1 默认参数下的
 * `fsrs().next(card, now, grade).card`）
 *
 * 与库实现一致：先按 `last_review` 计算 elapsed 天数、更新 last_review /
 * reps，再按**输入卡片状态**（`last.state`）分派 new/learning/review。
 * `now` 的时间部分参与分钟级短期重试与 UTC 日差计算。
 *
 * @param card 输入卡片（不会被修改）
 * @param now 复习时间
 * @param grade 评分（Again/Hard/Good/Easy）
 * @returns 新卡片（新对象）
 */
export function next_card(card: Card, now: Date, grade: Grade): Card {
  // AbstractScheduler 构造：last/current 都是输入卡片的浅拷贝
  const last: Card = { ...card };
  const current: Card = { ...card };

  // AbstractScheduler.init
  let interval = 0;
  if (current.state !== State.New && current.last_review) {
    interval = date_diff_in_days(current.last_review, now);
  }
  current.last_review = now;
  current.elapsed_days = interval;
  current.reps += 1;

  // AbstractScheduler.review：按 last.state 分派
  switch (last.state) {
    case State.New:
      return new_state(current, now, grade);
    case State.Learning:
    case State.Relearning:
      return learning_state(last, current, now, grade);
    case State.Review:
      return review_state(last, current, now, grade);
    default:
      throw new Error("Invalid state");
  }
}
