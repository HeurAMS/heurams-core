/**
 * Efficiency：把内容包当作整体处理的轻量解析层。
 *
 * 启动/排程/建会话只需要知道每个单元的 ident、算法状态、是否激活/到期；
 * 不需要展开 Lisp 内容、构建 Nucleon、生成谜题。这个模块用 Electron 构造
 * 轻量摘要（AtomSummary），选材后再按 ident 只实例化被选中的 Atom。
 *
 * 这样 950 条内容的启动成本是 O(950) 次轻量算法状态读取，而不是 O(950)
 * 次内容展开；详细内容只在真正要看/复习的单元上解析。
 *
 * @module
 */

import { isJsonObject, type JsonObject } from "../core/mod.ts";
import {
  type Algorithm,
  assembleAtom,
  type Atom,
  type Clock,
  type ContentExpander,
  Electron,
  type Orbital,
} from "../models/particles/mod.ts";
import type { SelectableAtom } from "../machine/selection.ts";
import { ensureAlgodataEntry, orbitalFromSchedule } from "../repo/assemble.ts";
import { RepoError, type RepoSnapshot } from "../repo/types.ts";

/** 轻量单元摘要：满足选材接口，同时保留算法状态读取入口。 */
export interface AtomSummary extends SelectableAtom {
  readonly ident: string;
  readonly electron: Electron;
}

export interface SummaryOptions {
  algorithm: Algorithm;
  clock: Clock;
}

/** 只构建算法状态摘要，不展开内容。 */
export function summarizeRepo(
  snapshot: RepoSnapshot,
  options: SummaryOptions,
): AtomSummary[] {
  const algodataById = new Map<string, JsonObject>(snapshot.algodata);
  return snapshot.payload.map((unit) => {
    // 摘要只是选材用的临时视图：不把 950 条新条目回填进快照。否则每次
    // snapshot/持久化都会带上整包默认记录（~150KB），桥/SharedPreferences
    // 每个动作都要传输、编码、写盘一次，移动端会出现可感延迟。
    // 真正会被写入的是 materializeAtoms 实例化过的原子（见该函数）。
    const algodata = algodataById.get(unit.ident) ?? {};
    const electron = new Electron(unit.ident, algodata, {
      clock: options.clock,
      algorithm: options.algorithm,
    });
    return {
      ident: unit.ident,
      electron,
      isActivated: () => electron.isActivated(),
      isDue: () => electron.isDue(),
    };
  });
}

export interface MaterializeOptions {
  algorithm: Algorithm;
  clock: Clock;
  expander?: ContentExpander;
  puzzleDefaults?: JsonObject;
}

/**
 * 按 ident 列表实例化 Atom；顺序由调用方给定。
 *
 * 只处理被请求的单元，不做全量 payload.map。ident 不存在时抛 RepoError。
 */
export function materializeAtoms(
  snapshot: RepoSnapshot,
  options: MaterializeOptions,
  idents: readonly string[],
): Atom[] {
  const common = snapshot.typedef["common"];
  if (!isJsonObject(common)) {
    throw new RepoError("typedef.common 必须是对象");
  }
  const orbital: Orbital = orbitalFromSchedule(snapshot.schedule);
  const payloadById = new Map(
    snapshot.payload.map((unit) => [unit.ident, unit]),
  );
  const algodataById = new Map<string, JsonObject>(snapshot.algodata);
  const algorithms = new Map<string, Algorithm>([
    [options.algorithm.name, options.algorithm],
  ]);

  return idents.map((ident) => {
    const unit = payloadById.get(ident);
    if (unit === undefined) {
      throw new RepoError(`内容包中不存在单元: ${ident}`);
    }
    // 与 summarizeRepo 使用同一条回填路径：同一 ident 拿到同一个对象
    const algodata = ensureAlgodataEntry(snapshot, algodataById, ident);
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
