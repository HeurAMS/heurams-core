/**
 * SM-15M 算法测试
 *
 * 覆盖：默认值、初次复习、连续成功序列、失败重学混合序列、新激活重置、
 * 回忆阈值、isDue / nextDate / getRating / checkIntegrity、revise 纯函数、
 * 模型历史（FI-G / 遗忘曲线）的序列化与经典 algodata 兼容，以及 Electron
 * 端口集成。
 *
 * 对照来源（测试里的期望数值全部由它们生成）：
 * `HeurAMS-Classic/src/heurams/kernel/algorithms/sm15m.py` 的
 * `SM15MAlgorithm.revisor` / `SM` / `Item` 直接运行得到的序列。
 * 驱动方式：固定注入 `datetime.datetime.now()` 与 timer 服务，其余代码原样
 * 调用（与真实运行唯一差异是时间可复现）；本移植用注入 Clock 的 UTC 毫秒，
 * 测试向量按 UTC 解释。
 *
 * 浮点容差仅用于吸收 Python/JS 的 exp/log 回归末位差异（实测 ≤ 1e-13）；
 * 日期、间隔、计数等整数字段严格相等。
 *
 * @module
 */

import {
  assert,
  assertAlmostEquals,
  assertEquals,
  assertStrictEquals,
  assertThrows,
} from "@std/assert";

import type { JsonObject } from "../../core/mod.ts";
import { Electron } from "../particles/electron.ts";
import { type Clock, ParticleError } from "../particles/types.ts";
import {
  SM15M_INTERVAL_BASE_MS,
  SM15M_MAX_AF,
  SM15M_MAX_GRADE,
  SM15M_MIN_AF,
  SM15M_NAME,
  SM15M_NOTCH_AF,
  SM15M_RANGE_AF,
  SM15M_RANGE_REPETITION,
  SM15M_REQUESTED_FI,
  SM15M_THRESHOLD_RECALL,
  sm15mAlgorithm,
} from "./sm15m.ts";

// ============================================================================
// 测试替身与工具
// ============================================================================

/** 一天的毫秒数 */
const DAY_MS = 86_400_000;

/** 经典参考序列的起始时刻 */
const T0 = 1_700_000_000_000;

/** 可自由设置当前毫秒时刻的假时钟（日戳按 UTC 推导） */
function makeClock(nowMs = T0) {
  const state = { nowMs };
  const clock: Clock = {
    timestamp: () => state.nowMs / 1000,
    daystamp: () => Math.floor(state.nowMs / DAY_MS),
  };
  return {
    clock,
    setMs(ms: number) {
      state.nowMs = ms;
    },
  };
}

/** 生成一份 SM-15M 默认数据 */
function defaults(clock: Clock): JsonObject {
  return sm15mAlgorithm.defaults(clock);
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

/** 读取数字数组字段 */
function numArray(data: JsonObject, key: string): number[] {
  const value = data[key];
  assert(Array.isArray(value), `字段 "${key}" 应为数组`);
  return value.map((item) => {
    assert(typeof item === "number", `字段 "${key}" 的元素应为数字`);
    return item;
  });
}

/** 读取 `[x, y]` 样点数组字段 */
function points(data: JsonObject, key: string): [number, number][] {
  const value = data[key];
  assert(Array.isArray(value), `字段 "${key}" 应为数组`);
  return value.map((point): [number, number] => {
    assert(Array.isArray(point) && point.length === 2, `"${key}" 样点形状错误`);
    const x = point[0];
    const y = point[1];
    assert(typeof x === "number" && typeof y === "number");
    return [x, y];
  });
}

/** 读取遗忘曲线稀疏历史字段 */
function curvePoints(data: JsonObject): Record<string, [number, number][]> {
  const value = data["forgetting_curve_points"];
  assert(
    typeof value === "object" && value !== null && !Array.isArray(value),
    "forgetting_curve_points 应为对象",
  );
  const result: Record<string, [number, number][]> = {};
  for (const [cell, sample] of Object.entries(value)) {
    assert(Array.isArray(sample), `曲线单元格 "${cell}" 应为数组`);
    result[cell] = sample.map((point): [number, number] => {
      assert(Array.isArray(point) && point.length === 2);
      const x = point[0];
      const y = point[1];
      assert(typeof x === "number" && typeof y === "number");
      return [x, y];
    });
  }
  return result;
}

/** 一条期望的 algodata 关键字段（来自经典 Python 序列） */
type ExpectedRow = {
  lapse: number;
  repetition: number;
  of_val: number;
  optimum_interval_days: number;
  af: number;
  real_rept: number;
  rept: number;
  interval: number;
  last_date: number;
  next_date: number;
  last_date_ms: number;
  next_date_ms: number;
  afs: number[];
};

/** 逐字段对照经典序列（浮点用容差，整数/日期严格相等） */
function assertRow(
  data: JsonObject,
  expected: ExpectedRow,
  label: string,
): void {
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
    assertEquals(num(data, key), expected[key], `${label}: 字段 ${key}`);
  }
  assertAlmostEquals(
    num(data, "of_val"),
    expected.of_val,
    1e-9,
    `${label}: of_val`,
  );
  assertAlmostEquals(num(data, "af"), expected.af, 1e-12, `${label}: af`);

  const afs = numArray(data, "afs");
  assertEquals(afs.length, expected.afs.length, `${label}: afs 长度`);
  expected.afs.forEach((value, index) => {
    assertAlmostEquals(afs[index], value, 1e-9, `${label}: afs[${index}]`);
  });

  // 算法不碰激活标志（由 Electron.activate() 维护）
  assertEquals(num(data, "is_activated"), 0, `${label}: is_activated`);
}

/** 经典 A 序列：全 5 分，每次在到期时刻复习（对照 Python 输出） */
const CLASSIC_ALL_FIVE: ExpectedRow[] = [
  {
    lapse: 0,
    repetition: 0,
    of_val: 1.335917174497278,
    optimum_interval_days: 0,
    af: 2.4,
    real_rept: 1,
    rept: 1,
    interval: 1,
    last_date: 19_675,
    next_date: 19_676,
    last_date_ms: 1_700_000_000_000,
    next_date_ms: 1_700_014_427_905,
    afs: [],
  },
  {
    lapse: 0,
    repetition: 1,
    of_val: 3.6718342592592594,
    optimum_interval_days: 0,
    af: 3.0,
    real_rept: 2,
    rept: 2,
    interval: 0,
    last_date: 19_676,
    next_date: 19_676,
    last_date_ms: 1_700_014_427_905,
    next_date_ms: 1_700_054_083_715,
    afs: [2.877819756091773],
  },
  {
    lapse: 0,
    repetition: 2,
    of_val: 14.62946246768736,
    optimum_interval_days: 2,
    af: 5.7,
    real_rept: 3,
    rept: 3,
    interval: 2,
    last_date: 19_676,
    next_date: 19_678,
    last_date_ms: 1_700_054_083_715,
    next_date_ms: 1_700_212_081_910,
    afs: [2.877819756091773, 6.9],
  },
  {
    lapse: 0,
    repetition: 3,
    of_val: 4.209357334926716,
    optimum_interval_days: 8,
    af: 6.3,
    real_rept: 4,
    rept: 4,
    interval: 8,
    last_date: 19_678,
    next_date: 19_686,
    last_date_ms: 1_700_212_081_910,
    next_date_ms: 1_700_939_458_857,
    afs: [2.877819756091773, 6.9, 6.9],
  },
  {
    lapse: 0,
    repetition: 4,
    of_val: 3.8497333134644616,
    optimum_interval_days: 31,
    af: 5.7,
    real_rept: 5,
    rept: 5,
    interval: 31,
    last_date: 19_686,
    next_date: 19_717,
    last_date_ms: 1_700_939_458_857,
    next_date_ms: 1_703_600_394_523,
    afs: [2.877819756091773, 6.9, 6.9, 5.1],
  },
  {
    lapse: 0,
    repetition: 5,
    of_val: 3.237252562019187,
    optimum_interval_days: 100,
    af: 5.4,
    real_rept: 6,
    rept: 6,
    interval: 100,
    last_date: 19_717,
    next_date: 19_817,
    last_date_ms: 1_703_600_394_523,
    next_date_ms: 1_712_271_051_785,
    afs: [2.877819756091773, 6.9, 6.9, 5.1, 4.8],
  },
];

// ============================================================================
// 默认值与元信息
// ============================================================================

Deno.test("SM-15M: 算法名、常量与默认值（经典 defaults 对齐）", () => {
  const { clock } = makeClock(T0);

  assertEquals(SM15M_NAME, "SM-15M");
  assertEquals(SM15M_REQUESTED_FI, 10.0);
  assertEquals(SM15M_INTERVAL_BASE_MS, 3 * 60 * 60 * 1000);
  assertEquals(SM15M_RANGE_AF, 20);
  assertEquals(SM15M_RANGE_REPETITION, 20);
  assertEquals(SM15M_MIN_AF, 1.2);
  assertEquals(SM15M_NOTCH_AF, 0.3);
  assertEquals(SM15M_MAX_AF, 6.9);
  assertEquals(SM15M_MAX_GRADE, 5);
  assertEquals(SM15M_THRESHOLD_RECALL, 3);

  const data = sm15mAlgorithm.defaults(clock);
  assertEquals(data, {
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
    last_modify: 1_700_000_000,
    // 移植新增：经典全局模型状态的初始快照
    fi_g_points: [[0, 6], [100, 1]],
    forgetting_curve_points: {},
  });

  // 每次返回新对象 / 新数组，避免调用方互相污染
  const another = sm15mAlgorithm.defaults(clock);
  assert(!Object.is(data, another));
  assertEquals(another, data);
  assert(!Object.is(data["afs"], another["afs"]));
  assert(!Object.is(data["fi_g_points"], another["fi_g_points"]));
  assert(
    !Object.is(
      data["forgetting_curve_points"],
      another["forgetting_curve_points"],
    ),
  );
});

// ============================================================================
// revise：经典 Python 序列对照
// ============================================================================

Deno.test("SM-15M: 初次复习（新激活）符合经典第一次 answer 的公式结果", () => {
  const { clock } = makeClock(T0);
  const data = sm15mAlgorithm.revise(defaults(clock), 5, clock, true);

  assertRow(data, CLASSIC_ALL_FIVE[0], "初次复习 5 分");
  // 初次复习不登记模型历史（经典 SM._update 在 repetition < 0 时跳过）
  assertEquals(numArray(data, "afs"), []);
  assertEquals(points(data, "fi_g_points"), [[0, 6], [100, 1]]);
  assertEquals(curvePoints(data), {});
  assertEquals(num(data, "last_modify"), T0 / 1000);

  // 第一次间隔 = round(interval_base * O-Factor) 毫秒，日戳取整后 interval=1
  assertEquals(
    num(data, "next_date_ms") - num(data, "last_date_ms"),
    14_427_905,
  );
  assertEquals(SM15M_INTERVAL_BASE_MS, 10_800_000);
});

Deno.test("SM-15M: 连续成功序列与经典 SM-15M 逐字段一致（6 次 5 分）", () => {
  const { clock, setMs } = makeClock(T0);
  let data = defaults(clock);

  CLASSIC_ALL_FIVE.forEach((expected, index) => {
    // 每步的 now = 上一步的到期时刻（第 1 步用 T0）
    const now = index === 0 ? T0 : CLASSIC_ALL_FIVE[index - 1].next_date_ms;
    setMs(now);
    data = sm15mAlgorithm.revise(data, 5, clock, index === 0);
    assertEquals(num(data, "last_modify"), now / 1000);
    assertRow(data, expected, `第 ${index + 1} 步`);
  });

  // 经典实现的间隔增长序列：1 → 0 → 2 → 8 → 31 → 100（天精度）
  assertEquals(num(data, "interval"), 100);
  assertEquals(num(data, "optimum_interval_days"), 100);
  assertEquals(numArray(data, "afs").length, 5);
});

Deno.test("SM-15M: 失败重学混合序列与经典一致（含 lapse/repetition 重置）", () => {
  const { clock, setMs } = makeClock(T0);
  let data = defaults(clock);

  // 对照序列 [5,5,2,5,0,4,5] 的经典 Python 输出
  const expectations: ExpectedRow[] = [
    CLASSIC_ALL_FIVE[0],
    CLASSIC_ALL_FIVE[1],
    {
      lapse: 1,
      repetition: -1,
      of_val: 3.6718342592592594,
      optimum_interval_days: 0,
      af: 3.3,
      real_rept: 3,
      rept: 2,
      interval: 0,
      last_date: 19_676,
      next_date: 19_676,
      last_date_ms: 1_700_014_427_905,
      next_date_ms: 1_700_054_083_715,
      afs: [2.877819756091773, 3.3],
    },
    {
      lapse: 1,
      repetition: 0,
      of_val: 2.524122328830628,
      optimum_interval_days: 0,
      af: 3.3,
      real_rept: 4,
      rept: 3,
      interval: 0,
      last_date: 19_676,
      next_date: 19_676,
      last_date_ms: 1_700_054_083_715,
      next_date_ms: 1_700_081_344_236,
      afs: [2.877819756091773, 3.3],
    },
    {
      lapse: 2,
      repetition: -1,
      of_val: 2.524122328830628,
      optimum_interval_days: 0,
      af: 2.0999999999999996,
      real_rept: 5,
      rept: 3,
      interval: 0,
      last_date: 19_676,
      next_date: 19_676,
      last_date_ms: 1_700_054_083_715,
      next_date_ms: 1_700_081_344_236,
      afs: [2.877819756091773, 3.3, 1.2],
    },
    {
      lapse: 2,
      repetition: 0,
      of_val: 2.276644954356786,
      optimum_interval_days: 0,
      af: 2.0999999999999996,
      real_rept: 6,
      rept: 4,
      interval: 1,
      last_date: 19_676,
      next_date: 19_677,
      last_date_ms: 1_700_081_344_236,
      next_date_ms: 1_700_105_932_002,
      afs: [2.877819756091773, 3.3, 1.2],
    },
    {
      lapse: 2,
      repetition: 1,
      of_val: 8.285264,
      optimum_interval_days: 1,
      af: 4.2,
      real_rept: 7,
      rept: 5,
      interval: 1,
      last_date: 19_677,
      next_date: 19_678,
      last_date_ms: 1_700_105_932_002,
      next_date_ms: 1_700_195_412_853,
      afs: [2.877819756091773, 3.3, 1.2, 6.9],
    },
  ];
  const grades = [5, 5, 2, 5, 0, 4, 5] as const;

  grades.forEach((grade, index) => {
    const expected = expectations[index];
    const now = index === 0 ? T0 : expectations[index - 1].next_date_ms;
    setMs(now);
    data = sm15mAlgorithm.revise(data, grade, clock, index === 0);
    assertRow(data, expected, `第 ${index + 1} 步（评分 ${grade}）`);
  });

  // 失败不递增 rept、只递增 real_rept；失败后 next_date_ms = 当前时刻
  assertEquals(num(data, "real_rept"), 7);
  assertEquals(num(data, "rept"), 5);
});

Deno.test("SM-15M: 新激活重置（isNewActivation）与经典一致", () => {
  const { clock, setMs } = makeClock(T0);
  let data = defaults(clock);

  // 第一次新激活
  setMs(T0);
  data = sm15mAlgorithm.revise(data, 5, clock, true);
  assertRow(data, CLASSIC_ALL_FIVE[0], "新激活 1");

  // 普通复习（此刻未到期，但经典实现不看到期与否，直接按 now 计算）
  setMs(T0 + 3 * 3_600_000);
  data = sm15mAlgorithm.revise(data, 5, clock, false);
  assertRow(
    data,
    {
      lapse: 0,
      repetition: 1,
      of_val: 2.7,
      optimum_interval_days: 0,
      af: 2.7,
      real_rept: 2,
      rept: 2,
      interval: 0,
      last_date: 19_676,
      next_date: 19_676,
      last_date_ms: T0 + 10_800_000,
      next_date_ms: T0 + 39_960_000,
      afs: [2.8202695906053696],
    },
    "普通复习",
  );

  // 新激活：清空 afs / A-Factor，回到默认基准间隔（但累计计数保留）
  setMs(T0 + DAY_MS);
  data = sm15mAlgorithm.revise(data, 4, clock, true);
  assertRow(
    data,
    {
      lapse: 0,
      repetition: 0,
      of_val: 1.3539252999749296,
      optimum_interval_days: 0,
      af: 2.4,
      real_rept: 3,
      rept: 3,
      interval: 1,
      last_date: 19_676,
      next_date: 19_677,
      last_date_ms: T0 + DAY_MS,
      next_date_ms: 1_700_101_022_393,
      afs: [],
    },
    "新激活重置",
  );

  // 重置后第一次普通复习（对照经典：afs 重新从空开始）
  setMs(T0 + DAY_MS + 3 * 3_600_000);
  data = sm15mAlgorithm.revise(data, 5, clock, false);
  assertRow(
    data,
    {
      lapse: 0,
      repetition: 1,
      of_val: 2.0999999999999996,
      optimum_interval_days: 0,
      af: 2.0999999999999996,
      real_rept: 4,
      rept: 4,
      interval: 0,
      last_date: 19_677,
      next_date: 19_677,
      last_date_ms: 1_700_097_200_000,
      next_date_ms: 1_700_119_880_000,
      afs: [2.106106022183222],
    },
    "重置后的复习",
  );
});

Deno.test("SM-15M: 回忆阈值 3 的经典公式用例", () => {
  // 经典 Python：grade 3 新激活 → grade 3 到期复习 的最终 algodata
  const { clock, setMs } = makeClock(T0);
  let data = defaults(clock);

  setMs(T0);
  data = sm15mAlgorithm.revise(data, 3, clock, true);
  setMs(num(data, "next_date_ms"));
  data = sm15mAlgorithm.revise(data, 3, clock, false);

  assertRow(
    data,
    {
      lapse: 0,
      repetition: 1,
      of_val: 1.2671834259259258,
      optimum_interval_days: 0,
      af: 1.2,
      real_rept: 2,
      rept: 2,
      interval: 0,
      last_date: 19_676,
      next_date: 19_676,
      last_date_ms: 1_700_014_427_905,
      next_date_ms: 1_700_028_113_486,
      afs: [1.2],
    },
    "评分 3",
  );
});

// ============================================================================
// 只读查询
// ============================================================================

Deno.test("SM-15M: isDue 毫秒精度优先，退化时按日戳比较", () => {
  const { clock, setMs } = makeClock(T0);
  const data = defaults(clock);

  // 毫秒精度：next_date_ms 非 0 时用当前毫秒比较
  data["next_date_ms"] = 5_000;
  data["next_date"] = 0;
  setMs(4_999);
  assertEquals(sm15mAlgorithm.isDue(data, clock), false);
  setMs(5_000);
  assertEquals(sm15mAlgorithm.isDue(data, clock), true);
  setMs(5_001);
  assertEquals(sm15mAlgorithm.isDue(data, clock), true);

  // 退化至天精度：next_date_ms 为 0 时按日戳比较
  data["next_date_ms"] = 0;
  data["next_date"] = 100;
  setMs(100 * DAY_MS);
  assertEquals(sm15mAlgorithm.isDue(data, clock), true);
  setMs(99 * DAY_MS);
  assertEquals(sm15mAlgorithm.isDue(data, clock), false);

  // 经典默认记录（next_date_ms=0、next_date=0）在日戳 ≥ 0 时到期
  assertEquals(sm15mAlgorithm.isDue(defaults(clock), clock), true);
});

Deno.test("SM-15M: nextDate 读日戳；getRating 用 Python 风格浮点字符串", () => {
  const { clock } = makeClock(T0);
  const data = defaults(clock);

  assertEquals(sm15mAlgorithm.nextDate(data), 0);
  data["next_date"] = 19_676;
  assertEquals(sm15mAlgorithm.nextDate(data), 19_676);

  assertEquals(sm15mAlgorithm.getRating(data), "0.0");
  data["af"] = 2.4;
  assertEquals(sm15mAlgorithm.getRating(data), "2.4");
  // 经典实现返回 str(af)，网格值可能带浮点尾数
  data["af"] = 2.0999999999999996;
  assertEquals(sm15mAlgorithm.getRating(data), "2.0999999999999996");

  assertThrows(
    () => sm15mAlgorithm.nextDate({}),
    ParticleError,
    "缺少有效数字字段",
  );
  assertThrows(
    () => sm15mAlgorithm.getRating({}),
    ParticleError,
    "缺少有效数字字段",
  );
});

// ============================================================================
// checkIntegrity / 纯函数 / 模型历史序列化
// ============================================================================

Deno.test("SM-15M: checkIntegrity 正反例", () => {
  const { clock } = makeClock(T0);
  const data = sm15mAlgorithm.defaults(clock);
  assertEquals(sm15mAlgorithm.checkIntegrity(data), true);

  // 经典 algodata（没有移植新增的两个历史字段）也合法
  const classic: JsonObject = { ...data };
  delete classic["fi_g_points"];
  delete classic["forgetting_curve_points"];
  assertEquals(sm15mAlgorithm.checkIntegrity(classic), true);

  // boolean 激活标志、额外扩展字段
  assertEquals(
    sm15mAlgorithm.checkIntegrity({
      ...data,
      is_activated: true,
      legacy_note: "x",
    }),
    true,
  );

  // 经典必填字段缺任一都不合法（两个移植新增字段允许缺失）
  const optionalKeys = new Set(["fi_g_points", "forgetting_curve_points"]);
  for (const key of Object.keys(data)) {
    if (optionalKeys.has(key)) continue;
    const broken: JsonObject = { ...data };
    delete broken[key];
    assertEquals(
      sm15mAlgorithm.checkIntegrity(broken),
      false,
      `缺少字段 "${key}" 时不应通过校验`,
    );
  }

  // 类型 / 范围 / 形状错误
  assertEquals(sm15mAlgorithm.checkIntegrity({ ...data, of_val: 0.5 }), false);
  assertEquals(sm15mAlgorithm.checkIntegrity({ ...data, af: 7.5 }), false);
  assertEquals(
    sm15mAlgorithm.checkIntegrity({ ...data, lapse: SM15M_RANGE_AF }),
    false,
  );
  assertEquals(
    sm15mAlgorithm.checkIntegrity({
      ...data,
      repetition: SM15M_RANGE_REPETITION,
    }),
    false,
  );
  assertEquals(sm15mAlgorithm.checkIntegrity({ ...data, interval: -1 }), false);
  assertEquals(
    sm15mAlgorithm.checkIntegrity({ ...data, last_date_ms: -1 }),
    false,
  );
  assertEquals(
    sm15mAlgorithm.checkIntegrity({ ...data, optimum_interval_days: 1.5 }),
    false,
  );
  assertEquals(sm15mAlgorithm.checkIntegrity({ ...data, afs: "x" }), false);
  assertEquals(
    sm15mAlgorithm.checkIntegrity({ ...data, is_activated: 2 }),
    false,
  );
  assertEquals(
    sm15mAlgorithm.checkIntegrity({ ...data, fi_g_points: [[0, "6"]] }),
    false,
  );
  assertEquals(
    sm15mAlgorithm.checkIntegrity({ ...data, forgetting_curve_points: [] }),
    false,
  );
  assertEquals(sm15mAlgorithm.checkIntegrity({}), false);
});

Deno.test("SM-15M: revise 是纯函数，且模型历史序列化进 algodata", () => {
  const { clock, setMs } = makeClock(T0);
  const initial = defaults(clock);
  const before = structuredClone(initial);

  // 第一次复习：入参不被修改
  const first = sm15mAlgorithm.revise(initial, 5, clock, true);
  assertEquals(initial, before);
  assert(!Object.is(first, initial));

  // 第二次复习（普通）：开始登记 FI-G 与遗忘曲线历史
  const secondInput = structuredClone(first);
  const secondBefore = structuredClone(secondInput);
  setMs(num(first, "next_date_ms"));
  const second = sm15mAlgorithm.revise(secondInput, 5, clock, false);
  assertEquals(secondInput, secondBefore);

  assertEquals(points(second, "fi_g_points").length, 3); // 默认 2 点 + 本次 1 点
  const curves = curvePoints(second);
  assertEquals(Object.keys(curves), ["0,0"]);
  assertEquals(curves["0,0"].length, 1);
  // 样点 = [复习时的 U-Factor, 记住标记 101]
  assertAlmostEquals(curves["0,0"][0][0], 1.7846746371773374, 1e-9);
  assertEquals(curves["0,0"][0][1], 101);

  // 继续复习：不同 repetition / A-Factor 会登记到不同单元格
  setMs(num(second, "next_date_ms"));
  const third = sm15mAlgorithm.revise(second, 5, clock, false);
  assert(
    Object.keys(curvePoints(third)).length >= 2,
    "多次复习后应登记多个遗忘曲线单元格",
  );

  // 经典 algodata（无历史字段）也能直接 revise，并补齐历史
  const classic: JsonObject = { ...second };
  delete classic["fi_g_points"];
  delete classic["forgetting_curve_points"];
  const fromClassic = sm15mAlgorithm.revise(classic, 4, clock, false);
  assert(points(fromClassic, "fi_g_points").length >= 2);
  assert(Object.keys(curvePoints(fromClassic)).length >= 1);
});

// ============================================================================
// 错误路径与 Electron 端口集成
// ============================================================================

Deno.test("SM-15M: 数据不完整时 revise 抛 ParticleError", () => {
  const { clock } = makeClock(T0);
  assertThrows(
    () => sm15mAlgorithm.revise({}, 5, clock, false),
    ParticleError,
    "数据不完整",
  );

  const data = defaults(clock);
  assertThrows(
    () => sm15mAlgorithm.revise({ ...data, of_val: 0.5 }, 5, clock, false),
    ParticleError,
    "数据不完整",
  );
  assertThrows(
    () => sm15mAlgorithm.revise({ ...data, repetition: 20 }, 5, clock, false),
    ParticleError,
    "数据不完整",
  );
});

Deno.test("Electron: SM-15M 默认值补齐、激活、写穿与到期判断", () => {
  const { clock, setMs } = makeClock(T0);
  const algodata: JsonObject = {};
  const electron = new Electron("u1", algodata, {
    clock,
    algorithm: sm15mAlgorithm,
  });

  assertEquals(electron.algorithmName, "SM-15M");
  assertEquals(electron.isActivated(), false);
  assertEquals(electron.rept(), 0);
  assertEquals(electron.rept(true), 0);
  assertEquals(electron.rating(), "0.0");
  assertEquals(electron.nextDate(), 0);
  assertEquals(electron.lastModified(), T0 / 1000);

  // 激活由 Electron 负责（写入 is_activated=1，算法 revise 原样保留）
  electron.activate();
  assert(electron.isActivated());

  electron.revise(5, true);
  assertStrictEquals(electron.algorithm, sm15mAlgorithm);
  assertEquals(electron.data["repetition"], 0);
  assertEquals(electron.data["interval"], 1);
  assertEquals(electron.data["real_rept"], 1);
  assertEquals(electron.data["rept"], 1);
  assertEquals(electron.data["next_date_ms"], 1_700_014_427_905);
  assertEquals(electron.isActivated(), true);
  assertEquals(electron.isDue(), false); // 未到毫秒到期时刻

  setMs(1_700_014_427_905 - 1);
  assertEquals(electron.isDue(), false);
  setMs(1_700_014_427_905);
  assertEquals(electron.isDue(), true);

  // 普通复习继续累加
  electron.revise(5, false);
  assertEquals(electron.data["repetition"], 1);
  assertEquals(electron.data["rept"], 2);
  assertEquals(electron.data["real_rept"], 2);
});

Deno.test("Electron: SM-15M 兼容经典 algodata 与 boolean 激活标志", () => {
  const { clock } = makeClock(T0);
  // 经典数据：没有移植新增的两个历史字段
  const classic: JsonObject = {
    lapse: 0,
    repetition: 0,
    of_val: 2.7,
    optimum_interval_days: 0,
    afs: [2.8202695906053696],
    af: 2.7,
    real_rept: 2,
    rept: 2,
    interval: 0,
    last_date: 19_676,
    next_date: 19_676,
    is_activated: true,
    last_date_ms: T0 + 10_800_000,
    next_date_ms: T0 + 39_960_000,
    last_modify: T0 / 1000,
  };
  const electron = new Electron("u1", { "SM-15M": classic }, {
    clock,
    algorithm: sm15mAlgorithm,
  });
  assertEquals(electron.isActivated(), true);
  assertEquals(electron.rating(), "2.7");

  electron.revise(5, false);
  // 迭代后统一成经典的 int 0/1
  assertEquals(electron.data["is_activated"], 1);
  assertEquals(electron.data["repetition"], 1);
  assertEquals(electron.data["real_rept"], 3);

  // 算法数据不完整：构造函数直接报错，不静默重置
  assertThrows(
    () =>
      new Electron("u2", { "SM-15M": { repetition: 0 } }, {
        clock,
        algorithm: sm15mAlgorithm,
      }),
    ParticleError,
    "算法数据不完整",
  );
});
