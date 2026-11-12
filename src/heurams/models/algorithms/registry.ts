/**
 * 算法注册表
 *
 * 内核不维护全局单例；宿主从配置里的 `algorithm` 名字取实例，再注入 machine/Electron。
 * 注册表只是"名字 → 纯策略对象"的薄索引，方便 TUI/Web/CLI 与 LearningConfig 对接。
 * @module
 */

import { type Algorithm, ParticleError } from "../particles/mod.ts";
import { fsrsAlgorithm } from "./fsrs.ts";
import { nsp0Algorithm } from "./nsp0.ts";
import { sm15mAlgorithm } from "./sm15m.ts";
import { sm2Algorithm } from "./sm2.ts";

/** 算法注册表端口 */
export interface AlgorithmRegistry {
  /** 按名字取算法；不存在返回 undefined */
  get(name: string): Algorithm | undefined;
  /** 按名字取算法；不存在抛 ParticleError */
  require(name: string): Algorithm;
  /** 全部算法（注册顺序） */
  list(): Algorithm[];
  /** 全部算法名 */
  names(): string[];
}

/** 从算法实例列表创建注册表（重名直接报错） */
export function createAlgorithmRegistry(
  algorithms: readonly Algorithm[],
): AlgorithmRegistry {
  const byName = new Map<string, Algorithm>();
  const order: Algorithm[] = [];
  for (const algorithm of algorithms) {
    if (algorithm.name.length === 0) {
      throw new ParticleError("算法名字不能为空");
    }
    if (byName.has(algorithm.name)) {
      throw new ParticleError(`重复的算法名: ${algorithm.name}`);
    }
    byName.set(algorithm.name, algorithm);
    order.push(algorithm);
  }
  return {
    get: (name) => byName.get(name),
    require(name) {
      const algorithm = byName.get(name);
      if (algorithm === undefined) {
        throw new ParticleError(
          `未知算法: ${name}（可用: ${
            order.map((item) => item.name).join(", ")
          }）`,
        );
      }
      return algorithm;
    },
    list: () => [...order],
    names: () => order.map((algorithm) => algorithm.name),
  };
}

/** 默认注册表：SM-2 / NSP-0 / SM-15M / FSRS */
export function createDefaultAlgorithmRegistry(): AlgorithmRegistry {
  return createAlgorithmRegistry([
    sm2Algorithm,
    nsp0Algorithm,
    sm15mAlgorithm,
    fsrsAlgorithm,
  ]);
}
