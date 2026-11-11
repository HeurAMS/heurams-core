/**
 * 谜题物化/判分/机器集成测试
 *
 * 覆盖：
 * - legacy `__origin__` → IR（真实 cngk 风格配置）；
 * - Lisp 新题型 → IR，且 **无需改前端**（只用已有 view 原语）；
 * - 判分 → rating 映射；
 * - machine 集成、交互提交、快照恢复题面不变。
 *
 * @module
 */

import { assert, assertEquals, assertThrows } from "@std/assert";

import { jsonCodec, type JsonObject, type JsonValue } from "../core/mod.ts";
import { LearningMachine, type MachineSnapshot } from "../machine/mod.ts";
import type { Orbital, SchedulableAtom } from "../models/particles/mod.ts";
import { gradePuzzle } from "./grade.ts";
import {
  assertPuzzleInstance,
  PUZZLE_IR_VERSION,
  puzzleCapabilities,
  PuzzleError,
} from "./ir.ts";
import { PuzzleLibrary } from "./library.ts";
import { materializePuzzle } from "./materialize.ts";
import { createDeterministicRandom } from "./rng.ts";

// ============================================================================
// 假 Atom（machine 只需要 SchedulableAtom 契约）
// ============================================================================

function makeAtom(
  ident: string,
  payload: JsonObject,
  puzzles: JsonObject,
  orbital: Orbital,
): SchedulableAtom {
  let activated = false;
  const runtime = {
    locked: false,
    minRate: Number.POSITIVE_INFINITY,
    newActivation: true,
  };
  return {
    ident,
    content: { ...payload, puzzles },
    puzzlesConfig: puzzles,
    orbital,
    runtime,
    isActivated: () => activated,
    activate(): void {
      activated = true;
    },
    revise(): void {
      if (runtime.locked && Number.isFinite(runtime.minRate)) {
        runtime.newActivation = false;
      }
    },
    lock(locked = true): boolean {
      runtime.locked = locked;
      return locked;
    },
    minimize(rating: number): void {
      runtime.minRate = Math.min(runtime.minRate, rating);
    },
  };
}

function makeOrbital(alia: string): Orbital {
  return {
    schedule: ["recognition", "final_review"],
    routes: {
      recognition: [[alia, 1]],
      final_review: [[alia, 1]],
    },
  };
}

// ============================================================================
// legacy 分发
// ============================================================================

Deno.test("materialize: legacy cloze → IR + 判分", () => {
  const def: JsonObject = {
    __origin__: "cloze",
    text: "临安/春雨/初霁/",
    delimiter: "/",
    min_denominator: 2,
    __hint__: "提示",
  };
  const atom = makeAtom(
    "u1",
    { content: "x" },
    { FillBlank: def },
    makeOrbital("FillBlank"),
  );
  const instance = materializePuzzle({
    atom,
    alia: "FillBlank",
    puzzleType: "cloze",
    library: PuzzleLibrary.fromSources([]),
    id: "u1:0:0",
    seed: "seed-1",
  });

  assertEquals(instance.irVersion, PUZZLE_IR_VERSION);
  assertEquals(instance.kind, "cloze");
  assertEquals(instance.grading.mode, "auto");
  assertEquals(
    instance.capabilities,
    puzzleCapabilities(instance.view),
  );
  assert(instance.needs.some((need) => need.path === "puzzles.FillBlank.text"));

  // 正确答案来自 cloze expected
  assert(instance.grading.mode === "auto");
  const slots = Object.keys(instance.grading.expected);
  const answers: Record<string, string> = {};
  for (const slot of slots) {
    const expected = instance.grading.expected[slot];
    answers[slot] = Array.isArray(expected) ? expected[0] : expected;
  }
  const correct = gradePuzzle(instance, { mode: "auto", values: answers });
  assertEquals(correct.rating, 4);
  assertEquals(correct.correct, true);

  const wrong = gradePuzzle(instance, {
    mode: "auto",
    values: Object.fromEntries(slots.map((slot) => [slot, "错误"])),
  });
  assertEquals(wrong.rating, 2);
  assertEquals(wrong.correct, false);
});

Deno.test("materialize: legacy recognition 展开后的数组/字典会被拍平成文本行", () => {
  const definition: JsonObject = {
    __origin__: "recognition",
    primary: "临安春雨初霁",
    secondary: [["陆游"], { 临安: "南宋都城" }],
    top_dim: ["宋词"],
    __hint__: "",
  };
  const atom = makeAtom(
    "u1",
    {},
    { Recognition: definition },
    makeOrbital("Recognition"),
  );
  const instance = materializePuzzle({
    atom,
    alia: "Recognition",
    puzzleType: "recognition",
    library: PuzzleLibrary.fromSources([]),
    id: "u1:0:0",
    seed: "seed-1",
  });

  assertEquals(instance.kind, "recognition");
  assertEquals(instance.grading.mode, "self");
  const data = instance.data;
  assertEquals(data["primary"], "临安春雨初霁");
  assertEquals(data["secondary"], ["陆游", "临安: 南宋都城"]);
  assertEquals(data["topDim"], ["宋词"]);

  const outcome = gradePuzzle(instance, { mode: "self", rating: 5 });
  assertEquals(outcome.rating, 5);
  assertEquals(outcome.correct, null);
});

Deno.test("materialize: 缺少定义/不支持 origin 抛 PuzzleError", () => {
  const atom = makeAtom("u1", {}, {}, makeOrbital("Missing"));
  assertThrows(
    () =>
      materializePuzzle({
        atom,
        alia: "Missing",
        puzzleType: "cloze",
        library: PuzzleLibrary.fromSources([]),
        id: "u1:0:0",
        seed: "s",
      }),
    PuzzleError,
    "无法物化",
  );

  const legacyAtom = makeAtom(
    "u1",
    {},
    { Bad: { __origin__: "unknown" } },
    makeOrbital("Bad"),
  );
  assertThrows(
    () =>
      materializePuzzle({
        atom: legacyAtom,
        alia: "Bad",
        puzzleType: "unknown",
        library: PuzzleLibrary.fromSources([]),
        id: "u1:0:0",
        seed: "s",
      }),
    PuzzleError,
    "未知的 legacy",
  );
});

// ============================================================================
// Lisp 新题型（只需 repo/puzzles/typing.lisp，前端不用改）
// ============================================================================

const TYPING_SOURCE = `(puzzle
  (column
    (heading (get payload "title") 1)
    (text (get payload "prompt") 'secondary)
    (input "answer" "你的答案")
    (actions (button "submit" "提交")))
  (auto-grade (dict "answer" (get payload "answer")) 4 2))`;

function typingLibrary(): PuzzleLibrary {
  return PuzzleLibrary.fromSources([
    { name: "typing", source: TYPING_SOURCE },
  ]);
}

function typingPayload(): JsonObject {
  return { title: "默写", prompt: "输入 hello", answer: "hello" };
}

function typingAtoms(): SchedulableAtom[] {
  return [
    makeAtom(
      "u1",
      typingPayload(),
      { Typer: "typing" },
      makeOrbital("Typer"),
    ),
  ];
}

Deno.test("materialize: Lisp 新题型 → 通用 IR（数据依赖 + 确定性）", () => {
  const atom = typingAtoms()[0];
  const first = materializePuzzle({
    atom,
    alia: "Typer",
    puzzleType: "typing",
    library: typingLibrary(),
    id: "u1:0:0",
    seed: "seed-1",
    defaults: { answer: "hello" },
  });
  assertEquals(first.kind, "typing");
  assertEquals(first.view.type, "column");
  assertEquals(first.grading.mode, "auto");
  assert(first.capabilities.includes("input"));
  assert(first.capabilities.includes("button"));
  assert(first.needs.some((need) => need.path === "payload.title"));

  const second = materializePuzzle({
    atom,
    alia: "Typer",
    puzzleType: "typing",
    library: typingLibrary(),
    id: "u1:0:0",
    seed: "seed-1",
    defaults: { answer: "hello" },
  });
  assertEquals(second, first);

  const correct = gradePuzzle(first, {
    mode: "auto",
    values: { answer: " hello " },
  });
  assertEquals(correct.rating, 4);
  const wrong = gradePuzzle(first, {
    mode: "auto",
    values: { answer: "bye" },
  });
  assertEquals(wrong.rating, 2);
});

Deno.test("machine + Lisp 谜题：无需前端更新即可出现新题型", () => {
  const machine = LearningMachine.create(typingAtoms(), {
    random: () => 0.5,
    seed: "machine-seed",
    puzzles: typingLibrary(),
  });

  const puzzle = machine.puzzle;
  assert(puzzle !== null);
  assertEquals(puzzle.kind, "typing");
  assertEquals(puzzle.irVersion, PUZZLE_IR_VERSION);
  assertEquals(puzzle.grading.mode, "auto");

  // 先答错：rating=2，不前进
  const wrong = machine.reportInteraction({
    mode: "auto",
    values: { answer: "bye" },
  });
  assertEquals(wrong.rating, 2);
  assertEquals(machine.puzzle?.id, puzzle.id);

  // 答对：rating=4，推进
  const right = machine.reportInteraction({
    mode: "auto",
    values: { answer: "hello" },
  });
  assertEquals(right.rating, 4);

  // 后续题继续答对直到结束
  let guard = 0;
  while (!machine.isFinished) {
    assert(guard < 20);
    machine.reportInteraction({ mode: "auto", values: { answer: "hello" } });
    guard += 1;
  }
  assertEquals(machine.isFinished, true);
});

Deno.test("machine: 快照恢复后当前题面完全一致（不重新随机）", () => {
  const atoms = typingAtoms();
  const machine = LearningMachine.create(atoms, {
    random: () => 0.5,
    seed: "resume-seed",
    puzzles: typingLibrary(),
  });
  machine.reportInteraction({ mode: "auto", values: { answer: "bye" } });
  const puzzleBefore = machine.puzzle;
  assert(puzzleBefore !== null);

  const snapshot = machine.snapshot();
  const decoded = jsonCodec.decode(
    jsonCodec.encode(snapshot as unknown as JsonValue),
  ) as unknown as MachineSnapshot;
  const resumed = LearningMachine.fromSnapshot(
    decoded,
    new Map(typingAtoms().map((atom) => [atom.ident, atom])),
    { random: () => 0.5, puzzles: typingLibrary() },
  );
  assertEquals(resumed.puzzle, puzzleBefore);
  assertEquals(resumed.progress, machine.progress);
});

// ============================================================================
// 判分边界
// ============================================================================

Deno.test("grade: 交互 mode 不匹配/非法 rating 抛 PuzzleError", () => {
  const atom = typingAtoms()[0];
  const instance = materializePuzzle({
    atom,
    alia: "Typer",
    puzzleType: "typing",
    library: typingLibrary(),
    id: "u1:0:0",
    seed: "s",
  });
  assertThrows(
    () => gradePuzzle(instance, { mode: "self", rating: 5 }),
    PuzzleError,
    "mode=auto",
  );

  const recognitionAtom = makeAtom(
    "u2",
    {},
    {
      Recognition: {
        __origin__: "recognition",
        primary: "p",
        secondary: [],
        top_dim: [],
        __hint__: "",
      },
    },
    makeOrbital("Recognition"),
  );
  const recognition = materializePuzzle({
    atom: recognitionAtom,
    alia: "Recognition",
    puzzleType: "recognition",
    library: PuzzleLibrary.fromSources([]),
    id: "u2:0:0",
    seed: "s",
  });
  assertThrows(
    () =>
      gradePuzzle(recognition, {
        mode: "auto",
        values: {},
      }),
    PuzzleError,
    "mode=self",
  );
  assertThrows(
    () => gradePuzzle(recognition, { mode: "self", rating: 9 as never }),
    PuzzleError,
    "0–5",
  );
});

Deno.test("rng: 确定性随机可复现，不同 seed 不同", () => {
  const generator = createDeterministicRandom("seed");
  const values = Array.from({ length: 8 }, () => generator());
  const again = createDeterministicRandom("seed");
  assertEquals(values, Array.from({ length: 8 }, () => again()));

  const other = createDeterministicRandom("other");
  assert(values.some((value) => value !== other()));
});

Deno.test("IR: 非法 instances 被 assert 拒绝", () => {
  assertThrows(
    () => assertPuzzleInstance({}),
    PuzzleError,
    "不支持的谜题 IR 版本",
  );
});

Deno.test("IR: 物化结果是纯 JsonValue（可进 codec/快照）", () => {
  const atom = typingAtoms()[0];
  const instance = materializePuzzle({
    atom,
    alia: "Typer",
    puzzleType: "typing",
    library: typingLibrary(),
    id: "u1:0:0",
    seed: "s",
  });
  const wire: JsonValue = instance;
  const restored = jsonCodec.decode(jsonCodec.encode(wire));
  assertEquals(restored, instance);
});
