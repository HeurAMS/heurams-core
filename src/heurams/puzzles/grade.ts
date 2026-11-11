/**
 * 谜题判分（core 权威实现）
 *
 * 前端可以只收集 `PuzzleInteraction` 并交给 core 判分；也可以按 IR 里的
 * `grading` 规格做即时反馈，但 **rating 的最终映射以这里为准**，保证换前端
 * 不会改变调度行为。
 * @module
 */

import type { Rating } from "../models/particles/types.ts";
import {
  type NormalizeRule,
  PuzzleError,
  type PuzzleInstance,
  type PuzzleInteraction,
  type PuzzleOutcome,
} from "./ir.ts";

/** 按 IR 规格判分并映射 rating */
export function gradePuzzle(
  instance: PuzzleInstance,
  interaction: PuzzleInteraction,
): PuzzleOutcome {
  const grading = instance.grading;

  if (grading.mode === "self") {
    if (interaction.mode !== "self") {
      throw new PuzzleError("当前谜题要求自评，应提交 mode=self 的交互");
    }
    assertRating(interaction.rating);
    return { correct: null, rating: interaction.rating };
  }

  if (interaction.mode !== "auto") {
    throw new PuzzleError("当前谜题要求自动判分，应提交 mode=auto 的交互");
  }
  const rules = grading.normalize ?? ["trim"];
  const details: Record<string, boolean> = {};
  let allCorrect = true;

  for (const [slot, expected] of Object.entries(grading.expected)) {
    const actual = interaction.values[slot];
    const correct = Array.isArray(expected)
      ? matchesSet(expected, actual, rules)
      : matchesOne(expected, actual, rules);
    details[slot] = correct;
    if (!correct) allCorrect = false;
  }

  return {
    correct: allCorrect,
    rating: allCorrect ? grading.rating.correct : grading.rating.wrong,
    details,
  };
}

/** 单个字符串期望 */
function matchesOne(
  expected: string,
  actual: string | string[] | undefined,
  rules: readonly NormalizeRule[],
): boolean {
  if (typeof actual !== "string") return false;
  return normalize(expected, rules) === normalize(actual, rules);
}

/** 集合型期望（多选题；顺序无关） */
function matchesSet(
  expected: readonly string[],
  actual: string | string[] | undefined,
  rules: readonly NormalizeRule[],
): boolean {
  if (actual === undefined) return false;
  const actualValues = Array.isArray(actual) ? actual : [actual];
  if (actualValues.length !== expected.length) return false;
  const expectedSet = new Set(expected.map((value) => normalize(value, rules)));
  const actualSet = new Set(
    actualValues.map((value) => normalize(value, rules)),
  );
  if (expectedSet.size !== actualSet.size) return false;
  for (const value of expectedSet) if (!actualSet.has(value)) return false;
  return true;
}

/** 应用归一化规则 */
function normalize(value: string, rules: readonly NormalizeRule[]): string {
  let result = value;
  for (const rule of rules) {
    switch (rule) {
      case "trim":
        result = result.trim();
        break;
      case "collapse-whitespace":
        result = result.replace(/\s+/g, " ");
        break;
      case "lowercase":
        result = result.toLowerCase();
        break;
    }
  }
  return result;
}

function assertRating(value: unknown): asserts value is Rating {
  if (
    typeof value !== "number" || !Number.isInteger(value) || value < 0 ||
    value > 5
  ) {
    throw new PuzzleError(`rating 必须是 0–5 的整数，收到: ${String(value)}`);
  }
}
