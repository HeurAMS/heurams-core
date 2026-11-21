/**
 * FSRS 算法测试
 *
 * 覆盖：默认值、评分 0–5 → Again/Hard/Good/Easy 映射、连续 Good/Easy 序列的
 * 稳定性/难度/到期推进、Again 后的状态变化、新激活从空卡开始、经典旧数据
 * 兼容、isDue / nextDate / getRating / checkIntegrity、UTC 日戳换算、
 * revise 纯函数语义、非法数据报错，以及与 Electron 端口的集成。
 *
 * 期望值对应 ts-fsrs 4.7.1（FSRS-5.0）的默认参数（现由本地 `fsrs_core.ts`
 * 移植实现）；升级实现后若数值变化，需要同步更新 `fsrs.ts` / `fsrs_core.ts`
 * 模块文档、`fsrs_golden_4_7_1.ts` 与这里的回归断言。
 *
 * @module
 */

import {
  assert,
  assertAlmostEquals,
  assertEquals,
  assertThrows,
} from "@std/assert";

import type { JsonObject } from "../../core/mod.ts";
import { Electron } from "../particles/electron.ts";
import { type Clock, ParticleError } from "../particles/types.ts";
import { FSRS_NAME, fsrsAlgorithm } from "./fsrs.ts";

// ============================================================================
// 测试替身与工具
// ============================================================================

/** 基准日戳：2024-01-01 UTC */
const BASE_DAY = 19723;

/** 一天的秒数（日戳 ↔ UNIX 秒换算） */
const SECONDS_PER_DAY = 86_400;

/** 日戳 → 当天的 UNIX 零点秒 */
function daySeconds(daystamp: number): number {
  return daystamp * SECONDS_PER_DAY;
}

/** 可自由设置日戳与 UNIX 秒的假时钟 */
function makeClock(
  daystamp = BASE_DAY,
  timestamp = daySeconds(daystamp),
) {
  const state = { daystamp, timestamp };
  const clock: Clock = {
    timestamp: () => state.timestamp,
    daystamp: () => state.daystamp,
  };
  return {
    clock,
    /** 同时设置日戳与时间戳 */
    set(nextDaystamp: number, nextTimestamp = daySeconds(nextDaystamp)) {
      state.daystamp = nextDaystamp;
      state.timestamp = nextTimestamp;
    },
  };
}

/** 断言字段是数字并读出（避免在测试里用 as 断言） */
function num(data: JsonObject, key: string): number {
  const value = data[key];
  assert(
    typeof value === "number",
    `字段 "${key}" 应为数字，实际为 ${String(value)}`,
  );
  return value;
}

/** 生成一份 FSRS 默认数据 */
function defaults(clock: Clock): JsonObject {
  return fsrsAlgorithm.defaults(clock);
}

// ============================================================================
// 默认值与元信息
// ============================================================================

Deno.test("FSRS: 算法名与默认值（经典 snake_case + 注入时钟）", () => {
  const { clock } = makeClock(BASE_DAY, 1_234_567.5);

  assertEquals(FSRS_NAME, "FSRS");
  assertEquals(fsrsAlgorithm.name, "FSRS");

  const data = fsrsAlgorithm.defaults(clock);
  assertEquals(data, {
    // FSRS 特有字段：兼容经典 defaults（state=1 Learning / step=0 / 记忆未计算）
    fsrs_state: 1,
    fsrs_step: 0,
    fsrs_stability: 0,
    fsrs_difficulty: 0,
    // 公共字段
    real_rept: 0,
    rept: 0,
    interval: 0,
    last_date: 0,
    next_date: 0,
    is_activated: 0,
    last_modify: 1_234_567.5,
  });

  // 每次返回新对象，避免调用方互相污染
  const another = fsrsAlgorithm.defaults(clock);
  assert(!Object.is(data, another));
  assertEquals(another, data);
});

// ============================================================================
// revise：评分映射与初始调度
// ============================================================================

Deno.test("FSRS: feedback 0–5 映射 Again/Hard/Good/Easy 各档", () => {
  const { clock } = makeClock();

  // 经典映射：<=2 → Again、3 → Hard、4 → Good、5 → Easy。
  // 新激活从空卡开始，初始 stability / difficulty 来自 ts-fsrs 的 w[0..5]。
  const cases = [
    {
      rating: 0,
      state: 1,
      step: 0,
      stability: 0.40255,
      difficulty: 7.1949,
      nextDate: BASE_DAY,
      interval: 0,
      rept: 0,
    },
    {
      rating: 1,
      state: 1,
      step: 0,
      stability: 0.40255,
      difficulty: 7.1949,
      nextDate: BASE_DAY,
      interval: 0,
      rept: 0,
    },
    {
      rating: 2,
      state: 1,
      step: 0,
      stability: 0.40255,
      difficulty: 7.1949,
      nextDate: BASE_DAY,
      interval: 0,
      rept: 0,
    },
    {
      rating: 3,
      state: 1,
      step: 0,
      stability: 1.18385,
      difficulty: 6.48830527,
      nextDate: BASE_DAY,
      interval: 0,
      rept: 1,
    },
    {
      rating: 4,
      state: 1,
      step: 0,
      stability: 3.173,
      difficulty: 5.28243442,
      nextDate: BASE_DAY,
      interval: 0,
      rept: 1,
    },
    {
      rating: 5,
      state: 2,
      step: -1,
      stability: 15.69105,
      difficulty: 3.22450159,
      nextDate: BASE_DAY + 16,
      interval: 16,
      rept: 1,
    },
  ] as const;

  for (const item of cases) {
    const data = fsrsAlgorithm.revise(
      defaults(clock),
      item.rating,
      clock,
      true,
    );
    assertEquals(
      num(data, "fsrs_state"),
      item.state,
      `rating=${item.rating} 的状态`,
    );
    assertEquals(
      num(data, "fsrs_step"),
      item.step,
      `rating=${item.rating} 的学习步`,
    );
    assertAlmostEquals(
      num(data, "fsrs_stability"),
      item.stability,
      1e-8,
    );
    assertAlmostEquals(
      num(data, "fsrs_difficulty"),
      item.difficulty,
      1e-8,
    );
    assertEquals(num(data, "last_date"), BASE_DAY);
    assertEquals(
      num(data, "next_date"),
      item.nextDate,
      `rating=${item.rating} 的到期日戳`,
    );
    assertEquals(num(data, "interval"), item.interval);
    // 计数与经典适配器一致：real_rept 每次 +1，rating>=3 时 rept +1
    assertEquals(num(data, "real_rept"), 1);
    assertEquals(num(data, "rept"), item.rept);
    assertEquals(num(data, "is_activated"), 0);
    assertEquals(num(data, "last_modify"), daySeconds(BASE_DAY));
  }
});

// ============================================================================
// revise：连续 Good / Easy 序列
// ============================================================================

Deno.test("FSRS: 连续 Good/Easy 的稳定性/难度/到期推进", () => {
  const { clock, set } = makeClock();
  let data: JsonObject = defaults(clock);

  // 第 1 次：新激活 + Good（评分 4）→ Learning，10 分钟后重试（同一天）
  set(BASE_DAY);
  data = fsrsAlgorithm.revise(data, 4, clock, true);
  assertEquals(num(data, "fsrs_state"), 1);
  assertAlmostEquals(num(data, "fsrs_stability"), 3.173, 1e-9);
  assertAlmostEquals(num(data, "fsrs_difficulty"), 5.28243442, 1e-8);
  assertEquals(num(data, "next_date"), BASE_DAY);
  assertEquals(num(data, "interval"), 0);
  assertEquals(num(data, "real_rept"), 1);
  assertEquals(num(data, "rept"), 1);

  // 第 2 次：当天再评 Good → Review，间隔 4 天
  set(BASE_DAY);
  data = fsrsAlgorithm.revise(data, 4, clock, false);
  assertEquals(num(data, "fsrs_state"), 2);
  assertEquals(num(data, "fsrs_step"), -1); // Review 状态步进记为 -1
  assertAlmostEquals(num(data, "fsrs_stability"), 4.46685806, 1e-8);
  assertAlmostEquals(num(data, "fsrs_difficulty"), 5.27296793, 1e-8);
  assertEquals(num(data, "last_date"), BASE_DAY);
  assertEquals(num(data, "next_date"), BASE_DAY + 4);
  assertEquals(num(data, "interval"), 4);
  assertEquals(num(data, "last_modify"), daySeconds(BASE_DAY));

  // 第 3 次：到期日评 Easy（评分 5）→ 稳定性大涨、间隔 34 天
  set(num(data, "next_date"));
  data = fsrsAlgorithm.revise(data, 5, clock, false);
  assertEquals(num(data, "fsrs_state"), 2);
  assertAlmostEquals(num(data, "fsrs_stability"), 33.61868126, 1e-8);
  assertAlmostEquals(num(data, "fsrs_difficulty"), 4.50003363, 1e-8);
  assertEquals(num(data, "last_date"), BASE_DAY + 4);
  assertEquals(num(data, "next_date"), BASE_DAY + 38);
  assertEquals(num(data, "interval"), 34);
  assertEquals(num(data, "real_rept"), 3);
  assertEquals(num(data, "rept"), 3);

  // 第 4 次：再次到期评 Easy → 间隔继续放大到 252 天
  const day3 = num(data, "next_date");
  set(day3);
  data = fsrsAlgorithm.revise(data, 5, clock, false);
  assertAlmostEquals(num(data, "fsrs_stability"), 252.13318945, 1e-8);
  assertAlmostEquals(num(data, "fsrs_difficulty"), 3.60581029, 1e-8);
  assertEquals(num(data, "last_date"), BASE_DAY + 38);
  assertEquals(num(data, "next_date"), BASE_DAY + 290);
  assertEquals(num(data, "interval"), 252);
  assertEquals(num(data, "real_rept"), 4);
  assertEquals(num(data, "rept"), 4);
  assertEquals(num(data, "last_modify"), daySeconds(day3));

  // 性质：连续成功时稳定性单调上升、难度单调下降、到期日持续后移
  assert(num(data, "fsrs_stability") > 33.61868126);
  assert(num(data, "fsrs_difficulty") < 4.50003363);
  assert(num(data, "next_date") > day3);
});

// ============================================================================
// revise：Again 后的状态变化
// ============================================================================

Deno.test("FSRS: Again 使 Review → Relearning，连续 Again 保持 Relearning", () => {
  const { clock, set } = makeClock();

  // 先用新激活 + Easy 做出一张 Review 状态的卡（16 天后到期）
  set(BASE_DAY);
  let data: JsonObject = fsrsAlgorithm.revise(
    defaults(clock),
    5,
    clock,
    true,
  );
  assertEquals(num(data, "fsrs_state"), 2);
  const reviewStability = num(data, "fsrs_stability");
  const reviewDifficulty = num(data, "fsrs_difficulty");
  assertEquals(num(data, "rept"), 1);

  // 到期日评 0（Again）→ Relearning，难度上升、稳定性下降
  const dueDay = num(data, "next_date");
  set(dueDay);
  data = fsrsAlgorithm.revise(data, 0, clock, false);
  assertEquals(num(data, "fsrs_state"), 3);
  assertEquals(num(data, "fsrs_step"), 0);
  assertAlmostEquals(num(data, "fsrs_stability"), 2.79425873, 1e-8);
  assertAlmostEquals(num(data, "fsrs_difficulty"), 5.41326184, 1e-8);
  assert(num(data, "fsrs_stability") < reviewStability);
  assert(num(data, "fsrs_difficulty") > reviewDifficulty);
  // 5 分钟重试仍在同一天 → interval 为 0；Again 不累加 rept
  assertEquals(num(data, "last_date"), dueDay);
  assertEquals(num(data, "next_date"), dueDay);
  assertEquals(num(data, "interval"), 0);
  assertEquals(num(data, "real_rept"), 2);
  assertEquals(num(data, "rept"), 1);

  // Relearning 上再次 Again：状态不变，难度继续上升、稳定性继续下降
  set(dueDay);
  data = fsrsAlgorithm.revise(data, 0, clock, false);
  assertEquals(num(data, "fsrs_state"), 3);
  assertAlmostEquals(num(data, "fsrs_stability"), 1.40000333, 1e-8);
  assertAlmostEquals(num(data, "fsrs_difficulty"), 6.88489564, 1e-8);
  assertEquals(num(data, "real_rept"), 3);
  assertEquals(num(data, "rept"), 1);

  // Relearning 上评 Good → 回到 Review，间隔 2 天
  set(dueDay);
  data = fsrsAlgorithm.revise(data, 4, clock, false);
  assertEquals(num(data, "fsrs_state"), 2);
  assertEquals(num(data, "fsrs_step"), -1);
  assertAlmostEquals(num(data, "fsrs_stability"), 1.97088439, 1e-8);
  assertEquals(num(data, "next_date"), dueDay + 2);
  assertEquals(num(data, "interval"), 2);
  assertEquals(num(data, "real_rept"), 4);
  assertEquals(num(data, "rept"), 2);
});

// ============================================================================
// revise：新激活与经典数据兼容
// ============================================================================

Deno.test("FSRS: 新激活从空卡开始，忽略旧状态但保留计数与激活标志", () => {
  const { clock } = makeClock();

  // 模拟一条“状态很脏”的旧记录
  const dirty: JsonObject = {
    ...defaults(clock),
    fsrs_state: 2,
    fsrs_step: -1,
    fsrs_stability: 123.456,
    fsrs_difficulty: 9.5,
    real_rept: 7,
    rept: 5,
    interval: 99,
    last_date: BASE_DAY - 10,
    next_date: BASE_DAY + 50,
    is_activated: 1,
  };
  const before = structuredClone(dirty);

  const revived = fsrsAlgorithm.revise(dirty, 4, clock, true);
  const fresh = fsrsAlgorithm.revise(defaults(clock), 4, clock, true);

  // 调度状态完全等同于新卡
  for (
    const key of [
      "fsrs_state",
      "fsrs_step",
      "fsrs_stability",
      "fsrs_difficulty",
      "interval",
      "last_date",
      "next_date",
    ] as const
  ) {
    assertEquals(num(revived, key), num(fresh, key), `新激活后字段 "${key}"`);
  }
  assertEquals(num(revived, "fsrs_state"), 1); // Good → Learning
  assertAlmostEquals(num(revived, "fsrs_stability"), 3.173, 1e-9);

  // 计数在旧记录上继续累加；激活标志原样保留（由 Electron 维护）
  assertEquals(num(revived, "real_rept"), 8);
  assertEquals(num(revived, "rept"), 6);
  assertEquals(num(revived, "is_activated"), 1);

  // 不修改入参
  assertEquals(dirty, before);
});

Deno.test("FSRS: 经典旧数据（state=1 无记忆）按空卡处理，已计算记忆按 Learning 续算", () => {
  const { clock } = makeClock();

  // 经典 py-fsrs 没有 New 状态：未复习过的记录是 state=1/step=0 且记忆为 0，
  // 必须按空卡处理，而不是把 0 当成已计算的内存参数。
  const classicFresh = defaults(clock);
  const fromClassic = fsrsAlgorithm.revise(classicFresh, 4, clock, false);
  const fresh = fsrsAlgorithm.revise(defaults(clock), 4, clock, true);
  assertEquals(num(fromClassic, "fsrs_state"), num(fresh, "fsrs_state"));
  assertAlmostEquals(
    num(fromClassic, "fsrs_stability"),
    num(fresh, "fsrs_stability"),
    1e-9,
  );
  assertAlmostEquals(
    num(fromClassic, "fsrs_difficulty"),
    num(fresh, "fsrs_difficulty"),
    1e-9,
  );

  // 经典 Learning 且记忆已计算（step=1）：state=1 数值与 ts-fsrs 的 Learning
  // 相同，可直接续算；fsrs_step 不参与调度（ts-fsrs 4.7.1 的 Card 无 step）。
  const classicLearning: JsonObject = {
    fsrs_state: 1,
    fsrs_step: 1,
    fsrs_stability: 3.173,
    fsrs_difficulty: 5.28243442,
    real_rept: 2,
    rept: 2,
    interval: 0,
    last_date: BASE_DAY,
    next_date: BASE_DAY,
    is_activated: 1,
    last_modify: 1,
  };
  const continued = fsrsAlgorithm.revise(classicLearning, 4, clock, false);
  assertEquals(num(continued, "fsrs_state"), 2);
  assertEquals(num(continued, "fsrs_step"), -1);
  assertAlmostEquals(num(continued, "fsrs_stability"), 4.46685806, 1e-8);
  assertAlmostEquals(num(continued, "fsrs_difficulty"), 5.27296793, 1e-8);
  assertEquals(num(continued, "next_date"), BASE_DAY + 4);
  assertEquals(num(continued, "interval"), 4);
  assertEquals(num(continued, "real_rept"), 3);
  assertEquals(num(continued, "rept"), 3);
  assertEquals(num(continued, "last_modify"), daySeconds(BASE_DAY));
});

// ============================================================================
// 只读查询
// ============================================================================

Deno.test("FSRS: isDue 只比较 next_date 与当前日戳（不判断激活）", () => {
  const { clock } = makeClock(BASE_DAY, daySeconds(BASE_DAY));
  const data = defaults(clock);

  data["next_date"] = BASE_DAY;
  assertEquals(fsrsAlgorithm.isDue(data, clock), true); // 当天到期
  data["next_date"] = BASE_DAY - 3;
  assertEquals(fsrsAlgorithm.isDue(data, clock), true); // 逾期
  data["next_date"] = BASE_DAY + 1;
  assertEquals(fsrsAlgorithm.isDue(data, clock), false); // 未到期

  // 未激活也照样只按日期判断：激活判断由 Electron.isDue() 负责
  data["is_activated"] = 0;
  data["next_date"] = BASE_DAY - 100;
  assertEquals(fsrsAlgorithm.isDue(data, clock), true);

  assertThrows(
    () => fsrsAlgorithm.isDue({}, clock),
    ParticleError,
    "缺少有效数字字段",
  );
});

Deno.test("FSRS: nextDate 直接读 next_date 字段（含 -1 无计划）", () => {
  const { clock } = makeClock();
  const data = defaults(clock);

  assertEquals(fsrsAlgorithm.nextDate(data), 0);

  data["next_date"] = 12_345;
  assertEquals(fsrsAlgorithm.nextDate(data), 12_345);
  assertEquals(fsrsAlgorithm.nextDate(data), num(data, "next_date"));

  data["next_date"] = -1;
  assertEquals(fsrsAlgorithm.nextDate(data), -1);

  assertThrows(
    () => fsrsAlgorithm.nextDate({}),
    ParticleError,
    "缺少有效数字字段",
  );
});

Deno.test("FSRS: getRating 返回 difficulty 的十进制字符串", () => {
  const { clock } = makeClock();
  let data = defaults(clock);

  // 未计算时与经典实现一致：str(0.0) → "0"
  assertEquals(fsrsAlgorithm.getRating(data), "0");

  data = fsrsAlgorithm.revise(data, 5, clock, true); // Easy
  assertAlmostEquals(num(data, "fsrs_difficulty"), 3.22450159, 1e-8);
  assertEquals(fsrsAlgorithm.getRating(data), "3.22450159");

  data = fsrsAlgorithm.revise(data, 0, clock, false); // Again
  assertAlmostEquals(num(data, "fsrs_difficulty"), 5.41326184, 1e-8);
  assertEquals(fsrsAlgorithm.getRating(data), "5.41326184");

  assertThrows(
    () => fsrsAlgorithm.getRating({}),
    ParticleError,
    "缺少有效数字字段",
  );
});

// ============================================================================
// checkIntegrity
// ============================================================================

Deno.test("FSRS: checkIntegrity 正反例（严格校验字段类型与取值范围）", () => {
  const { clock } = makeClock();
  const data = fsrsAlgorithm.defaults(clock);
  assertEquals(fsrsAlgorithm.checkIntegrity(data), true);

  // 兼容旧 TS 数据的 boolean 激活标志
  assertEquals(
    fsrsAlgorithm.checkIntegrity({ ...data, is_activated: true }),
    true,
  );
  // 允许额外的扩展字段
  assertEquals(
    fsrsAlgorithm.checkIntegrity({ ...data, legacy_note: "x" }),
    true,
  );
  // 边界值合法：New 状态、-1 学习步、-1 无计划、难度上界
  assertEquals(
    fsrsAlgorithm.checkIntegrity({
      ...data,
      fsrs_state: 0,
      fsrs_step: -1,
      next_date: -1,
    }),
    true,
  );
  assertEquals(
    fsrsAlgorithm.checkIntegrity({ ...data, fsrs_difficulty: 10 }),
    true,
  );
  assertEquals(
    fsrsAlgorithm.checkIntegrity({ ...data, fsrs_state: 3 }),
    true,
  );

  // 缺任一必填字段都不合法
  for (const key of Object.keys(data)) {
    const broken: JsonObject = { ...data };
    delete broken[key];
    assertEquals(
      fsrsAlgorithm.checkIntegrity(broken),
      false,
      `缺少字段 "${key}" 时不应通过校验`,
    );
  }

  // 类型 / 取值错误
  const brokenCases: JsonObject[] = [
    { ...data, fsrs_state: 4 },
    { ...data, fsrs_state: -1 },
    { ...data, fsrs_state: 1.5 },
    { ...data, fsrs_state: "1" },
    { ...data, fsrs_step: -2 },
    { ...data, fsrs_step: 0.5 },
    { ...data, fsrs_stability: -0.1 },
    { ...data, fsrs_stability: Number.NaN },
    { ...data, fsrs_stability: Number.POSITIVE_INFINITY },
    { ...data, fsrs_difficulty: -0.1 },
    { ...data, fsrs_difficulty: 10.1 },
    { ...data, fsrs_difficulty: Number.NaN },
    { ...data, real_rept: -1 },
    { ...data, real_rept: 0.5 },
    { ...data, rept: "1" },
    { ...data, interval: -1 },
    { ...data, last_date: 0.5 },
    { ...data, next_date: -2 },
    { ...data, last_modify: Number.POSITIVE_INFINITY },
    { ...data, last_modify: null },
    { ...data, is_activated: 2 },
  ];
  brokenCases.forEach((broken, index) => {
    assertEquals(
      fsrsAlgorithm.checkIntegrity(broken),
      false,
      `第 ${index} 个非法样本不应通过校验`,
    );
  });

  assertEquals(fsrsAlgorithm.checkIntegrity({}), false);
});

// ============================================================================
// 纯函数与日期换算
// ============================================================================

Deno.test("FSRS: revise 不修改入参，返回新记录（纯函数）", () => {
  const { clock } = makeClock();
  const data = defaults(clock);
  const before = structuredClone(data);

  const next = fsrsAlgorithm.revise(data, 5, clock, false);
  assertEquals(data, before);
  assert(!Object.is(next, data));

  // 返回记录是全新对象：改它不影响入参
  next["real_rept"] = 999;
  assertEquals(data, before);

  // 扩展字段原样保留
  const extended: JsonObject = { ...defaults(clock), legacy_note: "x" };
  const nextExtended = fsrsAlgorithm.revise(extended, 4, clock, false);
  assertEquals(nextExtended["legacy_note"], "x");
  assertEquals(extended, { ...defaults(clock), legacy_note: "x" });
});

Deno.test("FSRS: UTC 日戳换算（秒 → 天，分钟级重试跨日）", () => {
  const { clock, set } = makeClock();

  // 2024-01-01 12:00 UTC：日戳取 UTC 整天，间隔按天推进
  const noonTimestamp = daySeconds(BASE_DAY) + 43_200;
  set(BASE_DAY, noonTimestamp);
  const easy = fsrsAlgorithm.revise(defaults(clock), 5, clock, true);
  assertEquals(num(easy, "last_date"), BASE_DAY);
  assertEquals(num(easy, "next_date"), BASE_DAY + 16);
  assertEquals(num(easy, "interval"), 16);
  assertEquals(num(easy, "last_modify"), noonTimestamp);

  // 23:58 UTC 评 Again：5 分钟重试跨到次日 → next_date = 当天 + 1
  const lateTimestamp = daySeconds(BASE_DAY) + 86_340;
  set(BASE_DAY, lateTimestamp);
  const again = fsrsAlgorithm.revise(defaults(clock), 0, clock, true);
  assertEquals(num(again, "last_date"), BASE_DAY);
  assertEquals(num(again, "next_date"), BASE_DAY + 1);
  assertEquals(num(again, "interval"), 1);
  assertEquals(num(again, "last_modify"), lateTimestamp);
});

Deno.test("FSRS: revise 遇到不完整数据抛 ParticleError", () => {
  const { clock } = makeClock();

  assertThrows(
    () => fsrsAlgorithm.revise({}, 5, clock, false),
    ParticleError,
    "数据不完整",
  );
  assertThrows(
    () =>
      fsrsAlgorithm.revise(
        {
          fsrs_state: 1,
          fsrs_step: 0,
          fsrs_stability: 0,
          // 缺少 fsrs_difficulty 及其余公共字段
        },
        5,
        clock,
        false,
      ),
    ParticleError,
    "数据不完整",
  );

  // 字段齐全但取值非法（状态越界）也要报错，而不是静默重置
  const broken: JsonObject = {
    ...fsrsAlgorithm.defaults(clock),
    fsrs_state: 9,
  };
  assertThrows(
    () => fsrsAlgorithm.revise(broken, 5, clock, false),
    ParticleError,
    "数据不完整",
  );
});

// ============================================================================
// 与 Electron 端口的集成
// ============================================================================

Deno.test("Electron: FSRS 默认值补齐、激活、写穿与到期判断", () => {
  const { clock, set } = makeClock(BASE_DAY, daySeconds(BASE_DAY));
  const algodata: JsonObject = {};
  const electron = new Electron("u1", algodata, {
    clock,
    algorithm: fsrsAlgorithm,
  });

  // 构造时就补齐默认值（写入共享 algodata）
  assertEquals(electron.data, fsrsAlgorithm.defaults(clock));
  assertEquals(electron.isActivated(), false);
  assertEquals(electron.rating(), "0");
  assertEquals(electron.nextDate(), 0);
  assertEquals(electron.lastDate(), 0);
  assertEquals(electron.lastModified(), daySeconds(BASE_DAY));
  assertEquals(electron.rept(), 0);
  assertEquals(electron.rept(true), 0);

  // 激活由 Electron 负责，算法只负责迭代状态
  electron.activate();
  assertEquals(electron.isActivated(), true);
  assertEquals(electron.data["is_activated"], 1);

  // 第一次复习：新激活 + Easy → Review，16 天后到期
  set(BASE_DAY, daySeconds(BASE_DAY) + 600);
  electron.revise(5, true);
  assertEquals(electron.data["fsrs_state"], 2);
  assertEquals(electron.data["fsrs_step"], -1);
  assertAlmostEquals(
    num(electron.data, "fsrs_stability"),
    15.69105,
    1e-9,
  );
  assertAlmostEquals(
    num(electron.data, "fsrs_difficulty"),
    3.22450159,
    1e-8,
  );
  assertEquals(electron.data["last_date"], BASE_DAY);
  assertEquals(electron.data["next_date"], BASE_DAY + 16);
  assertEquals(electron.data["interval"], 16);
  assertEquals(electron.data["last_modify"], daySeconds(BASE_DAY) + 600);
  assertEquals(electron.data["is_activated"], 1); // revise 原样保留激活标志
  assertEquals(electron.rept(), 1);
  assertEquals(electron.rept(true), 1);

  assertEquals(electron.isDue(), false); // BASE_DAY < next_date
  set(BASE_DAY + 15);
  assertEquals(electron.isDue(), false);
  set(BASE_DAY + 16);
  assertEquals(electron.isDue(), true); // 当天到期
  set(BASE_DAY + 17);
  assertEquals(electron.isDue(), true); // 逾期

  // 到期后普通复习：Good → 间隔按 Review 状态续算
  electron.revise(4, false);
  assertEquals(electron.rept(true), 2);
  assertEquals(electron.isActivated(), true);
  assertEquals(electron.data["fsrs_state"], 2);
});

Deno.test("Electron: FSRS 兼容 boolean 激活标志；损坏数据构造失败", () => {
  const { clock } = makeClock(BASE_DAY, daySeconds(BASE_DAY));
  const algodata: JsonObject = {
    FSRS: {
      ...fsrsAlgorithm.defaults(clock),
      is_activated: true,
    },
  };
  const electron = new Electron("u1", algodata, {
    clock,
    algorithm: fsrsAlgorithm,
  });
  assertEquals(electron.isActivated(), true);

  electron.revise(4, false);
  // 迭代后统一成经典的 int 0/1
  assertEquals(electron.data["is_activated"], 1);
  assertEquals(electron.isActivated(), true);

  // 算法数据不完整：构造函数直接报错，不静默重置
  assertThrows(
    () =>
      new Electron("u2", { FSRS: { rept: 1 } }, {
        clock,
        algorithm: fsrsAlgorithm,
      }),
    ParticleError,
    "算法数据不完整",
  );
  assertThrows(
    () =>
      new Electron("u3", {
        FSRS: { ...fsrsAlgorithm.defaults(clock), fsrs_state: 9 },
      }, {
        clock,
        algorithm: fsrsAlgorithm,
      }),
    ParticleError,
    "算法数据不完整",
  );
});
