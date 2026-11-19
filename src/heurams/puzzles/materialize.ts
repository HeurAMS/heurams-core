/**
 * 谜题物化分发器
 *
 * 把 machine 的 `PuzzlePlan` + Atom 内容 + 谜题库变成一份 `PuzzleInstance`：
 *
 * - typedef 里是 legacy 表（有 `__origin__`）→ `legacy.ts` 适配器；
 * - typedef 里是字符串引用（如 `"typing"`）→ `repo/puzzles/typing.lisp`；
 * - Lisp 只在这里（core/宿主侧）执行，UI 永远只拿到 IR。
 *
 * 随机由 `(seed, 题 id)` 确定性派生，保证恢复/重放得到同一个题面。
 * @module
 */

import type { JsonObject, JsonValue } from "../core/mod.ts";
import type { SchedulableAtom } from "../models/particles/mod.ts";
import {
  assertPuzzleInstance,
  PUZZLE_IR_VERSION,
  PUZZLE_MATERIALIZER_VERSION,
  puzzleCapabilities,
  type PuzzleDraft,
  PuzzleError,
  type PuzzleInstance,
  type PuzzleNeed,
} from "./ir.ts";
import { isLegacyPuzzleDefinition, materializeLegacyPuzzle } from "./legacy.ts";
import { PuzzleLibrary } from "./library.ts";
import { materializeLispPuzzle } from "./lisp.ts";
import { createDeterministicRandom } from "./rng.ts";

/** 物化输入 */
export interface MaterializePuzzleOptions {
  atom: SchedulableAtom;
  /** 轨道别名（routes 的键，也是 legacy 配置键） */
  alia: string;
  /** 计划里的类型/程序名（legacy `__origin__` 或 Lisp puzzle 名） */
  puzzleType: string;
  library: PuzzleLibrary;
  /** 稳定题 id，如 `atom:procession:index` */
  id: string;
  /** 会话 seed（确定性 RNG 从这里派生） */
  seed: string;
  /** Lisp DSL 的 default 绑定 */
  defaults?: JsonObject;
  /** Lisp DSL 的 atom 元信息绑定 */
  atomMeta?: JsonObject;
}

/** 物化一个谜题实例 */
export function materializePuzzle(
  options: MaterializePuzzleOptions,
): PuzzleInstance {
  const definition = options.atom.puzzlesConfig[options.alia];
  const result = isLegacyPuzzleDefinition(definition)
    ? materializeLegacyPuzzle({
      definition,
      payload: options.atom.content,
      random: createDeterministicRandom(
        `${options.seed}:${options.id}:legacy`,
      ),
      id: options.id,
      seed: options.seed,
      alia: options.alia,
    })
    : materializeLisp({
      options,
      name: resolveLispPuzzleName(options, definition),
    });

  const instance: PuzzleInstance = {
    irVersion: PUZZLE_IR_VERSION,
    materializerVersion: PUZZLE_MATERIALIZER_VERSION,
    id: options.id,
    kind: result.kind,
    seed: options.seed,
    needs: result.needs,
    data: result.draft.data ?? {},
    view: result.draft.view,
    grading: result.draft.grading,
    capabilities: puzzleCapabilities(result.draft.view),
  };
  assertPuzzleInstance(instance);
  return instance;
}

/** 调用 Lisp 编译器并补全 kind */
function materializeLisp(
  input: {
    options: MaterializePuzzleOptions;
    name: string;
  },
): { kind: string; draft: PuzzleDraft; needs: PuzzleNeed[] } {
  const { options, name } = input;
  const source = options.library.get(name);
  if (source === undefined) {
    throw new PuzzleError(`找不到 Lisp 谜题: ${name}`);
  }
  return materializeLispPuzzle(source, {
    payload: options.atom.content,
    defaults: options.defaults,
    atom: options.atomMeta,
    random: createDeterministicRandom(
      `${options.seed}:${options.id}:lisp:${name}`,
    ),
    seed: options.seed,
  });
}

/** 解析 typedef 引用：字符串引用优先，其次计划类型名/别名 */
function resolveLispPuzzleName(
  options: MaterializePuzzleOptions,
  definition: JsonValue | undefined,
): string {
  if (typeof definition === "string" && definition.length > 0) {
    return definition;
  }
  if (options.library.has(options.puzzleType)) return options.puzzleType;
  if (options.library.has(options.alia)) return options.alia;
  throw new PuzzleError(
    `无法物化谜题 ${options.alia}（type=${options.puzzleType}）：既没有 legacy __origin__，谜题库里也没有对应 Lisp 源`,
  );
}
