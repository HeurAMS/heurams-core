/**
 * KiriMemo / Flutter 内核桥（编译为单文件 JS）
 *
 * 这个入口不导出任何 ES module 符号，只把同步 API 挂到 `globalThis.HeurAMS`，
 * 因此 `deno bundle` 产物可以直接被 QuickJS（flutter_js）`eval`，也可以被浏览器
 * `<script>` 加载。所有跨语言数据都用 JSON 字符串传递，避免 Dart/JS 数值/对象
 * 序列化差异。
 *
 * 协议版本、方法清单、错误码与 state 字段的唯一源是 ./protocol_schema.ts；
 * 本文件只消费其中的常量（BRIDGE_PROTOCOL_VERSION / BRIDGE_ERROR）。方法均为
 * 同步函数；返回统一 envelope：
 *   成功: {"ok":true,"data":...}
 *   失败: {"ok":false,"error":{"code":"...","message":"..."}}
 *
 * 错误码含义与宿主处置建议见 protocol_schema.ts；失败 envelope 的 error.code
 * 是宿主唯一可信的分支依据（清档重开 / 重试 / 换内容包）。
 *
 * 会话生命周期：createSession → (submit / debugRate / state / snapshot) →
 * resetSession / dispose。Dart 侧负责把 snapshot + algodata 持久化到本地存储，
 * 下次启动 createSession 时传回。
 *
 * 无会话方法：plan / overview 只读内容与 algodata，返回页面（单元集/统计/负荷）
 * 需要的汇总数据，不创建会话；inspectRepo 是内容包安装前的只读校验接口，
 * 会强制重算并比对 contentHash，并严格校验附带资料（materials）与所有 ref；
 * materialIndex / materialText 暴露材料的只读索引与全文（运行时容错，坏 ref
 * 只降级为 warning）。
 *
 * 不依赖 Deno API、文件系统或网络；内容快照与用户状态全部由宿主传入。
 * @module
 */

import "./polyfills.ts";
import {
  BRIDGE_ERROR,
  BRIDGE_ERROR_CODES,
  BRIDGE_PROTOCOL_VERSION,
} from "./protocol_schema.ts";
import {
  decodeText,
  isJsonObject,
  jsonCodec,
  type JsonObject,
  type JsonValue,
} from "../core/mod.ts";
import {
  DEFAULT_LEARNING_CONFIG,
  type LearningConfig,
  parseLearningConfig,
  resolveSelectionOptions,
} from "../config/mod.ts";
import { LearningMachine } from "../machine/mod.ts";
import {
  type SelectableAtom,
  selectAtoms,
  type SelectionOptions,
} from "../machine/selection.ts";
import {
  assertStoredSession,
  createStoredSession,
  type StoredSession,
} from "../machine/session_store.ts";
import { createDefaultAlgorithmRegistry } from "../models/algorithms/mod.ts";
import {
  type Atom,
  type Clock,
  createLispiteExpander,
  type Electron,
  type Rating,
} from "../models/particles/mod.ts";
import { PuzzleLibrary } from "../puzzles/library.ts";
import { PuzzleError } from "../puzzles/ir.ts";
import { DEFAULT_BUDGET, withBudget } from "../lispite/budget.ts";
import {
  formatValue,
  Lispite,
  type LispiteValue,
  parseProgram,
} from "../lispite/index.ts";
import { createSeed } from "../puzzles/rng.ts";
import {
  type AtomSummary,
  materializeAtoms,
  summarizeRepo,
} from "../efficiency/mod.ts";
import {
  assertAlgodataEntries,
  decodeRepoSnapshotText,
  encodeRepoSnapshot,
  sealRepoContentText,
} from "../repo/snapshot.ts";
import { assertRepoIdentity } from "../repo/session.ts";
import {
  type AlgodataEntry,
  RepoError,
  type RepoSnapshot,
  type RepoUnit,
} from "../repo/types.ts";
import {
  materialIndexFromSnapshot,
  type MaterialRef,
  type MaterialsMap,
  parseMaterialRefValue,
  refValueOfUnit,
  resolveMaterialRefs,
  resolveMaterialRefValue,
} from "../repo/materials.ts";

/** 内核展示版本；与协议版本分开（协议版本来自 protocol_schema.ts）。 */
const CORE_VERSION = "0.1.0";

const clock: Clock = {
  timestamp: () => Date.now() / 1000,
  daystamp: () => Math.floor(Date.now() / 86_400_000),
};

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

interface RunningSession {
  repo: RepoSnapshot;
  config: LearningConfig;
  /**
   * 全部内容的轻量摘要（选材 / 计划计数用）。
   *
   * 会话开始时把「选中原子」的 electron 换成会话里真实原子（同一份 algodata
   * 对象写穿），之后提交/评分只在摘要上重算计数，不再重复构造 950 个
   * Electron（ISS-023）。
   */
  summaries: AtomSummary[];
  session: {
    repo: RepoSnapshot;
    atoms: Atom[];
    machine: LearningMachine;
  };
  /** 当前排程摘要；提交/评分/重置后更新，state 读取不再重算。 */
  plan: JsonObject;
}

const sessions = new Map<string, RunningSession>();
let nextHandle = 1;

let cachedRepoText: string | null = null;
let cachedRepoContent: RepoSnapshot | null = null;

/**
 * 最近一次解码的 repo 内容骨架（payload/typedef/schedule/puzzles 只读）。
 *
 * 宿主每次桥调用都传同一份 repoJson 文本（随包常量）；在 QuickJS/Worker 里
 * 重复 JSON.parse 整包是可感成本。这里只缓存内容、不缓存 algodata：每次调用
 * 返回浅拷贝 + 全新 algodata 数组，既避免重复解码，也保证用户状态写穿不会
 * 污染缓存或跨调用泄漏。
 */
function repoForCall(cached: RepoSnapshot): RepoSnapshot {
  // 快照里自带的 algodata（测试/外部内容包可能内嵌）也要每次调用独立一份：
  // 会话写穿会改这些记录对象，不能共享缓存。真实客户端通常单独传 algodata，
  // 这里 algodata 为空，没有额外拷贝成本。
  const algodata = cached.algodata.length === 0
    ? []
    : cached.algodata.map((entry): AlgodataEntry => [
      entry[0],
      structuredClone(entry[1]),
    ]);
  return { ...cached, algodata };
}
let replInterpreter: Lispite | null = null;

const LISP_REPL_HELP = [
  "Lispite REPL 命令:",
  "  :help          显示帮助",
  "  :reset         重置解释器，清空用户定义",
  "  :env [前缀]    列出全局绑定",
  "其他输入按 Lispite 表达式求值；支持 :load 需要文件系统，移动端不可用。",
].join("\n");

function getReplInterpreter(): Lispite {
  return replInterpreter ??= new Lispite();
}

/** JS 调试控制台：在 global 作用域执行源码，返回可读文本。 */
function debugEvalInternal(source: string): string {
  let value: unknown;
  try {
    // 间接 eval 保持在 global 作用域，能访问 globalThis.HeurAMS。
    value = (0, eval)(source);
  } catch (error) {
    throw new BridgeError(
      BRIDGE_ERROR.JS_EVAL_ERROR,
      error instanceof Error ? error.message : String(error),
      { cause: error },
    );
  }
  const type = value === null ? "null" : typeof value;
  let rendered: string;
  if (typeof value === "string") {
    rendered = value;
  } else if (typeof value === "undefined") {
    rendered = "undefined";
  } else {
    try {
      rendered = JSON.stringify(value, null, 2) ?? String(value);
    } catch {
      rendered = String(value);
    }
  }
  return ok({ value: rendered, type });
}

function lispiteEvalInternal(source: string): string {
  const text = source.trim();
  if (text === ":help" || text === ":h") {
    return ok({ output: LISP_REPL_HELP });
  }
  if (text === ":reset") {
    replInterpreter = new Lispite();
    return ok({ output: "解释器已重置" });
  }
  if (text.startsWith(":env") || text.startsWith(":bindings")) {
    const prefix = text.split(/\s+/)[1] ?? "";
    const names = getReplInterpreter().globalEnvironment
      .names()
      .filter((name) => name.startsWith(prefix))
      .sort();
    return ok({
      output: names.length === 0
        ? "当前没有全局绑定"
        : `全局绑定 (${names.length}):\n${names.join("  ")}`,
    });
  }
  if (text.startsWith(":")) {
    return fail(
      new BridgeError(
        BRIDGE_ERROR.LISP_REPL_COMMAND,
        `移动端 REPL 不支持命令: ${text}（可用 :help / :reset / :env）`,
      ),
    );
  }
  try {
    const forms: LispiteValue[] = parseProgram(source);
    if (forms.length === 0) return ok({ output: "" });
    const value = withBudget(
      DEFAULT_BUDGET,
      () => getReplInterpreter().evaluateBody(forms),
    );
    return ok({ output: formatValue(value) });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new BridgeError(BRIDGE_ERROR.LISP_ERROR, message);
  }
}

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

/**
 * 错误类 → 稳定桥错误码的兜底分类
 *
 * 上下文包装（{@link contextAs}）优先；这里只兜住漏包装的 repo/puzzle 错误，
 * 保证宿主永远不会把"内容坏了"误判成通用 CORE_ERROR。
 * MachineError 由上下文决定：恢复/快照 → BAD_SESSION、评分/交互 → BAD_INTERACTION。
 */
function classifiedCode(error: unknown): string | null {
  if (error instanceof RepoError || error instanceof PuzzleError) {
    return BRIDGE_ERROR.BAD_REPO;
  }
  return null;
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
    error: { code: classifiedCode(error) ?? BRIDGE_ERROR.CORE_ERROR, message },
  });
}

function wrap(fn: () => string): string {
  try {
    return fn();
  } catch (error) {
    return fail(error);
  }
}

/**
 * 在指定错误码上下文里执行
 *
 * 桥的错误码是宿主唯一可信的分支依据（清档重开 / 提示重试），因此不能靠
 * BridgeError 之外的类型"漏"成 CORE_ERROR：
 * - RepoError / PuzzleError 在内容/组装上下文 → BAD_REPO；
 * - MachineError 在恢复/快照上下文 → BAD_SESSION；
 * - 判分/交互上下文 → BAD_INTERACTION。
 *
 * 已经是 BridgeError 的错误原样抛出（如 BAD_CONFIG / BAD_ALGODATA / NO_SESSION），
 * 保留其 code 与 message；其余错误保留 message 与 cause。
 */
function contextAs<T>(code: string, fn: () => T): T {
  try {
    return fn();
  } catch (cause) {
    if (cause instanceof BridgeError) throw cause;
    throw new BridgeError(code, errorText(cause), { cause });
  }
}

/** 同 {@link contextAs}，直接产出 envelope（只读 API 用） */
function wrapAs(code: string, fn: () => string): string {
  try {
    return fn();
  } catch (cause) {
    if (cause instanceof BridgeError) return fail(cause);
    return fail(new BridgeError(code, errorText(cause), { cause }));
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
    throw new BridgeError(BRIDGE_ERROR.BAD_CONFIG, "config 不是合法 JSON", {
      cause,
    });
  }
  try {
    return parseLearningConfig(value);
  } catch (cause) {
    throw new BridgeError(
      BRIDGE_ERROR.BAD_CONFIG,
      cause instanceof Error ? cause.message : String(cause),
      { cause },
    );
  }
}

/**
 * 校验配置里的算法名存在
 *
 * 未知算法属于配置问题（宿主可回退默认配置后重试，BAD_CONFIG），不能和内容包
 * 或用户状态损坏混在一起报 BAD_REPO。
 */
function requireAlgorithm(config: LearningConfig): void {
  contextAs(
    BRIDGE_ERROR.BAD_CONFIG,
    () => createDefaultAlgorithmRegistry().require(config.algorithm),
  );
}

function decodeSnapshot(repoJson: string): RepoSnapshot {
  if (typeof repoJson !== "string" || repoJson.length === 0) {
    throw new BridgeError(BRIDGE_ERROR.BAD_REPO, "缺少 repo snapshot JSON");
  }
  if (cachedRepoText === repoJson && cachedRepoContent !== null) {
    return repoForCall(cachedRepoContent);
  }
  try {
    // 移动端内容包来自随包资产，指纹在打包时已校验；启动时不再为每次
    // 解码重算全量内容 SHA-256，也免去 UTF-8 编解码往返。
    const snapshot = decodeRepoSnapshotText(repoJson, {
      verifyContentHash: false,
    });
    cachedRepoText = repoJson;
    cachedRepoContent = snapshot;
    return repoForCall(snapshot);
  } catch (cause) {
    throw new BridgeError(
      BRIDGE_ERROR.BAD_REPO,
      cause instanceof Error ? cause.message : String(cause),
      { cause },
    );
  }
}

/** 统一的 BAD_REPO 包装（保留原始错误信息与 cause） */
function badRepoError(cause: unknown): BridgeError {
  return new BridgeError(
    BRIDGE_ERROR.BAD_REPO,
    cause instanceof Error ? cause.message : String(cause),
    { cause },
  );
}

/** 取快照里的 materials（没有时返回空映射） */
function materialsOf(repo: RepoSnapshot): MaterialsMap {
  return repo.materials ?? {};
}

/** 解析单个单元 payload 里的 ref（运行时容错：坏 ref 只降级为空数组） */
function materialRefsOfPayload(
  payload: JsonObject,
  repo: RepoSnapshot,
): MaterialRef[] {
  const raw = payload["ref"];
  if (raw === undefined) return [];
  return resolveMaterialRefValue(raw, materialsOf(repo)).refs;
}

/** 当前原子引用到的材料区间（无 ref / 坏 ref 时返回空数组，不崩会话） */
function materialRefsOfAtom(
  atom: { readonly content: JsonObject } | null,
  repo: RepoSnapshot,
): MaterialRef[] {
  if (atom === null) return [];
  return materialRefsOfPayload(atom.content, repo);
}

/**
 * 严格校验所有 payload 的 ref（内容包安装前用），返回可解析的 ref 条目数
 *
 * 与运行时相反：这里任何坏引用都抛 BAD_REPO，不做降级。
 */
function validateRepoMaterialRefs(repo: RepoSnapshot): number {
  const materials = materialsOf(repo);
  let refCount = 0;
  for (const unit of repo.payload) {
    const raw = refValueOfUnit(unit);
    if (raw === undefined) continue;
    let specs;
    try {
      specs = parseMaterialRefValue(raw);
    } catch (cause) {
      throw new BridgeError(
        BRIDGE_ERROR.BAD_REPO,
        "payload." + unit.ident + ".ref 非法: " + errorText(cause),
        { cause },
      );
    }
    const resolved = resolveMaterialRefs(specs, materials);
    if (resolved.warnings.length > 0) {
      throw new BridgeError(
        BRIDGE_ERROR.BAD_REPO,
        "payload." + unit.ident + ".ref 无法解析: " + resolved.warnings[0],
      );
    }
    refCount += resolved.refs.length;
  }
  return refCount;
}

/** 取错误信息文本 */
function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** manifest 里的可选字符串字段：缺失/非字符串一律 null（不猜测类型） */
function optionalManifestString(
  manifest: JsonObject,
  key: string,
): string | null {
  const value = manifest[key];
  return typeof value === "string" ? value : null;
}

/**
 * 只读校验内容包快照，返回宿主安装前需要的元信息
 *
 * 与 `plan` / `overview` 不同，这里**强制重算并比对 contentHash**：
 * 外部内容包来自不可信来源，安装前必须确认内容未被篡改。
 */
function inspectRepoInternal(repoJson: string): string {
  if (typeof repoJson !== "string" || repoJson.length === 0) {
    throw new BridgeError(BRIDGE_ERROR.BAD_REPO, "缺少 repo snapshot JSON");
  }
  let repo: RepoSnapshot;
  try {
    repo = decodeRepoSnapshotText(repoJson, { verifyContentHash: true });
  } catch (cause) {
    throw badRepoError(cause);
  }
  const manifest = repo.manifest;
  const packageName = manifest["package"];
  if (typeof packageName !== "string" || packageName.length === 0) {
    throw new BridgeError(
      BRIDGE_ERROR.BAD_REPO,
      "manifest.package 必须是非空字符串",
    );
  }
  // 材料结构由 assertRepoSnapshot 校验；这里再严格校验所有 payload 的 ref
  // （材料存在、区间不越界），安装坏包时直接 BAD_REPO。
  const refCount = validateRepoMaterialRefs(repo);
  return ok({
    contentHash: repo.contentHash,
    formatVersion: repo.formatVersion,
    package: packageName,
    version: optionalManifestString(manifest, "version"),
    title: optionalManifestString(manifest, "title"),
    author: optionalManifestString(manifest, "author"),
    desc: optionalManifestString(manifest, "desc"),
    entryCount: repo.payload.length,
    puzzleCount: repo.puzzles.length,
    materialCount: Object.keys(materialsOf(repo)).length,
    refCount,
  });
}

/** 附带资料索引：材料列表 + 所有可解析 ref 的单元（坏 ref 降级为 warning） */
function materialIndexInternal(repoJson: string): string {
  const repo = decodeSnapshot(repoJson);
  return ok(materialIndexFromSnapshot(repo));
}

/** 读取单条材料全文（不存在/名字非法 → BAD_REPO） */
function materialTextInternal(repoJson: string, name: unknown): string {
  if (typeof name !== "string" || name.length === 0) {
    throw new BridgeError(BRIDGE_ERROR.BAD_REPO, "缺少材料名");
  }
  const repo = decodeSnapshot(repoJson);
  const materials = materialsOf(repo);
  if (!Object.hasOwn(materials, name)) {
    throw new BridgeError(BRIDGE_ERROR.BAD_REPO, "材料不存在: " + name);
  }
  const file = materials[name];
  const data: JsonObject = { name, mime: file.mime, text: file.text };
  if (file.meta !== undefined) data["meta"] = file.meta;
  return ok(data);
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
    const value = decodeText(algodataJson);
    // 结构损坏（非二元组 / ident 重复 / data 非对象）必须在进入内容包校验前
    // 拦下并归为 BAD_ALGODATA：客户端据此清空学习记录自愈，而不是当成内容包坏。
    assertAlgodataEntries(value);
    return value;
  } catch (cause) {
    throw new BridgeError(
      BRIDGE_ERROR.BAD_ALGODATA,
      cause instanceof Error ? cause.message : String(cause),
      { cause },
    );
  }
}

/** 解码 repo/config/algodata 三个入参（plan / overview 共用） */
function loadRepoInputs(
  repoJson: string,
  configJson: string | null | undefined,
  algodataJson: string | null | undefined,
): { repo: RepoSnapshot; config: LearningConfig } {
  const config = parseConfig(configJson);
  requireAlgorithm(config);
  const repo = decodeSnapshot(repoJson);
  const algodata = decodeAlgodata(algodataJson);
  if (algodata !== null) {
    // 同 createSessionInternal：algodata 已在 decodeAlgodata 校验，不重复全量 assert。
    repo.algodata = algodata;
  }
  return { repo, config };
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

/** 把摘要里被选中原子的 electron 换成会话真实原子（同一份 algodata，写穿可见） */
function bindSummariesToAtoms(
  summaries: AtomSummary[],
  atoms: readonly Atom[],
): void {
  if (atoms.length === 0) return;
  const byIdent = new Map<string, Atom>(
    atoms.map((atom) => [atom.ident, atom]),
  );
  for (let index = 0; index < summaries.length; index += 1) {
    const atom = byIdent.get(summaries[index].ident);
    if (atom === undefined) continue;
    summaries[index] = {
      ident: atom.ident,
      electron: atom.electron,
      isActivated: () => atom.electron.isActivated(),
      isDue: () => atom.electron.isDue(),
    };
  }
}

/** 用摘要重算排程（O(950) 纯 JS 计数，不构造 Electron，也不展开内容） */
function planFromSummaries(running: RunningSession): JsonObject {
  const selection = selectAtoms(
    running.summaries,
    selectionOptions(running.config),
  );
  return planFromSelection(running.summaries, selection, running.config);
}

type SummaryPrepared = {
  summaries: AtomSummary[];
  selection: ReturnType<typeof selectAtoms<AtomSummary>>;
  plan: JsonObject;
};

/** 轻量准备：只读算法状态做选材，不展开任何内容。 */
function prepareSummary(
  repo: RepoSnapshot,
  config: LearningConfig,
): SummaryPrepared {
  const summaries = summarizeRepo(repo, {
    algorithm: createDefaultAlgorithmRegistry().require(config.algorithm),
    clock,
  });
  const selection = selectAtoms(summaries, selectionOptions(config));
  return {
    summaries,
    selection,
    plan: planFromSelection(summaries, selection, config),
  };
}

function planFromSelection(
  allAtoms: readonly SelectableAtom[],
  selection: ReturnType<typeof selectAtoms>,
  config: LearningConfig,
): JsonObject {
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

function startSession(
  repo: RepoSnapshot,
  config: LearningConfig,
  prepared: SummaryPrepared,
  seed?: string,
) {
  const selected = materializeAtoms(
    repo,
    assemblyOptions(config),
    prepared.selection.selected.map((atom) => atom.ident),
  );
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
      BRIDGE_ERROR.BAD_SESSION,
      cause instanceof Error ? cause.message : String(cause),
      { cause },
    );
  }
  // 谜题来源损坏属于内容问题（BAD_REPO）；其余恢复失败一律 BAD_SESSION，
  // 宿主据此"清档重建"即可自愈，而不是卡在不可恢复的错误卡片上。
  const puzzles = contextAs(
    BRIDGE_ERROR.BAD_REPO,
    () => PuzzleLibrary.fromSources(repo.puzzles),
  );

  const atoms = contextAs(BRIDGE_ERROR.BAD_SESSION, () => {
    assertRepoIdentity(stored.machine, repo);
    return materializeAtoms(repo, assemblyOptions(config), stored.atomIdents);
  });
  const machine = contextAs(
    BRIDGE_ERROR.BAD_SESSION,
    () =>
      LearningMachine.fromSnapshot(
        stored.machine,
        new Map(atoms.map((atom) => [atom.ident, atom])),
        {
          random: Math.random,
          puzzles,
          puzzleDefaults: config.puzzleDefaults,
        },
      ),
  );
  return { repo, atoms, machine };
}

function planOf(repo: RepoSnapshot, config: LearningConfig) {
  return prepareSummary(repo, config).plan;
}

/** overview entries 默认上限（统计/负荷永远基于全量） */
const OVERVIEW_DEFAULT_LIMIT = 500;
/** 负荷图固定展示 14 天 */
const OVERVIEW_LOAD_DAYS = 14;
/** 复习次数字段优先级：经典累计次数 → 兼容别名 */
const REVIEW_COUNT_KEYS = ["real_rept", "reps", "rept"] as const;

/** 从一份算法数据里读复习次数；没有可识别字段返回 null */
function reviewCountFromRecord(data: JsonObject): number | null {
  for (const key of REVIEW_COUNT_KEYS) {
    const value = data[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return null;
}

/**
 * 单个原子的累计复习次数（尽力而为）
 *
 * 优先当前算法记录；旧数据迁移后当前记录可能没有计数字段，再按 algodata 里
 * 其它算法记录兜底，都没有就记 0——绝不因为字段缺失抛错。
 */
function reviewCountOfElectron(electron: Electron): number {
  const active = reviewCountFromRecord(electron.data);
  if (active !== null) return active;
  for (const record of Object.values(electron.algodata)) {
    if (!isJsonObject(record)) continue;
    const count = reviewCountFromRecord(record);
    if (count !== null) return count;
  }
  return 0;
}

/** 只保留有限且非负的 daystamp；Infinity / NaN / -1 一律 null */
function finiteDaystamp(value: number): number | null {
  return Number.isFinite(value) && value >= 0 ? value : null;
}

/** 规范化 entries limit：undefined/非法/<=0 → 500；不超过总数 */
function normalizeOverviewLimit(
  value: number | null | undefined,
  total: number,
): number {
  const parsed = typeof value === "number" && Number.isFinite(value)
    ? Math.floor(value)
    : NaN;
  const limit = Number.isFinite(parsed) && parsed > 0
    ? parsed
    : OVERVIEW_DEFAULT_LIMIT;
  return Math.min(limit, total);
}

/** 组装单条 overview entry（内容字段原样读取，不改写） */
function overviewEntryOf(atom: Atom, today: number): JsonObject {
  const content = atom.content;
  const rawText = content["content"];
  const text = typeof rawText === "string" ? rawText : atom.ident;

  const rawNote = content["note"];
  let note = "";
  if (typeof rawNote === "string") {
    note = rawNote;
  } else if (Array.isArray(rawNote)) {
    const first = rawNote[0];
    if (typeof first === "string") note = first;
  }

  const rawTranslation = content["translation"];
  const translation = typeof rawTranslation === "string" ? rawTranslation : "";

  const nextDate = finiteDaystamp(atom.electron.nextDate());
  const intervalDays = nextDate === null ? null : Math.max(0, nextDate - today);
  const state = !atom.isActivated()
    ? "fresh"
    : atom.isDue()
    ? "due"
    : "learned";

  return {
    ident: atom.ident,
    text,
    state,
    nextDate,
    intervalDays,
    note,
    translation,
  };
}

/** 从 overview entry 读取的内容字段（与展开后的 atom.content 对齐） */
const OVERVIEW_ENTRY_FIELDS = ["content", "note", "translation"] as const;

/** common（typedef 公共层）覆盖了条目字段时，payload 原样值不再等于展开结果 */
function commonOverridesEntryFields(common: JsonObject): boolean {
  return OVERVIEW_ENTRY_FIELDS.some((key) => common[key] !== undefined);
}

/** payload 原样字段里是否仍有 Lispite 模板（有则该单元必须走物化） */
function rawEntryNeedsExpansion(data: JsonObject): boolean {
  for (const key of OVERVIEW_ENTRY_FIELDS) {
    const value = data[key];
    if (typeof value === "string") {
      if (value.startsWith("lisp:")) return true;
    } else if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === "string" && item.startsWith("lisp:")) return true;
      }
    }
  }
  return false;
}

/** 条目状态：与 overviewEntryOf 一致的 fresh/due/learned */
function overviewStateOf(atom: {
  isActivated(): boolean;
  isDue(): boolean;
}): string {
  return !atom.isActivated() ? "fresh" : atom.isDue() ? "due" : "learned";
}

/** nextDate / intervalDays 派生（Infinity / 非法 daystamp 归一成 null） */
function entryScheduleFields(
  electron: Electron,
  today: number,
): { nextDate: number | null; intervalDays: number | null } {
  const nextDate = finiteDaystamp(electron.nextDate());
  return {
    nextDate,
    intervalDays: nextDate === null ? null : Math.max(0, nextDate - today),
  };
}

/**
 * 从 payload 原样字段构造 overview entry（快速路径）
 *
 * 与 overviewEntryOf 读取同一批字段；调用方保证 common 没有覆盖条目字段、
 * 且该单元没有 Lispite 模板。cngk-t 950 条全部走这条路径（ISS-021）。
 */
function rawOverviewEntryOf(
  unit: RepoUnit,
  summary: AtomSummary,
  today: number,
): JsonObject {
  const data = unit.data;
  const rawText = data["content"];
  const text = typeof rawText === "string" ? rawText : unit.ident;

  const rawNote = data["note"];
  let note = "";
  if (typeof rawNote === "string") {
    note = rawNote;
  } else if (Array.isArray(rawNote)) {
    const first = rawNote[0];
    if (typeof first === "string") note = first;
  }

  const rawTranslation = data["translation"];
  const translation = typeof rawTranslation === "string" ? rawTranslation : "";
  return {
    ident: unit.ident,
    text,
    state: overviewStateOf(summary),
    ...entryScheduleFields(summary.electron, today),
    note,
    translation,
  };
}

/**
 * overview 数据：页面用的真实条目 + 统计 + 14 天负荷
 *
 * stats/load/plan 只用轻量摘要（Electron 状态），entries 只读 payload 前 limit
 * 条的展示字段；只有 common 覆盖条目字段、或字段里仍有 Lispite 模板的个别
 * 单元才物化（ISS-021：原来 950 条全量展开，实测 150–193ms）。
 */
function overviewOf(
  repo: RepoSnapshot,
  config: LearningConfig,
  limitValue: number | null | undefined,
): JsonObject {
  const today = clock.daystamp();
  const { summaries, selection, plan } = prepareSummary(repo, config);

  const freshItems = selection.fresh.length;
  let reviewCount = 0;
  for (const summary of summaries) {
    reviewCount += reviewCountOfElectron(summary.electron);
  }

  const load: { dayOffset: number; due: number; newItems: number }[] = [];
  for (let dayOffset = 0; dayOffset < OVERVIEW_LOAD_DAYS; dayOffset++) {
    load.push({
      dayOffset,
      due: 0,
      newItems: dayOffset === 0 ? Math.min(freshItems, config.scheduledNew) : 0,
    });
  }
  for (const summary of summaries) {
    if (!summary.isActivated()) continue;
    const nextDate = finiteDaystamp(summary.electron.nextDate());
    if (nextDate === null) continue;
    // 脏数据里 next_date 可能是小数：向下取整后再落桶，避免越界
    const offset = Math.max(0, Math.floor(nextDate - today));
    if (offset >= OVERVIEW_LOAD_DAYS) continue;
    load[offset].due += 1;
  }

  const limit = normalizeOverviewLimit(limitValue, repo.payload.length);
  const units = repo.payload.slice(0, limit);
  const common = repo.typedef["common"];
  const useRaw = isJsonObject(common) && !commonOverridesEntryFields(common);
  const entries: JsonObject[] = [];
  const pending: number[] = [];
  for (let index = 0; index < units.length; index += 1) {
    const unit = units[index];
    if (useRaw && !rawEntryNeedsExpansion(unit.data)) {
      entries.push(rawOverviewEntryOf(unit, summaries[index], today));
    } else {
      entries.push({});
      pending.push(index);
    }
  }
  if (pending.length > 0) {
    const idents = pending.map((index) => units[index].ident);
    const atoms = materializeAtoms(repo, assemblyOptions(config), idents);
    const byIdent = new Map(atoms.map((atom) => [atom.ident, atom]));
    for (const index of pending) {
      const atom = byIdent.get(units[index].ident);
      entries[index] = atom === undefined
        ? rawOverviewEntryOf(units[index], summaries[index], today)
        : overviewEntryOf(atom, today);
    }
  }

  return {
    plan: plan as unknown as JsonValue,
    stats: {
      totalItems: summaries.length,
      activatedItems: selection.due.length + selection.notDue.length,
      dueItems: selection.due.length,
      freshItems,
      learnedItems: selection.notDue.length,
      reviewCount,
    },
    algorithms: createDefaultAlgorithmRegistry().names(),
    entries,
    entriesTotal: repo.payload.length,
    load: load as unknown as JsonValue,
  };
}

function stateOf(running: RunningSession): JsonObject {
  const machine = running.session.machine;
  return {
    instance: machine.puzzle as unknown as JsonValue,
    finished: machine.isFinished,
    atom: machine.atom?.ident ?? null,
    phase: machine.progress.processionName ?? machine.state,
    stage: machine.progress.state,
    stageName: machine.progress.processionName,
    stagePosition: machine.progress.processionPosition,
    stageTotal: machine.progress.processionTotal,
    puzzleIndex: machine.progress.puzzleIndex,
    puzzleCount: machine.progress.puzzleCount,
    plan: running.plan as unknown as JsonValue,
    materials: materialRefsOfAtom(
      machine.atom,
      running.repo,
    ) as unknown as JsonValue,
  };
}

function handleFor(): string {
  return `h${nextHandle++}`;
}

function requireSession(handle: string): RunningSession {
  const running = sessions.get(handle);
  if (running === undefined) {
    throw new BridgeError(
      BRIDGE_ERROR.NO_SESSION,
      `未知会话 handle: ${handle}`,
    );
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
  requireAlgorithm(config);
  const repo = decodeSnapshot(repoJson);
  const algodata = decodeAlgodata(algodataJson);
  if (algodata !== null) {
    // algodata 已由 decodeAlgodata 单独校验；内容包由 decodeSnapshot 校验过，
    // 这里不再重复全量 assert（旧实现每次桥调用都多走一遍 950 条校验）。
    repo.algodata = algodata;
  }

  // prepareSummary 只读 algodata 记录（内容包已校验）→ 损坏归 BAD_ALGODATA；
  // 之后的物化/恢复才可能是内容或会话问题。
  const prepared = contextAs(
    BRIDGE_ERROR.BAD_ALGODATA,
    () => prepareSummary(repo, config),
  );
  const session = sessionJson === null || sessionJson === undefined ||
      sessionJson === ""
    ? contextAs(
      BRIDGE_ERROR.BAD_REPO,
      () => startSession(repo, config, prepared, seed ?? undefined),
    )
    : restoreSession(repo, config, sessionJson);

  bindSummariesToAtoms(prepared.summaries, session.atoms);
  const handle = handleFor();
  const running: RunningSession = {
    repo,
    config,
    summaries: prepared.summaries,
    session,
    plan: prepared.plan,
  };
  sessions.set(handle, running);
  return ok({
    handle,
    protocolVersion: BRIDGE_PROTOCOL_VERSION,
    state: stateOf(running),
    plan: running.plan,
  });
}

function getPlan(
  repoJson: string,
  configJson: string | null | undefined,
  algodataJson: string | null | undefined,
): string {
  const { repo, config } = loadRepoInputs(repoJson, configJson, algodataJson);
  // plan 只读内容 ident + algodata 记录；内容包已由 decodeSnapshot 校验过，
  // 这里失败基本只可能是用户状态（algodata）损坏 → 可清档自愈。
  const plan = contextAs(
    BRIDGE_ERROR.BAD_ALGODATA,
    () => planOf(repo, config),
  );
  return ok(plan);
}

function getOverview(
  repoJson: string,
  configJson: string | null | undefined,
  algodataJson: string | null | undefined,
  limit: number | null | undefined,
): string {
  const { repo, config } = loadRepoInputs(repoJson, configJson, algodataJson);
  // overview 要物化 Atom（内容 + algodata）。先做一次轻量摘要校验，把 algodata
  // 记录损坏从内容包错误里区分出来（前者宿主可清档自愈）。
  contextAs(BRIDGE_ERROR.BAD_ALGODATA, () => prepareSummary(repo, config));
  return ok(overviewOf(repo, config, limit));
}

function validateRating(value: unknown): Rating {
  if (
    typeof value !== "number" || !Number.isInteger(value) || value < 0 ||
    value > 5
  ) {
    throw new BridgeError(BRIDGE_ERROR.BAD_RATING, "rating 必须是 0–5 的整数");
  }
  return value as Rating;
}

function submitInternal(handle: string, interactionJson: string): string {
  const running = requireSession(handle);
  let interaction: JsonValue;
  try {
    interaction = jsonCodec.decode(encoder.encode(interactionJson));
  } catch (cause) {
    throw new BridgeError(
      BRIDGE_ERROR.BAD_INTERACTION,
      "interaction 不是合法 JSON",
      {
        cause,
      },
    );
  }
  // 判分/交互失败（提交了错误 mode、当前无题可判等）→ BAD_INTERACTION：
  // 宿主按"这次提交内核无法识别"提示并允许重试。
  const outcome = contextAs(
    BRIDGE_ERROR.BAD_INTERACTION,
    () => running.session.machine.reportInteraction(interaction as never),
  );
  // 重新从 repo.algodata（含本次写穿）做一次轻量摘要，保证 PLAN 数字不过期。
  // summarizeRepo/materializeAtoms 是两批 Electron，不能复用旧摘要。
  running.plan = planFromSummaries(running);
  return ok({
    outcome,
    state: stateOf(running),
    // 会话快照随判分结果一起返回：宿主直接落盘即可，不必再调一次 snapshot
    // 重复序列化同一份会话 + algodata。
    ...snapshotTexts(running),
  });
}

function debugRateInternal(handle: string, ratingValue: unknown): string {
  const running = requireSession(handle);
  const rating = validateRating(ratingValue);
  // 越过当前题直接上报评分：同一台机器上的交互错误同样归 BAD_INTERACTION。
  contextAs(
    BRIDGE_ERROR.BAD_INTERACTION,
    () => running.session.machine.report(rating),
  );
  running.plan = planFromSummaries(running);
  return ok({
    rating,
    state: stateOf(running),
    ...snapshotTexts(running),
  });
}

/**
 * 导出可持久化的 {session, algodata} 文本
 *
 * submit / debugRate 会把它随判分结果一起返回；宿主直接落盘即可，不必再调
 * snapshot（那会把同一份会话 + algodata 再序列化一遍跨桥传输）。
 */
function snapshotTexts(running: RunningSession): {
  session: string;
  algodata: string;
} {
  const stored = createStoredSession(
    running.session.machine.snapshot(),
    running.session.atoms.map((atom) => atom.ident),
  );
  return {
    // 用 jsonCodec 文本：Infinity/NaN 可保真，宿主原样存储/传回。
    session: decoder.decode(
      jsonCodec.encode(stored as unknown as JsonValue),
    ),
    algodata: decoder.decode(
      jsonCodec.encode(running.repo.algodata as unknown as JsonValue),
    ),
  };
}

function snapshotInternal(handle: string): string {
  // 快照序列化失败（机器快照不合法等）→ BAD_SESSION：同一份会话存档不可信，
  // 宿主应清档重开而不是保留半坏状态。
  return wrapAs(BRIDGE_ERROR.BAD_SESSION, () => {
    const running = requireSession(handle);
    return ok(snapshotTexts(running));
  });
}

function resetInternal(handle: string): string {
  const running = requireSession(handle);
  requireAlgorithm(running.config);
  const prepared = contextAs(
    BRIDGE_ERROR.BAD_ALGODATA,
    () => prepareSummary(running.repo, running.config),
  );
  const session = contextAs(
    BRIDGE_ERROR.BAD_REPO,
    () => startSession(running.repo, running.config, prepared),
  );
  bindSummariesToAtoms(prepared.summaries, session.atoms);
  running.session = session;
  running.summaries = prepared.summaries;
  running.plan = prepared.plan;
  return ok({
    handle,
    state: stateOf(running),
    plan: running.plan,
  });
}

/**
 * 调试/代码执行 API 的开关。
 *
 * 默认行为：源码/dev 产物开启；`--release` 构建会在产物开头注入
 * `globalThis.HEURAMS_RELEASE = true`，此时默认关闭。宿主如果确实需要
 * 开发者工具（例如 kDebugMode 下的 KiriMemo），必须在加载内核前显式设置
 * `globalThis.HEURAMS_DEBUG_API = true`。
 */
const debugApiEnabled = (() => {
  const flags = globalThis as unknown as Record<string, unknown>;
  if (flags.HEURAMS_DEBUG_API === true) return true;
  if (flags.HEURAMS_DEBUG_API === false) return false;
  return flags.HEURAMS_RELEASE !== true;
})();

/** 挂到 globalThis 的同步桥 API */
const bridge = {
  protocolVersion: BRIDGE_PROTOCOL_VERSION,
  version: CORE_VERSION,
  core: "heurams-core",
  /** 桥支持的稳定错误码（诊断用；宿主契约仍是 envelope error.code）。 */
  errorCodes: Object.freeze(BRIDGE_ERROR_CODES.map((entry) => entry.code)),
  ...(debugApiEnabled
    ? {
      lispiteEval(source: string): string {
        return wrap(() => lispiteEvalInternal(source));
      },
      debugEval(source: string): string {
        return wrap(() => debugEvalInternal(source));
      },
      lispiteReset(): string {
        return wrap(() => {
          replInterpreter = new Lispite();
          return ok({ reset: true });
        });
      },
    }
    : {}),
  plan(
    repoJson: string,
    configJson?: string | null,
    algodataJson?: string | null,
  ): string {
    return wrapAs(
      BRIDGE_ERROR.BAD_REPO,
      () => getPlan(repoJson, configJson, algodataJson),
    );
  },
  overview(
    repoJson: string,
    configJson?: string | null,
    algodataJson?: string | null,
    limit?: number | null,
  ): string {
    return wrapAs(
      BRIDGE_ERROR.BAD_REPO,
      () => getOverview(repoJson, configJson, algodataJson, limit),
    );
  },
  inspectRepo(repoJson: string): string {
    return wrapAs(BRIDGE_ERROR.BAD_REPO, () => inspectRepoInternal(repoJson));
  },
  materialIndex(repoJson: string): string {
    return wrapAs(BRIDGE_ERROR.BAD_REPO, () => materialIndexInternal(repoJson));
  },
  materialText(repoJson: string, name: string): string {
    return wrapAs(
      BRIDGE_ERROR.BAD_REPO,
      () => materialTextInternal(repoJson, name),
    );
  },
  createSession(
    repoJson: string,
    configJson?: string | null,
    sessionJson?: string | null,
    algodataJson?: string | null,
    seed?: string | null,
  ): string {
    return wrapAs(
      BRIDGE_ERROR.BAD_REPO,
      () =>
        createSessionInternal(
          repoJson,
          configJson,
          sessionJson,
          algodataJson,
          seed,
        ),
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
    return wrapAs(BRIDGE_ERROR.BAD_REPO, () => resetInternal(handle));
  },
  dispose(handle: string): string {
    return wrap(() => {
      sessions.delete(handle);
      return ok({ disposed: true });
    });
  },
  encodeRepo(snapshotJson: string): string {
    return wrapAs(BRIDGE_ERROR.BAD_REPO, () => {
      const snapshot = decodeSnapshot(snapshotJson);
      return ok({ snapshot: decoder.decode(encodeRepoSnapshot(snapshot)) });
    });
  },
  sealRepo(repoContentJson: string): string {
    return wrapAs(BRIDGE_ERROR.BAD_REPO, () => {
      const snapshot = sealRepoContentText(repoContentJson);
      return ok({
        snapshot: decoder.decode(encodeRepoSnapshot(snapshot)),
        contentHash: snapshot.contentHash,
      });
    });
  },
};

(globalThis as unknown as { HeurAMS: typeof bridge }).HeurAMS = bridge;
