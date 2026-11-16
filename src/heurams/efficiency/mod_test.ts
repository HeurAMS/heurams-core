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

Deno.test("summarizeRepo 不回填 algodata；materializeAtoms 才登记并共享对象", () => {
  const repo = snapshot();
  assertEquals(repo.algodata, []);

  // 摘要只是选材临时视图：不能把整包 950 条默认记录塞进快照，否则
  // snapshot/持久化每次都要传整包 algodata（移动端快速通过会变卡）。
  summarizeRepo(repo, { algorithm, clock });
  assertEquals(repo.algodata, []);

  // 只有真正物化的原子才登记进快照；写穿落在同一个对象上。
  const atoms = materializeAtoms(repo, { algorithm, clock }, ["a"]);
  assertEquals(atoms.length, 1);
  assertEquals(repo.algodata.map(([ident]) => ident), ["a"]);
  atoms[0].electron.activate();

  // 再次物化同一个 ident：复用同一对象、不重复登记。
  const again = materializeAtoms(repo, { algorithm, clock }, ["a"]);
  assertEquals(again.length, 1);
  assertEquals(again[0].electron.algodata, atoms[0].electron.algodata);
  assertEquals(again[0].isActivated(), true);
  assertEquals(repo.algodata.length, 1);
  assertEquals(
    (repo.algodata[0][1]["SM-2"] as { is_activated: number }).is_activated,
    1,
  );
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
