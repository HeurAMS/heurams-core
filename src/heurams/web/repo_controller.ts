/**
 * Web demo 的 cngk 真实会话 controller
 *
 * 复用 repo/machine/puzzles，浏览器只收到 IR。reset 会从磁盘重新加载仓库（丢弃内存进度）。
 * @module
 */

import { LearningMachine } from "../machine/mod.ts";
import type { Rating } from "../models/particles/mod.ts";
import { sm2Algorithm } from "../models/algorithms/mod.ts";
import {
  type Atom,
  type Clock,
  createLispiteExpander,
} from "../models/particles/mod.ts";
import type { PuzzleInteraction } from "../puzzles/ir.ts";
import { PuzzleLibrary } from "../puzzles/library.ts";
import { createSeed } from "../puzzles/rng.ts";
import { atomsFromRepo } from "../repo/assemble.ts";
import { type RepoSnapshot } from "../repo/types.ts";
import { openWebRepoStore } from "./repo_store.ts";
import type {
  WebInteractionResponse,
  WebProgress,
  WebPuzzleState,
  WebSessionController,
} from "./protocol.ts";

const clock: Clock = {
  timestamp: () => Date.now() / 1000,
  daystamp: () => Math.floor(Date.now() / 86_400_000),
};

/** cngk 的谜题默认值（与 repo/review_demo.ts 保持一致） */
const PUZZLE_DEFAULTS = {
  cloze: { min_denominator: " 1" },
  mcq: { max_riddles_num: "2" },
};

export interface RepoControllerOptions {
  repoDirectory: string;
  /** 只复习前 n 个原子；不传表示全部 */
  limit?: number;
  seed?: string;
}

interface RunningSession {
  repo: RepoSnapshot;
  atoms: Atom[];
  machine: LearningMachine;
}

/** 创建一个可 reset 的 cngk 会话 controller */
export async function createRepoController(
  options: RepoControllerOptions,
): Promise<WebSessionController> {
  let session = await startSession(options);

  return {
    state: () => stateOf(session),
    submit(interaction: PuzzleInteraction): WebInteractionResponse {
      const outcome = session.machine.reportInteraction(interaction);
      return { outcome, state: stateOf(session) };
    },
    async reset(): Promise<WebPuzzleState> {
      session = await startSession(options);
      return stateOf(session);
    },
    debugRate(rating: Rating): WebPuzzleState {
      // 参考经典 HeurAMS 的 quick_pass/quick_fail：绕过当前题直接上报 rating
      session.machine.report(rating);
      return stateOf(session);
    },
  };
}

async function startSession(
  options: RepoControllerOptions,
): Promise<RunningSession> {
  const repo = await (await openWebRepoStore(options.repoDirectory)).load();
  const idents = options.limit === undefined
    ? repo.payload.map((unit) => unit.ident)
    : repo.payload.slice(0, options.limit).map((unit) => unit.ident);
  const atoms = atomsFor(repo, idents);
  const machine = LearningMachine.create(atoms, {
    random: Math.random,
    contentHash: repo.contentHash,
    seed: options.seed ?? createSeed(),
    puzzles: PuzzleLibrary.fromSources(repo.puzzles),
    puzzleDefaults: PUZZLE_DEFAULTS,
  });
  return { repo, atoms, machine };
}

function atomsFor(repo: RepoSnapshot, idents: readonly string[]): Atom[] {
  const wanted = new Set(idents);
  const subset: RepoSnapshot = {
    ...repo,
    payload: repo.payload.filter((unit) => wanted.has(unit.ident)),
    algodata: repo.algodata.filter(([ident]) => wanted.has(ident)),
  };
  return atomsFromRepo(subset, {
    algorithm: sm2Algorithm,
    clock,
    expander: createLispiteExpander(),
    puzzleDefaults: PUZZLE_DEFAULTS,
  });
}

function stateOf(session: RunningSession): WebPuzzleState {
  const machine = session.machine;
  const instance = machine.puzzle;
  const progress = machine.progress;
  const packageName = typeof session.repo.manifest["package"] === "string"
    ? session.repo.manifest["package"]
    : "cngk";
  const phase = progress.processionName ?? machine.state;
  return {
    instance,
    finished: machine.isFinished,
    title: machine.isFinished
      ? `${packageName} · 本次复习完成`
      : `${packageName} · ${machine.atom?.ident ?? ""} · ${phase}`,
    progress: progressOf(machine, phase),
  };
}

function progressOf(
  machine: LearningMachine,
  phase: string,
): WebProgress {
  return {
    atom: machine.atom?.ident ?? null,
    phase,
    puzzleIndex: machine.progress.puzzleIndex,
    puzzleCount: machine.progress.puzzleCount,
  };
}
