/**
 * HeurAMS 新核心 benchmark 入口（Deno / QuickJS 共用同一份 bundle）
 *
 * 这个文件不 import 任何 Deno / Node / 浏览器宿主 API，只把纯函数挂到
 * `globalThis.HeurAMSBench`，所以可以被 `deno bundle` 成单个 JS 文件后：
 *
 * - 在 Deno(V8) 里 eval / import；
 * - 在原生 QuickJS(qjs) 里 eval；
 * - 在 quickjs-emscripten(WASM) 里 eval。
 *
 * 约定：
 * - **只暴露纯函数**，计时/中位数/JS 产物外壳全部由 runner 负责；
 * - 每个函数返回可 JSON 化的计数/小对象，方便 runner 做 sanity check；
 * - 输入既接受 JSON 文本，也接受已经解码好的对象：runner 可以把「解码」这一步
 *   从被测操作里剥离（例如测 materialize 时不把 JSON.parse 算进去）；
 * - 只读核心：不修改 src/ 下任何文件，所有 import 都是现有公开模块。
 *
 * 构建（仓库根目录）：
 *   deno bundle --platform browser --packages bundle \
 *     -o bench/core_bench.js bench/core_bench_entry.ts
 * @module
 */

// QuickJS/精简运行时 polyfill 必须最先求值：json_codec 在模块顶层就 new TextEncoder()。
import "../src/heurams/bridge/polyfills.ts";
import "../src/heurams/bridge/main.ts";

import {
  decodeText,
  isJsonObject,
  jsonCodec,
} from "../src/heurams/core/mod.ts";
import type { JsonObject, JsonValue } from "../src/heurams/core/mod.ts";
import {
  decodeAlgodataFile,
  decodeRepoSnapshotText,
  encodeAlgodataFile,
} from "../src/heurams/repo/snapshot.ts";
import { atomsFromRepo } from "../src/heurams/repo/assemble.ts";
import {
  materializeAtoms,
  summarizeRepo,
} from "../src/heurams/efficiency/mod.ts";
import { selectAtoms } from "../src/heurams/machine/selection.ts";
import { LearningMachine } from "../src/heurams/machine/machine.ts";
import { createDefaultAlgorithmRegistry } from "../src/heurams/models/algorithms/mod.ts";
import { Electron } from "../src/heurams/models/particles/electron.ts";
import type { Algorithm } from "../src/heurams/models/particles/electron.ts";
import type { Clock, Rating } from "../src/heurams/models/particles/types.ts";
import { createLispiteExpander } from "../src/heurams/models/particles/lispite_expander.ts";
import { PuzzleLibrary } from "../src/heurams/puzzles/library.ts";
import { materializePuzzle } from "../src/heurams/puzzles/materialize.ts";
import { resolveSelectionOptions } from "../src/heurams/config/defaults.ts";
import { parseLearningConfig } from "../src/heurams/config/parse.ts";
import type { LearningConfig } from "../src/heurams/config/types.ts";
import type { RepoSnapshot } from "../src/heurams/repo/types.ts";

// ---------------------------------------------------------------------------
// 固定注入依赖：同一份数据在 Deno/QuickJS 上得到完全一致的语义
// ---------------------------------------------------------------------------

/** 固定时钟：避免真实时间让 due/next_date 结果在两次运行间漂移 */
const BENCH_CLOCK: Clock = {
  timestamp: () => 1763200000.5,
  daystamp: () => 20406,
};

/** 固定会话 seed：谜题物化随机可复现 */
const BENCH_SEED = "heurams-core-bench-2026";

/** 四种算法（与 models/algorithms 默认注册表一致） */
const ALGORITHM_NAMES = ["SM-2", "NSP-0", "SM-15M", "FSRS"] as const;
type AlgorithmName = typeof ALGORITHM_NAMES[number];

/** 引擎无关的确定随机（轨道抽题的概率阈值；LCG 不依赖宿主实现） */
function createLcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

const REGISTRY = createDefaultAlgorithmRegistry();

/** 深拷贝 JSON 值（保留 Infinity / -Infinity，不用 JSON 往返） */
function cloneJson<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.map((item) => cloneJson(item)) as unknown as T;
  }
  const source = value as unknown as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(source)) {
    result[key] = cloneJson(source[key]);
  }
  return result as T;
}

// ---------------------------------------------------------------------------
// 输入适配
// ---------------------------------------------------------------------------

type RepoInput = string | RepoSnapshot;
type ConfigInput = string | LearningConfig | null | undefined;

/** 解码配置文本；null/undefined 用默认配置 */
function asConfig(input: ConfigInput): LearningConfig {
  if (input === null || input === undefined) return parseLearningConfig({});
  if (typeof input === "string") {
    return parseLearningConfig(decodeText(input));
  }
  return input;
}

/** 供 runner 在计时区外准备 repo（默认跳过 contentHash 重算） */
function decodeRepoForSetup(
  repoJson: string,
  verifyContentHash = false,
): RepoSnapshot {
  return decodeRepoSnapshotText(repoJson, { verifyContentHash });
}

/** 被测函数内部使用：文本现场解码（默认校验 contentHash），对象直接用 */
function asRepo(input: RepoInput): RepoSnapshot {
  if (typeof input === "string") return decodeRepoForSetup(input, true);
  return input;
}

/** repo 的对外摘要（纯 JSON 安全值） */
function repoSummary(repo: RepoSnapshot): JsonObject {
  const title = repo.manifest["title"];
  const algodataRecords = repo.algodata.length;
  return {
    title: typeof title === "string" ? title : "",
    entries: repo.payload.length,
    contentHash: repo.contentHash,
    formatVersion: repo.formatVersion,
    algodataEntries: algodataRecords,
    puzzleSources: repo.puzzles.length,
  };
}

// ---------------------------------------------------------------------------
// 1. 解码 / 组装
// ---------------------------------------------------------------------------

/** 校验并解析 RepoSnapshot（含 contentHash 全量重算） */
function decodeRepo(repoJson: RepoInput): JsonObject {
  const repo = asRepo(repoJson);
  return repoSummary(repo);
}

/** 组装选项（含 Lispite 内容展开，等价于真实启动路径） */
function assemblyOptions(config: LearningConfig) {
  return {
    algorithm: REGISTRY.require(config.algorithm),
    clock: BENCH_CLOCK,
    expander: createLispiteExpander(),
    puzzleDefaults: config.puzzleDefaults,
  };
}

/** 全量对象组装：atomsFromRepo 950 条（含内容/Puzzle 定义展开） */
function assembleAll(
  repoJson: RepoInput,
  configJson?: ConfigInput,
): JsonObject {
  const repo = asRepo(repoJson);
  const config = asConfig(configJson);
  const atoms = atomsFromRepo(repo, assemblyOptions(config));
  let activated = 0;
  for (const atom of atoms) {
    if (atom.isActivated()) activated += 1;
  }
  return {
    atoms: atoms.length,
    activated,
    puzzlesConfigEntries: atoms.length === 0
      ? 0
      : Object.keys(atoms[0].puzzlesConfig).length,
  };
}

// ---------------------------------------------------------------------------
// 2. 效率层：summary + selection + 按需物化
// ---------------------------------------------------------------------------

/** 轻量摘要 + 选材（不展开任何内容） */
function summarizeSelection(
  repoJson: RepoInput,
  configJson?: ConfigInput,
): JsonObject {
  const repo = asRepo(repoJson);
  const config = asConfig(configJson);
  const summaries = summarizeRepo(repo, {
    algorithm: REGISTRY.require(config.algorithm),
    clock: BENCH_CLOCK,
  });
  const selection = selectAtoms(summaries, resolveSelectionOptions(config));
  return {
    total: summaries.length,
    due: selection.due.length,
    fresh: selection.fresh.length,
    notDue: selection.notDue.length,
    selected: selection.selected.length,
  };
}

/** 效率层路径：summary → selection → materializeAtoms(选中前 count 个) */
function materializeSelected(
  repoJson: RepoInput,
  configJson: ConfigInput,
  count: number,
): JsonObject {
  const repo = asRepo(repoJson);
  const config = asConfig(configJson);
  const limit = Number.isFinite(count) && count > 0
    ? Math.floor(count)
    : Number.POSITIVE_INFINITY;
  const summaries = summarizeRepo(repo, {
    algorithm: REGISTRY.require(config.algorithm),
    clock: BENCH_CLOCK,
  });
  const selection = selectAtoms(summaries, resolveSelectionOptions(config));
  const idents = selection.selected.slice(0, limit).map((atom) => atom.ident);
  const atoms = materializeAtoms(repo, assemblyOptions(config), idents);
  return {
    selected: selection.selected.length,
    requested: idents.length,
    materialized: atoms.length,
  };
}

// ---------------------------------------------------------------------------
// 3. 机器会话：创建 + 一轮推进
// ---------------------------------------------------------------------------

/** 选材（默认 35 个新原子）→ 物化选中项 → 建机（与 bridge 真实启动路径一致） */
function prepareMachine(repo: RepoSnapshot, config: LearningConfig) {
  const algorithm = REGISTRY.require(config.algorithm);
  const summaries = summarizeRepo(repo, { algorithm, clock: BENCH_CLOCK });
  const selection = selectAtoms(summaries, resolveSelectionOptions(config));
  const idents = selection.selected.map((atom) => atom.ident);
  const atoms = materializeAtoms(repo, assemblyOptions(config), idents);
  const machine = LearningMachine.create(atoms, {
    random: createLcg(0x5eed),
    contentHash: repo.contentHash,
    seed: BENCH_SEED,
    puzzles: PuzzleLibrary.fromSources(repo.puzzles),
    puzzleDefaults: config.puzzleDefaults,
  });
  return { machine, selection, atoms };
}

/** LearningMachine.create（选材 35） */
function machineCreate(
  repoJson: RepoInput,
  configJson?: ConfigInput,
): JsonObject {
  const repo = asRepo(repoJson);
  const config = asConfig(configJson);
  const { machine, selection, atoms } = prepareMachine(repo, config);
  return {
    selected: atoms.length,
    due: selection.due.length,
    fresh: selection.fresh.length,
    state: machine.state,
    finished: machine.isFinished,
    firstPuzzle: machine.puzzle === null ? null : machine.puzzle.kind,
  };
}

/** 创建后用 report(5) 推进到 finished（一轮完整调度吞吐） */
function machineRound(
  repoJson: RepoInput,
  configJson?: ConfigInput,
): JsonObject {
  const repo = asRepo(repoJson);
  const config = asConfig(configJson);
  const { machine, selection, atoms } = prepareMachine(repo, config);

  // 防御性上限：任何逻辑回归（无法结束的循环）都不会把 benchmark 挂死
  const maxReports = 200000;
  let reports = 0;
  while (!machine.isFinished && reports < maxReports) {
    machine.report(5);
    reports += 1;
  }
  return {
    selected: atoms.length,
    due: selection.due.length,
    fresh: selection.fresh.length,
    reports,
    finished: machine.isFinished,
    state: machine.state,
  };
}

// ---------------------------------------------------------------------------
// 4. 谜题物化（legacy + Lisp）
// ---------------------------------------------------------------------------

/** 解析 typedef 里的谜题定义 → 物化用的类型名；无法解析返回 null */
function puzzleTypeOf(definition: JsonValue | undefined): string | null {
  if (isJsonObject(definition)) {
    const origin = definition["__origin__"];
    if (typeof origin === "string" && origin.length > 0) return origin;
    return null;
  }
  if (typeof definition === "string" && definition.length > 0) {
    return definition;
  }
  return null;
}

/**
 * 对前 count 个 atom 物化谜题
 *
 * 对每个 atom 遍历轨道里出现的全部谜题别名（legacy 表取 __origin__，字符串引用
 * 走 Lisp 谜题库），单题失败只计数不中断。
 *
 * 可选 configJson 提供 puzzleDefaults（Lisp 模板的 `default` 绑定）；真实仓库的
 * puzzle 定义里常有 `(get (get default "mcq") ...)` 之类的模板，缺省会展开失败。
 */
function materializePuzzles(
  repoJson: RepoInput,
  count: number,
  configJson?: ConfigInput,
): JsonObject {
  const repo = asRepo(repoJson);
  const config = asConfig(configJson);
  const limit = Number.isFinite(count) && count > 0 ? Math.floor(count) : 50;
  const idents = repo.payload.slice(0, limit).map((unit) => unit.ident);
  const atoms = materializeAtoms(
    repo,
    {
      algorithm: REGISTRY.require(config.algorithm),
      clock: BENCH_CLOCK,
      expander: createLispiteExpander(),
      puzzleDefaults: config.puzzleDefaults,
    },
    idents,
  );
  const library = PuzzleLibrary.fromSources(repo.puzzles);

  let materialized = 0;
  let failures = 0;
  let skipped = 0;
  let firstError: string | null = null;
  const kinds: Record<string, number> = {};

  for (const atom of atoms) {
    // 别名 → 首次出现的阶段（给 Lisp puzzle 的 atomMeta.route）
    const routeByAlia = new Map<string, string>();
    for (const [route, items] of Object.entries(atom.orbital.routes)) {
      for (const [alia] of items) {
        if (!routeByAlia.has(alia)) routeByAlia.set(alia, route);
      }
    }
    for (const [alia, route] of routeByAlia) {
      const puzzleType = puzzleTypeOf(atom.puzzlesConfig[alia]);
      if (puzzleType === null) {
        skipped += 1;
        continue;
      }
      try {
        const instance = materializePuzzle({
          atom,
          alia,
          puzzleType,
          library,
          id: `${atom.ident}:${route}:${alia}`,
          seed: BENCH_SEED,
          defaults: {},
          atomMeta: { ident: atom.ident, route, attemptIndex: 0 },
        });
        materialized += 1;
        kinds[instance.kind] = (kinds[instance.kind] ?? 0) + 1;
      } catch (error) {
        failures += 1;
        if (firstError === null) {
          firstError = error instanceof Error ? error.message : String(error);
        }
      }
    }
  }

  return {
    atoms: atoms.length,
    materialized,
    failures,
    skipped,
    kinds,
    firstError,
  };
}

// ---------------------------------------------------------------------------
// 5. 算法状态迭代
// ---------------------------------------------------------------------------

const RATING_CYCLE: Rating[] = [5, 5, 4, 3, 2, 1, 0, 4];
/** 每多少轮把算法记录重置回 base，避免 interval 指数增长到 Infinity */
const RESET_EVERY = 64;

/** 取某个算法在 repo 里的第一条记录 clone；没有就用 defaults */
function baseRecordFor(
  repo: RepoSnapshot,
  algorithm: Algorithm,
): { ident: string; data: JsonObject } {
  for (const [ident, data] of repo.algodata) {
    const existing = data[algorithm.name];
    if (isJsonObject(existing)) {
      return { ident, data: cloneJson(existing) };
    }
  }
  return {
    ident: repo.payload.length > 0 ? repo.payload[0].ident : "bench",
    data: cloneJson(algorithm.defaults(BENCH_CLOCK) as JsonObject),
  };
}

function algorithmReviseOne(
  repo: RepoSnapshot,
  name: AlgorithmName,
  iterations: number,
): JsonObject {
  const algorithm = REGISTRY.require(name);
  const base = baseRecordFor(repo, algorithm);
  const algodata: JsonObject = { [name]: cloneJson(base.data) };
  const electron = new Electron(base.ident, algodata, {
    clock: BENCH_CLOCK,
    algorithm,
  });
  const count = Math.max(0, Math.floor(iterations));
  for (let index = 0; index < count; index += 1) {
    if (index > 0 && index % RESET_EVERY === 0) {
      algodata[name] = cloneJson(base.data);
    }
    electron.revise(RATING_CYCLE[index % RATING_CYCLE.length], false);
  }
  return { algorithm: name, revises: count };
}

/**
 * 对 SM-2 / NSP-0 / SM-15M / FSRS 各跑 iterations 次 revise
 *
 * 传 algorithmName 时只跑该算法（runner 用它逐算法计时）；不传时跑全部并返回
 * 聚合计数（API 完整性）。
 */
function algorithmRevise(
  repoJson: RepoInput,
  iterations: number,
  algorithmName?: string,
): JsonObject {
  const repo = asRepo(repoJson);
  const names: readonly string[] = algorithmName === undefined
    ? ALGORITHM_NAMES
    : [algorithmName];

  const algorithms: JsonObject = {};
  let total = 0;
  for (const name of names) {
    if (!(ALGORITHM_NAMES as readonly string[]).includes(name)) {
      throw new Error(
        `未知算法: ${name}（支持: ${ALGORITHM_NAMES.join(", ")}）`,
      );
    }
    const result = algorithmReviseOne(repo, name as AlgorithmName, iterations);
    algorithms[name] = result["revises"];
    total += result["revises"] as number;
  }
  return { algorithms, revises: total, iterationsPerAlgorithm: iterations };
}

/** Electron.revise 循环（用 repo 里已有的算法记录；没有就 SM-2 默认记录） */
function electronRevise(repoJson: RepoInput, iterations: number): JsonObject {
  const repo = asRepo(repoJson);
  let ident = repo.payload.length > 0 ? repo.payload[0].ident : "bench";
  let algorithmName: AlgorithmName = "SM-2";
  let found: JsonObject | undefined;
  for (const [entryIdent, data] of repo.algodata) {
    for (const name of ALGORITHM_NAMES) {
      if (isJsonObject(data[name])) {
        ident = entryIdent;
        algorithmName = name;
        found = data[name] as JsonObject;
        break;
      }
    }
    if (found !== undefined) break;
  }
  const algorithm = REGISTRY.require(algorithmName);
  const base = found === undefined
    ? cloneJson(algorithm.defaults(BENCH_CLOCK) as JsonObject)
    : cloneJson(found);
  const algodata: JsonObject = { [algorithmName]: cloneJson(base) };
  const electron = new Electron(ident, algodata, {
    clock: BENCH_CLOCK,
    algorithm,
  });
  const count = Math.max(0, Math.floor(iterations));
  for (let index = 0; index < count; index += 1) {
    if (index > 0 && index % RESET_EVERY === 0) {
      algodata[algorithmName] = cloneJson(base);
    }
    electron.revise(RATING_CYCLE[index % RATING_CYCLE.length], false);
  }
  return { algorithm: algorithmName, revises: count };
}

// ---------------------------------------------------------------------------
// 6. algodata JSON 往返
// ---------------------------------------------------------------------------

/** algodata 文件 encode → decode 一次（含特殊数字 $num 标签往返） */
function algodataJsonRoundtrip(repoJson: RepoInput): JsonObject {
  const repo = asRepo(repoJson);
  const bytes = encodeAlgodataFile(repo.algodata);
  const entries = decodeAlgodataFile(bytes);
  return { bytes: bytes.byteLength, entries: entries.length };
}

// ---------------------------------------------------------------------------
// 7. bridge 同步调用路径（宿主真实边界：JSON 文本进、envelope 出）
// ---------------------------------------------------------------------------

/** 桥对象（bridge/main.ts 挂到 globalThis；bench 里只用于性能回归门禁） */
interface BridgeApi {
  plan(repoJson: string, configJson?: string | null): string;
  overview(
    repoJson: string,
    configJson: string | null | undefined,
    algodataJson: string | null | undefined,
    limit?: number | null,
  ): string;
  createSession(
    repoJson: string,
    configJson?: string | null,
    sessionJson?: string | null,
    algodataJson?: string | null,
    seed?: string | null,
  ): string;
  debugRate(handle: string, rating: number): string;
  snapshot(handle: string): string;
  dispose(handle: string): string;
}

const bridgeApi = (globalThis as unknown as { HeurAMS: BridgeApi }).HeurAMS;

/** 解析 envelope，只保留健全性判断与字节数（不把大对象带进结果） */
function bridgeEnvelope(raw: string): JsonObject {
  const parsed = JSON.parse(raw) as JsonObject;
  const error = parsed["error"];
  return {
    ok: parsed["ok"] === true,
    code: isJsonObject(error) && typeof error["code"] === "string"
      ? error["code"]
      : null,
    bytes: raw.length,
  };
}

function bridgePlan(repoJson: string, configJson?: string): JsonObject {
  return bridgeEnvelope(bridgeApi.plan(repoJson, configJson));
}

function bridgeOverview(
  repoJson: string,
  configJson?: string,
  limit = 500,
): JsonObject {
  const raw = bridgeApi.overview(repoJson, configJson, null, limit);
  const summary = bridgeEnvelope(raw);
  const data = (JSON.parse(raw) as JsonObject)["data"];
  if (isJsonObject(data)) {
    const entries = data["entries"];
    summary["entries"] = Array.isArray(entries) ? entries.length : 0;
    summary["entriesTotal"] = typeof data["entriesTotal"] === "number"
      ? data["entriesTotal"]
      : null;
  }
  return summary;
}

function bridgeCreateSession(
  repoJson: string,
  configJson?: string,
): JsonObject {
  const raw = bridgeApi.createSession(
    repoJson,
    configJson,
    null,
    null,
    "bridge-bench-seed",
  );
  const summary = bridgeEnvelope(raw);
  const data = (JSON.parse(raw) as JsonObject)["data"];
  summary["handle"] = isJsonObject(data) &&
      typeof data["handle"] === "string"
    ? data["handle"]
    : null;
  return summary;
}

function bridgeAnswer(handle: string, rating = 4): JsonObject {
  return bridgeEnvelope(bridgeApi.debugRate(handle, rating));
}

function bridgeSnapshot(handle: string): JsonObject {
  return bridgeEnvelope(bridgeApi.snapshot(handle));
}

function bridgeDispose(handle: string): void {
  if (typeof handle === "string" && handle.length > 0) {
    bridgeApi.dispose(handle);
  }
}

// ---------------------------------------------------------------------------
// 挂到 globalThis（不导出 ES module 符号，QuickJS 可直接 eval）
// ---------------------------------------------------------------------------

const bench = {
  // 元信息 / 输入适配
  version: 1,
  algorithms: ALGORITHM_NAMES,
  clock: BENCH_CLOCK,
  decodeRepo,
  decodeRepoForSetup,
  decodeConfig: asConfig,
  repoSummary,
  // 被测操作
  assembleAll,
  summarizeSelection,
  materializeSelected,
  machineCreate,
  machineRound,
  materializePuzzles,
  algorithmRevise,
  electronRevise,
  algodataJsonRoundtrip,
  bridgePlan,
  bridgeOverview,
  bridgeCreateSession,
  bridgeAnswer,
  bridgeSnapshot,
  bridgeDispose,
};

(globalThis as unknown as { HeurAMSBench: typeof bench }).HeurAMSBench = bench;
