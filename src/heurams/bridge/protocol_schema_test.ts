/**
 * 桥协议 schema 一致性测试
 *
 * 验证 protocol_schema.ts 是唯一源：
 * - 加载 bridge/main.ts 后 globalThis.HeurAMS 的方法集合 / 字段 / 错误码必须与
 *   schema 完全一致（多一个或少一个都失败）；
 * - 用真实合成内容包核对 state / plan / PuzzleInstance 字段清单；
 * - 代表性失败 envelope 的错误码都落在 schema 清单内；
 * - canonical JSON 与 schema hash 稳定、可独立复算。
 *
 * @module
 */

import { assert, assertEquals, assertThrows } from "@std/assert";

import { encodeRepoSnapshot, sealRepoSnapshot } from "../repo/snapshot.ts";
import { REPO_FORMAT_VERSION } from "../repo/types.ts";

// 固定调试 API 开/关（release 环境变量不应该影响协议测试），再加载桥。
const flags = globalThis as unknown as Record<string, unknown>;
flags.HEURAMS_DEBUG_API = true;
delete flags.HEURAMS_RELEASE;
// 副作用：注册 globalThis.HeurAMS
await import("./main.ts");

import {
  BRIDGE_ERROR,
  BRIDGE_ERROR_CODES,
  BRIDGE_PROTOCOL_SCHEMA,
  BRIDGE_PROTOCOL_VERSION,
  BridgeProtocolSchemaError,
  bridgeProtocolSchemaHash,
  canonicalBridgeProtocolSchemaJson,
  validateBridgeProtocolSchema,
} from "./protocol_schema.ts";

interface BridgeApi {
  readonly protocolVersion: number;
  readonly version: string;
  readonly core: string;
  readonly errorCodes: readonly string[];
  plan(repoJson: string, configJson?: string | null): string;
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
  lispiteEval(source: string): string;
  debugEval(source: string): string;
}

const bridge = (globalThis as unknown as { HeurAMS: BridgeApi }).HeurAMS;
const bridgeKeys = bridge as unknown as Record<string, unknown>;

function functionNames(): string[] {
  return Object.keys(bridgeKeys).filter((key) =>
    typeof bridgeKeys[key] === "function"
  ).sort();
}

function fieldNames(): string[] {
  return Object.keys(bridgeKeys).filter((key) =>
    typeof bridgeKeys[key] !== "function"
  ).sort();
}

function parse<T>(raw: string): T {
  return JSON.parse(raw) as T;
}

interface Envelope {
  readonly ok?: boolean;
  readonly data?: Record<string, unknown>;
  readonly error?: { code?: string; message?: string };
}

/** 失败 envelope 的错误码；成功时断言失败（测试辅助）。 */
function errorCodeOf(raw: string): string {
  const envelope = parse<Envelope>(raw);
  assertEquals(envelope.ok, false, "期望失败 envelope: " + raw);
  const code = envelope.error?.code;
  assert(typeof code === "string" && code.length > 0, "缺少 error.code");
  return code;
}

/** 合成一份最小合法内容包（与 bridge_test.ts 同构）。 */
function sampleRepoJson(): string {
  const snapshot = sealRepoSnapshot({
    formatVersion: REPO_FORMAT_VERSION,
    manifest: {
      format_version: REPO_FORMAT_VERSION,
      package: "protocol-schema-test",
      version: "1.0.0",
      title: "protocol schema test",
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
  return new TextDecoder().decode(encodeRepoSnapshot(snapshot));
}

const CONFIG = JSON.stringify({
  version: 1,
  algorithm: "SM-2",
  scheduledNew: 1,
  puzzleDefaults: {},
});

Deno.test("schema: 协议版本与 bridge 字段和 schema 完全一致", () => {
  assertEquals(BRIDGE_PROTOCOL_VERSION, BRIDGE_PROTOCOL_SCHEMA.protocolVersion);
  assertEquals(bridge.protocolVersion, BRIDGE_PROTOCOL_VERSION);
  assertEquals(
    fieldNames(),
    BRIDGE_PROTOCOL_SCHEMA.bridgeFields.map((field) => field.name).sort(),
  );
});

Deno.test("schema: HeurAMS 方法集合与 schema 完全一致（多/少都失败）", () => {
  assertEquals(
    functionNames(),
    BRIDGE_PROTOCOL_SCHEMA.methods.map((method) => method.name).sort(),
  );
  for (const method of BRIDGE_PROTOCOL_SCHEMA.methods) {
    const fn = bridgeKeys[method.name];
    assert(typeof fn === "function", method.name + " 不是函数");
    // TS 的可选参数在运行期仍是形参，因此 Function.length = 声明参数个数。
    assertEquals(
      (fn as (...args: unknown[]) => unknown).length,
      method.params.length,
      method.name + " 的参数个数与 schema 不一致",
    );
  }
});

Deno.test("schema: 错误码常量与 schema 完全一致", () => {
  const codes = BRIDGE_ERROR_CODES.map((entry) => entry.code);
  assertEquals([...bridge.errorCodes], codes);
  assertEquals(Object.values(BRIDGE_ERROR), codes);
  assertEquals(
    BRIDGE_PROTOCOL_SCHEMA.errorCodes.map((entry) => entry.code),
    codes,
  );
  assertEquals(new Set(codes).size, codes.length, "错误码不能重复");
  for (const code of codes) {
    assert(
      /^[A-Z][A-Z0-9_]*$/.test(code),
      "错误码必须是稳定的大写蛇形: " + code,
    );
  }
});

Deno.test("schema: validateBridgeProtocolSchema 拒绝非法 schema", () => {
  const valid = parse<Record<string, unknown>>(
    canonicalBridgeProtocolSchemaJson(),
  );
  // canonical JSON 应该能原样通过校验（自洽）。
  assertEquals(validateBridgeProtocolSchema(valid) as unknown, valid);

  const invalidCases: Array<
    [string, (schema: Record<string, unknown>) => void]
  > = [
    ["protocolVersion 非正整数", (schema) => {
      schema.protocolVersion = 0;
    }],
    ["方法重复", (schema) => {
      const methods = schema.methods as Array<Record<string, unknown>>;
      methods.push({ ...methods[0] });
    }],
    ["错误码重复", (schema) => {
      const errorCodes = schema.errorCodes as Array<Record<string, unknown>>;
      errorCodes.push({ ...errorCodes[0] });
    }],
    ["错误码格式非法", (schema) => {
      const errorCodes = schema.errorCodes as Array<Record<string, unknown>>;
      errorCodes[0] = { ...errorCodes[0], code: "bad-code" };
    }],
    ["方法名格式非法", (schema) => {
      const methods = schema.methods as Array<Record<string, unknown>>;
      methods[0] = { ...methods[0], name: "Plan" };
    }],
    ["参数重复", (schema) => {
      const methods = schema.methods as Array<Record<string, unknown>>;
      methods[0] = {
        ...methods[0],
        params: [
          { name: "repoJson", type: "string", optional: false },
          { name: "repoJson", type: "string", optional: false },
        ],
      };
    }],
    ["缺少 methods", (schema) => {
      delete schema.methods;
    }],
  ];
  for (const [label, mutate] of invalidCases) {
    const broken = parse<Record<string, unknown>>(JSON.stringify(valid));
    mutate(broken);
    assertThrows(
      () => validateBridgeProtocolSchema(broken),
      BridgeProtocolSchemaError,
      undefined,
      "应该拒绝: " + label,
    );
  }
});

Deno.test("schema: canonical JSON / schema hash 稳定且可独立复算", async () => {
  const first = canonicalBridgeProtocolSchemaJson();
  const second = canonicalBridgeProtocolSchemaJson();
  assertEquals(first, second);
  assertEquals(
    JSON.parse(first),
    JSON.parse(second),
    "hash 输入必须是可解析的 JSON",
  );

  const hash = await bridgeProtocolSchemaHash();
  assertEquals(hash, await bridgeProtocolSchemaHash());
  assert(/^sha256:[0-9a-f]{64}$/.test(hash), "hash 格式应为 sha256:<hex>");

  // 独立复算：对 canonical JSON 字节做 SHA-256。
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(first),
  );
  const expected = "sha256:" + Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  assertEquals(hash, expected);
});

Deno.test("schema: 真实会话的 state / plan / PuzzleInstance 字段与 schema 一致", () => {
  const repoJson = sampleRepoJson();
  const created = parse<Envelope & { data: Record<string, unknown> }>(
    bridge.createSession(repoJson, CONFIG, null, null, "schema-seed"),
  );
  assertEquals(created.ok, true);
  const data = created.data;
  const state = data["state"] as Record<string, unknown>;
  assertEquals(
    Object.keys(state).sort(),
    BRIDGE_PROTOCOL_SCHEMA.stateFields.map((field) => field.name).sort(),
  );
  const plan = state["plan"] as Record<string, unknown>;
  assertEquals(
    Object.keys(plan).sort(),
    BRIDGE_PROTOCOL_SCHEMA.planFields.map((field) => field.name).sort(),
  );
  const instance = state["instance"] as Record<string, unknown>;
  assert(
    instance !== null && typeof instance === "object",
    "首题应有 PuzzleInstance",
  );
  assertEquals(
    Object.keys(instance).sort(),
    BRIDGE_PROTOCOL_SCHEMA.puzzleFields.map((field) => field.name).sort(),
  );
  // 使用后释放，避免测试间相互影响。
  const dispose = bridge as unknown as Record<string, unknown>;
  if (typeof dispose.dispose === "function") {
    (dispose.dispose as (handle: string) => string)(data["handle"] as string);
  }
});

Deno.test("schema: 代表性失败 envelope 的错误码都在 schema 清单内", () => {
  const repoJson = sampleRepoJson();
  const created = parse<Envelope & { data: Record<string, unknown> }>(
    bridge.createSession(repoJson, CONFIG),
  );
  const handle = created.data["handle"] as string;
  const known = new Set(BRIDGE_ERROR_CODES.map((entry) => entry.code));

  const cases: Array<[string, () => string]> = [
    ["BAD_CONFIG", () => bridge.createSession(repoJson, "{bad json")],
    ["BAD_REPO", () => bridge.plan("not a snapshot")],
    [
      "BAD_ALGODATA",
      () => bridge.createSession(repoJson, CONFIG, null, "not-json"),
    ],
    ["BAD_SESSION", () => bridge.createSession(repoJson, CONFIG, "{}")],
    ["BAD_INTERACTION", () => bridge.submit(handle, "not-json")],
    ["BAD_RATING", () => bridge.debugRate(handle, 9)],
    ["NO_SESSION", () => bridge.state("missing-handle")],
    ["JS_EVAL_ERROR", () => bridge.debugEval("throw new Error('boom')")],
    ["LISP_ERROR", () => bridge.lispiteEval("(")],
    ["LISP_REPL_COMMAND", () => bridge.lispiteEval(":no-such-command")],
  ];
  for (const [expected, call] of cases) {
    const code = errorCodeOf(call());
    assertEquals(code, expected);
    assert(known.has(code), code + " 不在 schema.errorCodes 内");
  }
});
