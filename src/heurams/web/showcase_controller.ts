/**
 * Web showcase controller：一次展示 cngk 的三种 legacy 谜题（recognition/cloze/mcq）
 *
 * 用于验证 Web IR 渲染器能覆盖三类题，而不依赖 cngk schedule 是否包含 mcq。
 * 判分仍走 core 的 gradePuzzle；reset 回到第一题。
 * @module
 */

import { ADVANCE_RATING } from "../machine/mod.ts";
import { sm2Algorithm } from "../models/algorithms/mod.ts";
import {
  type Clock,
  createLispiteExpander,
  type Rating,
} from "../models/particles/mod.ts";
import { gradePuzzle } from "../puzzles/grade.ts";
import type { PuzzleInstance, PuzzleInteraction } from "../puzzles/ir.ts";
import { PuzzleLibrary } from "../puzzles/library.ts";
import { materializePuzzle } from "../puzzles/materialize.ts";
import { atomsFromRepo } from "../repo/assemble.ts";
import { RepoError, type RepoSnapshot } from "../repo/types.ts";
import { openWebRepoStore } from "./repo_store.ts";
import type {
  WebInteractionResponse,
  WebPuzzleState,
  WebSessionController,
} from "./protocol.ts";

const clock: Clock = {
  timestamp: () => Date.now() / 1000,
  daystamp: () => Math.floor(Date.now() / 86_400_000),
};

const PUZZLE_DEFAULTS = {
  cloze: { min_denominator: " 1" },
  mcq: { max_riddles_num: "2" },
};

const SHOWCASE_ALIASES = [
  "Recognition",
  "FillBlank",
  "SelectMeaning",
] as const;

export interface ShowcaseOptions {
  repoDirectory: string;
  seed?: string;
}

/** 创建 showcase controller */
export async function createShowcaseController(
  options: ShowcaseOptions,
): Promise<WebSessionController> {
  const repo = await (await openWebRepoStore(options.repoDirectory)).load();
  const atom = firstAtom(repo);
  const library = PuzzleLibrary.fromSources(repo.puzzles);
  const instances: PuzzleInstance[] = SHOWCASE_ALIASES.map((alia) => {
    const definition = atom.puzzlesConfig[alia];
    if (
      typeof definition !== "object" || definition === null ||
      Array.isArray(definition)
    ) {
      throw new RepoError(`showcase 需要 typedef 里的 ${alia} 谜题定义`);
    }
    const origin = (definition as Record<string, unknown>)["__origin__"];
    if (typeof origin !== "string") {
      throw new RepoError(`showcase 的 ${alia} 缺少 __origin__`);
    }
    return materializePuzzle({
      atom,
      alia,
      puzzleType: origin,
      library,
      id: `showcase:${alia}`,
      seed: options.seed ?? "web-showcase",
      defaults: PUZZLE_DEFAULTS,
      atomMeta: { ident: atom.ident },
    });
  });

  let index = 0;

  const state = (): WebPuzzleState => {
    const instance = instances[index] ?? null;
    return {
      instance,
      finished: instance === null,
      title: instance === null
        ? "showcase · 三种题型演示完成"
        : `showcase · ${instance.kind} · ${index + 1}/${instances.length}`,
      progress: {
        atom: atom.ident,
        phase: "showcase",
        puzzleIndex: index,
        puzzleCount: instances.length,
      },
    };
  };

  return {
    state,
    submit(interaction: PuzzleInteraction): WebInteractionResponse {
      const instance = instances[index];
      if (instance === undefined) {
        throw new Error("showcase 已经结束");
      }
      const outcome = gradePuzzle(instance, interaction);
      index += 1;
      return { outcome, state: state() };
    },
    reset(): Promise<WebPuzzleState> {
      index = 0;
      return Promise.resolve(state());
    },
    debugRate(rating: Rating): WebPuzzleState {
      // showcase 没有 machine；调试语义简化为：及格才前进，否则留在当前题
      if (rating >= ADVANCE_RATING) {
        index = Math.min(index + 1, instances.length);
      }
      return state();
    },
  };
}

/** 取第一个原子（只组装一个，避免碰 950 个） */
function firstAtom(repo: RepoSnapshot) {
  const first = repo.payload[0];
  if (first === undefined) throw new RepoError("仓库没有 payload");
  const subset: RepoSnapshot = {
    ...repo,
    payload: [first],
    algodata: repo.algodata.filter(([ident]) => ident === first.ident),
  };
  const atoms = atomsFromRepo(subset, {
    algorithm: sm2Algorithm,
    clock,
    expander: createLispiteExpander(),
    puzzleDefaults: PUZZLE_DEFAULTS,
  });
  const atom = atoms[0];
  if (atom === undefined) throw new RepoError("无法组装第一个原子");
  return atom;
}
