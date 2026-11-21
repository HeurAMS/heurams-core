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
import { materialTextByteSize } from "../repo/materials.ts";
import { encodeRepoSnapshot, sealRepoSnapshot } from "../repo/snapshot.ts";
import {
  type AlgodataEntry,
  REPO_FORMAT_VERSION,
  type RepoUnit,
} from "../repo/types.ts";

interface Bridge {
  protocolVersion: number;
  version: string;
  core: string;
  encodeRepo(snapshotJson: string): string;
  sealRepo(repoContentJson: string): string;
  inspectRepo(repoJson: string): string;
  materialIndex(repoJson: string): string;
  materialText(repoJson: string, name: string): string;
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

/**
 * 合成一份合法的 v2 快照
 *
 * [answers] 决定两条 payload 的答案文本：改答案会改变顶层 contentHash，
 * 用于构造"同一结构但内容指纹不同"的会话恢复场景。
 */
function repoJsonWithAnswers(answers: readonly [string, string]): string {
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
        data: { title: "默写", prompt: "输入 hello", answer: answers[0] },
      },
      {
        ident: "u/002",
        data: { title: "默写", prompt: "输入 world", answer: answers[1] },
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

function sampleRepoJson(): string {
  return repoJsonWithAnswers(["hello", "world"]);
}

/** 合法结构 + 语法错误的谜题来源：解码/指纹校验通过，建会话物化时才失败 */
function repoJsonWithBrokenPuzzle(): string {
  const snapshot = sealRepoSnapshot({
    formatVersion: REPO_FORMAT_VERSION,
    manifest: {
      format_version: REPO_FORMAT_VERSION,
      package: "bridge-broken-puzzle",
      version: "1.0.0",
      title: "broken puzzle",
    },
    typedef: {
      common: {
        delimiter: "/",
        puzzles: { Typer: "typing" },
      },
    },
    schedule: {
      schedule: ["recognition"],
      routes: { recognition: [["Typer", 1]] },
    },
    payload: [
      {
        ident: "u/001",
        data: { title: "默写", prompt: "输入 hello", answer: "hello" },
      },
    ],
    // 缺右括号：快照结构校验通过（只查非空字符串），物化时才抛错
    puzzles: [{ name: "typing", source: '(puzzle (column (text "x"))' }],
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

Deno.test("bridge: 同一份 repoJson 多次调用不复用/污染 algodata（解码缓存安全）", () => {
  const repoJson = overviewFixture();
  const baseline = parse(bridge.plan(repoJson, OVERVIEW_CONFIG));
  const overviewBefore = parse(bridge.overview(repoJson, OVERVIEW_CONFIG));

  // 建会话并推进（写穿 session 内的 algodata）后，后续 plan/overview 必须与首调一致。
  const created = parse(
    bridge.createSession(repoJson, OVERVIEW_CONFIG, null, null, "cache-seed"),
  );
  assertEquals(created["ok"], true);
  const handle =
    (created["data"] as Record<string, unknown>)["handle"] as string;
  const rated = parse(bridge.debugRate(handle, 5));
  assertEquals(rated["ok"], true);
  const snapshot = parse(bridge.snapshot(handle))["data"] as Record<
    string,
    unknown
  >;
  assert(snapshot["algodata"] !== "[]");
  bridge.dispose(handle);

  assertEquals(parse(bridge.plan(repoJson, OVERVIEW_CONFIG)), baseline);
  assertEquals(
    parse(bridge.overview(repoJson, OVERVIEW_CONFIG))["data"],
    overviewBefore["data"],
  );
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
  // submit 现在直接返回可落盘的 session/algodata（宿主不再需要补一次 snapshot）。
  assert(typeof submittedData["session"] === "string");

  const snapshot = parse(bridge.snapshot(handle))["data"] as Record<
    string,
    unknown
  >;
  const sessionJson = snapshot["session"] as string;
  const algodataJson = snapshot["algodata"] as string;
  assertEquals(submittedData["session"], sessionJson);
  assertEquals(submittedData["algodata"], algodataJson);

  // 直接用 submit 返回的快照恢复：验证宿主新的落盘/恢复路径。
  const restored = parse(
    bridge.createSession(
      sampleRepoJson(),
      CONFIG,
      submittedData["session"] as string,
      submittedData["algodata"] as string,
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

Deno.test("bridge: 空 algodata 快照 submit 后写回 algodata 并刷新 plan", () => {
  const repoJson = sampleRepoJson();
  const created = parse(
    bridge.createSession(repoJson, CONFIG, null, null, "seed-p0"),
  );
  assertEquals(created["ok"], true);
  const createdData = created["data"] as Record<string, unknown>;
  const handle = createdData["handle"] as string;

  const beforeState = createdData["state"] as Record<string, unknown>;
  const beforePlan = beforeState["plan"] as Record<string, number | string>;
  assertEquals(beforePlan["activatedItems"], 0);
  assertEquals(beforePlan["freshItems"], 2);

  const grading = (beforeState["instance"] as Record<string, unknown>)[
    "grading"
  ] as Record<string, unknown>;
  const expected = grading["expected"] as Record<string, string>;
  const submitted = parse(
    bridge.submit(handle, JSON.stringify({ mode: "auto", values: expected })),
  );
  assertEquals(submitted["ok"], true);
  const submittedData = submitted["data"] as Record<string, unknown>;

  // submit 返回的 algodata 必须是真实内容（不是 "[]"），且包含本次原子
  const fromSubmit = JSON.parse(
    submittedData["algodata"] as string,
  ) as AlgodataEntry[];
  assert(Array.isArray(fromSubmit));
  const submitEntry = fromSubmit.find(([ident]) => ident === "u/001");
  assert(submitEntry !== undefined);
  const submittedSm2 = submitEntry[1]["SM-2"] as Record<string, unknown>;
  assert(submittedSm2 !== undefined);
  // 答完题后原子被激活：写穿已落到快照 algodata（而非游离对象）
  assertEquals(submittedSm2["is_activated"], 1);

  // 同一 session 内 state.plan 必须随提交更新（P0+P1 同根）
  const afterState = submittedData["state"] as Record<string, unknown>;
  const afterPlan = afterState["plan"] as Record<string, number | string>;
  assertEquals(afterPlan["activatedItems"], 1);
  assertEquals(afterPlan["freshItems"], 1);

  // snapshot 里的 algodata 同样包含该原子
  const snapshot = parse(bridge.snapshot(handle))["data"] as Record<
    string,
    unknown
  >;
  const fromSnapshot = JSON.parse(
    snapshot["algodata"] as string,
  ) as AlgodataEntry[];
  assert(fromSnapshot.some(([ident]) => ident === "u/001"));

  // 把 snapshot 的 algodata 传回新的 createSession：plan 反映已激活状态
  const restored = parse(
    bridge.createSession(
      repoJson,
      CONFIG,
      null,
      snapshot["algodata"] as string,
      "seed-p0",
    ),
  );
  assertEquals(restored["ok"], true);
  const restoredPlan = ((restored["data"] as Record<string, unknown>)[
    "state"
  ] as Record<string, unknown>)["plan"] as Record<string, number | string>;
  assertEquals(restoredPlan["activatedItems"], 1);
  assertEquals(restoredPlan["freshItems"], 1);

  bridge.dispose(handle);
  bridge.dispose(
    (restored["data"] as Record<string, unknown>)["handle"] as string,
  );
});

Deno.test("bridge: plan/overview 注入 algodata 后不重算 contentHash", () => {
  // 合法形状但指纹错误的快照：decodeSnapshot 已关闭校验，注入 algodata 的
  // 二次 assert 也必须关闭，否则 plan/overview 会因重算全量哈希而报错。
  const value = JSON.parse(sampleRepoJson()) as Record<string, unknown>;
  value["contentHash"] = "sha256:" + "0".repeat(64);
  const repoJson = JSON.stringify(value);

  const plan = parse(bridge.plan(repoJson, CONFIG, "[]"));
  assertEquals(plan["ok"], true);
  assertEquals(
    (plan["data"] as Record<string, unknown>)["totalItems"],
    2,
  );

  const overview = parse(bridge.overview(repoJson, CONFIG, "[]", 1));
  assertEquals(overview["ok"], true);
  const overviewData = overview["data"] as Record<string, unknown>;
  assertEquals(
    (overviewData["entries"] as unknown[]).length,
    1,
  );
});

Deno.test("bridge: algodata 结构/算法记录损坏 → BAD_ALGODATA（可清档自愈）", () => {
  const repoJson = sampleRepoJson();
  const brokenAlgodata: Array<[string, string]> = [
    // 结构损坏：不是 [ident, data] 二元组
    ["结构", JSON.stringify([["u/001"]])],
    // 记录损坏：SM-2 记录字段类型非法（Electron.checkIntegrity 失败）
    ["记录", JSON.stringify([["u/001", { "SM-2": { efactor: "x" } }]])],
    // 重复 ident
    ["重复", JSON.stringify([["u/001", {}], ["u/001", {}]])],
  ];
  for (const [label, algodataJson] of brokenAlgodata) {
    const created = parse(
      bridge.createSession(repoJson, CONFIG, null, algodataJson, "bad"),
    );
    assertEquals(created["ok"], false, label + " createSession 应失败");
    assertEquals(
      (created["error"] as Record<string, unknown>)["code"],
      "BAD_ALGODATA",
      label + " createSession 错误码",
    );

    const planned = parse(bridge.plan(repoJson, CONFIG, algodataJson));
    assertEquals(
      (planned["error"] as Record<string, unknown>)["code"],
      "BAD_ALGODATA",
      label + " plan 错误码",
    );

    const overview = parse(
      bridge.overview(repoJson, CONFIG, algodataJson, 1),
    );
    assertEquals(
      (overview["error"] as Record<string, unknown>)["code"],
      "BAD_ALGODATA",
      label + " overview 错误码",
    );
  }
});

Deno.test("bridge: 未知算法名 → BAD_CONFIG（不是内容/用户状态错误）", () => {
  const config = JSON.stringify({
    version: 1,
    algorithm: "NO-SUCH-ALGORITHM",
  });
  const created = parse(
    bridge.createSession(sampleRepoJson(), config, null, null, "x"),
  );
  assertEquals(created["ok"], false);
  assertEquals(
    (created["error"] as Record<string, unknown>)["code"],
    "BAD_CONFIG",
  );

  const planned = parse(bridge.plan(sampleRepoJson(), config));
  assertEquals(
    (planned["error"] as Record<string, unknown>)["code"],
    "BAD_CONFIG",
  );
});

Deno.test("bridge: core/version 标识与 encodeRepo 规范化往返", () => {
  assertEquals(bridge.core, "heurams-core");
  assertEquals(bridge.version, "0.1.0");
  assertEquals(bridge.protocolVersion, 2);

  const repoJson = sampleRepoJson();
  const encoded = parse(bridge.encodeRepo(repoJson));
  assertEquals(encoded["ok"], true);
  const snapshotText = (encoded["data"] as Record<string, unknown>)[
    "snapshot"
  ] as string;
  const snapshot = JSON.parse(snapshotText) as Record<string, unknown>;
  assertEquals(snapshot["formatVersion"], REPO_FORMAT_VERSION);
  assertEquals(snapshot["contentHash"], JSON.parse(repoJson).contentHash);

  // 已是规范化文本 → 再编码字节完全一致（幂等）
  const again = parse(bridge.encodeRepo(snapshotText));
  assertEquals(again["ok"], true);
  assertEquals(
    (again["data"] as Record<string, unknown>)["snapshot"],
    snapshotText,
  );
});

// ---------------------------------------------------------------------------
// sealRepo：宿主动态构造的内容（预置单元集，如日记）→ 内核校验并盖指纹
// ---------------------------------------------------------------------------

/** 一条日记条目：宿主只提供内容，不提供 contentHash */
interface JournalSeedEntry {
  ident: string;
  date: string;
  title: string;
  body: string;
}

/** 合成日记预置单元集的内容 JSON（无 contentHash，模拟宿主生成结果） */
function journalRepoContent(entries: readonly JournalSeedEntry[]): string {
  return JSON.stringify({
    formatVersion: REPO_FORMAT_VERSION,
    manifest: {
      format_version: REPO_FORMAT_VERSION,
      package: "journal",
      version: "1",
      title: "日记",
      author: "__heurams__",
      desc: "按日回顾的私人记录",
    },
    typedef: {
      common: {
        delimiter: "/",
        puzzles: {
          DiaryRecall: {
            __origin__: "recognition",
            primary: 'lisp:(get payload "prompt")',
            secondary: [],
            top_dim: ['lisp:(get payload "date")'],
            __hint__: 'lisp:(get payload "body")',
          },
        },
      },
    },
    // 调度阶段是内核固定的三层队列（quick_review / recognition /
    // final_review）：日记只做一次自评回顾，所以前两层各一次、总体复习留空。
    schedule: {
      schedule: ["quick_review", "recognition", "final_review"],
      routes: {
        quick_review: [["DiaryRecall", "1.0"]],
        recognition: [["DiaryRecall", "1.0"]],
        final_review: [],
      },
      annotation: {
        quick_review: "回顾旧日记",
        recognition: "新日记",
        final_review: "总结",
      },
    },
    payload: entries.map((entry) => ({
      ident: entry.ident,
      data: {
        date: entry.date,
        title: entry.title,
        prompt: entry.date + " · " + entry.title,
        body: entry.body,
      },
    })),
    puzzles: [],
  });
}

Deno.test("bridge: sealRepo 盖指纹后可建会话、自评评级并回写 algodata", () => {
  const contentJson = journalRepoContent([
    {
      ident: "diary/2026-11-20/001",
      date: "2026-11-20",
      title: "傍晚散步",
      body: "沿河走了四十分钟，风很凉。",
    },
  ]);
  const sealed = parse(bridge.sealRepo(contentJson));
  assertEquals(sealed["ok"], true);
  const sealedData = sealed["data"] as Record<string, unknown>;
  const snapshotJson = sealedData["snapshot"] as string;
  const contentHash = sealedData["contentHash"] as string;
  assert(contentHash.startsWith("sha256:"));

  // 同一份内容：inspectRepo（强制重算）必须得到同一个指纹
  const inspected = parse(bridge.inspectRepo(snapshotJson));
  assertEquals(inspected["ok"], true);
  assertEquals(
    (inspected["data"] as Record<string, unknown>)["contentHash"],
    contentHash,
  );

  // 建会话 → 题面是 recognition 自评题型，提示内容来自 payload
  const created = parse(
    bridge.createSession(snapshotJson, CONFIG, null, null, "journal-seed"),
  );
  assertEquals(created["ok"], true);
  const createdData = created["data"] as Record<string, unknown>;
  const handle = createdData["handle"] as string;
  const state = createdData["state"] as Record<string, unknown>;
  const instance = state["instance"] as Record<string, unknown>;
  assertEquals(instance["kind"], "recognition");
  const viewJson = JSON.stringify(instance["view"]);
  assert(viewJson.includes("self-rate"));
  assert(viewJson.includes("2026-11-20"));
  assert(viewJson.includes("傍晚散步"));
  assert(viewJson.includes("沿河走了四十分钟"));

  // 自评：rating 直接进算法（SRS），round 结束时写回 algodata
  const submitted = parse(
    bridge.submit(handle, JSON.stringify({ mode: "self", rating: 5 })),
  );
  assertEquals(submitted["ok"], true);
  const outcome = (submitted["data"] as Record<string, unknown>)[
    "outcome"
  ] as Record<string, unknown>;
  assertEquals(outcome["rating"], 5);
  assertEquals(outcome["correct"], null);

  const snapshot = parse(bridge.snapshot(handle))["data"] as Record<
    string,
    unknown
  >;
  const algodataJson = snapshot["algodata"] as string;
  assert(algodataJson.includes("diary/2026-11-20/001"));
  const algodata = JSON.parse(algodataJson) as Array<[string, unknown]>;
  assertEquals(algodata.length, 1);
  assertEquals(algodata[0][0], "diary/2026-11-20/001");
  bridge.dispose(handle);
});

Deno.test("bridge: sealRepo 拒绝非法内容，并忽略输入里的 algodata/contentHash", () => {
  // 缺 published 内容字段 → BAD_REPO
  const missing = parse(
    bridge.sealRepo(
      JSON.stringify({
        formatVersion: REPO_FORMAT_VERSION,
        manifest: {},
        typedef: {},
        schedule: {},
      }),
    ),
  );
  assertEquals(missing["ok"], false);
  assertEquals(
    (missing["error"] as Record<string, unknown>)["code"],
    "BAD_REPO",
  );

  // 输入里夹带 algodata / contentHash：一律忽略，指纹与干净内容一致
  const entries: JournalSeedEntry[] = [
    {
      ident: "diary/2026-11-21/001",
      date: "2026-11-21",
      title: "图书馆",
      body: "借了两本书。",
    },
  ];
  const clean = parse(bridge.sealRepo(journalRepoContent(entries)));
  const pollutedValue = JSON.parse(journalRepoContent(entries)) as Record<
    string,
    unknown
  >;
  pollutedValue["algodata"] = [["ghost", { is_activated: 1 }]];
  pollutedValue["contentHash"] = "sha256:" + "0".repeat(64);
  const polluted = parse(bridge.sealRepo(JSON.stringify(pollutedValue)));
  assertEquals(polluted["ok"], true);
  assertEquals(
    (polluted["data"] as Record<string, unknown>)["contentHash"],
    (clean["data"] as Record<string, unknown>)["contentHash"],
  );
  const pollutedSnapshot = JSON.parse(
    (polluted["data"] as Record<string, unknown>)["snapshot"] as string,
  ) as Record<string, unknown>;
  assertEquals(pollutedSnapshot["algodata"], []);
});

// ---------------------------------------------------------------------------
// inspectRepo：内容包安装前的只读校验（强制重算 contentHash）
// ---------------------------------------------------------------------------

const REPO_PACKAGE_SNAPSHOT = new URL(
  "../../../build/packages/cngk-t-0.1.0-6eda5a6c69e8/repo.snapshot.json",
  import.meta.url,
);

function hasRepoPackageSnapshot(): boolean {
  try {
    return Deno.statSync(REPO_PACKAGE_SNAPSHOT).isFile;
  } catch {
    return false;
  }
}

Deno.test("bridge: inspectRepo 校验合成快照并回显元信息", () => {
  const repoJson = sampleRepoJson();
  const expected = JSON.parse(repoJson) as Record<string, unknown>;
  const response = bridge.inspectRepo(repoJson);
  assertEquals(JSON.parse(response), {
    ok: true,
    data: {
      contentHash: expected["contentHash"],
      formatVersion: REPO_FORMAT_VERSION,
      package: "bridge-test",
      version: "1.0.0",
      title: "bridge test",
      author: null,
      desc: null,
      entryCount: 2,
      puzzleCount: 1,
      materialCount: 0,
      refCount: 0,
    },
  });
  // 输出必须能被 JSON.parse 后原样重编码（不能有 Infinity/NaN 字面量）
  assert(!response.includes("Infinity"));
  assert(!response.includes("NaN"));
  assertEquals(JSON.stringify(JSON.parse(response)), response);
});

Deno.test("bridge: inspectRepo 内容篡改但保留旧 contentHash → BAD_REPO", () => {
  const snapshot = JSON.parse(sampleRepoJson()) as Record<string, unknown>;
  const payload = snapshot["payload"] as Array<Record<string, unknown>>;
  (payload[0]["data"] as Record<string, unknown>)["answer"] = "tampered";
  const response = parse(bridge.inspectRepo(JSON.stringify(snapshot)));
  assertEquals(response["ok"], false);
  assertEquals(
    (response["error"] as Record<string, unknown>)["code"],
    "BAD_REPO",
  );
});

Deno.test("bridge: inspectRepo 非法 manifest / 非对象快照 → BAD_REPO", () => {
  // manifest 缺 package（指纹本身合法，走的是 manifest.package 校验）
  const noPackage = decoder.decode(encodeRepoSnapshot(sealRepoSnapshot({
    formatVersion: REPO_FORMAT_VERSION,
    manifest: { format_version: REPO_FORMAT_VERSION },
    typedef: { common: { delimiter: "/" } },
    schedule: { schedule: [], routes: {} },
    payload: [{ ident: "u/001", data: { content: "alpha" } }],
    puzzles: [],
    algodata: [],
  })));
  const noPackageResponse = parse(bridge.inspectRepo(noPackage));
  assertEquals(noPackageResponse["ok"], false);
  assertEquals(
    (noPackageResponse["error"] as Record<string, unknown>)["code"],
    "BAD_REPO",
  );

  const emptyPackage = JSON.parse(noPackage) as Record<string, unknown>;
  (emptyPackage["manifest"] as Record<string, unknown>)["package"] = "";

  for (
    const repoJson of [
      "{}",
      "null",
      '"not a snapshot"',
      "not json at all",
      JSON.stringify(emptyPackage),
    ]
  ) {
    const response = parse(bridge.inspectRepo(repoJson));
    assertEquals(response["ok"], false, `输入应被拒绝: ${repoJson}`);
    assertEquals(
      (response["error"] as Record<string, unknown>)["code"],
      "BAD_REPO",
    );
  }
});

Deno.test({
  name: "bridge: inspectRepo 校验真实内容包快照",
  ignore: !hasRepoPackageSnapshot(),
  fn() {
    const repoJson = Deno.readTextFileSync(REPO_PACKAGE_SNAPSHOT);
    const response = bridge.inspectRepo(repoJson);
    const parsed = parse(response);
    assertEquals(parsed["ok"], true);
    const data = parsed["data"] as Record<string, unknown>;
    assertEquals(data["formatVersion"], REPO_FORMAT_VERSION);
    assertEquals(data["package"], "cngk-t");
    assertEquals(data["version"], null);
    assertEquals(data["title"], "高考必背古诗文-筛选");
    assertEquals(data["author"], "__heurams__");
    assertEquals(data["desc"], "高考古诗文 60 篇");
    assertEquals(data["entryCount"], 950);
    assertEquals(data["puzzleCount"], 0);
    assertEquals(data["materialCount"], 0);
    assertEquals(data["refCount"], 0);
    assertEquals(
      data["contentHash"],
      "sha256:6eda5a6c69e83e6cc1ff3b47bdead1943b59bba1a821860d52cb3e84b7b9fcc0",
    );
    // 输出保持 JSON 可解析且无特殊数值字面量
    assert(!response.includes("Infinity"));
    assert(!response.includes("NaN"));
    assertEquals(JSON.stringify(JSON.parse(response)), response);
  },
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

Deno.test("bridge: 用其它内容包的会话快照恢复 → BAD_SESSION", () => {
  const created = parse(
    bridge.createSession(sampleRepoJson(), CONFIG, null, null, "seed-hash"),
  );
  const handle =
    (created["data"] as Record<string, unknown>)["handle"] as string;
  const snapshot = parse(bridge.snapshot(handle))["data"] as Record<
    string,
    unknown
  >;
  bridge.dispose(handle);

  // 同结构、答案不同 → 顶层 contentHash 不同；恢复时必须拒绝对不上的存档
  const otherRepo = repoJsonWithAnswers(["hello", "changed-world"]);
  const restored = parse(
    bridge.createSession(
      otherRepo,
      CONFIG,
      snapshot["session"] as string,
      snapshot["algodata"] as string,
      null,
    ),
  );
  assertEquals(restored["ok"], false);
  assertEquals(
    (restored["error"] as Record<string, unknown>)["code"],
    "BAD_SESSION",
  );
});

Deno.test("bridge: 会话快照引用不存在的单元 → BAD_SESSION", () => {
  const repoJson = sampleRepoJson();
  const created = parse(
    bridge.createSession(repoJson, CONFIG, null, null, "seed-missing"),
  );
  const handle =
    (created["data"] as Record<string, unknown>)["handle"] as string;
  const snapshot = parse(bridge.snapshot(handle))["data"] as Record<
    string,
    unknown
  >;
  bridge.dispose(handle);

  const tampered = JSON.parse(
    snapshot["session"] as string,
  ) as Record<string, unknown>;
  tampered["atomIdents"] = ["u/999"];
  const restored = parse(
    bridge.createSession(
      repoJson,
      CONFIG,
      JSON.stringify(tampered),
      snapshot["algodata"] as string,
      null,
    ),
  );
  assertEquals(restored["ok"], false);
  assertEquals(
    (restored["error"] as Record<string, unknown>)["code"],
    "BAD_SESSION",
  );
});

Deno.test("bridge: 谜题定义损坏 → BAD_REPO", () => {
  const response = parse(
    bridge.createSession(repoJsonWithBrokenPuzzle(), CONFIG),
  );
  assertEquals(response["ok"], false);
  assertEquals(
    (response["error"] as Record<string, unknown>)["code"],
    "BAD_REPO",
  );
});

Deno.test("bridge: 提交与 grading.mode 不匹配的交互 → BAD_INTERACTION", () => {
  const created = parse(
    bridge.createSession(sampleRepoJson(), CONFIG, null, null, "seed-mode"),
  );
  const data = created["data"] as Record<string, unknown>;
  const handle = data["handle"] as string;
  const state = data["state"] as Record<string, unknown>;
  const grading = (state["instance"] as Record<string, unknown>)[
    "grading"
  ] as Record<string, unknown>;
  // 提交相反的 mode：内核判分阶段会抛错，桥必须归类为 BAD_INTERACTION
  const badInteraction = String(grading["mode"]) === "self"
    ? JSON.stringify({ mode: "auto", values: {} })
    : JSON.stringify({ mode: "self", rating: 5 });
  const response = parse(bridge.submit(handle, badInteraction));
  assertEquals(response["ok"], false);
  assertEquals(
    (response["error"] as Record<string, unknown>)["code"],
    "BAD_INTERACTION",
  );
  bridge.dispose(handle);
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
// 附带资料（materials）
// ---------------------------------------------------------------------------

/** 带 materials 与各种 ref 写法的仓库（u/003 没有 ref） */
function materialRepoJson(): string {
  const snapshot = sealRepoSnapshot({
    formatVersion: REPO_FORMAT_VERSION,
    manifest: {
      format_version: REPO_FORMAT_VERSION,
      package: "bridge-materials-test",
      version: "1.0.0",
      title: "bridge materials test",
    },
    typedef: {
      common: { delimiter: "/", puzzles: { Typer: "typing" } },
    },
    schedule: {
      schedule: ["recognition"],
      routes: { recognition: [["Typer", 1]] },
    },
    payload: [
      {
        ident: "u/001",
        data: {
          title: "默写",
          prompt: "输入 hello",
          answer: "hello",
          ref: "[1:1~1:2]@教材.txt",
        },
      },
      {
        ident: "u/002",
        data: {
          title: "默写",
          prompt: "输入 world",
          answer: "world",
          ref: {
            material: "笔记.md",
            ranges: ["2:1~2:2"],
            meta: { label: "重点" },
          },
        },
      },
      {
        ident: "u/003",
        data: { title: "默写", prompt: "无引用", answer: "plain" },
      },
    ],
    puzzles: [{
      name: "typing",
      source:
        '(puzzle (column (heading (get payload "title") 1) (text (get payload "prompt") \'secondary) (input "answer" "你的答案") (actions (button "submit" "提交"))) (auto-grade (dict "answer" (get payload "answer")) 4 2))',
    }],
    algodata: [],
    materials: {
      "教材.txt": { mime: "text/plain", text: "第一行\n第二行\n第三行" },
      "笔记.md": {
        mime: "text/markdown",
        text: "# 标题\n正文内容",
        meta: { lang: "zh" },
      },
    },
  });
  return decoder.decode(encodeRepoSnapshot(snapshot));
}

Deno.test("bridge: materialIndex 返回材料与有效 refs", () => {
  const raw = bridge.materialIndex(materialRepoJson());
  const response = parse(raw);
  assertEquals(response["ok"], true);
  const data = response["data"] as Record<string, unknown>;

  assertEquals(data["materials"], [
    {
      name: "教材.txt",
      mime: "text/plain",
      size: materialTextByteSize("第一行\n第二行\n第三行"),
    },
    {
      name: "笔记.md",
      mime: "text/markdown",
      size: materialTextByteSize("# 标题\n正文内容"),
      meta: { lang: "zh" },
    },
  ]);

  const units = data["units"] as Array<Record<string, unknown>>;
  assertEquals(units.map((unit) => unit["ident"]), ["u/001", "u/002"]);
  const firstRefs = units[0]["refs"] as Array<Record<string, unknown>>;
  assertEquals(firstRefs[0]["material"], "教材.txt");
  assertEquals((firstRefs[0]["ranges"] as unknown[])[0], {
    start: { line: 1, column: 1 },
    end: { line: 1, column: 2 },
    startOffset: 0,
    endOffset: 1,
  });
  const secondRefs = units[1]["refs"] as Array<Record<string, unknown>>;
  assertEquals(secondRefs[0]["meta"], { label: "重点" });
  assertEquals(data["warnings"], []);

  // 输出必须是普通 JSON（Dart 直接 parse）
  assert(!raw.includes("Infinity"));
  assert(!raw.includes("NaN"));
  assertEquals(JSON.stringify(JSON.parse(raw)), raw);
});

Deno.test("bridge: materialIndex 跳过坏 ref 并给出 warnings", () => {
  const snapshot = sealRepoSnapshot({
    formatVersion: REPO_FORMAT_VERSION,
    manifest: { format_version: REPO_FORMAT_VERSION, package: "bad-refs" },
    typedef: { common: { delimiter: "/" } },
    schedule: { schedule: [], routes: {} },
    payload: [
      {
        ident: "u/001",
        data: { content: "越界", ref: "[99:1~99:2]@教材.txt" },
      },
      {
        ident: "u/002",
        data: { content: "缺材料", ref: "[1:1~1:2]@缺失.txt" },
      },
      {
        ident: "u/003",
        data: { content: "合法", ref: "[1:1~1:2]@教材.txt" },
      },
      { ident: "u/004", data: { content: "形状非法", ref: 42 } },
    ],
    puzzles: [],
    algodata: [],
    materials: {
      "教材.txt": { mime: "text/plain", text: "第一行\n第二行" },
    },
  });
  const repoJson = decoder.decode(encodeRepoSnapshot(snapshot));

  const response = parse(bridge.materialIndex(repoJson));
  assertEquals(response["ok"], true);
  const data = response["data"] as Record<string, unknown>;
  assertEquals(
    (data["units"] as Array<Record<string, unknown>>).map((unit) =>
      unit["ident"]
    ),
    ["u/003"],
  );
  const warnings = data["warnings"] as string[];
  assertEquals(warnings.length, 3);
  assert(warnings[0].startsWith("unit u/001"));
  assert(warnings[1].startsWith("unit u/002"));
  assert(warnings[2].startsWith("unit u/004"));

  // 坏 ref 也不影响会话创建（运行时容错）
  const created = parse(bridge.createSession(repoJson, CONFIG));
  assertEquals(created["ok"], true);
  bridge.dispose(
    (created["data"] as Record<string, unknown>)["handle"] as string,
  );
});

Deno.test("bridge: materialText 返回全文/meta，错误走 BAD_REPO", () => {
  const repoJson = materialRepoJson();
  const text = parse(bridge.materialText(repoJson, "教材.txt"));
  assertEquals(text["ok"], true);
  assertEquals(text["data"], {
    name: "教材.txt",
    mime: "text/plain",
    text: "第一行\n第二行\n第三行",
  });

  const withMeta = parse(bridge.materialText(repoJson, "笔记.md"));
  assertEquals(withMeta["data"], {
    name: "笔记.md",
    mime: "text/markdown",
    text: "# 标题\n正文内容",
    meta: { lang: "zh" },
  });

  for (
    const [repo, name] of [
      [repoJson, "缺失.txt"],
      [repoJson, ""],
      ["{}", "教材.txt"],
    ] as const
  ) {
    const response = parse(bridge.materialText(repo, name));
    assertEquals(response["ok"], false, "应失败: " + name);
    assertEquals(
      (response["error"] as Record<string, unknown>)["code"],
      "BAD_REPO",
    );
  }
});

Deno.test("bridge: state.materials 返回当前原子 refs（无则空数组）", () => {
  const repoJson = materialRepoJson();
  const created = parse(
    bridge.createSession(repoJson, CONFIG, null, null, "s"),
  );
  const data = created["data"] as Record<string, unknown>;
  const handle = data["handle"] as string;
  const state = data["state"] as Record<string, unknown>;
  const materials = state["materials"] as Array<Record<string, unknown>>;
  assert(Array.isArray(materials));
  assertEquals(materials.length, 1);
  assertEquals(materials[0]["material"], "教材.txt");
  assertEquals(
    (materials[0]["ranges"] as Array<Record<string, unknown>>)[0]["start"],
    { line: 1, column: 1 },
  );

  // state 接口同样带 materials
  const latest = parse(bridge.state(handle))["data"] as Record<string, unknown>;
  assertEquals(latest["materials"], materials);
  bridge.dispose(handle);

  // 没有 materials 的仓库：state.materials 为 []
  const plain = parse(
    bridge.createSession(sampleRepoJson(), CONFIG, null, null, "s"),
  );
  const plainState = (plain["data"] as Record<string, unknown>)[
    "state"
  ] as Record<string, unknown>;
  assertEquals(plainState["materials"], []);
  bridge.dispose(
    (plain["data"] as Record<string, unknown>)["handle"] as string,
  );
});

Deno.test("bridge: inspectRepo 统计 materialCount/refCount 并严格校验 ref", () => {
  const repoJson = materialRepoJson();
  const response = parse(bridge.inspectRepo(repoJson));
  assertEquals(response["ok"], true);
  const data = response["data"] as Record<string, unknown>;
  assertEquals(data["materialCount"], 2);
  assertEquals(data["refCount"], 2);
  assertEquals(data["entryCount"], 3);

  // 坏 ref（越界）→ BAD_REPO
  const outOfRange = JSON.parse(repoJson) as Record<string, unknown>;
  const payload = outOfRange["payload"] as Array<Record<string, unknown>>;
  (payload[0]["data"] as Record<string, unknown>)["ref"] =
    "[99:1~99:2]@教材.txt";
  const outOfRangeResponse = parse(
    bridge.inspectRepo(JSON.stringify(outOfRange)),
  );
  assertEquals(outOfRangeResponse["ok"], false);
  assertEquals(
    (outOfRangeResponse["error"] as Record<string, unknown>)["code"],
    "BAD_REPO",
  );

  // 缺材料 → BAD_REPO
  const missing = JSON.parse(repoJson) as Record<string, unknown>;
  const missingPayload = missing["payload"] as Array<Record<string, unknown>>;
  (missingPayload[0]["data"] as Record<string, unknown>)["ref"] =
    "[1:1~1:2]@缺失.txt";
  assertEquals(parse(bridge.inspectRepo(JSON.stringify(missing)))["ok"], false);

  // 超大材料 → BAD_REPO（materials 结构校验先于 contentHash）
  const huge = JSON.parse(repoJson) as Record<string, unknown>;
  const materials = huge["materials"] as Record<
    string,
    Record<string, unknown>
  >;
  materials["教材.txt"]["text"] = "a".repeat(2 * 1024 * 1024 + 1);
  const hugeResponse = parse(bridge.inspectRepo(JSON.stringify(huge)));
  assertEquals(hugeResponse["ok"], false);
  assertEquals(
    (hugeResponse["error"] as Record<string, unknown>)["code"],
    "BAD_REPO",
  );
});

Deno.test({
  name: "bridge: materialIndex 兼容无 materials 的真实内容包",
  ignore: !hasRepoPackageSnapshot(),
  fn() {
    const repoJson = Deno.readTextFileSync(REPO_PACKAGE_SNAPSHOT);
    const response = parse(bridge.materialIndex(repoJson));
    assertEquals(response["ok"], true);
    assertEquals(response["data"], {
      materials: [],
      units: [],
      warnings: [],
    });
    const text = parse(bridge.materialText(repoJson, "教材.txt"));
    assertEquals(text["ok"], false);
    assertEquals(
      (text["error"] as Record<string, unknown>)["code"],
      "BAD_REPO",
    );
  },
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
  // entriesTotal 是截断前的全量条目数（ISS-024）。
  assertEquals(data["entriesTotal"], 4);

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
