/**
 * Flutter/QuickJS 内核桥测试
 *
 * 直接 import bridge/main.ts 的副作用（挂 globalThis.HeurAMS），用合成 v2 快照
 * 验证：plan、createSession、submit、snapshot、restore、reset、dispose、错误 envelope。
 * @module
 */

import { assert, assertEquals } from "@std/assert";

// 副作用：注册 globalThis.HeurAMS
import "./main.ts";

import { jsonCodec } from "../core/mod.ts";
import { encodeRepoSnapshot, sealRepoSnapshot } from "../repo/snapshot.ts";
import { REPO_FORMAT_VERSION } from "../repo/types.ts";

interface Bridge {
  protocolVersion: number;
  plan(
    repoJson: string,
    configJson?: string | null,
    algodataJson?: string | null,
  ): string;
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
const encoder = new TextEncoder();
const decoder = new TextDecoder();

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
