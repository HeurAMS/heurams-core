/**
 * FSRS-5.0 golden 回归测试（记录来源：ts-fsrs 4.7.1）
 *
 * `fsrs_golden_4_7_1.ts` 的期望值由临时差分脚本调用**旧适配器**
 * （`npm:ts-fsrs@4`，实际解析 4.7.1）导出；迁移到本地 `fsrs_core.ts` 后，
 * 本测试保证适配器输出与 ts-fsrs 4.7.1 默认参数逐值一致。
 *
 * 覆盖：
 * - 单步：New（空卡）、经典空卡、Learning、Review、Relearning、
 *   逾期复习、提前复习；评分 0–5 全档；UTC 深夜（跨午夜分钟级重试）；
 * - 连续序列：到期日连续复习（Good/Easy 为主）、混合失败、同日分钟级重试；
 * - maximum_interval=36500 封顶（Easy/Good 长链）；
 * - 迁移后的实现不再 import `npm:ts-fsrs`。
 *
 * 注意：本文件是**行为 oracle**，期望值不可手改；如需升级 FSRS 版本，
 * 必须重新从新版本导出 golden 并同步 `fsrs_core.ts` 模块文档。
 *
 * @module
 */

import { assert, assertEquals } from "@std/assert";

import type { JsonObject } from "../../core/mod.ts";
import type { Clock, Rating } from "../particles/types.ts";
import { fsrsAlgorithm } from "./fsrs.ts";
import { FSRS_VERSION } from "./fsrs_core.ts";
import { GOLDEN_FSRS_4_7_1, type GoldenRow } from "./fsrs_golden_4_7_1.ts";

/** 序列 golden 的起始日戳 / 时间戳（基准 2024-01-01 UTC） */
const BASE_DAY = 19_723;
const BASE_TIMESTAMP = BASE_DAY * 86_400;

/** 由 golden 记录的日戳/时间戳构造注入时钟 */
function clockAt(daystamp: number, timestamp: number): Clock {
  return { timestamp: () => timestamp, daystamp: () => daystamp };
}

/** 逐字段断言适配器输出与 golden 行一致 */
function assertRow(label: string, data: JsonObject, expected: GoldenRow): void {
  assertEquals(
    GOLDEN_FSRS_4_7_1.fields.length,
    expected.length,
    `${label}: golden 行字段数与当前字段清单不一致`,
  );
  for (let index = 0; index < GOLDEN_FSRS_4_7_1.fields.length; index += 1) {
    const key = GOLDEN_FSRS_4_7_1.fields[index];
    const value = data[key];
    assert(
      typeof value === "number",
      `${label}: 字段 "${key}" 应为数字，实际为 ${String(value)}`,
    );
    assertEquals(value, expected[index], `${label}: 字段 "${key}"`);
  }
}

Deno.test("FSRS golden: 来源与实现版本标记", () => {
  assertEquals(FSRS_VERSION, "FSRS-5.0");
  assert(
    GOLDEN_FSRS_4_7_1.provenance.includes("ts-fsrs 4.7.1"),
    "golden 数据必须记录来源 ts-fsrs 4.7.1",
  );
  assert(
    GOLDEN_FSRS_4_7_1.provenance.includes("FSRS-5.0"),
    "golden 数据必须记录算法版本 FSRS-5.0",
  );
});

Deno.test(
  "FSRS golden: 单步调度（New/经典空卡/Learning/Review/Relearning/逾期/提前）",
  () => {
    const cases = GOLDEN_FSRS_4_7_1.singleSteps;
    assert(cases.length >= 54, `单步 golden 数量不足: ${cases.length}`);
    for (
      const [
        base,
        daystamp,
        timestamp,
        rating,
        isNewActivation,
        expected,
      ] of cases
    ) {
      const data = { ...GOLDEN_FSRS_4_7_1.bases[base] } as JsonObject;
      const next = fsrsAlgorithm.revise(
        data,
        rating as Rating,
        clockAt(daystamp, timestamp),
        isNewActivation,
      );
      assertRow(
        base + " rating=" + rating +
          " isNewActivation=" + isNewActivation,
        next,
        expected,
      );
    }
  },
);

Deno.test("FSRS golden: 连续复习序列（到期日/混合失败/同日重试）", () => {
  for (const [name, steps] of GOLDEN_FSRS_4_7_1.sequences) {
    let data: JsonObject = fsrsAlgorithm.defaults(
      clockAt(BASE_DAY, BASE_TIMESTAMP),
    );
    for (let index = 0; index < steps.length; index += 1) {
      const [daystamp, timestamp, rating, expected] = steps[index];
      data = fsrsAlgorithm.revise(
        data,
        rating as Rating,
        clockAt(daystamp, timestamp),
        index === 0,
      );
      assertRow(`${name} 第 ${index} 步 rating=${rating}`, data, expected);
    }
  }
});

Deno.test("FSRS golden: maximum_interval=36500 封顶", () => {
  for (const [name, steps] of GOLDEN_FSRS_4_7_1.maxInterval) {
    let data: JsonObject = fsrsAlgorithm.defaults(
      clockAt(BASE_DAY, BASE_TIMESTAMP),
    );
    let previousNext = -1;
    for (let index = 0; index < steps.length; index += 1) {
      const [daystamp, timestamp, rating, expected] = steps[index];
      data = fsrsAlgorithm.revise(
        data,
        rating as Rating,
        clockAt(daystamp, timestamp),
        index === 0,
      );
      assertRow(`${name} 第 ${index} 步 rating=${rating}`, data, expected);
      const nextDate = Number(data["next_date"]);
      assert(nextDate >= previousNext, `${name}: 到期日必须单调非降`);
      previousNext = nextDate;
    }
    const last = steps[steps.length - 1];
    assert(last[2] === 5 || last[2] === 4, `${name}: 长链必须使用成功评分`);
    assert(
      Number(data["interval"]) >= 36_500,
      `${name}: 长链必须逼近 maximum_interval（实际 ${data["interval"]}）`,
    );
  }
});

Deno.test("FSRS: 适配器与调度核心不再 import npm:ts-fsrs", async () => {
  for (
    const file of ["./fsrs.ts", "./fsrs_core.ts", "./mod.ts", "./registry.ts"]
  ) {
    const text = await Deno.readTextFile(
      decodeURIComponent(new URL(file, import.meta.url).pathname),
    );
    assert(
      !/"npm:/.test(text),
      `${file} 不应再 import npm: 说明符（含 npm:ts-fsrs）`,
    );
  }
});
