/**
 * NSP-0 算法测试
 *
 * 覆盖：默认值、低分/高分间隔、important 兼容与只升不降、日期字段、
 * isDue / nextDate / getRating / checkIntegrity、revise 纯函数语义与
 * 新激活参数（经典实现忽略）、以及与 Electron 端口的集成（写穿、激活）。
 *
 * 对照来源：`HeurAMS-Classic/src/heurams/kernel/algorithms/nsp0.py`
 * （经典 NSP-0 语义）与 `HeurAMS-Core/src/algorithms/nsp0.ts`（旧 TS）。
 *
 * @module
 */

import {
  assert,
  assertEquals,
  assertStrictEquals,
  assertThrows,
} from "@std/assert";

import type { JsonObject } from "../../core/mod.ts";
import { Electron } from "../particles/electron.ts";
import { type Clock, ParticleError } from "../particles/types.ts";
import {
  NSP0_DAILY_INTERVAL,
  NSP0_FAILURE_THRESHOLD,
  NSP0_MASTERED_INTERVAL,
  NSP0_NAME,
  nsp0Algorithm,
} from "./nsp0.ts";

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

/** 生成一份 NSP-0 默认数据 */
function defaults(clock: Clock): JsonObject {
  return nsp0Algorithm.defaults(clock);
}

// ============================================================================
// 默认值与元信息
// ============================================================================

Deno.test("NSP-0: 算法名与默认值（snake_case + 注入时钟）", () => {
  const { clock } = makeClock(100, 1_234_567.5);

  assertEquals(NSP0_NAME, "NSP-0");
  assertEquals(NSP0_FAILURE_THRESHOLD, 3);
  assertEquals(NSP0_DAILY_INTERVAL, 1);
  assertEquals(NSP0_MASTERED_INTERVAL, Number.POSITIVE_INFINITY);

  const data = nsp0Algorithm.defaults(clock);
  assertEquals(data, {
    real_rept: 0,
    rept: 0,
    interval: 0,
    important: 0,
    last_date: 0,
    next_date: 0,
    is_activated: 0,
    last_modify: 1_234_567.5,
  });

  // 每次返回新对象，避免调用方互相污染
  const another = nsp0Algorithm.defaults(clock);
  assert(!Object.is(data, another));
  assertEquals(another, data);
});

// ============================================================================
// revise：低分 / 高分
// ============================================================================

Deno.test("NSP-0: 低分（0–3）→ 每日复习 + 标记重要", () => {
  const { clock, set } = makeClock(100, 1_000);

  // 经典语义：反馈 <= 3 一律 interval=1、important=1
  for (const rating of [0, 1, 2, 3] as const) {
    set(100, 1_000);
    const data = nsp0Algorithm.revise(defaults(clock), rating, clock, false);

    assertEquals(num(data, "interval"), 1);
    assertEquals(num(data, "important"), 1);
    assertEquals(num(data, "last_date"), 100);
    assertEquals(num(data, "next_date"), 101);
    assertEquals(num(data, "last_modify"), 1_000);
    // 本移植按旧 TS 约定递增总复习次数（经典 Python 不维护计数）
    assertEquals(num(data, "real_rept"), 1);
    assertEquals(num(data, "rept"), 0);
    assertEquals(num(data, "is_activated"), 0);
  }
});

Deno.test("NSP-0: 高分（4–5）→ 已掌握（interval = Infinity）", () => {
  const { clock, set } = makeClock(100, 1_000);

  for (const rating of [4, 5] as const) {
    set(100, 1_000);
    const data = nsp0Algorithm.revise(defaults(clock), rating, clock, false);

    assertEquals(num(data, "interval"), Number.POSITIVE_INFINITY);
    assertEquals(num(data, "next_date"), Number.POSITIVE_INFINITY);
    // 首次高分不会把项目标记为重要
    assertEquals(num(data, "important"), 0);
    assertEquals(num(data, "last_date"), 100);
    assertEquals(num(data, "last_modify"), 1_000);
    assertEquals(num(data, "real_rept"), 1);
  }
});

Deno.test("NSP-0: important 只升不降，boolean 兼容输入统一成 0/1", () => {
  const { clock, set } = makeClock(100, 1_000);

  // 先低分标记重要，再高分：important 保持 1（经典实现不会清除标记）
  set(100, 1_000);
  let data = nsp0Algorithm.revise(defaults(clock), 2, clock, false);
  assertEquals(num(data, "important"), 1);
  assertEquals(num(data, "interval"), 1);

  set(101, 87_400);
  data = nsp0Algorithm.revise(data, 5, clock, false);
  assertEquals(num(data, "interval"), Number.POSITIVE_INFINITY);
  assertEquals(num(data, "important"), 1);
  assertEquals(num(data, "next_date"), Number.POSITIVE_INFINITY);

  // 旧数据可能是 boolean：important=true、is_activated=true
  set(102, 172_800);
  data = nsp0Algorithm.revise(
    { ...defaults(clock), important: true, is_activated: true },
    5,
    clock,
    false,
  );
  assertEquals(num(data, "important"), 1);
  assertEquals(num(data, "is_activated"), 1);

  // boolean false 也接受
  data = nsp0Algorithm.revise(
    { ...defaults(clock), important: false, is_activated: false },
    1,
    clock,
    false,
  );
  assertEquals(num(data, "important"), 1);
  assertEquals(num(data, "is_activated"), 0);
});

// ============================================================================
// 只读查询
// ============================================================================

Deno.test("NSP-0: isDue 只比较 next_date 与当前日戳（Infinity 永不到期）", () => {
  const { clock } = makeClock(100, 1_000);
  const data = defaults(clock);

  data["next_date"] = 100;
  assertEquals(nsp0Algorithm.isDue(data, clock), true); // 当天到期
  data["next_date"] = 99;
  assertEquals(nsp0Algorithm.isDue(data, clock), true); // 逾期
  data["next_date"] = 101;
  assertEquals(nsp0Algorithm.isDue(data, clock), false); // 未到期

  // 已掌握（Infinity）不会到期
  data["next_date"] = Number.POSITIVE_INFINITY;
  assertEquals(nsp0Algorithm.isDue(data, clock), false);

  // 未激活也照样只按日期判断：激活判断由 Electron.isDue() 负责
  data["is_activated"] = 0;
  data["next_date"] = 50;
  assertEquals(nsp0Algorithm.isDue(data, clock), true);
});

Deno.test("NSP-0: nextDate 直接读 next_date；getRating 返回重要/已掌握", () => {
  const { clock } = makeClock(100, 1_000);
  const data = defaults(clock);

  assertEquals(nsp0Algorithm.nextDate(data), 0);

  data["next_date"] = 12_345;
  assertEquals(nsp0Algorithm.nextDate(data), 12_345);
  data["next_date"] = Number.POSITIVE_INFINITY;
  assertEquals(nsp0Algorithm.nextDate(data), Number.POSITIVE_INFINITY);

  // 旧 TS 文案：important=1 → Important，否则 Mastered
  assertEquals(nsp0Algorithm.getRating(defaults(clock)), "Mastered");
  data["important"] = 1;
  assertEquals(nsp0Algorithm.getRating(data), "Important");
  data["important"] = true;
  assertEquals(nsp0Algorithm.getRating(data), "Important");

  assertThrows(
    () => nsp0Algorithm.nextDate({}),
    ParticleError,
    "缺少有效数字字段",
  );
  assertThrows(
    () => nsp0Algorithm.getRating({ important: 2 }),
    ParticleError,
    "缺少有效标志字段",
  );
});

// ============================================================================
// checkIntegrity
// ============================================================================

Deno.test("NSP-0: checkIntegrity 正反例（含 Infinity 与 boolean 兼容）", () => {
  const { clock } = makeClock(100, 1_234.5);
  const data = nsp0Algorithm.defaults(clock);
  assertEquals(nsp0Algorithm.checkIntegrity(data), true);

  // 合法变体：boolean 标志、已掌握的 Infinity 间隔、额外扩展字段
  assertEquals(
    nsp0Algorithm.checkIntegrity({
      ...data,
      important: true,
      is_activated: true,
    }),
    true,
  );
  assertEquals(
    nsp0Algorithm.checkIntegrity({
      ...data,
      interval: Number.POSITIVE_INFINITY,
      next_date: Number.POSITIVE_INFINITY,
    }),
    true,
  );
  assertEquals(
    nsp0Algorithm.checkIntegrity({ ...data, legacy_note: "x" }),
    true,
  );

  // 缺任一字段都不合法
  for (const key of Object.keys(data)) {
    const broken: JsonObject = { ...data };
    delete broken[key];
    assertEquals(
      nsp0Algorithm.checkIntegrity(broken),
      false,
      `缺少字段 "${key}" 时不应通过校验`,
    );
  }

  // 类型 / 取值错误
  assertEquals(
    nsp0Algorithm.checkIntegrity({ ...data, important: 2 }),
    false,
  );
  assertEquals(
    nsp0Algorithm.checkIntegrity({ ...data, is_activated: "1" }),
    false,
  );
  assertEquals(
    nsp0Algorithm.checkIntegrity({ ...data, real_rept: "1" }),
    false,
  );
  assertEquals(
    nsp0Algorithm.checkIntegrity({ ...data, interval: Number.NaN }),
    false,
  );
  assertEquals(
    nsp0Algorithm.checkIntegrity({ ...data, interval: 1.5 }),
    true,
  );
  assertEquals(
    nsp0Algorithm.checkIntegrity({
      ...data,
      next_date: Number.NEGATIVE_INFINITY,
    }),
    false,
  );
  assertEquals(nsp0Algorithm.checkIntegrity({}), false);
});

// ============================================================================
// 纯函数语义与端口约定
// ============================================================================

Deno.test("NSP-0: revise 不修改入参、返回新记录；新激活参数被忽略", () => {
  const { clock } = makeClock(100, 1_000);
  const data = defaults(clock);
  const before = structuredClone(data);

  const next = nsp0Algorithm.revise(data, 5, clock, false);
  assertEquals(data, before);
  assert(!Object.is(next, data));
  assertEquals(num(next, "real_rept"), 1);

  // 经典 NSP-0 的 revisor 不区分是否首次激活：结果只取决于评分与时钟
  const activated = nsp0Algorithm.revise(data, 5, clock, true);
  assertEquals(activated, next);

  // 高分会保留原有计数与重要标记
  const repeated = nsp0Algorithm.revise(
    { ...next, real_rept: 7 },
    4,
    clock,
    true,
  );
  assertEquals(num(repeated, "real_rept"), 8);
});

Deno.test("NSP-0: 数据不完整时 revise 抛 ParticleError", () => {
  const { clock } = makeClock();
  assertThrows(
    () => nsp0Algorithm.revise({}, 5, clock, false),
    ParticleError,
    "数据不完整",
  );
  assertThrows(
    () => nsp0Algorithm.revise({ real_rept: 0, interval: 1 }, 5, clock, false),
    ParticleError,
    "数据不完整",
  );
  // 评分 0–5 之外（例如经典实现的 -1 跳过标记）在端口层不可达
  assertThrows(
    () =>
      nsp0Algorithm.revise(
        { ...defaults(clock), interval: Number.NEGATIVE_INFINITY },
        5,
        clock,
        false,
      ),
    ParticleError,
    "数据不完整",
  );
});

// ============================================================================
// 与 Electron 端口的集成
// ============================================================================

Deno.test("Electron: NSP-0 默认值补齐、激活与写穿", () => {
  const { clock, set } = makeClock(100, 1_000);
  const algodata: JsonObject = {};
  const electron = new Electron("u1", algodata, {
    clock,
    algorithm: nsp0Algorithm,
  });

  assertEquals(electron.algorithmName, "NSP-0");
  assertEquals(electron.isActivated(), false);
  assertEquals(electron.rept(), 0);
  assertEquals(electron.rept(true), 0);
  assertEquals(electron.lastDate(), 0);
  assertEquals(electron.lastModified(), 1_000);
  assertEquals(electron.rating(), "Mastered");
  assertEquals(electron.nextDate(), 0);

  // 激活由 Electron 负责（写入 is_activated=1，算法 revise 原样保留）
  electron.activate();
  assert(electron.isActivated());

  set(100, 2_000);
  electron.revise(5, true);
  assertStrictEquals(electron.algorithm, nsp0Algorithm);
  assertEquals(electron.data["interval"], Number.POSITIVE_INFINITY);
  assertEquals(electron.data["last_date"], 100);
  assertEquals(electron.isActivated(), true);

  // 已掌握（Infinity）永不到期
  set(10_000, 9_000);
  assertEquals(electron.isDue(), false);

  // 低分继续每日复习：复习后到期日 = 当前日戳 + 1
  set(10_000, 9_000);
  electron.revise(2, false);
  assertEquals(electron.data["interval"], 1);
  assertEquals(electron.data["next_date"], 10_001);
  assertEquals(electron.isActivated(), true);
  assertEquals(electron.isDue(), false);
  set(10_001, 9_000 + 86_400);
  assertEquals(electron.isDue(), true);
});

Deno.test("Electron: NSP-0 兼容 boolean 激活标志；损坏数据构造失败", () => {
  const { clock } = makeClock(100, 1_000);
  const algodata: JsonObject = {
    "NSP-0": { ...nsp0Algorithm.defaults(clock), is_activated: true },
  };
  const electron = new Electron("u1", algodata, {
    clock,
    algorithm: nsp0Algorithm,
  });
  assertEquals(electron.isActivated(), true);

  electron.revise(4, false);
  // 迭代后统一成经典的 int 0/1
  assertEquals(electron.data["is_activated"], 1);
  assertEquals(electron.isActivated(), true);

  // 算法数据不完整：构造函数直接报错，不静默重置
  assertThrows(
    () =>
      new Electron("u2", { "NSP-0": { interval: 1 } }, {
        clock,
        algorithm: nsp0Algorithm,
      }),
    ParticleError,
    "算法数据不完整",
  );
});
