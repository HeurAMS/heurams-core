/**
 * 算法层间隔属性的确定性随机测试
 *
 * 覆盖 SM-2 / NSP-0 / FSRS 三个 `Algorithm` 端口实现。随机评分序列 + 随机时钟
 * （日戳与 UNIX 秒保持一致），验证：
 *
 * - 每次 `revise` 都产出 `checkIntegrity` 通过的记录：无 NaN、日期字段来自注入
 *   时钟、`real_rept` 严格 +1、`is_activated` 原样保留（统一成 0/1）；
 * - `revise` 是纯函数：不修改入参、同一 (初始状态 + 步骤序列) 重放结果逐字段相等；
 * - `isDue` / `nextDate` 与记录里的 `next_date` 一致；
 * - 连续成功序列（评分 ≥ 3，且在到期日复习）间隔 / 到期日单调非降；
 * - NSP-0 的 Infinity 间隔（已掌握）按现有实现断言：`next_date = Infinity` 时
 *   永不 `isDue`，低分重新变回每日复习也是经典语义（不是 bug）；
 * - FSRS 的间隔 = `max(0, next_date - last_date)`（天粒度）。
 *
 * 失败信息带 seed、算法名与输入记录（截断），可复现。
 *
 * @module
 */

import { assert, assertEquals } from "@std/assert";

import type { JsonObject } from "../../core/mod.ts";
import type { Algorithm } from "../particles/electron.ts";
import type { Clock, Rating } from "../particles/types.ts";
import {
  assertJsonEquivalent,
  chance,
  createRng,
  describeJson,
  int,
  type Rng,
} from "../../testing/random.ts";
import { fsrsAlgorithm } from "./fsrs.ts";
import { NSP0_MASTERED_INTERVAL, nsp0Algorithm } from "./nsp0.ts";
import { SM2_MIN_EFACTOR, sm2Algorithm } from "./sm2.ts";

/** 固定 seed（各用例用 + 偏移区分） */
const SEED = 0x1a7e_5eed;

/** 一天的秒数 */
const SECONDS_PER_DAY = 86_400;

/** ts-fsrs 默认 maximum_interval（见 fsrs.ts 模块文档；用于封顶平台的注释断言） */
const FSRS_MAX_INTERVAL = 36_500;

/** 可设置日戳与 UNIX 秒的测试时钟；两者始终一致 */
class TestClock implements Clock {
  #day = 0;
  #secondOfDay = 0;

  timestamp(): number {
    return this.#day * SECONDS_PER_DAY + this.#secondOfDay;
  }

  daystamp(): number {
    return this.#day;
  }

  set(day: number, secondOfDay = 0): void {
    this.#day = day;
    this.#secondOfDay = secondOfDay;
  }
}

/** 一个复习步骤（时钟由测试决定，方便重放） */
interface Step {
  readonly day: number;
  readonly secondOfDay: number;
  readonly rating: Rating;
  readonly newActivation: boolean;
}

/** 断言字段是数字并读出（附带 seed / 记录诊断） */
function num(data: JsonObject, key: string, label = ""): number {
  const value = data[key];
  assert(
    typeof value === "number",
    `${label} 字段 "${key}" 必须是数字，实际为 ${describeJson(value ?? null)}`,
  );
  return value;
}

/** 记录里任何数字字段都不允许是 NaN（Infinity 由算法语义单独断言） */
function assertNoNaN(data: JsonObject, label: string): void {
  for (const [key, value] of Object.entries(data)) {
    if (typeof value === "number") {
      assert(
        !Number.isNaN(value),
        `${label} 字段 "${key}" 是 NaN: ${describeJson(data)}`,
      );
    }
  }
}

/** 随机评分（0–5） */
function randomRating(rng: Rng): Rating {
  return int(rng, 0, 5) as Rating;
}

/** 随机成功评分（3–5） */
function successRating(rng: Rng): Rating {
  return int(rng, 3, 5) as Rating;
}

/** 生成随机步骤：时钟单调非降（有时同一天复习多次） */
function randomSteps(rng: Rng, count: number, startDay: number): Step[] {
  const steps: Step[] = [];
  let day = startDay;
  for (let index = 0; index < count; index += 1) {
    if (index > 0 && chance(rng, 0.6)) day += int(rng, 0, 20);
    steps.push({
      day,
      secondOfDay: chance(rng, 0.5) ? 0 : int(rng, 0, SECONDS_PER_DAY - 1),
      rating: randomRating(rng),
      // 首次复习可能触发新激活；之后一般不再触发
      newActivation: index === 0 ? chance(rng) : false,
    });
  }
  return steps;
}

/** 按步骤跑一遍 `revise`，返回每步之后的记录（含 defaults 初始记录） */
function runSteps(
  algorithm: Algorithm,
  initialDay: number,
  initialSecond: number,
  steps: readonly Step[],
): JsonObject[] {
  const clock = new TestClock();
  clock.set(initialDay, initialSecond);
  const records: JsonObject[] = [algorithm.defaults(clock)];
  let data = records[0];
  for (const step of steps) {
    clock.set(step.day, step.secondOfDay);
    data = algorithm.revise(data, step.rating, clock, step.newActivation);
    records.push(data);
  }
  return records;
}

/** 所有算法共有的单步不变量 */
function assertCommonStep(
  algorithm: Algorithm,
  before: JsonObject,
  after: JsonObject,
  step: Step,
  label: string,
): void {
  assert(
    algorithm.checkIntegrity(after),
    `${label} revise 产出未通过 checkIntegrity: ${describeJson(after)}`,
  );
  assertNoNaN(after, label);
  assertEquals(
    num(after, "real_rept", label),
    num(before, "real_rept", label) + 1,
    `${label} real_rept`,
  );
  assertEquals(num(after, "last_date", label), step.day, `${label} last_date`);
  assertEquals(
    num(after, "last_modify", label),
    step.day * SECONDS_PER_DAY + step.secondOfDay,
    `${label} last_modify`,
  );
  const activated = num(after, "is_activated", label);
  assert(
    activated === 0 || activated === 1,
    `${label} is_activated 必须是 0/1`,
  );
  assertEquals(
    activated,
    num(before, "is_activated", label),
    `${label} is_activated 应原样保留`,
  );
  // 只读查询与字段一致
  assertEquals(
    algorithm.nextDate(after),
    num(after, "next_date", label),
    `${label} nextDate`,
  );
  assert(
    typeof algorithm.getRating(after) === "string",
    `${label} getRating 必须返回字符串`,
  );
}

/** 断言 `isDue` 与记录的 `next_date` 一致（随机探针日戳） */
function assertIsDueSemantics(
  algorithm: Algorithm,
  data: JsonObject,
  rng: Rng,
  label: string,
  limit: number,
): void {
  const clock = new TestClock();
  const next = num(data, "next_date", label);
  if (Number.isFinite(next)) {
    const probes = [
      next - 2,
      next - 1,
      next,
      next + 1,
      next + 2,
      int(rng, 0, limit),
    ];
    for (const probe of probes) {
      clock.set(probe);
      assertEquals(
        algorithm.isDue(data, clock),
        next <= probe,
        `${label} isDue(day=${probe}) 与 next_date=${next} 不一致`,
      );
    }
  } else {
    // NSP-0 已掌握：Infinity 间隔在任意有限日戳都不到期
    for (const probe of [0, 1, 1_000, int(rng, 0, limit)]) {
      clock.set(probe);
      assertEquals(
        algorithm.isDue(data, clock),
        false,
        `${label} 已掌握记录不应到期`,
      );
    }
  }
}

Deno.test("算法属性: 随机评分序列始终合法、无 NaN、纯函数且可重放", () => {
  const algorithms: readonly Algorithm[] = [
    sm2Algorithm,
    nsp0Algorithm,
    fsrsAlgorithm,
  ];
  for (const algorithm of algorithms) {
    const rng = createRng(SEED);
    for (let example = 0; example < 200; example += 1) {
      const initialDay = int(rng, 0, 20_000);
      const initialSecond = int(rng, 0, SECONDS_PER_DAY - 1);
      const steps = randomSteps(rng, int(rng, 1, 10), initialDay);
      const stepSummary = steps
        .slice(0, 3)
        .map((step) =>
          `day=${step.day},rating=${step.rating},new=${step.newActivation}`
        )
        .join("; ");
      const label = `算法=${algorithm.name} seed=0x${
        SEED.toString(16)
      } 第 ${example} 例 初始日戳=${initialDay} 步骤=[${stepSummary}]`;

      const clock = new TestClock();
      clock.set(initialDay, initialSecond);
      let data = algorithm.defaults(clock);
      assert(
        algorithm.checkIntegrity(data),
        `${label} defaults 未通过 checkIntegrity`,
      );
      assertNoNaN(data, label);
      const records: JsonObject[] = [data];

      for (const step of steps) {
        clock.set(step.day, step.secondOfDay);
        const before = data;
        const beforeSnapshot = structuredClone(before);
        data = algorithm.revise(before, step.rating, clock, step.newActivation);
        const stepLabel =
          `${label} step(day=${step.day}, rating=${step.rating}, new=${step.newActivation})`;
        // 纯函数：入参逐字段不变
        assertJsonEquivalent(
          before,
          beforeSnapshot,
          `${stepLabel} revise 修改了入参`,
        );
        assertCommonStep(algorithm, before, data, step, stepLabel);
        records.push(data);
      }
      assertIsDueSemantics(algorithm, data, rng, label, initialDay + 1000);

      // 同一初始时钟 + 步骤序列重放 → 每步结果逐字段相等
      const replayed = runSteps(algorithm, initialDay, initialSecond, steps);
      assertEquals(
        replayed.length,
        records.length,
        `${label} 重放记录数量不一致`,
      );
      replayed.forEach((record, index) => {
        assertJsonEquivalent(
          record,
          records[index],
          `${label} 第 ${index} 步重放不一致`,
        );
      });
    }
  }
});
Deno.test("算法属性: SM-2 间隔合法且连续成功时单调非降", () => {
  const rng = createRng(SEED + 1);
  for (let example = 0; example < 150; example += 1) {
    const clock = new TestClock();
    let day = int(rng, 0, 5_000);
    clock.set(day, 0);
    let data: JsonObject = sm2Algorithm.defaults(clock);
    let previousInterval = -1;

    for (let step = 0; step < 15; step += 1) {
      clock.set(day, chance(rng, 0.5) ? 0 : int(rng, 0, SECONDS_PER_DAY - 1));
      const rating = successRating(rng);
      const before = data;
      data = sm2Algorithm.revise(before, rating, clock, step === 0);
      const label = `SM-2 seed=0x${
        SEED.toString(16)
      } 第 ${example} 例 第 ${step} 步 rating=${rating}`;
      assert(
        sm2Algorithm.checkIntegrity(data),
        `${label} checkIntegrity: ${describeJson(data)}`,
      );
      assertNoNaN(data, label);

      const interval = num(data, "interval", label);
      const nextDate = num(data, "next_date", label);
      const lastDate = num(data, "last_date", label);
      assertEquals(
        nextDate,
        lastDate + interval,
        `${label} next_date 应等于 last_date + interval`,
      );
      assert(
        Number.isInteger(interval) && interval >= 1,
        `${label} interval 必须是正整数`,
      );
      const efactor = num(data, "efactor", label);
      assert(
        Number.isFinite(efactor) && efactor >= SM2_MIN_EFACTOR,
        `${label} efactor 越界`,
      );
      assert(num(data, "rept", label) >= 0);

      // 连续成功：rept 递增 → 间隔单调非降；时钟推进到期日 → due 单调非降
      assert(
        interval >= previousInterval,
        `${label} 连续成功时间隔回退: ${previousInterval} -> ${interval}`,
      );
      previousInterval = interval;

      // 到期日复习，模拟真实学习节奏
      day = Math.max(day, nextDate);
    }
  }
});

Deno.test("算法属性: NSP-0 间隔只有 1 / Infinity，important 只升不降", () => {
  const rng = createRng(SEED + 2);
  for (let example = 0; example < 200; example += 1) {
    const clock = new TestClock();
    let day = int(rng, 0, 5_000);
    clock.set(day, 0);
    let data: JsonObject = nsp0Algorithm.defaults(clock);
    let previousImportant = 0;

    for (let step = 0; step < 12; step += 1) {
      clock.set(day, chance(rng, 0.5) ? 0 : int(rng, 0, SECONDS_PER_DAY - 1));
      const rating = randomRating(rng);
      const before = data;
      data = nsp0Algorithm.revise(before, rating, clock, false);
      const label = `NSP-0 seed=0x${
        SEED.toString(16)
      } 第 ${example} 例 第 ${step} 步 rating=${rating}`;
      assert(
        nsp0Algorithm.checkIntegrity(data),
        `${label} checkIntegrity: ${describeJson(data)}`,
      );
      assertNoNaN(data, label);

      const interval = num(data, "interval", label);
      const nextDate = num(data, "next_date", label);
      const lastDate = num(data, "last_date", label);
      // 现有语义：评分 ≤ 3 → 1 天；评分 > 3 → Infinity（已掌握）
      if (rating <= 3) {
        assertEquals(interval, 1, `${label} 低分应每日复习`);
        assertEquals(
          num(data, "important", label),
          1,
          `${label} 低分应标记 important`,
        );
      } else {
        assertEquals(
          interval,
          NSP0_MASTERED_INTERVAL,
          `${label} 高分应为 Infinity`,
        );
      }
      assertEquals(
        nextDate,
        lastDate + interval,
        `${label} next_date 应等于 last_date + interval`,
      );
      assertEquals(
        num(data, "rept", label),
        num(before, "rept", label),
        `${label} NSP-0 不累加 rept`,
      );

      const important = num(data, "important", label);
      assert(important === 0 || important === 1);
      assert(
        important >= previousImportant,
        `${label} important 只升不降，出现回退 ${previousImportant} -> ${important}`,
      );
      previousImportant = important;

      day += int(rng, 1, 5);
    }
  }
});

Deno.test("算法属性: FSRS 随机评分合法、间隔天粒度一致", () => {
  const rng = createRng(SEED + 3);
  for (let example = 0; example < 200; example += 1) {
    const clock = new TestClock();
    let day = int(rng, 0, 20_000);
    clock.set(day, 0);
    let data: JsonObject = fsrsAlgorithm.defaults(clock);

    for (let step = 0; step < 12; step += 1) {
      clock.set(day, chance(rng, 0.5) ? 0 : int(rng, 0, SECONDS_PER_DAY - 1));
      const rating = randomRating(rng);
      const before = data;
      data = fsrsAlgorithm.revise(before, rating, clock, step === 0);
      const label = `FSRS seed=0x${
        SEED.toString(16)
      } 第 ${example} 例 第 ${step} 步 rating=${rating}`;
      assert(
        fsrsAlgorithm.checkIntegrity(data),
        `${label} checkIntegrity: ${describeJson(data)}`,
      );
      assertNoNaN(data, label);

      const interval = num(data, "interval", label);
      const nextDate = num(data, "next_date", label);
      const lastDate = num(data, "last_date", label);
      assert(
        Number.isInteger(interval) && interval >= 0,
        `${label} interval 必须是非负整数`,
      );
      assertEquals(
        interval,
        Math.max(0, nextDate - lastDate),
        `${label} interval = max(0, due - last)`,
      );
      assert(nextDate >= lastDate, `${label} next_date 不能早于 last_date`);
      assertEquals(
        num(data, "last_date", label),
        day,
        `${label} last_date 应取当前日戳`,
      );

      const stability = num(data, "fsrs_stability", label);
      const difficulty = num(data, "fsrs_difficulty", label);
      assert(
        Number.isFinite(stability) && stability >= 0,
        `${label} stability 越界`,
      );
      assert(
        Number.isFinite(difficulty) && difficulty >= 0 && difficulty <= 10,
        `${label} difficulty 越界`,
      );
      const state = num(data, "fsrs_state", label);
      assert(
        Number.isInteger(state) && state >= 0 && state <= 3,
        `${label} fsrs_state 越界`,
      );
      assertEquals(
        num(data, "rept", label),
        num(before, "rept", label) + (rating >= 3 ? 1 : 0),
        `${label} rept 应只在评分 ≥ 3 时 +1`,
      );

      // 随机节奏（可能提前复习）：继续推进时钟，覆盖未到期复习
      day += int(rng, 0, 30);
    }
  }
});

Deno.test("算法属性: FSRS 连续成功且在到期日复习时到期日单调非降", () => {
  const rng = createRng(SEED + 4);
  for (let example = 0; example < 150; example += 1) {
    const clock = new TestClock();
    let day = int(rng, 0, 5_000);
    clock.set(day, 0);
    let data: JsonObject = fsrsAlgorithm.defaults(clock);
    let previousInterval = -1;
    let previousNext = -1;

    for (let step = 0; step < 15; step += 1) {
      clock.set(day, chance(rng, 0.5) ? 0 : int(rng, 0, SECONDS_PER_DAY - 1));
      const rating = successRating(rng);
      data = fsrsAlgorithm.revise(data, rating, clock, step === 0);
      const label = `FSRS seed=0x${
        SEED.toString(16)
      } 第 ${example} 例 第 ${step} 步 rating=${rating}`;
      assert(
        fsrsAlgorithm.checkIntegrity(data),
        `${label} checkIntegrity: ${describeJson(data)}`,
      );
      const interval = num(data, "interval", label);
      const nextDate = num(data, "next_date", label);

      // 到期日必须单调非降（真实语义：成功复习只会把复习推后或持平）
      assert(
        nextDate >= previousNext,
        `${label} 连续成功时 next_date 回退: ${previousNext} -> ${nextDate}`,
      );
      // 间隔回退只允许两种已知真实行为（都不是回归，fsrs.ts 模块文档有说明）：
      // 1. 分钟级短期重试折算成 0 天：前一步跨午夜得到 1 天间隔，下一步 Hard
      //    在同一天重试 → 间隔 0（"daystamp 只有天粒度"的已知粒度限制）；
      // 2. maximum_interval 封顶附近 ts-fsrs 4.7.1 "Hard < Good < Easy 间隔保序"
      //    实现会让间隔在 36500..36503 之间抖动（due 仍单调，见下）。
      if (interval < previousInterval) {
        const sameDayLearningRetry = interval === 0;
        const capPlateau = previousInterval >= FSRS_MAX_INTERVAL - 3 &&
          interval >= FSRS_MAX_INTERVAL - 3;
        assert(
          sameDayLearningRetry || capPlateau,
          `${label} 未预期的间隔回退: ${previousInterval} -> ${interval}`,
        );
      }
      previousInterval = interval;
      previousNext = nextDate;
      day = Math.max(day, nextDate);
    }
  }
});
