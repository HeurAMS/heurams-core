import { assertEquals, assertThrows } from "@std/assert";
import { createDefaultAlgorithmRegistry } from "../models/algorithms/mod.ts";
import type { Clock } from "../models/particles/mod.ts";
import { selectAtoms } from "../machine/selection.ts";
import type { RepoSnapshot } from "../repo/types.ts";
import { materializeAtoms, summarizeRepo } from "./mod.ts";

const clock: Clock = {
  timestamp: () => 1_700_000_000,
  daystamp: () => 19_675,
};

const algorithm = createDefaultAlgorithmRegistry().require("SM-2");

function snapshot(): RepoSnapshot {
  return {
    formatVersion: 2,
    manifest: { title: "测试", package: "test" },
    typedef: {
      common: {},
      annotation: {},
      content: {},
    },
    schedule: {
      schedule: ["recognition"],
      routes: { recognition: [["FillBlank", 1]] },
    },
    payload: [
      { ident: "a", data: { text: "甲" } },
      // 无效的 Lisp 内容：summary 阶段不应该展开它。
      { ident: "b", data: { text: "lisp:(missing-function)" } },
      { ident: "c", data: { text: "丙" } },
    ],
    puzzles: [],
    algodata: [],
    contentHash: "sha256:test",
  } as unknown as RepoSnapshot;
}

Deno.test("summarizeRepo 只读算法状态，不展开内容", () => {
  const summaries = summarizeRepo(snapshot(), { algorithm, clock });
  assertEquals(summaries.map((item) => item.ident), ["a", "b", "c"]);
  assertEquals(summaries.every((item) => !item.isActivated()), true);

  const selection = selectAtoms(summaries, { scheduledNew: 2 });
  assertEquals(selection.selected.map((item) => item.ident), ["a", "b"]);
  assertEquals(selection.fresh.length, 3);
});

Deno.test("materializeAtoms 只实例化请求的 ident", () => {
  const atoms = materializeAtoms(snapshot(), { algorithm, clock }, ["c", "a"]);
  assertEquals(atoms.map((atom) => atom.ident), ["c", "a"]);
  assertEquals(atoms[0].content["text"], "丙");
  assertThrows(
    () => materializeAtoms(snapshot(), { algorithm, clock }, ["missing"]),
    Error,
  );
});
