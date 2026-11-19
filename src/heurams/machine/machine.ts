/**
 * LearningMachine —— 可中断/可恢复的学习会话
 *
 * 把 Router / Procession / Expander 三层串成一个可驱动的会话：
 *
 * ```ts
 * const machine = LearningMachine.create(atoms, { random });
 * while (!machine.isFinished) {
 *   const puzzle = machine.puzzle;      // 当前要呈现的谜题计划
 *   machine.report(ratingFromUi);       // 报告评分，机器自己推进/收尾原子
 * }
 * ```
 *
 * 评分策略与经典实现一致：
 * - 评分 >= {@link ADVANCE_RATING} 才前进到下一题；否则同一题重来；
 * - 全部谜题答完后按整轮最低分收尾该原子；质量 <= 3 的原子会 append 回队尾重来；
 * - 新原子在收尾时激活并锁定最低分 5；所有队列结束后 Router 统一 lock + revise。
 *
 * 快照恢复：
 *
 * ```ts
 * const bytes = jsonCodec.encode(machine.snapshot());          // 中断时
 * const atoms = new Map(reassembleAtoms(...).map(a => [a.ident, a])); // repo 重新组装
 * const resumed = LearningMachine.fromSnapshot(snapshot, atoms);
 * ```
 *
 * 注意：快照包含机器状态、Atom.runtime、**当前谜题实例**与会话 seed；repo 内容与
 * algodata 由 repo 层持久化（algodata 本来就是唯一可变状态）。当前题面冻结在快照里，
 * 恢复后不会重新随机；谜题随机由 `(seed, 题 id)` 确定性派生。
 *
 * 冻结题面带 `PuzzleInstance.materializerVersion`：恢复时版本不是当前值
 * （或旧快照没有该字段）就按 `(seed, 题 id)` **确定性重建**题面，保证物化语义
 * 升级（如单空 cloze 不再生成 bank）对所有宿主一致生效，宿主不再自造版本号。
 * @module
 */

import type { JsonObject } from "../core/mod.ts";
import type { AtomRuntime, SchedulableAtom } from "../models/particles/mod.ts";
import { gradePuzzle } from "../puzzles/grade.ts";
import {
  assertPuzzleInstance,
  PUZZLE_MATERIALIZER_VERSION,
  type PuzzleInstance,
  type PuzzleInteraction,
  type PuzzleOutcome,
} from "../puzzles/ir.ts";
import { PuzzleLibrary } from "../puzzles/library.ts";
import { materializePuzzle } from "../puzzles/materialize.ts";
import { createSeed } from "../puzzles/rng.ts";
import { Expander } from "./expander.ts";
import { Procession } from "./procession.ts";
import { Router } from "./router.ts";
import { ExpanderState, type RouterStateType } from "./states.ts";
import {
  MachineError,
  type MachineSnapshot,
  type PuzzlePlan,
} from "./types.ts";

/** 达到该评分才前进到下一题（与经典实现一致） */
export const ADVANCE_RATING = 4;

/** LearningMachine 构造选项 */
export interface LearningMachineOptions {
  /** 随机源；缺省 Math.random。可恢复会话需要可确定性注入 */
  random?: () => number;
  /**
   * 仓库内容指纹（可选，由 repo 层注入）
   *
   * - `create` 时直接保存进会话；
   * - `fromSnapshot` 时若提供，则与快照里的 `repoContentHash` 比对：不一致抛
   *   {@link MachineError}；快照没有记录指纹（旧快照）时采用该值。
   *
   * 机器层仍只把它当不透明字符串，不解析仓库内容。
   */
  contentHash?: string;
  /** Lisp 谜题库（repo/puzzles/*.lisp）；缺省为空库（仍支持 legacy __origin__） */
  puzzles?: PuzzleLibrary;
  /** 谜题默认值（Lisp DSL 的 `default` 绑定） */
  puzzleDefaults?: JsonObject;
  /**
   * 会话随机种子；缺省自动生成，快照里保存
   *
   * `fromSnapshot` 时若提供：快照有 seed 且不同 → {@link MachineError}；
   * 快照缺 seed（旧快照）→ 采用该值。
   */
  seed?: string;
}

/** 给 UI 用的进度快照（纯展示，不参与持久化） */
export interface MachineProgress {
  state: RouterStateType;
  finished: boolean;
  processionIndex: number;
  processionName: string | null;
  /** 当前阶段内已处理到第几个原子（0 起） */
  processionPosition: number;
  /** 当前阶段队列总长度（会因回忆失败 append 增长） */
  processionTotal: number;
  atom: string | null;
  puzzle: PuzzlePlan | null;
  puzzleIndex: number;
  puzzleCount: number;
}

/** 可中断/可恢复的学习会话 */
export class LearningMachine {
  readonly router: Router;
  readonly #random: () => number;
  readonly #repoContentHash: string | null;
  readonly #puzzles: PuzzleLibrary;
  readonly #puzzleDefaults: JsonObject | undefined;
  readonly #seed: string;
  #procession: Procession | null = null;
  #atom: SchedulableAtom | null = null;
  #expander: Expander | null = null;
  #puzzle: PuzzleInstance | null = null;

  private constructor(
    router: Router,
    random: () => number,
    repoContentHash: string | null,
    seed: string,
    puzzles: PuzzleLibrary,
    puzzleDefaults: JsonObject | undefined,
  ) {
    this.router = router;
    this.#random = random;
    this.#repoContentHash = repoContentHash;
    this.#seed = seed;
    this.#puzzles = puzzles;
    this.#puzzleDefaults = puzzleDefaults;
  }

  /** 创建新会话 */
  static create(
    atoms: readonly SchedulableAtom[],
    options: LearningMachineOptions = {},
  ): LearningMachine {
    const machine = new LearningMachine(
      Router.create(atoms),
      options.random ?? Math.random,
      options.contentHash ?? null,
      options.seed ?? createSeed(),
      options.puzzles ?? PuzzleLibrary.fromSources([]),
      options.puzzleDefaults,
    );
    machine.#advance();
    return machine;
  }

  /**
   * 从快照恢复
   *
   * 快照自带 `repoContentHash` 与 `seed`；调用方还可以通过 `options` 传入期望值：
   *
   * - `options.contentHash` 与快照记录不同 → {@link MachineError}；快照没有记录
   *   （旧快照）时采用调用方的值；
   * - `options.seed` 与快照 seed 不同 → {@link MachineError}；快照缺 seed
   *   （旧快照）时采用调用方的值。
   *
   * @param snapshot 机器快照（可由 core/json_codec 解码得到）
   * @param atomsById 由 repo 重新组装好的原子，按 ident 索引
   * @param options 随机源 / 谜题库 / 指纹与 seed 的期望值
   */
  static fromSnapshot(
    snapshot: MachineSnapshot,
    atomsById: ReadonlyMap<string, SchedulableAtom>,
    options: LearningMachineOptions = {},
  ): LearningMachine {
    const raw = assertSnapshotEnvelope(snapshot);
    const repoContentHash = resolveRepoContentHash(
      raw["repoContentHash"],
      options.contentHash,
    );
    const seed = resolveSeed(raw["seed"], options.seed);

    const router = Router.fromSnapshot(snapshot.router, atomsById);
    applyRuntimeFlags(router, snapshot.runtime, atomsById);

    const machine = new LearningMachine(
      router,
      options.random ?? Math.random,
      repoContentHash,
      seed,
      options.puzzles ?? PuzzleLibrary.fromSources([]),
      options.puzzleDefaults,
    );

    const position = snapshot.position;
    if (!Number.isInteger(position.procession) || position.procession < -1) {
      throw new MachineError(
        `快照位置非法: procession=${String(position.procession)}`,
      );
    }

    if (position.procession === -1) {
      if (!router.finalized) {
        throw new MachineError("快照标记已结束，但 Router 尚未 finalize");
      }
      if (position.atom !== null || position.expander !== null) {
        throw new MachineError("已结束的快照不应带当前原子/展开器");
      }
      if (position.puzzle !== null && position.puzzle !== undefined) {
        throw new MachineError("已结束的快照不应带当前谜题");
      }
      return machine;
    }

    if (router.finalized) {
      throw new MachineError("快照未结束，但 Router 已经 finalize");
    }
    if (position.procession >= router.processions.length) {
      throw new MachineError(
        `快照队列下标越界: ${position.procession} / ${router.processions.length}`,
      );
    }

    const procession = router.processions[position.procession];
    const atom = procession.currentAtom;
    if (atom === null || atom.ident !== position.atom) {
      throw new MachineError(
        `快照当前原子与队列状态不一致: ${String(position.atom)} vs ${
          atom?.ident ?? "null"
        }`,
      );
    }
    if (position.expander === null) {
      throw new MachineError("进行中的快照缺少 Expander 状态");
    }

    const expander = Expander.fromSnapshot(atom, position.expander);
    if (position.expander.route !== procession.route) {
      throw new MachineError("快照展开器阶段与队列阶段不一致");
    }

    router.state = procession.route;
    machine.#procession = procession;
    machine.#atom = atom;
    machine.#expander = expander;

    if (position.puzzle === null || position.puzzle === undefined) {
      // 旧快照没有冻结题面：按 seed + 题 id 重新物化（确定性）
      machine.#puzzle = machine.#materializeCurrentPuzzle();
    } else if (
      (position.puzzle as { readonly materializerVersion?: unknown })
        .materializerVersion === PUZZLE_MATERIALIZER_VERSION
    ) {
      assertPuzzleInstance(position.puzzle);
      machine.#puzzle = position.puzzle;
    } else {
      // 冻结题面来自旧物化器（缺 materializerVersion 或语义已变）：
      // 按 (seed, 题 id) 确定性重建，而不是继续渲染旧题面。语义变化包括单空
      // cloze 不再带 bank、bank 占用语义修正等；仓库身份由调用方用
      // repoContentHash 校验，重建结果与中断前同题。
      machine.#puzzle = machine.#materializeCurrentPuzzle();
    }
    return machine;
  }

  /** 当前路由阶段 */
  get state(): RouterStateType {
    return this.router.state;
  }

  /** 是否已经结束（所有队列 finalize 完成） */
  get isFinished(): boolean {
    return this.#procession === null;
  }

  /** 当前队列 */
  get procession(): Procession | null {
    return this.#procession;
  }

  /** 当前原子 */
  get atom(): SchedulableAtom | null {
    return this.#atom;
  }

  /** 当前展开器 */
  get expander(): Expander | null {
    return this.#expander;
  }

  /** 当前应呈现的谜题实例（UI 直接消费 IR）；结束后为 null */
  get puzzle(): PuzzleInstance | null {
    return this.#puzzle;
  }

  /** 当前谜题计划（调试/内部用） */
  get puzzlePlan(): PuzzlePlan | null {
    return this.#expander?.currentPuzzle ?? null;
  }

  /** 进度信息（给 UI；不参与持久化） */
  get progress(): MachineProgress {
    if (this.#procession === null || this.#atom === null) {
      return {
        state: this.router.state,
        finished: true,
        processionIndex: -1,
        processionName: null,
        processionPosition: 0,
        processionTotal: 0,
        atom: null,
        puzzle: null,
        puzzleIndex: 0,
        puzzleCount: 0,
      };
    }
    return {
      state: this.router.state,
      finished: false,
      processionIndex: this.router.processions.indexOf(this.#procession),
      processionName: this.#procession.name,
      processionPosition: this.#procession.cursor,
      processionTotal: this.#procession.totalLength,
      atom: this.#atom.ident,
      puzzle: this.puzzlePlan,
      puzzleIndex: this.#expander?.cursor ?? 0,
      puzzleCount: this.#expander?.puzzles.length ?? 0,
    };
  }

  /**
   * 报告当前谜题的评分并推进
   *
   * 评分 < {@link ADVANCE_RATING} 时停留在当前谜题（经典行为：同一题重来）；
   * 全部谜题完成后收尾当前原子。
   */
  report(rating: number): void {
    if (this.#procession === null || this.#atom === null) return;
    if (!Number.isFinite(rating)) {
      throw new MachineError(`评分必须是有限数字: ${String(rating)}`);
    }
    const expander = this.#expander;
    if (expander === null) {
      throw new MachineError("进行中的会话缺少展开器");
    }

    // 恢复快照时可能恰好停在 retronly 边界：直接收尾
    if (expander.state === ExpanderState.RETRONLY) {
      this.#finishAtom(expander.quality);
      return;
    }

    expander.report(rating);
    if (rating >= ADVANCE_RATING) {
      expander.forward();
      // 用 getter 避免 TS 对 state 的窄化（forward 会改状态）
      if (expander.isFinishedPuzzles) {
        this.#finishAtom(expander.quality);
      } else {
        // 同一原子内的下一题；题面按 (seed, id) 确定性物化
        this.#puzzle = this.#materializeCurrentPuzzle();
      }
    }
  }

  /**
   * 提交前端交互并自动判分
   *
   * rating 映射由 core 统一决定（见 `puzzles/grade.ts`），前端不重复实现策略。
   */
  reportInteraction(interaction: PuzzleInteraction): PuzzleOutcome {
    const puzzle = this.#puzzle;
    if (puzzle === null) {
      throw new MachineError("当前没有可判分的谜题");
    }
    const outcome = gradePuzzle(puzzle, interaction);
    this.report(outcome.rating);
    return outcome;
  }

  /** 导出快照：纯 JsonValue，引用级拼装，可直接进 codec */
  snapshot(): MachineSnapshot {
    const runtime = Object.fromEntries(
      this.router.atoms.map((atom) => [atom.ident, { ...atom.runtime }]),
    );

    const position = this.#procession === null || this.#atom === null ||
        this.#expander === null
      ? { procession: -1, atom: null, expander: null, puzzle: null }
      : {
        procession: this.router.processions.indexOf(this.#procession),
        atom: this.#atom.ident,
        expander: this.#expander.snapshot(),
        puzzle: this.#puzzle,
      };

    return {
      formatVersion: 1,
      router: this.router.snapshot(),
      position,
      runtime,
      repoContentHash: this.#repoContentHash,
      seed: this.#seed,
    };
  }

  /** 收尾当前原子：经典 atom_reporter + 失败重排 + 前进到下一个原子 */
  #finishAtom(quality: number): void {
    const atom = this.#atom;
    const procession = this.#procession;
    if (atom === null || procession === null) return;

    if (!atom.runtime.locked) {
      if (!atom.isActivated()) {
        // 新原子：激活 + 锁定，最低分固定 5（经典行为）
        atom.activate();
        atom.lock(true);
        atom.minimize(5);
      } else {
        atom.minimize(quality);
      }
    }

    if (quality <= 3) procession.append();
    procession.forward(1);
    this.#advance();
  }

  /**
   * 定位到下一个「有题可出」的原子/队列；队列全部完成时 finalize
   *
   * 展开计划为空（routes 别名在当前 puzzlesConfig 里没有定义 / 该阶段没有配置）
   * 时不能去物化兜底的 Recognition —— 那会在原子没有 Recognition 定义时直接抛
   * {@link PuzzleError}。正确语义与 Expander 层的「缺失定义跳过」一致：
   *
   * - 跳过该原子：`procession.forward(1)`，不评分、不激活、不重排；
   * - 继续在同一个循环里找下一个原子 / 下一个阶段；
   * - 队列全部走完 → `router.currentProcession()` 返回 null，正常 finalize。
   */
  #advance(): void {
    while (true) {
      const procession = this.router.currentProcession();
      if (procession === null) {
        this.#procession = null;
        this.#atom = null;
        this.#expander = null;
        this.#puzzle = null;
        return;
      }

      const atom = procession.currentAtom;
      if (atom === null) {
        throw new MachineError(
          `队列 ${procession.name} 标记为进行中但没有当前原子`,
        );
      }

      const expander = Expander.create(atom, procession.route, this.#random);
      if (expander.puzzles.length === 0) {
        // 本阶段没有可物化谜题：跳过该原子，继续找下一个
        procession.forward(1);
        continue;
      }

      this.#procession = procession;
      this.#atom = atom;
      this.#expander = expander;
      this.#puzzle = this.#materializeCurrentPuzzle();
      return;
    }
  }

  /** 把当前计划物化成 Puzzle IR（确定性 id/seed） */
  #materializeCurrentPuzzle(): PuzzleInstance {
    const atom = this.#atom;
    const expander = this.#expander;
    const procession = this.#procession;
    if (atom === null || expander === null || procession === null) {
      throw new MachineError("没有当前原子，无法物化谜题");
    }
    const plan = expander.currentPuzzle;
    const processionIndex = this.router.processions.indexOf(procession);
    const id = `${atom.ident}:${processionIndex}:${expander.cursor}`;
    return materializePuzzle({
      atom,
      alia: plan.alia,
      puzzleType: plan.puzzleType,
      library: this.#puzzles,
      id,
      seed: this.#seed,
      defaults: this.#puzzleDefaults,
      atomMeta: {
        ident: atom.ident,
        route: procession.route,
        attemptIndex: expander.cursor,
      },
    });
  }
}

/** 校验快照外壳（版本、必要对象）—— 解码后的数据可能来自不可信存储 */
function assertSnapshotEnvelope(
  snapshot: MachineSnapshot,
): Record<string, unknown> {
  const raw = snapshot as unknown as Record<string, unknown>;
  if (raw["formatVersion"] !== 1) {
    throw new MachineError(
      `不支持的快照版本: ${String(raw["formatVersion"])}`,
    );
  }
  if (typeof raw["router"] !== "object" || raw["router"] === null) {
    throw new MachineError("快照缺少 router");
  }
  if (typeof raw["position"] !== "object" || raw["position"] === null) {
    throw new MachineError("快照缺少 position");
  }
  if (typeof raw["runtime"] !== "object" || raw["runtime"] === null) {
    throw new MachineError("快照缺少 runtime");
  }

  const runtime = raw["runtime"] as Record<string, unknown>;
  for (const [ident, flags] of Object.entries(runtime)) {
    if (typeof flags !== "object" || flags === null) {
      throw new MachineError(`快照 runtime 中 ${ident} 的标志不是对象`);
    }
  }
  return raw;
}

/**
 * 校验并解析 seed
 *
 * 旧快照没有 seed → 优先用调用方提供的 seed，否则生成新 seed；
 * 快照有 seed 且调用方给了不同的值 → 抛错（避免静默恢复成另一个随机序列）。
 */
function resolveSeed(value: unknown, override: string | undefined): string {
  if (
    override !== undefined &&
    (typeof override !== "string" || override.length === 0)
  ) {
    throw new MachineError("options.seed 必须是非空字符串");
  }
  if (value === undefined || value === null) return override ?? createSeed();
  if (typeof value !== "string" || value.length === 0) {
    throw new MachineError("快照 seed 必须是非空字符串");
  }
  if (override !== undefined && override !== value) {
    throw new MachineError(
      `快照 seed 与 options.seed 不一致: "${value}" vs "${override}"`,
    );
  }
  return value;
}

/**
 * 校验并解析 repoContentHash
 *
 * 旧快照没有指纹 → 采用调用方提供的值（没有则 null）；
 * 快照有指纹且调用方给了不同的值 → 抛错（防止把旧进度套到另一份仓库上）。
 */
function resolveRepoContentHash(
  value: unknown,
  override: string | undefined,
): string | null {
  if (override !== undefined && typeof override !== "string") {
    throw new MachineError("options.contentHash 必须是字符串");
  }
  if (value === undefined || value === null) return override ?? null;
  if (typeof value !== "string") {
    throw new MachineError("快照 repoContentHash 必须是字符串或 null");
  }
  if (override !== undefined && override !== value) {
    throw new MachineError(
      `快照 repoContentHash 与 options.contentHash 不一致: "${value}" vs "${override}"`,
    );
  }
  return value;
}

/** 把快照里的 Atom.runtime 写回原子（含缺失/多余校验） */
function applyRuntimeFlags(
  router: Router,
  runtime: Record<string, AtomRuntime>,
  atomsById: ReadonlyMap<string, SchedulableAtom>,
): void {
  const expected = new Set(router.atoms.map((atom) => atom.ident));
  for (const ident of Object.keys(runtime)) {
    if (!expected.has(ident)) {
      throw new MachineError(`快照 runtime 含未知原子: ${ident}`);
    }
  }

  for (const atom of router.atoms) {
    const flags = runtime[atom.ident];
    if (flags === undefined) {
      throw new MachineError(`快照 runtime 缺少原子: ${atom.ident}`);
    }
    if (
      typeof flags.locked !== "boolean" ||
      typeof flags.minRate !== "number" ||
      typeof flags.newActivation !== "boolean"
    ) {
      throw new MachineError(`原子 ${atom.ident} 的 runtime 标志格式非法`);
    }
    const live = atomsById.get(atom.ident);
    if (live === undefined) {
      throw new MachineError(`原子 ${atom.ident} 未注入`);
    }
    live.runtime.locked = flags.locked;
    live.runtime.minRate = flags.minRate;
    live.runtime.newActivation = flags.newActivation;
  }
}
