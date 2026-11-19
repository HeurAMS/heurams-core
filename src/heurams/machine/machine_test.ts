/**
 * 学习状态机测试
 *
 * 覆盖：Expander 展开/评分/快照、Procession 前进与重排、Router 收尾幂等、
 * LearningMachine 完整会话、评分重来/失败重排、快照编解码、中断恢复一致性。
 * @module
 */

import { assert, assertEquals, assertThrows } from "@std/assert";

import { jsonCodec, type JsonObject, type JsonValue } from "../core/mod.ts";
import { sm2Algorithm } from "../models/algorithms/mod.ts";
import {
  type Algorithm,
  assembleAtom,
  type Atom,
  type Clock,
  createLispiteExpander,
  type Orbital,
  type SchedulableAtom,
} from "../models/particles/mod.ts";
import {
  type ClozeViewNode,
  PUZZLE_MATERIALIZER_VERSION,
} from "../puzzles/ir.ts";
import {
  ADVANCE_RATING,
  Expander,
  ExpanderState,
  LearningMachine,
  MachineError,
  type MachineSnapshot,
  Procession,
  ProcessionState,
  RECOGNITION_PLAN,
  Router,
  RouterState,
} from "./mod.ts";

// ============================================================================
// 测试替身
// ============================================================================

const clock: Clock = { timestamp: () => 1000.5, daystamp: () => 42 };

/** 极简算法替身（只验证机器层的委托/写穿，不验证真实调度） */
function fakeAlgorithm(): Algorithm {
  return {
    name: "fake",
    defaults() {
      return {
        real_rept: 0,
        rept: 0,
        interval: 0,
        last_date: 0,
        next_date: 0,
        is_activated: 0,
        last_modify: clock.timestamp(),
        efactor: 2.5,
      };
    },
    checkIntegrity(data) {
      return typeof data["real_rept"] === "number" &&
        typeof data["rept"] === "number" &&
        typeof data["next_date"] === "number" &&
        typeof data["is_activated"] !== "undefined";
    },
    revise(data, rating, now, isNewActivation) {
      const success = rating >= 3;
      const rept = isNewActivation ? 0 : Number(data["rept"]) + 1;
      return {
        ...data,
        real_rept: Number(data["real_rept"]) + 1,
        rept: success ? rept : 0,
        interval: success ? 1 : 0,
        last_date: now.daystamp(),
        next_date: now.daystamp() + (success ? 1 : 0),
        is_activated: 1,
        last_modify: now.timestamp(),
        last_rating: rating,
      };
    },
    isDue(data, now) {
      return Number(data["next_date"]) <= now.daystamp();
    },
    nextDate(data) {
      return Number(data["next_date"]);
    },
    getRating(data) {
      return `reps=${String(data["rept"])}`;
    },
  };
}

const algorithms = new Map<string, Algorithm>([["fake", fakeAlgorithm()]]);

const defaultPuzzles: JsonObject = {
  Cloze: {
    __origin__: "cloze",
    text: "临安/春雨/初霁/",
    delimiter: "/",
    min_denominator: 1,
    __hint__: "提示",
  },
  Recognition: {
    __origin__: "recognition",
    primary: "临安春雨初霁",
    secondary: ["陆游"],
    top_dim: ["宋词"],
    __hint__: "",
  },
};

const defaultOrbital: Orbital = {
  schedule: ["quick_review", "recognition", "final_review"],
  routes: {
    quick_review: [["Cloze", 1]],
    recognition: [["Cloze", 1]],
    final_review: [["Cloze", 1]],
  },
};

interface AtomOptions {
  activated?: boolean;
  algodata?: JsonObject;
  orbital?: Orbital;
  puzzles?: JsonObject;
}

/** 组装一个真实粒子 Atom（底层算法用假实现） */
function makeAtom(
  ident: string,
  options: AtomOptions = {},
): { atom: Atom; algodata: JsonObject } {
  const algodata = options.algodata ??
    (options.activated
      ? { fake: { ...fakeAlgorithm().defaults(clock), is_activated: 1 } }
      : {});

  const atom = assembleAtom(
    {
      ident,
      payload: { title: ident, puzzles: options.puzzles ?? defaultPuzzles },
      common: {},
      algodata,
      orbital: options.orbital ?? defaultOrbital,
      algorithm: "fake",
    },
    { clock, algorithms },
  );
  return { atom, algodata };
}

/** 跑到结束（评分固定）并返回报告次数 */
function runToEnd(machine: LearningMachine, rating = 5): number {
  let reports = 0;
  while (!machine.isFinished) {
    assert(reports < 1000, "机器疑似死循环");
    machine.report(rating);
    reports += 1;
  }
  return reports;
}

/** 读取 algodata 里 fake 算法那段（测试断言用） */
function fakeData(algodata: JsonObject): JsonObject {
  const data = algodata["fake"];
  assert(
    data !== undefined && typeof data === "object" && !Array.isArray(data),
  );
  return data as JsonObject;
}

// ============================================================================
// Expander
// ============================================================================

Deno.test("Expander: 整数强制重复 + 小数概率", () => {
  const { atom } = makeAtom("a", {
    orbital: {
      schedule: ["quick_review"],
      routes: { quick_review: [["Cloze", 2.5]] },
    },
  });

  const certain = Expander.create(atom, RouterState.QUICK_REVIEW, () => 0.3);
  assertEquals(certain.puzzles.length, 3); // 2 强制 + 0.3 <= 0.5

  const miss = Expander.create(atom, RouterState.QUICK_REVIEW, () => 0.9);
  assertEquals(miss.puzzles.length, 2); // 2 强制，0.9 > 0.5

  assertEquals(certain.puzzles[0], { puzzleType: "cloze", alia: "Cloze" });
  assertEquals(certain.currentPuzzle, { puzzleType: "cloze", alia: "Cloze" });
});

Deno.test("Expander: 评分最低分 / 前进 / retronly / quality", () => {
  const { atom } = makeAtom("a", {
    orbital: {
      schedule: ["quick_review"],
      routes: { quick_review: [["Cloze", 2]] },
    },
  });
  const expander = Expander.create(atom, RouterState.QUICK_REVIEW, () => 0);

  expander.report(3);
  expander.forward();
  expander.report(5);
  expander.forward();

  assertEquals(expander.state, ExpanderState.RETRONLY);
  assertEquals(expander.isFinishedPuzzles, true);
  assertEquals(expander.currentPuzzle, RECOGNITION_PLAN);
  assertEquals(expander.quality, 3);

  const snapshot = expander.snapshot();
  const restored = Expander.fromSnapshot(atom, snapshot);
  assertEquals(restored.snapshot(), snapshot);
  assertEquals(restored.quality, 3);
  assertEquals(restored.currentPuzzle, RECOGNITION_PLAN);
});

Deno.test("Expander: 非 retronly 取 quality 抛错；空计划直接 retronly", () => {
  const { atom } = makeAtom("a", {
    orbital: { schedule: [], routes: {} },
  });

  const expander = Expander.create(atom, RouterState.QUICK_REVIEW, () => 0);
  assertEquals(expander.puzzles.length, 0);
  assertThrows(() => expander.quality, MachineError, "retronly");

  expander.forward();
  assertEquals(expander.state, ExpanderState.RETRONLY);
  assertEquals(expander.quality, 5);
});

Deno.test("Expander: 谜题定义缺失时跳过", () => {
  const { atom } = makeAtom("a", {
    orbital: {
      schedule: ["quick_review"],
      routes: { quick_review: [["Missing", 1]] },
    },
  });
  const expander = Expander.create(atom, RouterState.QUICK_REVIEW, () => 0);
  assertEquals(expander.puzzles.length, 0);
});

Deno.test("Expander: 快照原子不一致抛错", () => {
  const { atom: first } = makeAtom("a", {
    orbital: { schedule: [], routes: {} },
  });
  const { atom: second } = makeAtom("b", {
    orbital: { schedule: [], routes: {} },
  });
  const snapshot = Expander.create(first, RouterState.QUICK_REVIEW, () => 0)
    .snapshot();
  assertThrows(
    () => Expander.fromSnapshot(second, snapshot),
    MachineError,
    "不一致",
  );
});

// ============================================================================
// Procession
// ============================================================================

Deno.test("Procession: 前进、剩余、结束", () => {
  const { atom: a } = makeAtom("a", { activated: true });
  const { atom: b } = makeAtom("b", { activated: true });
  const procession = Procession.create([a, b], RouterState.QUICK_REVIEW, "q");

  assertEquals(procession.state, ProcessionState.ACTIVE);
  assertEquals(procession.currentAtom?.ident, "a");
  assertEquals(procession.remaining, 2);

  procession.forward();
  assertEquals(procession.currentAtom?.ident, "b");
  assertEquals(procession.remaining, 1);

  procession.forward();
  assertEquals(procession.state, ProcessionState.FINISHED);
  assertEquals(procession.currentAtom, null);
  assertEquals(procession.forward(), false);
});

Deno.test("Procession: append 重排（经典去重规则）", () => {
  const { atom: a } = makeAtom("a", { activated: true });
  const { atom: b } = makeAtom("b", { activated: true });

  const single = Procession.create([a], RouterState.QUICK_REVIEW);
  single.append(); // 长度 <= 1，始终追加
  assertEquals(single.totalLength, 2);
  assertEquals(single.atoms[1], a);

  const pair = Procession.create([a, b], RouterState.QUICK_REVIEW);
  pair.forward(); // 当前 b
  pair.append(); // 队尾就是当前原子且长度 > 1，不追加
  assertEquals(pair.totalLength, 2);
  pair.append(a); // 队尾 b != a，追加
  assertEquals(pair.totalLength, 3);
  assertEquals(pair.atoms[2], a);
});

Deno.test("Procession: 快照恢复", () => {
  const { atom: a } = makeAtom("a", { activated: true });
  const { atom: b } = makeAtom("b", { activated: true });
  const procession = Procession.create([a, b], RouterState.QUICK_REVIEW, "q");
  procession.forward();
  procession.append();

  const snapshot = procession.snapshot();
  const restored = Procession.fromSnapshot(snapshot, [a, b]);
  assertEquals(restored.snapshot(), snapshot);
  assertEquals(restored.currentAtom?.ident, "b");
});

// ============================================================================
// Router
// ============================================================================

Deno.test("Router: 新老原子拆分出三层队列", () => {
  const { atom: oldA } = makeAtom("oldA", { activated: true });
  const { atom: oldB } = makeAtom("oldB", { activated: true });
  const { atom: newA } = makeAtom("newA");

  const router = Router.create([oldA, oldB, newA]);
  assertEquals(router.processions.length, 3);
  assertEquals(router.processions[0].route, RouterState.QUICK_REVIEW);
  assertEquals(router.processions[0].totalLength, 2);
  assertEquals(router.processions[1].route, RouterState.RECOGNITION);
  assertEquals(router.processions[1].totalLength, 1);
  assertEquals(router.processions[2].route, RouterState.FINAL_REVIEW);
  assertEquals(router.processions[2].totalLength, 3);

  const onlyNew = Router.create([newA]);
  assertEquals(onlyNew.processions.length, 2);
});

Deno.test("Router: 空原子表直接 finalize，收尾幂等", () => {
  const router = Router.create([]);
  assertEquals(router.currentProcession(), null);
  assertEquals(router.isFinished, true);
  assertEquals(router.snapshot().finalized, true);
  // 再调一次不报错、不重复做事
  assertEquals(router.currentProcession(), null);
});

Deno.test("Router: 走完后 lock + revise 全部原子，且只执行一次", () => {
  const { atom: oldAtom, algodata: oldData } = makeAtom("old", {
    activated: true,
  });
  const { atom: newAtom, algodata: newData } = makeAtom("new");
  oldAtom.minimize(5);
  newAtom.minimize(5);

  const router = Router.create([oldAtom, newAtom]);
  let procession = router.currentProcession();
  let guard = 0;
  while (procession !== null && guard < 100) {
    guard += 1;
    procession.forward(procession.totalLength);
    procession = router.currentProcession();
  }

  assertEquals(router.isFinished, true);
  assertEquals(router.state, RouterState.FINISHED);
  assertEquals(oldAtom.runtime.locked, true);
  assertEquals(newAtom.runtime.locked, true);
  assertEquals(fakeData(oldData)["real_rept"], 1);
  assertEquals(fakeData(newData)["real_rept"], 1);

  // 再调 currentProcession 不能二次 revise
  assertEquals(router.currentProcession(), null);
  assertEquals(fakeData(oldData)["real_rept"], 1);
  assertEquals(fakeData(newData)["real_rept"], 1);
});

Deno.test("Router: 快照恢复", () => {
  const { atom: oldAtom } = makeAtom("old", { activated: true });
  const { atom: newAtom } = makeAtom("new");
  const router = Router.create([oldAtom, newAtom]);
  router.currentProcession()?.forward(1);

  const snapshot = router.snapshot();
  const atoms = new Map<string, SchedulableAtom>([
    [oldAtom.ident, oldAtom],
    [newAtom.ident, newAtom],
  ]);
  const restored = Router.fromSnapshot(snapshot, atoms);
  assertEquals(restored.snapshot(), snapshot);
  assertEquals(restored.state, router.state);
});

// ============================================================================
// LearningMachine
// ============================================================================

Deno.test("Machine: 全 5 分完整走完并收尾", () => {
  const { atom: oldAtom, algodata: oldAlg } = makeAtom("old", {
    activated: true,
  });
  const { atom: newAtom, algodata: newAlg } = makeAtom("new");

  const machine = LearningMachine.create([oldAtom, newAtom], {
    random: () => 0.5,
  });
  assertEquals(machine.isFinished, false);
  assertEquals(machine.progress.processionIndex, 0); // 初始复习

  const reports = runToEnd(machine);
  // 快速复习 1 + 新记忆 1 + 总体复习 2
  assertEquals(reports, 4);
  assertEquals(machine.isFinished, true);
  assertEquals(machine.router.isFinished, true);
  assertEquals(machine.state, RouterState.FINISHED);

  for (const atom of [oldAtom, newAtom]) {
    assertEquals(atom.runtime.locked, true);
    assertEquals(atom.runtime.newActivation, false);
  }
  for (const algodata of [oldAlg, newAlg]) {
    const data = fakeData(algodata);
    assertEquals(data["real_rept"], 1);
    assertEquals(data["is_activated"], 1);
    assertEquals(data["last_rating"], 5);
  }
});

Deno.test("Machine: 评分 < 4 时停留当前谜题", () => {
  const { atom } = makeAtom("a", { activated: true });
  const machine = LearningMachine.create([atom], { random: () => 0.5 });

  const atomBefore = machine.atom;
  const cursorBefore = machine.expander?.cursor;
  const puzzleBefore = machine.puzzle;

  machine.report(ADVANCE_RATING - 1);

  assertEquals(machine.atom, atomBefore);
  assertEquals(machine.expander?.cursor, cursorBefore);
  assertEquals(machine.puzzle, puzzleBefore);
  assertEquals(machine.progress.processionIndex, 0);

  // 达到阈值后该轮质量取最低分 3 => 原子重排，仍留在当前队列重新开始
  machine.report(ADVANCE_RATING);
  assertEquals(machine.progress.processionIndex, 0);
  assertEquals(machine.progress.atom, atom.ident);
  assertEquals(machine.expander?.cursor, 0);

  // 对照：从 5 分开始可以正常推进到下一队列
  const { atom: cleanAtom } = makeAtom("b", { activated: true });
  const clean = LearningMachine.create([cleanAtom], { random: () => 0.5 });
  clean.report(ADVANCE_RATING);
  assertEquals(clean.progress.processionIndex, 1); // 进入总体复习队列
});

Deno.test("Machine: 质量 <= 3 的原子会重排并稍后重来", () => {
  const { atom, algodata } = makeAtom("a", { activated: true });
  const machine = LearningMachine.create([atom], { random: () => 0.5 });

  // 第一轮：先失手 3 分，再 5 分通过 => 质量 3，重排
  machine.report(3);
  machine.report(5);

  const quick = machine.router.processions[0];
  assertEquals(quick.atoms.length, 2); // a 被 append 了一次
  assertEquals(quick.atoms[1], atom);
  assertEquals(machine.progress.processionIndex, 0); // 还在快速复习

  // 重来一遍 + 总体复习
  runToEnd(machine);

  // 最终 revise 用的是最低分 3
  assertEquals(fakeData(algodata)["last_rating"], 3);
  assertEquals(fakeData(algodata)["real_rept"], 1);
});

Deno.test("Machine: 快照是纯 JsonValue，可经 codec 往返并恢复位置", () => {
  const { atom: oldAtom } = makeAtom("old", { activated: true });
  const { atom: newAtom } = makeAtom("new");
  const machine = LearningMachine.create([oldAtom, newAtom], {
    random: () => 0.5,
  });
  machine.report(5); // 走完快速复习
  machine.report(5); // 走完新记忆
  assertEquals(machine.progress.processionIndex, 2); // 总体复习

  const snapshot = machine.snapshot();
  const wire: JsonValue = snapshot;
  const decoded = jsonCodec.decode(jsonCodec.encode(wire));
  const restored = LearningMachine.fromSnapshot(
    decoded as unknown as MachineSnapshot,
    new Map<string, SchedulableAtom>([
      [oldAtom.ident, oldAtom],
      [newAtom.ident, newAtom],
    ]),
    { random: () => 0.5 },
  );

  assertEquals(restored.progress, machine.progress);
  assertEquals(restored.snapshot(), machine.snapshot());
});

Deno.test("Machine: 中断恢复后的结果与不中断一致", () => {
  const { atom: oldAtom, algodata: oldAlg } = makeAtom("old", {
    activated: true,
  });
  const { atom: newAtom, algodata: newAlg } = makeAtom("new");
  const machine = LearningMachine.create([oldAtom, newAtom], {
    random: () => 0.5,
  });

  // 跑到一半：快速复习完 + 新记忆完，停总体复习
  machine.report(5);
  machine.report(5);
  assertEquals(machine.progress.processionIndex, 2);

  const snapshot = machine.snapshot();
  const decoded = jsonCodec.decode(
    jsonCodec.encode(snapshot as unknown as JsonValue),
  ) as unknown as MachineSnapshot;

  // 模拟 repo 层在中断点持久化的 algodata
  const savedAlgodata = new Map<string, JsonObject>([
    [oldAtom.ident, structuredClone(oldAlg)],
    [newAtom.ident, structuredClone(newAlg)],
  ]);

  // 另一条分支：用新的 atoms + 持久化的 algodata 恢复
  const rebuiltOld = makeAtom("old", { algodata: savedAlgodata.get("old") });
  const rebuiltNew = makeAtom("new", { algodata: savedAlgodata.get("new") });
  const resumed = LearningMachine.fromSnapshot(
    decoded,
    new Map<string, SchedulableAtom>([
      [rebuiltOld.atom.ident, rebuiltOld.atom],
      [rebuiltNew.atom.ident, rebuiltNew.atom],
    ]),
    { random: () => 0.5 },
  );
  assertEquals(resumed.progress, machine.progress);

  // 两条分支各自跑完
  runToEnd(machine);
  runToEnd(resumed);

  assertEquals(machine.snapshot(), resumed.snapshot());
  assertEquals(oldAlg, savedAlgodata.get("old"));
  assertEquals(newAlg, savedAlgodata.get("new"));
});

Deno.test("Machine: 中断在谜题重试中恢复（保留 minRatings/游标）", () => {
  const { atom: oldAtom, algodata: oldAlg } = makeAtom("old", {
    activated: true,
  });
  const machine = LearningMachine.create([oldAtom], { random: () => 0.5 });

  // 第一题失手 3 分：不前进，只记录最低分
  machine.report(3);
  assertEquals(machine.expander?.cursor, 0);
  assertEquals(machine.expander?.minRatings, [3]);

  const snapshot = machine.snapshot();
  const decoded = jsonCodec.decode(
    jsonCodec.encode(snapshot as unknown as JsonValue),
  ) as unknown as MachineSnapshot;
  const savedAlgodata = structuredClone(oldAlg);
  const rebuilt = makeAtom("old", { algodata: savedAlgodata });
  const resumed = LearningMachine.fromSnapshot(
    decoded,
    new Map<string, SchedulableAtom>([[rebuilt.atom.ident, rebuilt.atom]]),
    { random: () => 0.5 },
  );

  // 恢复出来的最低分与游标一致
  assertEquals(resumed.expander?.cursor, machine.expander?.cursor);
  assertEquals(resumed.expander?.minRatings, machine.expander?.minRatings);
  assertEquals(resumed.progress, machine.progress);

  // 两条分支继续跑完
  runToEnd(machine);
  runToEnd(resumed);

  assertEquals(machine.snapshot(), resumed.snapshot());
  assertEquals(oldAlg, savedAlgodata);
  assertEquals(fakeData(oldAlg)["last_rating"], 3); // 质量仍是 3
});

Deno.test("Machine: 恢复时缺原子/版本不对抛错", () => {
  const { atom: oldAtom } = makeAtom("old", { activated: true });
  const { atom: newAtom } = makeAtom("new");
  const machine = LearningMachine.create([oldAtom, newAtom], {
    random: () => 0.5,
  });
  const snapshot = machine.snapshot();

  assertThrows(
    () =>
      LearningMachine.fromSnapshot(
        snapshot,
        new Map<string, SchedulableAtom>([[oldAtom.ident, oldAtom]]),
      ),
    MachineError,
    "不存在",
  );

  const badVersion = {
    ...snapshot,
    formatVersion: 2,
  } as unknown as MachineSnapshot;
  assertThrows(
    () =>
      LearningMachine.fromSnapshot(
        badVersion,
        new Map<string, SchedulableAtom>([
          [oldAtom.ident, oldAtom],
          [newAtom.ident, newAtom],
        ]),
      ),
    MachineError,
    "版本",
  );
});

Deno.test("Machine: 无谜题定义时跳过原子并正常收尾（不物化兜底 Recognition）", () => {
  // routes 引用一个 puzzlesConfig 里不存在的别名，且 puzzlesConfig 为空：
  // 旧实现会去物化兜底的 Recognition 并抛 PuzzleError。
  const { atom } = makeAtom("a", {
    puzzles: {},
    orbital: {
      schedule: ["quick_review"],
      routes: { quick_review: [["Missing", 1]] },
    },
  });

  const machine = LearningMachine.create([atom], { random: () => 0.5 });
  assertEquals(machine.isFinished, true);
  assertEquals(machine.state, RouterState.FINISHED);
  assertEquals(machine.router.isFinished, true);
  assertEquals(machine.puzzle, null);
  assertEquals(machine.progress.finished, true);

  // 跳过的原子不参与评分：locked 由最终收尾设置，但没有最低分
  assertEquals(atom.runtime.locked, true);
  assertEquals(atom.runtime.minRate, Number.POSITIVE_INFINITY);
});

Deno.test("Machine: 跳过无题原子后停在下一个有效原子上", () => {
  const { atom: empty } = makeAtom("empty", {
    puzzles: {},
    orbital: {
      schedule: ["recognition"],
      routes: { recognition: [["Missing", 1]] },
    },
  });
  const { atom: real } = makeAtom("real");

  const machine = LearningMachine.create([empty, real], { random: () => 0.5 });
  assertEquals(machine.isFinished, false);
  assertEquals(machine.atom?.ident, "real");
  assertEquals(machine.progress.atom, "real");
  // 新原子阶段（recognition）是第一个队列
  assertEquals(machine.progress.processionIndex, 0);
  assertEquals(machine.progress.processionName, "新记忆");
});

Deno.test("Machine: 跳过原子后快照/fromSnapshot 仍可往返并续跑", () => {
  const { atom: empty } = makeAtom("empty", {
    puzzles: {},
    orbital: {
      schedule: ["recognition"],
      routes: { recognition: [["Missing", 1]] },
    },
  });
  const { atom: real } = makeAtom("real");

  const machine = LearningMachine.create([empty, real], { random: () => 0.5 });
  const snapshot = machine.snapshot();
  const decoded = jsonCodec.decode(
    jsonCodec.encode(snapshot as unknown as JsonValue),
  ) as unknown as MachineSnapshot;
  const restored = LearningMachine.fromSnapshot(
    decoded,
    new Map<string, SchedulableAtom>([
      [empty.ident, empty],
      [real.ident, real],
    ]),
    { random: () => 0.5 },
  );

  assertEquals(restored.progress, machine.progress);
  assertEquals(restored.snapshot(), machine.snapshot());

  runToEnd(machine);
  runToEnd(restored);
  assertEquals(machine.snapshot(), restored.snapshot());
});

Deno.test("Machine: progress 暴露 processionPosition/Total，失败重排会增长 total", () => {
  const { atom } = makeAtom("a", { activated: true });
  const machine = LearningMachine.create([atom], { random: () => 0.5 });

  assertEquals(machine.progress.processionPosition, 0);
  assertEquals(machine.progress.processionTotal, 1);

  // 先失手 3 分再 5 分：质量 3 → 原子 append 回队尾，total 增长
  machine.report(3);
  machine.report(5);
  assertEquals(machine.progress.processionPosition, 1);
  assertEquals(machine.progress.processionTotal, 2);

  // 结束后 progress 归零
  runToEnd(machine);
  assertEquals(machine.progress.processionPosition, 0);
  assertEquals(machine.progress.processionTotal, 0);
});

Deno.test("Machine: fromSnapshot 校验 options.contentHash / seed", () => {
  const { atom } = makeAtom("a", { activated: true });
  const machine = LearningMachine.create([atom], {
    random: () => 0.5,
    contentHash: "hash-a",
    seed: "seed-a",
  });
  const snapshot = machine.snapshot();
  const atoms = new Map<string, SchedulableAtom>([[atom.ident, atom]]);

  // 一致时正常恢复
  const restored = LearningMachine.fromSnapshot(snapshot, atoms, {
    random: () => 0.5,
    contentHash: "hash-a",
    seed: "seed-a",
  });
  assertEquals(restored.snapshot(), snapshot);
  assertEquals(restored.snapshot().repoContentHash, "hash-a");
  assertEquals(restored.snapshot().seed, "seed-a");

  // 指纹不一致 → MachineError
  assertThrows(
    () =>
      LearningMachine.fromSnapshot(snapshot, atoms, {
        contentHash: "hash-b",
      }),
    MachineError,
    "contentHash",
  );

  // seed 不一致 → MachineError
  assertThrows(
    () => LearningMachine.fromSnapshot(snapshot, atoms, { seed: "seed-b" }),
    MachineError,
    "seed",
  );
});

Deno.test("Machine: 旧快照缺 seed/contentHash 时采用 options 提供的值", () => {
  const { atom } = makeAtom("a", { activated: true });
  const machine = LearningMachine.create([atom], { random: () => 0.5 });
  const legacy = jsonCodec.decode(
    jsonCodec.encode(machine.snapshot() as unknown as JsonValue),
  ) as unknown as MachineSnapshot;
  // 模拟旧版本快照：没有 seed，repoContentHash 为 null
  delete legacy.seed;
  legacy.repoContentHash = null;

  const restored = LearningMachine.fromSnapshot(
    legacy,
    new Map<string, SchedulableAtom>([[atom.ident, atom]]),
    { random: () => 0.5, seed: "legacy-seed", contentHash: "hash-x" },
  );
  assertEquals(restored.snapshot().seed, "legacy-seed");
  assertEquals(restored.snapshot().repoContentHash, "hash-x");
  // 再次往返时沿用恢复后的值
  const again = LearningMachine.fromSnapshot(
    restored.snapshot(),
    new Map<string, SchedulableAtom>([[atom.ident, atom]]),
    { random: () => 0.5 },
  );
  assertEquals(again.snapshot().seed, "legacy-seed");
  assertEquals(again.snapshot().repoContentHash, "hash-x");
});

Deno.test("Machine: 旧快照缺 position.puzzle 时按 seed 重新物化同一题面", () => {
  const { atom } = makeAtom("a", { activated: true });
  const machine = LearningMachine.create([atom], { random: () => 0.5 });
  const legacy = jsonCodec.decode(
    jsonCodec.encode(machine.snapshot() as unknown as JsonValue),
  ) as unknown as MachineSnapshot;
  assert(machine.puzzle !== null);
  // 模拟旧版本快照：没有冻结题面
  delete legacy.position.puzzle;

  const restored = LearningMachine.fromSnapshot(
    legacy,
    new Map<string, SchedulableAtom>([[atom.ident, atom]]),
    { random: () => 0.5 },
  );
  assertEquals(restored.puzzle, machine.puzzle);
  assertEquals(restored.progress, machine.progress);

  runToEnd(machine);
  runToEnd(restored);
  assertEquals(machine.snapshot(), restored.snapshot());
});

Deno.test("Machine: 冻结题面物化版本缺失/过旧时按 seed 重建，当前版本原样使用", () => {
  // 单空 cloze：当前物化器不生成 bank（旧物化器会给唯一候选）
  const puzzles: JsonObject = {
    Cloze: {
      __origin__: "cloze",
      text: "临安/春雨/初霁/",
      delimiter: "/",
      min_denominator: 2,
      __hint__: "",
    },
  };
  const { atom } = makeAtom("a", { activated: true, puzzles });
  const machine = LearningMachine.create([atom], {
    random: () => 0.5,
    seed: "rebuild-seed",
  });
  const current = machine.puzzle;
  assert(current !== null);
  assertEquals(current.materializerVersion, PUZZLE_MATERIALIZER_VERSION);
  // 单空题的当前题面没有 bank
  const children = current.view.type === "column" ? current.view.children : [];
  const clozeNode = children.find((child): child is ClozeViewNode =>
    child.type === "cloze"
  );
  assert(clozeNode !== undefined);
  assertEquals(clozeNode.bank, undefined);

  // 分别模拟：缺少版本字段 / 旧版本号（两种都应重建）
  for (const staleVersion of [undefined, 1] as const) {
    const decoded = jsonCodec.decode(
      jsonCodec.encode(machine.snapshot() as unknown as JsonValue),
    ) as unknown as MachineSnapshot;
    const frozen = decoded.position.puzzle as unknown as Record<
      string,
      unknown
    >;
    assert(frozen !== null && typeof frozen === "object");
    if (staleVersion === undefined) {
      delete frozen["materializerVersion"];
    } else {
      frozen["materializerVersion"] = staleVersion;
    }
    // 旧题面内容与当前语义不同（例如单空也带 bank）；重建后应完全一致。
    frozen["view"] = { type: "text", text: "旧题面残留" };

    const restored = LearningMachine.fromSnapshot(
      decoded,
      new Map<string, SchedulableAtom>([[atom.ident, atom]]),
      { random: () => 0.5 },
    );
    assertEquals(restored.puzzle, current);
    assertEquals(restored.snapshot(), machine.snapshot());
  }

  // 当前版本：冻结题面被信任（assert 校验后原样使用），不重新物化。
  const trusted = jsonCodec.decode(
    jsonCodec.encode(machine.snapshot() as unknown as JsonValue),
  ) as unknown as MachineSnapshot;
  const trustedFrozen = trusted.position.puzzle as unknown as Record<
    string,
    unknown
  >;
  trustedFrozen["data"] = { marker: "冻结题面" };
  const kept = LearningMachine.fromSnapshot(
    trusted,
    new Map<string, SchedulableAtom>([[atom.ident, atom]]),
    { random: () => 0.5 },
  );
  assertEquals(kept.puzzle?.data, { marker: "冻结题面" });
});

Deno.test("端到端: Lispite 模板展开 + SM-2 + 机器完整会话", () => {
  const expander = createLispiteExpander();
  const orbital: Orbital = {
    schedule: ["quick_review", "recognition", "final_review"],
    routes: {
      quick_review: [["Cloze", 1]],
      recognition: [["Cloze", 1]],
      final_review: [["Cloze", 1]],
    },
  };
  const puzzles: JsonObject = {
    Cloze: {
      __origin__: "cloze",
      hint: 'lisp:(string-append "hint-" "x")',
      text: "临安/春雨/初霁/",
      delimiter: "/",
      min_denominator: 1,
    },
  };
  const fixedClock: Clock = { timestamp: () => 5000, daystamp: () => 42 };
  const algorithmsMap = new Map<string, Algorithm>([["SM-2", sm2Algorithm]]);

  const oldAlg: JsonObject = {
    "SM-2": { ...sm2Algorithm.defaults(fixedClock), is_activated: 1 },
  };
  const newAlg: JsonObject = {};

  const build = (ident: string, algodata: JsonObject): Atom =>
    assembleAtom(
      {
        ident,
        payload: {
          title: 'lisp:(string-append "临安" "春雨")',
          puzzles,
        },
        common: {},
        algodata,
        orbital,
        algorithm: "SM-2",
      },
      {
        clock: fixedClock,
        algorithms: algorithmsMap,
        expander,
      },
    );

  const oldAtom = build("old", oldAlg);
  const newAtom = build("new", newAlg);

  // Lispite 两阶段展开结果
  assertEquals(oldAtom.content["title"], "临安春雨");
  const clozeDef =
    (oldAtom.content["puzzles"] as JsonObject)["Cloze"] as JsonObject;
  assertEquals(clozeDef["hint"], "hint-x");
  assertEquals(clozeDef["text"], "临安/春雨/初霁/");

  const machine = LearningMachine.create([oldAtom, newAtom], {
    random: () => 0.5,
  });
  runToEnd(machine);

  assertEquals(machine.isFinished, true);
  assertEquals(machine.state, RouterState.FINISHED);

  const readSm2 = (algodata: JsonObject): JsonObject => {
    const data = algodata["SM-2"];
    assert(
      data !== undefined && typeof data === "object" && !Array.isArray(data),
    );
    return data as JsonObject;
  };

  const oldSm2 = readSm2(oldAlg);
  assertEquals(oldSm2["real_rept"], 1);
  assertEquals(oldSm2["is_activated"], 1);
  assertEquals(oldSm2["last_date"], 42);
  assertEquals(oldSm2["interval"], 6); // 首次成功：rept=1 → 6 天

  const newSm2 = readSm2(newAlg);
  assertEquals(newSm2["real_rept"], 1);
  assertEquals(newSm2["is_activated"], 1);
  assertEquals(newSm2["last_date"], 42);
  assertEquals(newSm2["interval"], 1); // 新激活：rept 重置为 0 → 1 天
  assertEquals(newSm2["next_date"], 43);
});

Deno.test("Machine: 空原子表直接完成，快照可恢复", () => {
  const machine = LearningMachine.create([]);
  assertEquals(machine.isFinished, true);
  assertEquals(machine.puzzle, null);
  assertEquals(machine.progress.finished, true);

  const snapshot = machine.snapshot();
  const restored = LearningMachine.fromSnapshot(
    snapshot,
    new Map<string, SchedulableAtom>(),
  );
  assertEquals(restored.isFinished, true);
  assertEquals(restored.snapshot(), snapshot);
});
