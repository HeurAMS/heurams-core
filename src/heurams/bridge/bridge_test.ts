/**
 * Flutter/QuickJS 内核桥测试
 *
 * 直接 import bridge/main.ts 的副作用（挂 globalThis.HeurAMS），用合成 v2 快照
 * 验证：plan、overview、createSession、submit、snapshot、restore、reset、dispose、
 * 错误 envelope。
 * @module
 */

import { assert, assertEquals } from "@std/assert";

// 副作用：注册 globalThis.HeurAMS
import "./main.ts";

import type { JsonObject } from "../core/mod.ts";
import { encodeRepoSnapshot, sealRepoSnapshot } from "../repo/snapshot.ts";
import {
  type AlgodataEntry,
  REPO_FORMAT_VERSION,
  type RepoUnit,
} from "../repo/types.ts";

interface Bridge {
  protocolVersion: number;
  version: string;
  plan(
    repoJson: string,
    configJson?: string | null,
    algodataJson?: string | null,
  ): string;
  overview(
    repoJson: string,
    configJson?: string | null,
    algodataJson?: string | null,
    limit?: number | null,
  ): string;
  lispiteEval(source: string): string;
  lispiteReset(): string;
  debugEval(source: string): string;
  createSession(
    repoJson: string,
    configJson?: string | null,
    sessionJson?: string | null,
    algodataJson?: string | null,
    seed?: string | null,
  ): string;
  state(handle: string): string;
  submit(handle: string, interactionJson: string): string;
  debugRate(handle: string, rating: number): string;
  snapshot(handle: string): string;
  resetSession(handle: string): string;
  dispose(handle: string): string;
}

const bridge = (globalThis as unknown as { HeurAMS: Bridge }).HeurAMS;
const decoder = new TextDecoder();

Deno.test("bridge: 暴露内核展示版本", () => {
  assertEquals(bridge.version, "0.1.0");
});

function sampleRepoJson(): string {
  const snapshot = sealRepoSnapshot({
    formatVersion: REPO_FORMAT_VERSION,
    manifest: {
      format_version: REPO_FORMAT_VERSION,
      package: "bridge-test",
      version: "1.0.0",
      title: "bridge test",
    },
    typedef: {
      common: {
        delimiter: "/",
        puzzles: { Typer: "typing" },
      },
    },
    schedule: {
      schedule: ["recognition", "final_review"],
      routes: {
        recognition: [["Typer", 1]],
        final_review: [["Typer", 1]],
      },
    },
    payload: [
      {
        ident: "u/001",
        data: { title: "默写", prompt: "输入 hello", answer: "hello" },
      },
      {
        ident: "u/002",
        data: { title: "默写", prompt: "输入 world", answer: "world" },
      },
    ],
    puzzles: [{
      name: "typing",
      source:
        '(puzzle (column (heading (get payload "title") 1) (text (get payload "prompt") \'secondary) (input "answer" "你的答案") (actions (button "submit" "提交"))) (auto-grade (dict "answer" (get payload "answer")) 4 2))',
    }],
    algodata: [],
  });
  return decoder.decode(encodeRepoSnapshot(snapshot));
}

const CONFIG = JSON.stringify({
  version: 1,
  algorithm: "SM-2",
  scheduledNew: 1,
  puzzleDefaults: {},
});

function parse(response: string): Record<string, unknown> {
  return JSON.parse(response) as Record<string, unknown>;
}

Deno.test("bridge: plan 返回选材统计", () => {
  const response = parse(bridge.plan(sampleRepoJson(), CONFIG));
  assertEquals(response["ok"], true);
  const data = response["data"] as Record<string, number | string>;
  assertEquals(data["algorithm"], "SM-2");
  assertEquals(data["totalItems"], 2);
  assertEquals(data["dueItems"], 0);
  assertEquals(data["newItems"], 1);
  assertEquals(data["selectedItems"], 1);
});

Deno.test("bridge: create → submit → snapshot → restore", () => {
  const created = parse(
    bridge.createSession(sampleRepoJson(), CONFIG, null, null, "seed-1"),
  );
  assertEquals(created["ok"], true);
  const data = created["data"] as Record<string, unknown>;
  const handle = data["handle"] as string;
  const state = data["state"] as Record<string, unknown>;
  assert(state["instance"] !== null);

  const grading = (state["instance"] as Record<string, unknown>)[
    "grading"
  ] as Record<string, unknown>;
  const expected = grading["expected"] as Record<string, string>;
  const submitted = parse(
    bridge.submit(handle, JSON.stringify({ mode: "auto", values: expected })),
  );
  assertEquals(submitted["ok"], true);
  const submittedData = submitted["data"] as Record<string, unknown>;
  assert(typeof submittedData["algodata"] === "string");

  const snapshot = parse(bridge.snapshot(handle))["data"] as Record<
    string,
    unknown
  >;
  const sessionJson = snapshot["session"] as string;
  const algodataJson = snapshot["algodata"] as string;

  const restored = parse(
    bridge.createSession(
      sampleRepoJson(),
      CONFIG,
      sessionJson,
      algodataJson,
      null,
    ),
  );
  assertEquals(restored["ok"], true);
  const restoredData = restored["data"] as Record<string, unknown>;
  const restoredHandle = restoredData["handle"] as string;
  const stateResponse = parse(bridge.state(restoredHandle));
  assertEquals(stateResponse["ok"], true);
  bridge.dispose(handle);
  bridge.dispose(restoredHandle);
});

Deno.test("bridge: 错误统一为 envelope", () => {
  const badConfig = parse(
    bridge.createSession(sampleRepoJson(), "{bad json"),
  );
  assertEquals(badConfig["ok"], false);
  assert(
    String((badConfig["error"] as Record<string, unknown>)["code"]).startsWith(
      "BAD_CONFIG",
    ),
  );

  const badRepo = parse(bridge.plan("{}", CONFIG));
  assertEquals(badRepo["ok"], false);
});

Deno.test("bridge: reset 保持 handle 可用", () => {
  const created = parse(bridge.createSession(sampleRepoJson(), CONFIG));
  const handle =
    (created["data"] as Record<string, unknown>)["handle"] as string;
  const reset = parse(bridge.resetSession(handle));
  assertEquals(reset["ok"], true);
  const state = parse(bridge.state(handle));
  assertEquals(state["ok"], true);
  bridge.dispose(handle);
  const after = parse(bridge.state(handle));
  assertEquals(after["ok"], false);
});

// ---------------------------------------------------------------------------
// overview 合成夹具：payload 顺序 u/001(fresh) → u/002(due) → u/003(learned)
// → u/004(fresh)；stats/load 永远基于全部 atom，entries 受 limit 影响。
// ---------------------------------------------------------------------------

const DAYSTAMP_MS = 86_400_000;
const TODAY = Math.floor(Date.now() / DAYSTAMP_MS);

const OVERVIEW_CONFIG = JSON.stringify({
  version: 1,
  algorithm: "SM-2",
  scheduledNew: 1,
  puzzleDefaults: {},
});

const NSP_CONFIG = JSON.stringify({
  version: 1,
  algorithm: "NSP-0",
  scheduledNew: 2,
  puzzleDefaults: {},
});

function sm2Record(options: {
  nextDate: number;
  realRept: number;
  activated?: boolean;
}): JsonObject {
  return {
    efactor: 2.5,
    real_rept: options.realRept,
    rept: 1,
    interval: 1,
    last_date: TODAY,
    next_date: options.nextDate,
    is_activated: options.activated === false ? 0 : 1,
    last_modify: 0,
  };
}

function nspRecord(realRept: number): JsonObject {
  return {
    real_rept: realRept,
    rept: 0,
    interval: Number.POSITIVE_INFINITY,
    important: 0,
    last_date: 0,
    next_date: Number.POSITIVE_INFINITY,
    is_activated: 1,
    last_modify: 0,
  };
}

function overviewRepoJson(
  payload: RepoUnit[],
  algodata: AlgodataEntry[],
): string {
  const snapshot = sealRepoSnapshot({
    formatVersion: REPO_FORMAT_VERSION,
    manifest: {
      format_version: REPO_FORMAT_VERSION,
      package: "bridge-overview-test",
      version: "1.0.0",
      title: "overview fixture",
    },
    typedef: { common: { delimiter: "/" } },
    schedule: {
      schedule: ["recognition"],
      routes: { recognition: [["typer", 1]] },
    },
    payload,
    puzzles: [],
    algodata,
  });
  return decoder.decode(encodeRepoSnapshot(snapshot));
}

function overviewFixture(): string {
  return overviewRepoJson(
    [
      {
        ident: "u/001",
        data: {
          content: "alpha",
          note: ["第一条", "第二条"],
          translation: "阿尔法",
        },
      },
      {
        ident: "u/002",
        data: { content: "beta", note: "单条备注", translation: 42 },
      },
      { ident: "u/003", data: { title: "无 content" } },
      { ident: "u/004", data: { content: "delta" } },
    ],
    [
      ["u/002", { "SM-2": sm2Record({ nextDate: TODAY - 3, realRept: 3 }) }],
      ["u/003", { "SM-2": sm2Record({ nextDate: TODAY + 2, realRept: 5 }) }],
    ],
  );
}

Deno.test("bridge: overview 返回 plan/stats/load", () => {
  const response = parse(bridge.overview(overviewFixture(), OVERVIEW_CONFIG));
  assertEquals(response["ok"], true);
  const data = response["data"] as Record<string, unknown>;

  assertEquals(data["plan"], {
    algorithm: "SM-2",
    scheduledNew: 1,
    totalItems: 4,
    activatedItems: 2,
    freshItems: 2,
    dueItems: 1,
    newItems: 1,
    selectedItems: 2,
  });
  assertEquals(data["stats"], {
    totalItems: 4,
    activatedItems: 2,
    dueItems: 1,
    freshItems: 2,
    learnedItems: 1,
    reviewCount: 8,
  });
  assertEquals(data["algorithms"], ["SM-2", "NSP-0", "SM-15M", "FSRS"]);

  const load = data["load"] as Array<{
    dayOffset: number;
    due: number;
    newItems: number;
  }>;
  assertEquals(load.length, 14);
  assertEquals(load[0], { dayOffset: 0, due: 1, newItems: 1 });
  assertEquals(load[1], { dayOffset: 1, due: 0, newItems: 0 });
  assertEquals(load[2], { dayOffset: 2, due: 1, newItems: 0 });
  assertEquals(
    load.reduce((sum, bucket) => sum + bucket.due, 0),
    2,
  );
});

Deno.test("bridge: overview entries 顺序/字段/limit 不影响 stats", () => {
  const full = parse(bridge.overview(overviewFixture(), OVERVIEW_CONFIG));
  const fullData = full["data"] as Record<string, unknown>;
  const entries = fullData["entries"] as Array<Record<string, unknown>>;
  assertEquals(
    entries.map((entry) => entry["ident"]),
    ["u/001", "u/002", "u/003", "u/004"],
  );
  assertEquals(entries[0], {
    ident: "u/001",
    text: "alpha",
    state: "fresh",
    nextDate: 0,
    intervalDays: 0,
    note: "第一条",
    translation: "阿尔法",
  });
  assertEquals(entries[1], {
    ident: "u/002",
    text: "beta",
    state: "due",
    nextDate: TODAY - 3,
    intervalDays: 0,
    note: "单条备注",
    translation: "",
  });
  assertEquals(entries[2], {
    ident: "u/003",
    text: "u/003",
    state: "learned",
    nextDate: TODAY + 2,
    intervalDays: 2,
    note: "",
    translation: "",
  });
  assertEquals(entries[3]["state"], "fresh");
  assertEquals(entries[3]["text"], "delta");

  const limited = parse(
    bridge.overview(overviewFixture(), OVERVIEW_CONFIG, null, 2),
  );
  const limitedData = limited["data"] as Record<string, unknown>;
  assertEquals(
    (limitedData["entries"] as Array<Record<string, unknown>>).map((entry) =>
      entry["ident"]
    ),
    ["u/001", "u/002"],
  );
  // limit 只截 entries；stats/load/plan 仍基于全部 atoms
  assertEquals(limitedData["stats"], fullData["stats"]);
  assertEquals(limitedData["load"], fullData["load"]);
  assertEquals(limitedData["plan"], fullData["plan"]);

  // limit <= 0 / 超过总数：回落到默认 500，仍不能超过全部
  const zero = parse(
    bridge.overview(overviewFixture(), OVERVIEW_CONFIG, null, 0),
  )["data"] as Record<string, unknown>;
  assertEquals((zero["entries"] as unknown[]).length, 4);
  const huge = parse(
    bridge.overview(overviewFixture(), OVERVIEW_CONFIG, null, 999),
  )["data"] as Record<string, unknown>;
  assertEquals((huge["entries"] as unknown[]).length, 4);
});

Deno.test("bridge: overview 把 Infinity next_date 归一成 null", () => {
  const repoJson = overviewRepoJson(
    [
      { ident: "u/001", data: { content: "new" } },
      { ident: "u/002", data: { content: "mastered" } },
    ],
    [["u/002", { "NSP-0": nspRecord(7) }]],
  );
  const response = bridge.overview(repoJson, NSP_CONFIG);
  const data = parse(response)["data"] as Record<string, unknown>;

  assertEquals(data["stats"], {
    totalItems: 2,
    activatedItems: 1,
    dueItems: 0,
    freshItems: 1,
    learnedItems: 1,
    reviewCount: 7,
  });
  const entries = data["entries"] as Array<Record<string, unknown>>;
  assertEquals(entries[1]["state"], "learned");
  assertEquals(entries[1]["nextDate"], null);
  assertEquals(entries[1]["intervalDays"], null);
  // Infinity 不会进入负荷桶
  const load = data["load"] as Array<{ due: number }>;
  assertEquals(
    load.reduce((sum, bucket) => sum + bucket.due, 0),
    0,
  );

  // 输出必须 JSON 可序列化：不出现 Infinity/NaN 字面量
  assert(!response.includes("Infinity"));
  assert(!response.includes("NaN"));
  assertEquals(JSON.stringify(JSON.parse(response)), response);
});

Deno.test("bridge: overview 无效 config/repo 走统一 error envelope", () => {
  const badConfig = parse(bridge.overview(overviewFixture(), "{bad json"));
  assertEquals(badConfig["ok"], false);
  assertEquals(
    (badConfig["error"] as Record<string, unknown>)["code"],
    "BAD_CONFIG",
  );

  const badRepo = parse(bridge.overview("{}", OVERVIEW_CONFIG));
  assertEquals(badRepo["ok"], false);
  assertEquals(
    (badRepo["error"] as Record<string, unknown>)["code"],
    "BAD_REPO",
  );

  const badAlgodata = parse(
    bridge.overview(overviewFixture(), OVERVIEW_CONFIG, "{bad json"),
  );
  assertEquals(badAlgodata["ok"], false);
  assertEquals(
    (badAlgodata["error"] as Record<string, unknown>)["code"],
    "BAD_ALGODATA",
  );
});

Deno.test("bridge: Lispite REPL 求值/持久环境/reset/错误", () => {
  const evalOne = (source: string) => parse(bridge.lispiteEval(source));
  const first = evalOne("(+ 1 2)");
  assertEquals(first["ok"], true);
  assertEquals((first["data"] as Record<string, unknown>)["output"], "3");

  const define = evalOne("(define x 41)");
  assertEquals(define["ok"], true);
  const second = evalOne("(+ x 1)");
  assertEquals((second["data"] as Record<string, unknown>)["output"], "42");

  const help = evalOne(":help");
  assertEquals(
    String((help["data"] as Record<string, unknown>)["output"]).includes(
      "Lispite REPL",
    ),
    true,
  );

  const bad = evalOne("(+ 1");
  assertEquals(bad["ok"], false);
  const error = bad["error"] as Record<string, unknown>;
  assertEquals(error["code"], "LISP_ERROR");

  bridge.lispiteReset();
  const afterReset = evalOne("x");
  assertEquals(afterReset["ok"], false);
});

Deno.test("bridge: debugEval 执行 JS 并可读取 HeurAMS", () => {
  const value = parse(bridge.debugEval("1 + 2"));
  assertEquals(value["ok"], true);
  assertEquals((value["data"] as Record<string, unknown>)["value"], "3");
  assertEquals((value["data"] as Record<string, unknown>)["type"], "number");

  const protocol = parse(bridge.debugEval("typeof HeurAMS"));
  assertEquals(
    (protocol["data"] as Record<string, unknown>)["value"],
    "object",
  );

  const bad = parse(bridge.debugEval("throw new Error('boom')"));
  assertEquals(bad["ok"], false);
  assertEquals(
    (bad["error"] as Record<string, unknown>)["code"],
    "JS_EVAL_ERROR",
  );
});
