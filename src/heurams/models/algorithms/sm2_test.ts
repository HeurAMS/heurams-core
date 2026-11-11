/**
 * SM-2 算法测试
 *
 * 覆盖：默认值、连续满分间隔序列、失败重置、efactor 下限、评分边界、
 * 新激活重置、isDue / nextDate / getRating / checkIntegrity、revise 纯函数语义，
 * 以及与 Electron 端口的集成（写穿、激活、boolean 兼容、损坏数据报错）。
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
import { sm2Algorithm as sm2FromBarrel } from "./mod.ts";
import {
  SM2_DEFAULT_EFACTOR,
  SM2_MIN_EFACTOR,
  SM2_NAME,
  sm2Algorithm,
} from "./sm2.ts";

// ============================================================================
// 测试替身与工具
// ============================================================================

/** 可自由设置日戳与 UNIX 秒的假时钟 */
function makeClock(daystamp = 100, timestamp = 1_000) {
  const state = { daystamp, timestamp };
  const clock: Clock = {
    timestamp: () => state.timestamp,
    daystamp: () => state.daystamp,
  };
  return {
    clock,
    /** 同时设置日戳与时间戳 */
    set(daystamp: number, timestamp: number) {
      state.daystamp = daystamp;
      state.timestamp = timestamp;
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

/** 生成一份 SM-2 默认数据（带类型放宽，方便测试里连续 revise） */
function defaults(clock: Clock): JsonObject {
  return sm2Algorithm.defaults(clock);
}

// ============================================================================
// 默认值与元信息
// ============================================================================

Deno.test("SM-2: 算法名与默认值（snake_case + 注入时钟）", () => {
  const { clock } = makeClock(100, 1_234_567.5);

  assertEquals(SM2_NAME, "SM-2");
  assertEquals(sm2FromBarrel, sm2Algorithm);
  assertEquals(SM2_DEFAULT_EFACTOR, 2.5);
  assertEquals(SM2_MIN_EFACTOR, 1.3);

  const data = sm2Algorithm.defaults(clock);
  assertEquals(data, {
    efactor: 2.5,
    real_rept: 0,
    rept: 0,
    interval: 0,
    last_date: 0,
    next_date: 0,
    is_activated: 0,
    last_modify: 1_234_567.5,
  });

  // 每次返回新对象，避免调用方互相污染
  const another = sm2Algorithm.defaults(clock);
  assert(!Object.is(data, another));
  assertEquals(another, data);
});

// ============================================================================
// revise：间隔序列与计数
// ============================================================================

Deno.test("SM-2: 连续 5 分间隔序列（首次激活 → 1/6/16/45/131）", () => {
  const { clock, set } = makeClock(100, 1_000);
  let data: JsonObject = defaults(clock);
  const intervals: number[] = [];
  const efactors: number[] = [];
  const expectedIntervals = [1, 6, 16, 45, 131];
  const expectedEfactors = [2.5, 2.6, 2.7, 2.8, 2.9];

  let day = 100;
  let timestamp = 1_000;
  for (let i = 0; i < 5; i += 1) {
    set(day, timestamp);
    // 第一次评分对应首次激活，后续都是普通复习
    data = sm2Algorithm.revise(data, 5, clock, i === 0);

    const interval = num(data, "interval");
    intervals.push(interval);
    efactors.push(num(data, "efactor"));

    assertEquals(num(data, "rept"), i === 0 ? 0 : i);
    assertEquals(num(data, "real_rept"), i + 1);
    assertEquals(num(data, "last_date"), day);
    assertEquals(num(data, "next_date"), day + interval);
    assertEquals(num(data, "last_modify"), timestamp);

    day += interval;
    timestamp += 86_400;
  }

  assertEquals(intervals, expectedIntervals);
  expectedEfactors.forEach((expected, index) => {
    assertAlmostEquals(efactors[index], expected, 1e-9);
  });
});

Deno.test("SM-2: 失败（评分 < 3）重置 rept / interval，efactor 照常下降", () => {
  const { clock, set } = makeClock(100, 1_000);
  let data: JsonObject = defaults(clock);

  // 先积累两次成功：rept=1, interval=6, efactor=2.6
  set(100, 1_000);
  data = sm2Algorithm.revise(data, 5, clock, true);
  set(101, 87_400);
  data = sm2Algorithm.revise(data, 5, clock, false);
  assertEquals(num(data, "rept"), 1);
  assertEquals(num(data, "interval"), 6);
  assertAlmostEquals(num(data, "efactor"), 2.6, 1e-9);

  // 失败：rept/interval 归零后走 rept=0 分支 → interval=1
  set(107, 173_800);
  data = sm2Algorithm.revise(data, 2, clock, false);
  assertEquals(num(data, "rept"), 0);
  assertEquals(num(data, "interval"), 1);
  assertEquals(num(data, "real_rept"), 3);
  assertEquals(num(data, "last_date"), 107);
  assertEquals(num(data, "next_date"), 108);
  assertEquals(num(data, "last_modify"), 173_800);
  assertAlmostEquals(num(data, "efactor"), 2.28, 1e-9);

  // 失败后的下一次成功从 rept=1 开始 → interval=6
  set(108, 260_200);
  data = sm2Algorithm.revise(data, 4, clock, false);
  assertEquals(num(data, "rept"), 1);
  assertEquals(num(data, "interval"), 6);
  assertEquals(num(data, "real_rept"), 4);
});

Deno.test("SM-2: 评分边界 0–5 的 efactor 增量与成败分界", () => {
  const { clock } = makeClock(100, 1_000);
  const ratings = [0, 1, 2, 3, 4, 5] as const;
  const expectedEfactors = [1.7, 1.96, 2.18, 2.36, 2.5, 2.6];

  ratings.forEach((rating, index) => {
    const data = sm2Algorithm.revise(defaults(clock), rating, clock, false);
    assertAlmostEquals(num(data, "efactor"), expectedEfactors[index], 1e-9);

    // 0–2 是失败；3–5 是成功
    if (rating < 3) {
      assertEquals(num(data, "rept"), 0);
      assertEquals(num(data, "interval"), 1);
    } else {
      assertEquals(num(data, "rept"), 1);
      assertEquals(num(data, "interval"), 6);
    }
    assertEquals(num(data, "real_rept"), 1);
  });
});

Deno.test("SM-2: efactor 下限 1.3", () => {
  const { clock } = makeClock(100, 1_000);
  let data: JsonObject = defaults(clock);

  data = sm2Algorithm.revise(data, 0, clock, false); // 2.5 - 0.8 = 1.7
  assertAlmostEquals(num(data, "efactor"), 1.7, 1e-9);
  data = sm2Algorithm.revise(data, 0, clock, false); // 0.9 → 夹到 1.3
  assertEquals(num(data, "efactor"), 1.3);
  data = sm2Algorithm.revise(data, 0, clock, false); // 0.5 → 仍是 1.3
  assertEquals(num(data, "efactor"), 1.3);
  assertEquals(num(data, "rept"), 0);
  assertEquals(num(data, "interval"), 1);

  // 下限之上仍正常上升
  data = sm2Algorithm.revise(data, 5, clock, false);
  assertAlmostEquals(num(data, "efactor"), 1.4, 1e-9);
});

Deno.test("SM-2: 新激活重置 rept / efactor，并保留 is_activated", () => {
  const { clock, set } = makeClock(100, 1_000);
  let data: JsonObject = defaults(clock);
  set(100, 1_000);
  data = sm2Algorithm.revise(data, 5, clock, true);
  set(101, 87_400);
  data = sm2Algorithm.revise(data, 5, clock, false);
  assertEquals(num(data, "rept"), 1);
  assertEquals(num(data, "interval"), 6);

  // 模拟 Electron.activate() 写入的激活标志
  data["is_activated"] = 1;

  set(107, 173_800);
  data = sm2Algorithm.revise(data, 4, clock, true);
  assertEquals(num(data, "rept"), 0);
  assertEquals(num(data, "efactor"), SM2_DEFAULT_EFACTOR);
  assertEquals(num(data, "interval"), 1);
  assertEquals(num(data, "real_rept"), 3);
  assertEquals(num(data, "last_date"), 107);
  assertEquals(num(data, "next_date"), 108);
  // 激活状态由 Electron 维护，算法只原样保留
  assertEquals(num(data, "is_activated"), 1);
});

Deno.test("SM-2: revise 不修改入参，返回新记录", () => {
  const { clock } = makeClock(100, 1_000);
  const data = defaults(clock);
  const before = structuredClone(data);

  const next = sm2Algorithm.revise(data, 5, clock, false);
  assertEquals(data, before);
  assert(!Object.is(next, data));
  assertEquals(num(next, "real_rept"), 1);
});

Deno.test("SM-2: revise 遇到不完整数据抛 ParticleError", () => {
  const { clock } = makeClock();
  assertThrows(
    () => sm2Algorithm.revise({}, 5, clock, false),
    ParticleError,
    "数据不完整",
  );
  assertThrows(
    () =>
      sm2Algorithm.revise(
        { efactor: 2.5, rept: 0, interval: 0 },
        5,
        clock,
        false,
      ),
    ParticleError,
    "数据不完整",
  );
});

// ============================================================================
// 只读查询
// ============================================================================

Deno.test("SM-2: isDue 只比较 next_date 与当前日戳（不判断激活）", () => {
  const { clock } = makeClock(100, 1_000);
  const data = defaults(clock);

  data["next_date"] = 100;
  assertEquals(sm2Algorithm.isDue(data, clock), true); // 当天到期
  data["next_date"] = 99;
  assertEquals(sm2Algorithm.isDue(data, clock), true); // 逾期
  data["next_date"] = 101;
  assertEquals(sm2Algorithm.isDue(data, clock), false); // 未到期

  // 未激活也照样只按日期判断：激活判断由 Electron.isDue() 负责
  data["is_activated"] = 0;
  data["next_date"] = 50;
  assertEquals(sm2Algorithm.isDue(data, clock), true);
});

Deno.test("SM-2: nextDate 直接读 next_date 字段（含 -1 无计划）", () => {
  const { clock } = makeClock(100, 1_000);
  const data = defaults(clock);

  assertEquals(sm2Algorithm.nextDate(data), 0);

  data["next_date"] = 12_345;
  assertEquals(sm2Algorithm.nextDate(data), 12_345);
  assertEquals(sm2Algorithm.nextDate(data), num(data, "next_date"));

  data["next_date"] = -1;
  assertEquals(sm2Algorithm.nextDate(data), -1);
});

Deno.test("SM-2: getRating 展示两位小数的 efactor", () => {
  const { clock } = makeClock(100, 1_000);
  let data: JsonObject = defaults(clock);

  assertEquals(sm2Algorithm.getRating(data), "EF: 2.50");
  data = sm2Algorithm.revise(data, 5, clock, false);
  assertEquals(sm2Algorithm.getRating(data), "EF: 2.60");

  data = sm2Algorithm.revise(data, 0, clock, false);
  data = sm2Algorithm.revise(data, 0, clock, false);
  assertEquals(num(data, "efactor"), 1.3);
  assertEquals(sm2Algorithm.getRating(data), "EF: 1.30");

  assertThrows(
    () => sm2Algorithm.getRating({}),
    ParticleError,
    "缺少有效数字字段",
  );
});

// ============================================================================
// checkIntegrity
// ============================================================================

Deno.test("SM-2: checkIntegrity 正反例", () => {
  const { clock } = makeClock(100, 1_234.5);
  const data = sm2Algorithm.defaults(clock);
  assertEquals(sm2Algorithm.checkIntegrity(data), true);

  // 兼容旧 TS 数据的 boolean 激活标志
  assertEquals(
    sm2Algorithm.checkIntegrity({ ...data, is_activated: true }),
    true,
  );
  // 允许额外的扩展字段
  assertEquals(
    sm2Algorithm.checkIntegrity({ ...data, legacy_note: "x" }),
    true,
  );
  // 下限本身合法
  assertEquals(
    sm2Algorithm.checkIntegrity({ ...data, efactor: SM2_MIN_EFACTOR }),
    true,
  );

  // 缺任一字段都不合法
  for (const key of Object.keys(data)) {
    const broken: JsonObject = { ...data };
    delete broken[key];
    assertEquals(
      sm2Algorithm.checkIntegrity(broken),
      false,
      `缺少字段 "${key}" 时不应通过校验`,
    );
  }

  // 类型 / 取值错误
  assertEquals(
    sm2Algorithm.checkIntegrity({ ...data, efactor: 1.29 }),
    false,
  );
  assertEquals(
    sm2Algorithm.checkIntegrity({ ...data, efactor: Number.NaN }),
    false,
  );
  assertEquals(
    sm2Algorithm.checkIntegrity({ ...data, rept: "1" }),
    false,
  );
  assertEquals(
    sm2Algorithm.checkIntegrity({
      ...data,
      interval: Number.POSITIVE_INFINITY,
    }),
    false,
  );
  assertEquals(
    sm2Algorithm.checkIntegrity({ ...data, next_date: null }),
    false,
  );
  assertEquals(
    sm2Algorithm.checkIntegrity({ ...data, is_activated: 2 }),
    false,
  );
  assertEquals(sm2Algorithm.checkIntegrity({}), false);
});

// ============================================================================
// 与 Electron 端口的集成
// ============================================================================

Deno.test("Electron: SM-2 默认值补齐、写穿与到期判断", () => {
  const { clock, set } = makeClock(100, 1_000);
  const algodata: JsonObject = {};
  const electron = new Electron("u1", algodata, {
    clock,
    algorithm: sm2Algorithm,
  });

  assertEquals(electron.isActivated(), false);
  assertEquals(electron.rating(), "EF: 2.50");
  assertEquals(electron.nextDate(), 0);
  assertEquals(electron.rept(), 0);
  assertEquals(electron.rept(true), 0);
  assertEquals(electron.lastDate(), 0);
  assertEquals(electron.lastModified(), 1_000);

  // 激活由 Electron 负责，算法只负责迭代状态
  electron.activate();
  assertEquals(electron.isActivated(), true);
  assertEquals(electron.lastModified(), 1_000);

  set(100, 2_000);
  electron.revise(5, true);
  assertEquals(electron.data["rept"], 0);
  assertEquals(electron.data["real_rept"], 1);
  assertEquals(electron.data["interval"], 1);
  assertEquals(electron.data["efactor"], 2.5);
  assertEquals(electron.data["last_date"], 100);
  assertEquals(electron.data["next_date"], 101);
  assertEquals(electron.data["last_modify"], 2_000);
  assertEquals(electron.isActivated(), true); // revise 原样保留激活标志

  assertEquals(electron.isDue(), false); // 101 > 100
  set(101, 2_000 + 86_400);
  assertEquals(electron.isDue(), true); // 101 <= 101
  set(102, 2_000 + 172_800);
  assertEquals(electron.isDue(), true); // 逾期

  // 普通复习继续累加
  electron.revise(5, false);
  assertEquals(electron.data["rept"], 1);
  assertEquals(electron.data["interval"], 6);
  assertEquals(electron.data["real_rept"], 2);
});

Deno.test("Electron: 兼容 boolean 激活标志；损坏数据构造失败", () => {
  const { clock } = makeClock(100, 1_000);
  const algodata: JsonObject = {
    "SM-2": { ...sm2Algorithm.defaults(clock), is_activated: true },
  };
  const electron = new Electron("u1", algodata, {
    clock,
    algorithm: sm2Algorithm,
  });
  assertEquals(electron.isActivated(), true);

  electron.revise(4, false);
  // 迭代后统一成经典的 int 0/1
  assertEquals(electron.data["is_activated"], 1);
  assertEquals(electron.isActivated(), true);

  // 算法数据不完整：构造函数直接报错，不静默重置
  assertThrows(
    () =>
      new Electron("u2", { "SM-2": { rept: 1 } }, {
        clock,
        algorithm: sm2Algorithm,
      }),
    ParticleError,
    "算法数据不完整",
  );
  assertThrows(
    () =>
      new Electron("u3", {
        "SM-2": { ...sm2Algorithm.defaults(clock), efactor: 1 },
      }, {
        clock,
        algorithm: sm2Algorithm,
      }),
    ParticleError,
    "算法数据不完整",
  );
});
