/**
 * KiriMemo / Flutter 内核桥（编译为单文件 JS）
 *
 * 这个入口不导出任何 ES module 符号，只把同步 API 挂到 `globalThis.HeurAMS`，
 * 因此 `deno bundle` 产物可以直接被 QuickJS（flutter_js）`eval`，也可以被浏览器
 * `<script>` 加载。所有跨语言数据都用 JSON 字符串传递，避免 Dart/JS 数值/对象
 * 序列化差异。
 *
 * 协议版本：1
 * 方法均为同步函数；返回统一 envelope：
 *   成功: {"ok":true,"data":...}
 *   失败: {"ok":false,"error":{"code":"...","message":"..."}}
 *
 * 会话生命周期：createSession → (submit / debugRate / state / snapshot) →
 * resetSession / dispose。Dart 侧负责把 snapshot + algodata 持久化到本地存储，
 * 下次启动 createSession 时传回。
 *
 * 不依赖 Deno API、文件系统或网络；内容快照与用户状态全部由宿主传入。
 * @module
 */

import "./polyfills.ts";
import { jsonCodec, type JsonObject, type JsonValue } from "../core/mod.ts";
import {
  DEFAULT_LEARNING_CONFIG,
  type LearningConfig,
  parseLearningConfig,
  resolveSelectionOptions,
} from "../config/mod.ts";
import { LearningMachine } from "../machine/mod.ts";
import { selectAtoms, type SelectionOptions } from "../machine/selection.ts";
import {
  assertStoredSession,
  createStoredSession,
  type StoredSession,
} from "../machine/session_store.ts";
import { createDefaultAlgorithmRegistry } from "../models/algorithms/mod.ts";
import {
  type Clock,
  createLispiteExpander,
  type Rating,
} from "../models/particles/mod.ts";
import { PuzzleLibrary } from "../puzzles/library.ts";
import { createSeed } from "../puzzles/rng.ts";
import { atomsFromRepo } from "../repo/assemble.ts";
import { decodeRepoSnapshot, encodeRepoSnapshot } from "../repo/snapshot.ts";
import { assertRepoIdentity } from "../repo/session.ts";
import {
  type AlgodataEntry,
  RepoError,
  type RepoSnapshot,
} from "../repo/types.ts";
import { assertRepoSnapshot } from "../repo/snapshot.ts";

/** 桥协议版本；协议有破坏性变更时 +1 */
const BRIDGE_PROTOCOL_VERSION = 1;

const clock: Clock = {
  timestamp: () => Date.now() / 1000,
  daystamp: () => Math.floor(Date.now() / 86_400_000),
};

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

interface RunningSession {
  repo: RepoSnapshot;
  config: LearningConfig;
  session: {
    repo: RepoSnapshot;
    atoms: ReturnType<typeof atomsFromRepo>;
    machine: LearningMachine;
  };
}

const sessions = new Map<string, RunningSession>();
let nextHandle = 1;

class BridgeError extends Error {
  readonly code: string;

  constructor(code: string, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "BridgeError";
    this.code = code;
  }
}

function ok(data: unknown): string {
  return JSON.stringify({ ok: true, data });
}

function fail(error: unknown): string {
  if (error instanceof BridgeError) {
    return JSON.stringify({
      ok: false,
      error: { code: error.code, message: error.message },
    });
  }
  const message = error instanceof Error ? error.message : String(error);
  return JSON.stringify({
    ok: false,
    error: { code: "CORE_ERROR", message },
  });
}

function wrap(fn: () => string): string {
  try {
    return fn();
  } catch (error) {
    return fail(error);
  }
}

function parseConfig(configJson: string | null | undefined): LearningConfig {
  if (configJson === null || configJson === undefined || configJson === "") {
    return DEFAULT_LEARNING_CONFIG;
  }
  let value: unknown;
  try {
    value = JSON.parse(configJson);
  } catch (cause) {
    throw new BridgeError("BAD_CONFIG", "config 不是合法 JSON", { cause });
  }
  try {
    return parseLearningConfig(value);
  } catch (cause) {
    throw new BridgeError(
      "BAD_CONFIG",
      cause instanceof Error ? cause.message : String(cause),
      { cause },
    );
  }
}

function decodeSnapshot(repoJson: string): RepoSnapshot {
  if (typeof repoJson !== "string" || repoJson.length === 0) {
    throw new BridgeError("BAD_REPO", "缺少 repo snapshot JSON");
  }
  try {
    return decodeRepoSnapshot(encoder.encode(repoJson));
  } catch (cause) {
    throw new BridgeError(
      "BAD_REPO",
      cause instanceof Error ? cause.message : String(cause),
      { cause },
    );
  }
}

function decodeAlgodata(
  algodataJson: string | null | undefined,
): AlgodataEntry[] | null {
  if (
    algodataJson === null || algodataJson === undefined || algodataJson === ""
  ) {
    return null;
  }
  try {
    const value = jsonCodec.decode(encoder.encode(algodataJson));
    if (!Array.isArray(value)) {
      throw new Error("algodata 必须是数组");
    }
    return value as AlgodataEntry[];
  } catch (cause) {
    throw new BridgeError(
      "BAD_ALGODATA",
      cause instanceof Error ? cause.message : String(cause),
      { cause },
    );
  }
}

function assemblyOptions(config: LearningConfig) {
  return {
    algorithm: createDefaultAlgorithmRegistry().require(config.algorithm),
    clock,
    expander: createLispiteExpander(),
    puzzleDefaults: config.puzzleDefaults as JsonObject,
    random: Math.random,
  };
}

function selectionOptions(config: LearningConfig): SelectionOptions {
  return resolveSelectionOptions(config);
}

function startSession(
  repo: RepoSnapshot,
  config: LearningConfig,
  seed?: string,
) {
  const options = assemblyOptions(config);
  const allAtoms = atomsFromRepo(repo, options);
  const selected = selectAtoms(allAtoms, selectionOptions(config)).selected;
  const machine = LearningMachine.create(selected, {
    random: Math.random,
    contentHash: repo.contentHash,
    seed: seed ?? createSeed(),
    puzzles: PuzzleLibrary.fromSources(repo.puzzles),
    puzzleDefaults: config.puzzleDefaults,
  });
  return { repo, atoms: selected, machine };
}

function restoreSession(
  repo: RepoSnapshot,
  config: LearningConfig,
  sessionJson: string,
) {
  let stored: StoredSession;
  try {
    const value = jsonCodec.decode(encoder.encode(sessionJson));
    assertStoredSession(value);
    stored = value;
  } catch (cause) {
    throw new BridgeError(
      "BAD_SESSION",
      cause instanceof Error ? cause.message : String(cause),
      { cause },
    );
  }
  assertRepoIdentity(stored.machine, repo);

  const options = assemblyOptions(config);
  const allAtoms = atomsFromRepo(repo, options);
  const byIdent = new Map(allAtoms.map((atom) => [atom.ident, atom]));
  const atoms = stored.atomIdents.map((ident) => {
    const atom = byIdent.get(ident);
    if (atom === undefined) {
      throw new BridgeError(
        "SESSION_ATOM_MISSING",
        `会话引用的原子不存在: ${ident}`,
      );
    }
    return atom;
  });
  const machine = LearningMachine.fromSnapshot(
    stored.machine,
    new Map(atoms.map((atom) => [atom.ident, atom])),
    {
      random: Math.random,
      puzzles: PuzzleLibrary.fromSources(repo.puzzles),
      puzzleDefaults: config.puzzleDefaults,
    },
  );
  return { repo, atoms, machine };
}

function planOf(repo: RepoSnapshot, config: LearningConfig) {
  const allAtoms = atomsFromRepo(repo, assemblyOptions(config));
  const selection = selectAtoms(allAtoms, selectionOptions(config));
  return {
    algorithm: config.algorithm,
    scheduledNew: config.scheduledNew,
    totalItems: allAtoms.length,
    activatedItems: selection.due.length + selection.notDue.length,
    freshItems: selection.fresh.length,
    dueItems: selection.due.length,
    newItems: Math.min(selection.fresh.length, config.scheduledNew),
    selectedItems: selection.selected.length,
  };
}

function stateOf(running: RunningSession): JsonObject {
  const machine = running.session.machine;
  return {
    instance: machine.puzzle as unknown as JsonValue,
    finished: machine.isFinished,
    atom: machine.atom?.ident ?? null,
    phase: machine.progress.processionName ?? machine.state,
    puzzleIndex: machine.progress.puzzleIndex,
    puzzleCount: machine.progress.puzzleCount,
    plan: planOf(running.repo, running.config) as unknown as JsonValue,
  };
}

function handleFor(): string {
  return `h${nextHandle++}`;
}

function requireSession(handle: string): RunningSession {
  const running = sessions.get(handle);
  if (running === undefined) {
    throw new BridgeError("NO_SESSION", `未知会话 handle: ${handle}`);
  }
  return running;
}

function createSessionInternal(
  repoJson: string,
  configJson: string | null | undefined,
  sessionJson: string | null | undefined,
  algodataJson: string | null | undefined,
  seed: string | null | undefined,
): string {
  const config = parseConfig(configJson);
  const repo = decodeSnapshot(repoJson);
  const algodata = decodeAlgodata(algodataJson);
  if (algodata !== null) {
    repo.algodata = algodata;
    assertRepoSnapshot(repo);
  }

  const session = sessionJson === null || sessionJson === undefined ||
      sessionJson === ""
    ? startSession(repo, config, seed ?? undefined)
    : restoreSession(repo, config, sessionJson);

  const handle = handleFor();
  const running: RunningSession = { repo, config, session };
  sessions.set(handle, running);
  return ok({
    handle,
    protocolVersion: BRIDGE_PROTOCOL_VERSION,
    state: stateOf(running),
    plan: planOf(repo, config),
  });
}

function getPlan(
  repoJson: string,
  configJson: string | null | undefined,
  algodataJson: string | null | undefined,
): string {
  const config = parseConfig(configJson);
  const repo = decodeSnapshot(repoJson);
  const algodata = decodeAlgodata(algodataJson);
  if (algodata !== null) {
    repo.algodata = algodata;
    assertRepoSnapshot(repo);
  }
  return ok(planOf(repo, config));
}

function validateRating(value: unknown): Rating {
  if (
    typeof value !== "number" || !Number.isInteger(value) || value < 0 ||
    value > 5
  ) {
    throw new BridgeError("BAD_RATING", "rating 必须是 0–5 的整数");
  }
  return value as Rating;
}

function submitInternal(handle: string, interactionJson: string): string {
  const running = requireSession(handle);
  let interaction: JsonValue;
  try {
    interaction = jsonCodec.decode(encoder.encode(interactionJson));
  } catch (cause) {
    throw new BridgeError("BAD_INTERACTION", "interaction 不是合法 JSON", {
      cause,
    });
  }
  const outcome = running.session.machine.reportInteraction(
    interaction as never,
  );
  return ok({
    outcome,
    state: stateOf(running),
    algodata: decoder.decode(
      jsonCodec.encode(running.repo.algodata as never),
    ),
  });
}

function debugRateInternal(handle: string, ratingValue: unknown): string {
  const running = requireSession(handle);
  const rating = validateRating(ratingValue);
  running.session.machine.report(rating);
  return ok({
    rating,
    state: stateOf(running),
    algodata: decoder.decode(
      jsonCodec.encode(running.repo.algodata as never),
    ),
  });
}

function snapshotInternal(handle: string): string {
  const running = requireSession(handle);
  const stored = createStoredSession(
    running.session.machine.snapshot(),
    running.session.atoms.map((atom) => atom.ident),
  );
  const sessionBytes = jsonCodec.encode(stored as unknown as JsonValue);
  const algodataBytes = jsonCodec.encode(
    running.repo.algodata as unknown as JsonValue,
  );
  return ok({
    // session 用 jsonCodec 文本：Infinity/NaN 可保真，宿主原样存储/传回。
    session: decoder.decode(sessionBytes),
    algodata: decoder.decode(algodataBytes),
  });
}

function resetInternal(handle: string): string {
  const running = requireSession(handle);
  const session = startSession(running.repo, running.config);
  running.session = session;
  return ok({
    handle,
    state: stateOf(running),
    plan: planOf(running.repo, running.config),
  });
}

/** 挂到 globalThis 的同步桥 API */
const bridge = {
  protocolVersion: BRIDGE_PROTOCOL_VERSION,
  core: "heurams-core",
  plan(
    repoJson: string,
    configJson?: string | null,
    algodataJson?: string | null,
  ): string {
    return wrap(() => getPlan(repoJson, configJson, algodataJson));
  },
  createSession(
    repoJson: string,
    configJson?: string | null,
    sessionJson?: string | null,
    algodataJson?: string | null,
    seed?: string | null,
  ): string {
    return wrap(() =>
      createSessionInternal(
        repoJson,
        configJson,
        sessionJson,
        algodataJson,
        seed,
      )
    );
  },
  state(handle: string): string {
    return wrap(() => ok(stateOf(requireSession(handle))));
  },
  submit(handle: string, interactionJson: string): string {
    return wrap(() => submitInternal(handle, interactionJson));
  },
  debugRate(handle: string, rating: number): string {
    return wrap(() => debugRateInternal(handle, rating));
  },
  snapshot(handle: string): string {
    return wrap(() => snapshotInternal(handle));
  },
  resetSession(handle: string): string {
    return wrap(() => resetInternal(handle));
  },
  dispose(handle: string): string {
    return wrap(() => {
      sessions.delete(handle);
      return ok({ disposed: true });
    });
  },
  encodeRepo(snapshotJson: string): string {
    return wrap(() => {
      const snapshot = decodeSnapshot(snapshotJson);
      return ok({ snapshot: decoder.decode(encodeRepoSnapshot(snapshot)) });
    });
  },
};

(globalThis as unknown as { HeurAMS: typeof bridge }).HeurAMS = bridge;
