/**
 * cngk 真实复习 demo（TUI）
 *
 * 加载转换后的 cngk v2 仓库 → SM-2 会话 → 用 Puzzle IR 的 TUI 参考渲染器逐题复习；
 * 每次完成一个原子就把 algodata + machine 快照写回 session 目录，可中断后恢复。
 *
 * 用法（在 src/heurams 下）：
 *   deno task repo:review                 # 默认从 build/repo-cngk 复制到 build/cngk-review，复习 5 个原子
 *   deno task repo:review -- --all        # 复习全部原子
 *   deno task repo:review -- --limit 10
 *   deno task repo:review -- --reset      # 丢弃 session，重新开始
 *   deno task repo:review -- --auto       # 非交互自测（自动答对并退出摘要）
 *
 * 按键：Tab 切焦点；输入；choices 用 ←/→ 或数字；0–5 自评；Enter 提交；
 *       h 展开提示/答案；r 重置；q 退出。
 * @module
 */

import { jsonCodec, type JsonValue } from "../core/mod.ts";
import type { KeyEvent } from "../lispite/line_editor.ts";
import { LearningMachine, type MachineSnapshot } from "../machine/mod.ts";
import { sm2Algorithm } from "../models/algorithms/mod.ts";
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
import { DenoRepoStore } from "./deno_store.ts";
import { V2_FILE_NAMES } from "./paths.ts";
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

/** cngk 的谜题默认值（来自经典 config 的 interface.puzzles） */
const PUZZLE_DEFAULTS = {
  cloze: { min_denominator: " 1" },
  mcq: { max_riddles_num: "2" },
};

interface DemoArgs {
  repo: string;
  session: string;
  limit: number;
  all: boolean;
  reset: boolean;
  auto: boolean;
  help: boolean;
}

interface DemoState {
  version: 1;
  atomIdents: string[];
  machine: MachineSnapshot;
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

  await ensureSessionRepo(args.repo, args.session, args.reset);
  const store = new DenoRepoStore(args.session);
  const repo = await store.load();
  const allIdents = repo.payload.map((unit) => unit.ident);
  const state = await readState(args.session);
  const session = state === null
    ? startNewSession(repo, allIdents, args)
    : resumeSession(repo, allIdents, state);

  if (session.machine.isFinished) {
    console.log("这个 session 已经完成全部复习；加 --reset 开始新 session。");
    return 0;
  }

  const terminal: TuiTerminal = args.auto
    ? new SilentTerminal()
    : new DenoTerminal();

  console.log(`仓库: ${args.session}`);
  console.log(
    `本次复习: ${session.atoms.length} 个原子${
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
    if (puzzle === null) {
      throw new Error("machine 未结束但没有当前谜题");
    }
    indexed += 1;
    const title = titleFor(repo, session.machine, indexed);
    const interaction = args.auto ? correctInteraction(puzzle) : undefined;

    const result = await runPuzzleTui(puzzle, {
      terminal,
      title,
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
      await persist(store, args.session, repo, session);
      lastAtom = currentAtom;
    }
  }

  await persist(store, args.session, repo, session);

  if (aborted) {
    console.log("\n已中断，进度已保存。下次运行继续。");
    return 0;
  }
  printSummary(stats);
  return 0;
}

// ============================================================================
// session
// ============================================================================

interface DemoSession {
  readonly machine: LearningMachine;
  readonly atoms: Atom[];
}

interface AssemblyOptions {
  algorithm: typeof sm2Algorithm;
  clock: Clock;
  expander: ReturnType<typeof createLispiteExpander>;
  puzzleDefaults: typeof PUZZLE_DEFAULTS;
}

function assemblyOptions(): AssemblyOptions {
  return {
    algorithm: sm2Algorithm,
    clock,
    expander: createLispiteExpander(),
    puzzleDefaults: PUZZLE_DEFAULTS,
  };
}

/**
 * 只组装本次参与复习的 atom
 *
 * 避免把整份 cngk（950 atom）都构造一遍，也避免给未参与的 algodata 写入 SM-2 默认值。
 * 过滤后的 payload/algodata 条目仍与原 repo 快照共享引用，保存时直接整表回写即可。
 */
function atomsFor(
  repo: RepoSnapshot,
  idents: readonly string[],
): Atom[] {
  const wanted = new Set(idents);
  const subset: RepoSnapshot = {
    ...repo,
    payload: repo.payload.filter((unit) => wanted.has(unit.ident)),
    algodata: repo.algodata.filter(([ident]) => wanted.has(ident)),
  };
  return atomsFromRepo(subset, assemblyOptions());
}

function startNewSession(
  repo: RepoSnapshot,
  allIdents: readonly string[],
  args: DemoArgs,
): DemoSession {
  const idents = args.all ? allIdents : allIdents.slice(0, args.limit);
  const atoms = atomsFor(repo, idents);
  const machine = LearningMachine.create(atoms, {
    random: Math.random,
    contentHash: repo.contentHash,
    seed: createSeed(),
    puzzles: PuzzleLibrary.fromSources(repo.puzzles),
    puzzleDefaults: PUZZLE_DEFAULTS,
  });
  return { machine, atoms };
}

function resumeSession(
  repo: RepoSnapshot,
  allIdents: readonly string[],
  state: DemoState,
): DemoSession {
  const recorded = state.machine.repoContentHash;
  if (recorded !== null && recorded !== repo.contentHash) {
    throw new RepoError(
      "session 的仓库内容指纹与当前仓库不一致（仓库被重新转换过？）；用 --reset 重新开始",
    );
  }
  const known = new Set(allIdents);
  if (state.atomIdents.some((ident) => !known.has(ident))) {
    throw new RepoError(
      "session 里记录的原子在当前仓库中缺失；用 --reset 重新开始",
    );
  }
  const atoms = atomsFor(repo, state.atomIdents);
  const machine = LearningMachine.fromSnapshot(
    state.machine,
    new Map(atoms.map((atom) => [atom.ident, atom])),
    {
      random: Math.random,
      puzzles: PuzzleLibrary.fromSources(repo.puzzles),
      puzzleDefaults: PUZZLE_DEFAULTS,
    },
  );
  return { machine, atoms };
}

async function persist(
  store: DenoRepoStore,
  sessionDirectory: string,
  repo: RepoSnapshot,
  session: DemoSession,
): Promise<void> {
  // 选中原子的 algodata 与 repo 快照共享引用，直接整表回写（保留未参与 atom 的状态）
  await store.saveAlgodata(repo.algodata);

  const state: DemoState = {
    version: 1,
    atomIdents: session.atoms.map((atom) => atom.ident),
    machine: session.machine.snapshot(),
  };
  await writeAtomic(
    `${sessionDirectory}/session.json`,
    jsonCodec.encode(state as unknown as JsonValue),
  );
}

async function readState(sessionDirectory: string): Promise<DemoState | null> {
  let bytes: Uint8Array;
  try {
    bytes = await Deno.readFile(`${sessionDirectory}/session.json`);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return null;
    throw error;
  }
  const value = jsonCodec.decode(bytes);
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new RepoError("session.json 格式非法");
  }
  const record = value as Record<string, unknown>;
  if (record["version"] !== 1) {
    throw new RepoError("session.json 版本不支持");
  }
  const atomIdents = record["atomIdents"];
  const machine = record["machine"];
  if (
    !Array.isArray(atomIdents) ||
    !atomIdents.every((ident) => typeof ident === "string") ||
    typeof machine !== "object" || machine === null
  ) {
    throw new RepoError("session.json 字段非法");
  }
  return {
    version: 1,
    atomIdents: atomIdents as string[],
    machine: machine as MachineSnapshot,
  };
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
  if (instance.grading.mode === "self") {
    return { mode: "self", rating: 5 };
  }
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
  const progress = machine.progress;
  const phase = progress.processionName ?? machine.state;
  return `${packageName} · ${atom} · ${phase} · 第 ${index} 题`;
}

function printSummary(stats: { puzzles: number; ratings: number[] }): void {
  const average = stats.ratings.length === 0
    ? 0
    : stats.ratings.reduce((sum, rating) => sum + rating, 0) /
      stats.ratings.length;
  console.log(
    `\n完成 ${stats.puzzles} 道题，平均评分 ${average.toFixed(2)}。`,
  );
  console.log("algodata 与 session 快照已保存。");
}

/** 自动模式用：不读键盘、不打印 TUI（避免污染摘要） */
class SilentTerminal implements TuiTerminal {
  readonly width = 80;
  readonly interactive = false;

  write(_text: string): void {
    // auto 模式不输出屏幕
  }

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
    limit: 5,
    all: false,
    reset: false,
    auto: false,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    switch (arg) {
      case "--":
        // deno task 会把 `--` 原样传进来；忽略它
        break;
      case "--repo":
        args.repo = requireValue(argv, ++index, arg);
        break;
      case "--session":
        args.session = requireValue(argv, ++index, arg);
        break;
      case "--limit":
        args.limit = Number(requireValue(argv, ++index, arg));
        if (!Number.isInteger(args.limit) || args.limit < 1) {
          throw new RepoError("--limit 必须是正整数");
        }
        break;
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
  --repo <dir>      转换后的 v2 仓库（默认 ${DEFAULT_REPO}）
  --session <dir>   可写 session 目录（默认 ${DEFAULT_SESSION}）
  --limit <n>       本次复习前 n 个原子（默认 5）
  --all             复习全部原子
  --reset           丢弃已有 session
  --auto            非交互自动答对（用于 smoke test）
  -h, --help        显示帮助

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

async function writeAtomic(path: string, data: Uint8Array): Promise<void> {
  const temp = `${path}.tmp-${crypto.randomUUID()}`;
  await Deno.writeFile(temp, data);
  await Deno.rename(temp, path);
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
