/**
 * Lisp 谜题库（repo/puzzles/*.lisp 的运行时索引）
 *
 * 只存源码；真正的编译/物化在 `materialize.ts` 里按需执行一次。
 * 不缓存已物化的题面，避免把 session 状态混进库。
 * @module
 */

import { PuzzleError, type PuzzleSource } from "./ir.ts";

/** 谜题名 → 源码 */
export class PuzzleLibrary {
  readonly #sources: Map<string, string>;

  private constructor(sources: Map<string, string>) {
    this.#sources = sources;
  }

  /** 从 repo 快照里的 puzzle 源构造；重名/空名直接报错 */
  static fromSources(
    sources: readonly PuzzleSource[],
  ): PuzzleLibrary {
    const map = new Map<string, string>();
    for (const source of sources) {
      if (source.name.length === 0) {
        throw new PuzzleError("puzzle 源必须有非空 name");
      }
      if (map.has(source.name)) {
        throw new PuzzleError(`重复的 puzzle 名: ${source.name}`);
      }
      if (source.source.trim().length === 0) {
        throw new PuzzleError(`puzzle ${source.name} 的源码为空`);
      }
      map.set(source.name, source.source);
    }
    return new PuzzleLibrary(map);
  }

  /** 是否有某个谜题 */
  has(name: string): boolean {
    return this.#sources.has(name);
  }

  /** 取一份源码 */
  get(name: string): PuzzleSource | undefined {
    const source = this.#sources.get(name);
    return source === undefined ? undefined : { name, source };
  }

  /** 所有谜题名（按名称排序，便于确定性） */
  names(): string[] {
    return [...this.#sources.keys()].sort();
  }

  /** 已加载谜题数量 */
  get size(): number {
    return this.#sources.size;
  }
}
