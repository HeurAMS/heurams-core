/**
 * 仓库会话（repo 快照 + LearningMachine 的粘合层）
 *
 * 把三件事串成一个可持久化的学习会话：
 *
 * 1. `RepoSnapshot` → 组装 atoms → `LearningMachine`（并带上 `contentHash`）；
 * 2. 中断时 `machine.snapshot()`（内含 `repoContentHash`）+ `store.saveAlgodata()`；
 * 3. 恢复时重新加载仓库，先核对 `contentHash`，再 `LearningMachine.fromSnapshot()`。
 *
 * 机器层（machine）不知道 repo 的存在，repo 层也不改机器逻辑——校验和粘合都放这里。
 * @module
 */

import { LearningMachine, type MachineSnapshot } from "../machine/mod.ts";
import { selectAtoms, type SelectionOptions } from "../machine/selection.ts";
import {
  createStoredSession,
  type SessionStore,
  type StoredSession,
} from "../machine/session_store.ts";
import type { Atom } from "../models/particles/mod.ts";
import { PuzzleLibrary } from "../puzzles/library.ts";
import {
  atomsFromRepo,
  collectAlgodata,
  type RepoAssemblyOptions,
} from "./assemble.ts";
import {
  type AlgodataEntry,
  RepoError,
  type RepoSnapshot,
  type RepoStore,
} from "./types.ts";

/** 会话选项：组装依赖 + 可注入随机源 */
export interface RepoSessionOptions extends RepoAssemblyOptions {
  random?: () => number;
  /** 会话随机种子；缺省自动生成，快照里保存 */
  seed?: string;
  /**
   * 本次会话选择哪些原子（到期/新卡/limit）；缺省全部。
   * Web/TUI demo 会用 LearningConfig 的 selection 传入。
   */
  selection?: SelectionOptions;
}

/** 一个仓库学习会话 */
export interface RepoSession {
  /** 打开时的仓库快照（atoms 的 algodata 与它共享引用） */
  readonly repo: RepoSnapshot;
  /** 运行时原子（会话结束后用它们收集 algodata） */
  readonly atoms: Atom[];
  /** 学习机 */
  readonly machine: LearningMachine;
}

/** 从仓库快照开始新会话 */
export function startRepoSession(
  repo: RepoSnapshot,
  options: RepoSessionOptions,
): RepoSession {
  const allAtoms = atomsFromRepo(repo, options);
  const atoms = options.selection === undefined
    ? allAtoms
    : selectAtoms(allAtoms, options.selection).selected;
  const machine = LearningMachine.create(atoms, {
    random: options.random,
    contentHash: repo.contentHash,
    seed: options.seed,
    puzzles: PuzzleLibrary.fromSources(repo.puzzles),
    puzzleDefaults: options.puzzleDefaults,
  });
  return { repo, atoms, machine };
}

/**
 * 从机器快照恢复会话
 *
 * @throws RepoError 仓库内容指纹不匹配（内容被改过/换了一份仓库）或旧快照没有指纹
 */
export function resumeRepoSession(
  repo: RepoSnapshot,
  machineSnapshot: MachineSnapshot,
  options: RepoSessionOptions,
): RepoSession {
  assertRepoIdentity(machineSnapshot, repo);
  const atoms = atomsFromRepo(repo, options);
  const machine = LearningMachine.fromSnapshot(
    machineSnapshot,
    new Map(atoms.map((atom) => [atom.ident, atom])),
    {
      random: options.random,
      puzzles: PuzzleLibrary.fromSources(repo.puzzles),
      puzzleDefaults: options.puzzleDefaults,
    },
  );
  return { repo, atoms, machine };
}

/** 校验机器快照记录的仓库指纹与当前仓库一致 */
export function assertRepoIdentity(
  machineSnapshot: MachineSnapshot,
  repo: RepoSnapshot,
): void {
  const recorded = machineSnapshot.repoContentHash;
  if (recorded === null) {
    throw new RepoError(
      "机器快照没有 repoContentHash（旧版本或不是从仓库开始的会话），无法校验仓库身份",
    );
  }
  if (recorded !== repo.contentHash) {
    throw new RepoError(
      `仓库内容已变化，拒绝恢复会话：快照指纹=${recorded}，当前仓库指纹=${repo.contentHash}`,
    );
  }
}

/** 收集当前会话的 algodata（会话结束/中断时回写） */
export function collectSessionAlgodata(
  session: RepoSession,
): AlgodataEntry[] {
  return collectAlgodata(session.atoms);
}

/** 回写会话的 algodata（唯一可变状态） */
export async function saveRepoSession(
  store: RepoStore,
  session: RepoSession,
): Promise<void> {
  // 回写整张 algodata：选中 atom 的对象与 repo snapshot 共享引用，未参与 atom 保留原状态
  await store.saveAlgodata(session.repo.algodata);
}

/** 把 RepoSession 变成可持久化的 StoredSession */
export function storedSessionFrom(session: RepoSession): StoredSession {
  return createStoredSession(
    session.machine.snapshot(),
    session.atoms.map((atom) => atom.ident),
  );
}

/**
 * 保存“完整会话”：algodata + machine 快照
 *
 * 注意：仓库状态（algodata）与机器快照是两个文件，无法跨文件原子提交；
 * 先写 algodata 再写 session 是折中（崩溃窗口下可能留下“旧会话+新状态”）。
 */
export async function saveRepoSessionState(
  store: RepoStore,
  sessionStore: SessionStore,
  session: RepoSession,
): Promise<void> {
  await store.saveAlgodata(session.repo.algodata);
  await sessionStore.save(storedSessionFrom(session));
}

/**
 * 从 RepoStore + SessionStore 恢复完整会话
 *
 * @returns 没有保存过会话时返回 null
 * @throws RepoError 内容指纹不一致、会话里的原子缺失
 */
export async function restoreRepoSessionState(
  store: RepoStore,
  sessionStore: SessionStore,
  options: RepoSessionOptions,
): Promise<RepoSession | null> {
  const stored = await sessionStore.load();
  if (stored === null) return null;

  const repo = await store.load();
  assertRepoIdentity(stored.machine, repo);

  const allAtoms = atomsFromRepo(repo, options);
  const byIdent = new Map(allAtoms.map((atom) => [atom.ident, atom]));
  const atoms = stored.atomIdents.map((ident) => {
    const atom = byIdent.get(ident);
    if (atom === undefined) {
      throw new RepoError(
        `session 引用的原子在当前仓库中不存在: ${ident}（用 --reset 或清除会话）`,
      );
    }
    return atom;
  });

  const machine = LearningMachine.fromSnapshot(
    stored.machine,
    new Map(atoms.map((atom) => [atom.ident, atom])),
    {
      random: options.random,
      puzzles: PuzzleLibrary.fromSources(repo.puzzles),
      puzzleDefaults: options.puzzleDefaults,
    },
  );
  return { repo, atoms, machine };
}

/** 从 store 加载仓库并开始会话 */
export async function startRepoSessionFromStore(
  store: RepoStore,
  options: RepoSessionOptions,
): Promise<RepoSession> {
  return startRepoSession(await store.load(), options);
}

/** 从 store 加载仓库并恢复会话（会校验仓库指纹） */
export async function resumeRepoSessionFromStore(
  store: RepoStore,
  machineSnapshot: MachineSnapshot,
  options: RepoSessionOptions,
): Promise<RepoSession> {
  return resumeRepoSession(await store.load(), machineSnapshot, options);
}
