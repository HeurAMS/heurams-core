/**
 * 跨前端 conformance fixture 的**唯一来源**
 *
 * 每个 fixture 都是真实 core 物化管线（legacy 适配器 / repo→Atom→LearningMachine）
 * 产出的 `PuzzleInstance`，不是手写 IR。`generate.ts` 把它们写成
 * `fixtures/*.json`；`conformance_test.ts` 重新生成并逐字段比对，防止 fixture
 * 与物化器漂移。KiriMemo 可直接读取这些 JSON 做同样的跨端断言。
 *
 * 覆盖：
 * - 单空 cloze（无 bank，回退文本输入）；
 * - 多空 cloze（bank = 答案词，唯一答案）；
 * - 多空 cloze 重复答案（bank 保留多份，占用按值次数）；
 * - 带 materials 的真实 repo 快照产出的 cloze（payload ref 可解析）。
 *
 * @module
 */

import type { JsonObject } from "../core/mod.ts";
import { atomsFromRepo } from "../repo/assemble.ts";
import { materialIndexFromSnapshot } from "../repo/materials.ts";
import { sealRepoSnapshot } from "../repo/snapshot.ts";
import { REPO_FORMAT_VERSION, type RepoSnapshot } from "../repo/types.ts";
import { createDefaultAlgorithmRegistry } from "../models/algorithms/mod.ts";
import type { Orbital, SchedulableAtom } from "../models/particles/mod.ts";
import { LearningMachine } from "../machine/machine.ts";
import { PuzzleLibrary } from "../puzzles/library.ts";
import { materializePuzzle } from "../puzzles/materialize.ts";
import type { PuzzleInstance } from "../puzzles/ir.ts";

/** fixture 名字（= fixtures/<name>.json） */
export const CONFORMANCE_FIXTURE_NAMES = [
  "cloze-single-blank",
  "cloze-multi-unique",
  "cloze-multi-duplicate",
  "cloze-with-materials",
] as const;

/** fixture 名类型 */
export type ConformanceFixtureName = typeof CONFORMANCE_FIXTURE_NAMES[number];

/** 所有 fixture 的 `PuzzleInstance`（按 {@link CONFORMANCE_FIXTURE_NAMES} 顺序） */
export type ConformanceFixtures = Record<
  ConformanceFixtureName,
  PuzzleInstance
>;

/** 物化器版本固定 seed：fixture 的 bank 顺序/挖空位置由此决定 */
export const CONFORMANCE_SEED = "conformance-seed";

/** 单空 cloze 的源配置（3 词、min_denominator=2 → 1 个空） */
function singleBlankDefinition(): JsonObject {
  return {
    __origin__: "cloze",
    __hint__: "",
    text: "临安/春雨/初霁/",
    delimiter: "/",
    min_denominator: 2,
  };
}

/** 多空 cloze 的源配置（5 词、min_denominator=2 → 2 个空，答案唯一） */
function multiUniqueDefinition(): JsonObject {
  return {
    __origin__: "cloze",
    __hint__: "",
    text: "临安/春雨/初霁/宋词/明月/",
    delimiter: "/",
    min_denominator: 2,
  };
}

/** 多空 + 重复答案：hablo / hablo / comes（全挖空，3 个空） */
function multiDuplicateDefinition(): JsonObject {
  return {
    __origin__: "cloze",
    __hint__: "",
    text: "hablo/hablo/comes/",
    delimiter: "/",
    min_denominator: 1,
  };
}

/** 直接走 legacy 适配器的运行时 Atom 替身 */
function makeLegacyAtom(
  ident: string,
  alia: string,
  definition: JsonObject,
): SchedulableAtom {
  const puzzles = { [alia]: definition };
  const orbital: Orbital = {
    schedule: ["quick_review"],
    routes: { quick_review: [[alia, 1]] },
  };
  return {
    ident,
    content: { puzzles },
    puzzlesConfig: puzzles,
    orbital,
    runtime: {
      locked: false,
      minRate: Number.POSITIVE_INFINITY,
      newActivation: true,
    },
    isActivated: () => false,
    activate: () => {},
    revise: () => {},
    lock: () => true,
    minimize: () => {},
  };
}

/** 用真实 dispatcher 物化一份 legacy cloze */
function materializeLegacyFixture(
  ident: string,
  definition: JsonObject,
): PuzzleInstance {
  return materializePuzzle({
    atom: makeLegacyAtom(ident, "FillBlank", definition),
    alia: "FillBlank",
    puzzleType: "cloze",
    library: PuzzleLibrary.fromSources([]),
    id: ident + ":0:0",
    seed: CONFORMANCE_SEED,
  });
}

/**
 * 带 materials 的最小 repo 快照
 *
 * payload 用 ref 引用 `临安.txt` 的全文区间；cloze 配置在 payload.puzzles 里。
 * 物化走真实 `atomsFromRepo → LearningMachine.create` 管线。
 */
export function buildMaterialsConformanceRepo(): RepoSnapshot {
  const materialText = "临安春雨初霁";
  return sealRepoSnapshot({
    formatVersion: REPO_FORMAT_VERSION,
    manifest: {
      format_version: REPO_FORMAT_VERSION,
      package: "heurams-conformance",
      version: "0.0.1",
      title: "Conformance materials",
    },
    typedef: { common: {} },
    // Router 固定从 recognition（新原子）→ quick_review（旧原子）→ final_review
    // 走队列；三个路由都指向同一个 cloze，首个物化题即 fixture。
    schedule: {
      schedule: ["quick_review", "recognition", "final_review"],
      routes: {
        quick_review: [["FillBlank", 1]],
        recognition: [["FillBlank", 1]],
        final_review: [["FillBlank", 1]],
      },
    },
    payload: [{
      ident: "u/materials-cloze",
      data: {
        content: "临安/春雨/初霁/宋词/明月/",
        translation: "临安春雨初霁",
        ref: "[1:1~1:" + (materialText.length + 1) + "]@临安.txt",
        puzzles: { FillBlank: multiUniqueDefinition() },
      },
    }],
    puzzles: [],
    algodata: [],
    materials: {
      "临安.txt": { mime: "text/plain", text: materialText },
    },
  });
}

/** 带 materials 的素材 fixture（同时供测试断言 ref 可解析） */
function materializeMaterialsFixture(): PuzzleInstance {
  const snapshot = buildMaterialsConformanceRepo();
  const atoms = atomsFromRepo(snapshot, {
    algorithm: createDefaultAlgorithmRegistry().require("SM-2"),
    clock: {
      timestamp: () => 0,
      daystamp: () => 0,
    },
  });
  const machine = LearningMachine.create(atoms, {
    random: () => 0.5,
    seed: "conformance-materials-seed",
    puzzles: PuzzleLibrary.fromSources(snapshot.puzzles),
  });
  const puzzle = machine.puzzle;
  if (puzzle === null) {
    throw new Error("materials conformance fixture 没有物化出谜题");
  }
  return puzzle;
}

/** 构造全部 fixture（顺序稳定，用于写盘与断言） */
export function buildConformanceFixtures(): ConformanceFixtures {
  return {
    "cloze-single-blank": materializeLegacyFixture(
      "conformance/single-blank",
      singleBlankDefinition(),
    ),
    "cloze-multi-unique": materializeLegacyFixture(
      "conformance/multi-unique",
      multiUniqueDefinition(),
    ),
    "cloze-multi-duplicate": materializeLegacyFixture(
      "conformance/multi-duplicate",
      multiDuplicateDefinition(),
    ),
    "cloze-with-materials": materializeMaterialsFixture(),
  };
}

/** 断言 materials fixture 的 ref 真的能从 repo 快照解析（测试/生成器共用） */
export function materialsFixtureRefCount(): number {
  const snapshot = buildMaterialsConformanceRepo();
  const index = materialIndexFromSnapshot(snapshot);
  return index.units.reduce((total, unit) => total + unit.refs.length, 0);
}
