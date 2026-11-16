/**
 * RepoSnapshot → 运行时粒子（组装胶水）
 *
 * 这是 repo 数据层与 particles 运行时层之间的唯一入口：
 * 把 `typedef.common`、`schedule`、`algodata` 注入给每个单元，组装出 Atom 列表。
 *
 * 注意：algodata 条目对象是引用传递的——Electron 的写穿语义会让会话评分直接
 * 落在这些对象上；会话结束后用 {@link collectAlgodata} 收集并交给 RepoStore 回写。
 * 快照里缺少条目的 ident 在组装时新建并登记进 `snapshot.algodata`（见
 * {@link ensureAlgodataEntry}），否则新原子的评分只会落在游离对象里，永远无法持久化。
 * @module
 */

import { isJsonObject, type JsonObject, type JsonValue } from "../core/mod.ts";
import {
  type Algorithm,
  assembleAtom,
  type Atom,
  type Clock,
  type ContentExpander,
  type Orbital,
} from "../models/particles/mod.ts";
import { type AlgodataEntry, RepoError, type RepoSnapshot } from "./types.ts";

/** 组装选项：算法/时钟/模板引擎/谜题默认值全部显式注入 */
export interface RepoAssemblyOptions {
  algorithm: Algorithm;
  clock: Clock;
  expander?: ContentExpander;
  /** 谜题全局默认值（对应经典 config 的 interface.puzzles） */
  puzzleDefaults?: JsonObject;
}

/** 把快照组装成运行时 Atom 列表（顺序 = payload 顺序） */
export function atomsFromRepo(
  snapshot: RepoSnapshot,
  options: RepoAssemblyOptions,
): Atom[] {
  const common = requireObject(
    snapshot.typedef["common"],
    "typedef.common",
  );
  const orbital = orbitalFromSchedule(snapshot.schedule);
  const algodataById = new Map<string, JsonObject>(snapshot.algodata);
  const algorithms = new Map<string, Algorithm>([
    [options.algorithm.name, options.algorithm],
  ]);

  return snapshot.payload.map((unit) => {
    const algodata = ensureAlgodataEntry(snapshot, algodataById, unit.ident);
    return assembleAtom(
      {
        ident: unit.ident,
        payload: unit.data,
        common,
        algodata,
        orbital,
        algorithm: options.algorithm.name,
      },
      {
        clock: options.clock,
        algorithms,
        expander: options.expander,
        puzzleDefaults: options.puzzleDefaults,
      },
    );
  });
}

/**
 * 取 `ident` 对应的 algodata 记录；快照里缺失时新建并登记进 `snapshot.algodata`
 *
 * 这是"空 algodata 起步"的关键：Electron 把默认值/评分写穿进传入的对象，只有
 * 该对象同时被 `snapshot.algodata` 引用，会话结束（或桥 submit/snapshot）才能
 * 真正看到新原子的状态。重复调用不会产生重复条目——`byIdent` 索引与快照数组
 * 在首次创建后保持同步。
 *
 * @param byIdent 可复用的 ident → 记录索引（调用方批量处理时传同一个 Map）
 */
export function ensureAlgodataEntry(
  snapshot: RepoSnapshot,
  byIdent: Map<string, JsonObject>,
  ident: string,
): JsonObject {
  const existing = byIdent.get(ident);
  if (existing !== undefined) return existing;
  const created: JsonObject = {};
  byIdent.set(ident, created);
  snapshot.algodata.push([ident, created]);
  return created;
}

/** 从原子收集最新的 algodata（会话结束后回写用） */
export function collectAlgodata(
  atoms: readonly Atom[],
): AlgodataEntry[] {
  return atoms.map((atom) => [atom.ident, atom.electron.algodata]);
}

/**
 * schedule 表 → Orbital
 *
 * 兼容经典 schedule.toml 的字符串概率系数（`"1.0"` → `1`），annotation 等额外字段忽略。
 */
export function orbitalFromSchedule(schedule: JsonObject): Orbital {
  const stages = schedule["schedule"];
  if (
    !Array.isArray(stages) || !stages.every((item) => typeof item === "string")
  ) {
    throw new RepoError("schedule.schedule 必须是字符串数组");
  }
  const rawRoutes = schedule["routes"];
  if (!isJsonObject(rawRoutes)) {
    throw new RepoError("schedule.routes 必须是表");
  }

  const routes: Orbital["routes"] = {};
  for (const [route, items] of Object.entries(rawRoutes)) {
    if (!Array.isArray(items)) {
      throw new RepoError(`schedule.routes.${route} 必须是数组`);
    }
    routes[route] = items.map((item, index) => {
      if (!Array.isArray(item) || item.length !== 2) {
        throw new RepoError(
          `schedule.routes.${route}[${index}] 必须是 [谜题别名, 概率] 二元组`,
        );
      }
      const [alia, possibility] = item as unknown[];
      if (typeof alia !== "string" || alia.length === 0) {
        throw new RepoError(
          `schedule.routes.${route}[${index}] 的谜题别名必须是非空字符串`,
        );
      }
      const numeric = typeof possibility === "number"
        ? possibility
        : Number(possibility);
      if (!Number.isFinite(numeric)) {
        throw new RepoError(
          `schedule.routes.${route}[${index}] 的概率不是有限数字`,
        );
      }
      return [alia, numeric];
    });
  }

  return { schedule: [...stages], routes };
}

/** 取必需对象字段 */
function requireObject(
  value: JsonValue | undefined,
  where: string,
): JsonObject {
  if (value === undefined || !isJsonObject(value)) {
    throw new RepoError(`${where} 必须是对象`);
  }
  return value;
}
