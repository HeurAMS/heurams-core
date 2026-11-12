/**
 * Web demo 的 cngk 真实会话 controller
 *
 * 复用 repo/machine/puzzles，浏览器只收到 IR。配置里的 algorithm/selection 决定
 * 会话算法与选材；可选 SessionStore 让 Web session 跨进程恢复。
 * @module
 */

import { type LearningConfig, resolveSelectionOptions } from "../config/mod.ts";
import { LearningMachine } from "../machine/mod.ts";
import { selectAtoms, type SelectionOptions } from "../machine/selection.ts";
import type { SessionStore } from "../machine/session_store.ts";
import { createDefaultAlgorithmRegistry } from "../models/algorithms/mod.ts";
import {
  type Clock,
  createLispiteExpander,
  type Rating,
} from "../models/particles/mod.ts";
import type { PuzzleInteraction } from "../puzzles/ir.ts";
import { PuzzleLibrary } from "../puzzles/library.ts";
import { createSeed } from "../puzzles/rng.ts";
import { atomsFromRepo } from "../repo/assemble.ts";
import { DEFAULT_DEMO_CONFIG } from "../repo/demo_config.ts";
import {
  type RepoSession,
  type RepoSessionOptions,
  restoreRepoSessionState,
  saveRepoSessionState,
} from "../repo/session.ts";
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

export interface RepoControllerOptions {
  repoDirectory: string;
  /** 学习配置；缺省用 cngk demo 配置 */
  config?: LearningConfig;
  /** 覆盖本次新原子配额（映射到 config.scheduledNew） */
  limit?: number;
  /** 全部原子（含未到期）都进入会话 */
  all?: boolean;
  seed?: string;
  /** 可选：把 machine 快照持久化到该 store，服务器重启后可恢复 */
  sessionStore?: SessionStore;
}

/** 创建一个可 reset 的 cngk 会话 controller */
export async function createRepoController(
  options: RepoControllerOptions,
): Promise<WebSessionController> {
  const config = options.config ?? DEFAULT_DEMO_CONFIG;
  const algorithm = createDefaultAlgorithmRegistry().require(config.algorithm);
  const assembly: RepoSessionOptions = {
    algorithm,
    clock,
    expander: createLispiteExpander(),
    puzzleDefaults: config.puzzleDefaults,
    random: Math.random,
  };
  const store = await openWebRepoStore(options.repoDirectory);
  let restored: RepoSession | null = null;

  if (options.sessionStore !== undefined) {
    restored = await restoreRepoSessionState(
      store,
      options.sessionStore,
      assembly,
    );
    if (restored !== null) {
      console.log(`已恢复 Web session: ${restored.atoms.length} 个原子`);
    }
  }
  let session: RepoSession = restored ??
    await startFresh(store, config, options, assembly);
  if (restored === null && options.sessionStore !== undefined) {
    await saveRepoSessionState(store, options.sessionStore, session);
  }

  return {
    state: () => stateOf(session),
    async submit(
      interaction: PuzzleInteraction,
    ): Promise<WebInteractionResponse> {
      const outcome = session.machine.reportInteraction(interaction);
      if (options.sessionStore !== undefined) {
        await saveRepoSessionState(store, options.sessionStore, session);
      }
      return { outcome, state: stateOf(session) };
    },
    async reset(): Promise<WebPuzzleState> {
      if (options.sessionStore !== undefined) {
        await options.sessionStore.clear();
      }
      session = await startFresh(store, config, options, assembly);
      if (options.sessionStore !== undefined) {
        await saveRepoSessionState(store, options.sessionStore, session);
      }
      return stateOf(session);
    },
    async debugRate(rating: Rating): Promise<WebPuzzleState> {
      // 参考经典 HeurAMS 的 quick_pass/quick_fail：绕过当前题直接上报 rating
      session.machine.report(rating);
      if (options.sessionStore !== undefined) {
        await saveRepoSessionState(store, options.sessionStore, session);
      }
      return stateOf(session);
    },
  };
}

async function startFresh(
  store: Awaited<ReturnType<typeof openWebRepoStore>>,
  config: LearningConfig,
  options: RepoControllerOptions,
  assembly: RepoSessionOptions,
): Promise<RepoSession> {
  const repo = await store.load();
  const allAtoms = atomsFromRepo(repo, assembly);
  const selectionOptions = selectionFor(config, options, allAtoms.length);
  const selected = selectAtoms(allAtoms, selectionOptions).selected;
  const machine = LearningMachine.create(selected, {
    random: Math.random,
    contentHash: repo.contentHash,
    seed: options.seed ?? createSeed(),
    puzzles: PuzzleLibrary.fromSources(repo.puzzles),
    puzzleDefaults: config.puzzleDefaults,
  });
  return { repo, atoms: selected, machine };
}

function selectionFor(
  config: LearningConfig,
  options: RepoControllerOptions,
  totalAtoms: number,
): SelectionOptions {
  if (options.all === true) {
    return {
      includeDue: true,
      includeNew: true,
      includeNotDue: true,
      scheduledNew: totalAtoms,
    };
  }
  const base = resolveSelectionOptions(config);
  return options.limit === undefined
    ? base
    : { ...base, scheduledNew: options.limit };
}

function stateOf(session: RepoSession): WebPuzzleState {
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
