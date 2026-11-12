/**
 * cngk 真实复习 demo（TUI）
 *
 * 加载转换后的 cngk v2 仓库 → LearningConfig 选材 → 算法注册表选算法 →
 * Puzzle IR TUI 复习；每次完成原子把 algodata + machine 快照写回 session，可中断恢复。
 *
 * 用法（在 src/heurams 下）：
 *   deno task repo:review                 # 默认 5 个新原子，SM-2
 *   deno task repo:review -- --all        # 复习全部（含未到期）
 *   deno task repo:review -- --limit 10
 *   deno task repo:review -- --config my-config.toml
 *   deno task repo:review -- --algorithm NSP-0
 *   deno task repo:review -- --reset
 *   deno task repo:review -- --auto       # 非交互自测
 * @module
 */

import { jsonCodec, type JsonValue } from "../core/mod.ts";
import type { KeyEvent } from "../lispite/line_editor.ts";
import type { JsonObject } from "../core/mod.ts";
import { LearningMachine, type MachineSnapshot } from "../machine/mod.ts";
import { type LearningConfig, resolveSelectionOptions } from "../config/mod.ts";
import { selectAtoms, type SelectionOptions } from "../machine/selection.ts";
import { createStoredSession } from "../machine/session_store.ts";
import { createDefaultAlgorithmRegistry } from "../models/algorithms/mod.ts";
import {
  type Atom,
  type Clock,
  createLispiteExpander,
} from "../models/particles/mod.ts";
import type { PuzzleInstance, PuzzleInteraction } from "../puzzles/ir.ts";
import { PuzzleLibrary } from "../puzzles/library.ts";
import { createSeed } from "../puzzles/rng.ts";
import {
  DenoTerminal,
  runPuzzleTui,
  type TuiTerminal,
} from "../puzzles/tui/mod.ts";
import { atomsFromRepo } from "./assemble.ts";
import { loadDemoConfig } from "./demo_config.ts";
import { DenoRepoStore } from "./deno_store.ts";
import { V2_FILE_NAMES } from "./paths.ts";
import { DenoSessionStore } from "./session_store_deno.ts";
import {
  type RepoSession,
  type RepoSessionOptions,
  restoreRepoSessionState,
  saveRepoSessionState,
} from "./session.ts";
import { RepoError, type RepoSnapshot } from "./types.ts";
import { v2FilesFromSnapshot } from "./to_v2.ts";

/** 仓库默认位置（从本文件位置推导 heurams-core/build） */
const DEFAULT_REPO = decodeURIComponent(
  new URL("../../../build/repo-cngk", import.meta.url).pathname,
);
/** session 默认位置（build/cngk-review） */
const DEFAULT_SESSION = decodeURIComponent(
  new URL("../../../build/cngk-review", import.meta.url).pathname,
);

const clock: Clock = {
  timestamp: () => Date.now() / 1000,
  daystamp: () => Math.floor(Date.now() / 86_400_000),
};

interface DemoArgs {
  repo: string;
  session: string;
  config?: string;
  algorithm?: string;
  limit?: number;
  all: boolean;
  reset: boolean;
  auto: boolean;
  help: boolean;
}

async function main(argv: readonly string[]): Promise<number> {
  const args = parseArgs(argv);
  if (args.help) {
    console.log(helpText());
    return 0;
  }
  if (!args.auto && !Deno.stdin.isTerminal()) {
    console.error(
      "当前 stdin 不是终端；交互复习请在真实终端里运行，或加 --auto",
    );
    return 2;
  }

  const loadedConfig = await loadDemoConfig(args.config);
  const config = args.algorithm === undefined
    ? loadedConfig
    : { ...loadedConfig, algorithm: args.algorithm };
  validateAlgorithm(config.algorithm);

  await ensureSessionRepo(args.repo, args.session, args.reset);
  const store = new DenoRepoStore(args.session);
  const sessionStore = new DenoSessionStore(args.session);
  const options = assemblyOptions(config);

  await migrateLegacySession(args.session, sessionStore);
  let session = await restoreRepoSessionState(store, sessionStore, options);
  if (session === null) {
    session = await startNewSession(store, sessionStore, config, args, options);
    if (session === null) {
      console.log("没有需要复习的原子（due=0，且新原子配额为 0 或仓库为空）。");
      return 0;
    }
  }

  if (session.machine.isFinished) {
    console.log("这个 session 已经完成全部复习；加 --reset 开始新 session。");
    return 0;
  }

  const terminal: TuiTerminal = args.auto
    ? new SilentTerminal()
    : new DenoTerminal();

  console.log(`仓库: ${args.session}`);
  console.log(
    `算法: ${config.algorithm} · 本次复习: ${session.atoms.length} 个原子${
      args.auto ? "（自动模式）" : ""
    }`,
  );
  if (!args.auto) {
    console.log(
      "按键: Tab 切焦点 · Enter 提交 · h 提示 · r 重置 · 文本输入中 q 是字符，用 Ctrl-C 退出",
    );
  }

  const stats = { puzzles: 0, ratings: [] as number[] };
  let lastAtom = session.machine.atom?.ident ?? null;
  let aborted = false;
  let indexed = 0;

  while (!session.machine.isFinished) {
    const puzzle = session.machine.puzzle;
    if (puzzle === null) throw new Error("machine 未结束但没有当前谜题");
    indexed += 1;
    const interaction = args.auto ? correctInteraction(puzzle) : undefined;
    const result = await runPuzzleTui(puzzle, {
      terminal,
      title: titleFor(session.repo, session.machine, indexed),
      autoInteraction: interaction,
    });
    if (result.aborted) {
      aborted = true;
      break;
    }

    const outcome = session.machine.reportInteraction(result.interaction);
    stats.puzzles += 1;
    stats.ratings.push(outcome.rating);

    const currentAtom = session.machine.atom?.ident ?? null;
    if (currentAtom !== lastAtom || session.machine.isFinished) {
      await saveRepoSessionState(store, sessionStore, session);
      lastAtom = currentAtom;
    }
  }

  await saveRepoSessionState(store, sessionStore, session);
  if (aborted) {
    console.log("\n已中断，进度已保存。下次运行继续。");
    return 0;
  }
  printSummary(stats);
  return 0;
}

// ============================================================================
// 配置 / 选材 / session
// ============================================================================

function validateAlgorithm(name: string): void {
  createDefaultAlgorithmRegistry().require(name);
}

function assemblyOptions(config: LearningConfig): RepoSessionOptions {
  return {
    algorithm: createDefaultAlgorithmRegistry().require(config.algorithm),
    clock,
    expander: createLispiteExpander(),
    puzzleDefaults: config.puzzleDefaults as JsonObject,
    random: Math.random,
  };
}

function selectionFor(
  config: LearningConfig,
  args: DemoArgs,
  totalAtoms: number,
): SelectionOptions {
  if (args.all) {
    return {
      includeDue: true,
      includeNew: true,
      includeNotDue: true,
      scheduledNew: totalAtoms,
    };
  }
  const base = resolveSelectionOptions(config);
  return args.limit === undefined
    ? base
    : { ...base, scheduledNew: args.limit };
}

async function startNewSession(
  store: DenoRepoStore,
  sessionStore: DenoSessionStore,
  config: LearningConfig,
  args: DemoArgs,
  options: RepoSessionOptions,
): Promise<RepoSession | null> {
  const repo = await store.load();
  const allAtoms = atomsFromRepo(repo, options);
  const selection = selectAtoms(
    allAtoms,
    selectionFor(config, args, allAtoms.length),
  );
  console.log(
    `选材: due=${selection.due.length} fresh=${selection.fresh.length} notDue=${selection.notDue.length} → selected=${selection.selected.length}`,
  );
  if (selection.selected.length === 0) return null;

  const machine = LearningMachine.create(selection.selected, {
    random: Math.random,
    contentHash: repo.contentHash,
    seed: createSeed(),
    puzzles: PuzzleLibrary.fromSources(repo.puzzles),
    puzzleDefaults: config.puzzleDefaults,
  });
  const session: RepoSession = { repo, atoms: selection.selected, machine };
  await saveRepoSessionState(store, sessionStore, session);
  return session;
}

/** 兼容早期 review_demo 的 `{version, atomIdents, machine}` session 文件 */
async function migrateLegacySession(
  sessionDirectory: string,
  sessionStore: DenoSessionStore,
): Promise<void> {
  const path = `${sessionDirectory}/session.json`;
  let bytes: Uint8Array;
  try {
    bytes = await Deno.readFile(path);
  } catch {
    return;
  }
  let value: JsonValue;
  try {
    value = jsonCodec.decode(bytes);
  } catch {
    return;
  }
  if (
    typeof value !== "object" || value === null || Array.isArray(value)
  ) return;
  const record = value as Record<string, unknown>;
  if (record["formatVersion"] === 1) return; // 新格式
  if (record["version"] !== 1) return;
  const atomIdents = record["atomIdents"];
  const machine = record["machine"];
  if (
    !Array.isArray(atomIdents) ||
    !atomIdents.every((ident) => typeof ident === "string") ||
    typeof machine !== "object" || machine === null
  ) return;

  await sessionStore.save(
    createStoredSession(machine as unknown as MachineSnapshot, atomIdents),
  );
  console.log("已迁移旧版 review session 文件到 SessionStore 格式。");
}

// ============================================================================
// 初始化 session 目录（从 build/repo-cngk 复制出可写的 v2 仓库）
// ============================================================================

async function ensureSessionRepo(
  sourceDirectory: string,
  sessionDirectory: string,
  reset: boolean,
): Promise<void> {
  if (reset) await removeIfExists(sessionDirectory);
  if (await exists(`${sessionDirectory}/${V2_FILE_NAMES.manifest}`)) return;

  const source = new DenoRepoStore(sourceDirectory);
  const snapshot = await source.load();
  const files = v2FilesFromSnapshot(snapshot);
  await Deno.mkdir(sessionDirectory, { recursive: true });
  await Promise.all([
    Deno.writeTextFile(
      `${sessionDirectory}/${V2_FILE_NAMES.manifest}`,
      files.manifest,
    ),
    Deno.writeTextFile(
      `${sessionDirectory}/${V2_FILE_NAMES.typedef}`,
      files.typedef,
    ),
    Deno.writeTextFile(
      `${sessionDirectory}/${V2_FILE_NAMES.schedule}`,
      files.schedule,
    ),
    Deno.writeTextFile(
      `${sessionDirectory}/${V2_FILE_NAMES.payload}`,
      files.payload,
    ),
    Deno.writeFile(
      `${sessionDirectory}/${V2_FILE_NAMES.algodata}`,
      files.algodata,
    ),
    Deno.writeFile(
      `${sessionDirectory}/${V2_FILE_NAMES.snapshot}`,
      files.snapshot,
    ),
  ]);
  const puzzleDirectory = `${sessionDirectory}/puzzles`;
  for (const [name, sourceText] of Object.entries(files.puzzles)) {
    await Deno.mkdir(puzzleDirectory, { recursive: true });
    await Deno.writeTextFile(`${puzzleDirectory}/${name}.lisp`, sourceText);
  }
}

// ============================================================================
// 交互辅助
// ============================================================================

function correctInteraction(instance: PuzzleInstance): PuzzleInteraction {
  if (instance.grading.mode === "self") return { mode: "self", rating: 5 };
  const values: Record<string, string | string[]> = {};
  for (const [slot, answer] of Object.entries(instance.grading.expected)) {
    values[slot] = Array.isArray(answer) ? [...answer] : answer;
  }
  return { mode: "auto", values };
}

function titleFor(
  repo: RepoSnapshot,
  machine: LearningMachine,
  index: number,
): string {
  const packageName = typeof repo.manifest["package"] === "string"
    ? repo.manifest["package"]
    : "repo";
  const atom = machine.atom?.ident ?? "?";
  const phase = machine.progress.processionName ?? machine.state;
  return `${packageName} · ${atom} · ${phase} · 第 ${index} 题`;
}

function printSummary(stats: { puzzles: number; ratings: number[] }): void {
  const average = stats.ratings.length === 0
    ? 0
    : stats.ratings.reduce((sum, rating) => sum + rating, 0) /
      stats.ratings.length;
  console.log(`\n完成 ${stats.puzzles} 道题，平均评分 ${average.toFixed(2)}。`);
  console.log("algodata 与 session 快照已保存（SessionStore）。");
}

class SilentTerminal implements TuiTerminal {
  readonly width = 80;
  readonly interactive = false;
  write(_text: string): void {}
  readKey(): Promise<KeyEvent | null> {
    return Promise.resolve(null);
  }
}

// ============================================================================
// CLI
// ============================================================================

function parseArgs(argv: readonly string[]): DemoArgs {
  const args: DemoArgs = {
    repo: DEFAULT_REPO,
    session: DEFAULT_SESSION,
    all: false,
    reset: false,
    auto: false,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    switch (arg) {
      case "--":
        break;
      case "--repo":
        args.repo = requireValue(argv, ++index, arg);
        break;
      case "--session":
        args.session = requireValue(argv, ++index, arg);
        break;
      case "--config":
        args.config = requireValue(argv, ++index, arg);
        break;
      case "--algorithm":
        args.algorithm = requireValue(argv, ++index, arg);
        break;
      case "--limit": {
        const value = Number(requireValue(argv, ++index, arg));
        if (!Number.isInteger(value) || value < 0) {
          throw new RepoError("--limit 必须是非负整数");
        }
        args.limit = value;
        break;
      }
      case "--all":
        args.all = true;
        break;
      case "--reset":
        args.reset = true;
        break;
      case "--auto":
        args.auto = true;
        break;
      case "--help":
      case "-h":
        args.help = true;
        break;
      default:
        throw new RepoError(`未知参数: ${arg}`);
    }
  }
  return args;
}

function requireValue(
  argv: readonly string[],
  index: number,
  flag: string,
): string {
  const value = argv[index];
  if (value === undefined) throw new RepoError(`${flag} 缺少值`);
  return value;
}

function helpText(): string {
  return `cngk 真实复习 demo

用法: deno task repo:review [选项]

选项:
  --repo <dir>        转换后的 v2 仓库（默认 ${DEFAULT_REPO}）
  --session <dir>     可写 session 目录（默认 ${DEFAULT_SESSION}）
  --config <file>     LearningConfig（JSON/TOML，可选）
  --algorithm <name>  覆盖算法（SM-2/NSP-0/SM-15M/FSRS）
  --limit <n>         覆盖本次新原子配额（0 = 不选新原子）
  --all               复习全部原子（含未到期）
  --reset             丢弃已有 session
  --auto              非交互自动答对（用于 smoke test）
  -h, --help          显示帮助

按键: Tab 切焦点 · Enter 提交 · h 提示 · r 重置 · Ctrl-C 退出
      （文本输入聚焦时 q/r/h 是普通字符，避免默写题无法输入）`;
}

// ============================================================================
// 文件工具
// ============================================================================

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
}

async function removeIfExists(path: string): Promise<void> {
  try {
    await Deno.remove(path, { recursive: true });
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
}

if (import.meta.main) {
  try {
    Deno.exit(await main(Deno.args));
  } catch (error) {
    console.error(
      `复习无法开始: ${error instanceof Error ? error.message : String(error)}`,
    );
    Deno.exit(1);
  }
}
