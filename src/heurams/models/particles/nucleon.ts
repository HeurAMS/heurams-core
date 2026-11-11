/**
 * Nucleon（核子）—— 内容粒子
 *
 * 只读内容容器：把仓库里的 `payload` 与 `typedef.common` 合并，再交给注入的
 * {@link ContentExpander} 做**两阶段展开**（先主数据，后 puzzles），最后得到
 * {@link Nucleon.data}。
 *
 * 与经典 Python 实现的差异（有意为之）：
 *
 * - 内容展开失败**不再静默降级**为原始数据，而是抛 {@link ParticleError}，由调用方
 *   决定是修模板还是接受降级；
 * - 缺少 `puzzles` 字段视为空对象，而不是让整个粒子构造失败；
 * - 展开引擎是注入的端口：现在可以传恒等函数，之后可以接 Lispite
 *   （`lisp:` 模板）而不改 particles。
 *
 * 导出：`snapshot()` 只返回**源数据** `payload/common`（引用，零拷贝）。展开后的
 * `data` 是派生数据，不进导出格式，导入时重新展开即可。
 *
 * @module
 */

import {
  isJsonObject,
  type JsonObject,
  type JsonValue,
} from "../../core/mod.ts";
import { ParticleError } from "./types.ts";

/** 模板展开时的环境（与经典 Evalizer 的三个绑定一致） */
export interface ExpansionEnvironment {
  /** 展开到一半的主数据（第一阶段时 puzzles 为空对象） */
  readonly payload: JsonObject;
  /** 同 payload，兼容旧模板里的 `nucleon` 别名 */
  readonly nucleon: JsonObject;
  /** 谜题全局默认值（来自配置，注入而非全局单例） */
  readonly default: JsonObject;
}

/**
 * 内容展开端口
 *
 * 递归遍历 `value`，把模板字符串替换成展开结果。恒等实现见
 * {@link identityExpander}；未来接 Lispite 时在 repo/适配层实现这个端口。
 */
export type ContentExpander = (
  value: JsonValue,
  environment: ExpansionEnvironment,
) => JsonValue;

/** 恒等展开器：不做模板替换（只做合并、两阶段流程仍然成立） */
export const identityExpander: ContentExpander = (value) => value;

/** Nucleon 构造选项 */
export interface NucleonOptions {
  /** 模板展开器，缺省恒等 */
  expander?: ContentExpander;
  /** 谜题默认值，缺省空对象 */
  puzzleDefaults?: JsonObject;
}

/** Nucleon 的可导出快照（源数据，零映射） */
export type NucleonSnapshot = {
  ident: string;
  payload: JsonObject;
  common: JsonObject;
};

/** 内容粒子：只读展开结果 + 源数据引用 */
export class Nucleon {
  /** 记忆单元标识 */
  readonly ident: string;
  /** 源 payload（只读引用，导出用） */
  readonly payload: JsonObject;
  /** 源 common（只读引用，导出用） */
  readonly common: JsonObject;
  /** 展开后的只读内容（派生数据，不导出） */
  readonly data: JsonObject;

  constructor(
    ident: string,
    payload: JsonObject,
    common: JsonObject,
    options: NucleonOptions = {},
  ) {
    this.ident = ident;
    this.payload = payload;
    this.common = common;
    this.data = expandContent(ident, payload, common, options);
  }

  /** 谜题定义表（内容里的 `puzzles` 字段，缺失时为空对象） */
  get puzzles(): JsonObject {
    const puzzles = this.data["puzzles"];
    return isJsonObject(puzzles) ? puzzles : {};
  }

  /** 读取一个内容字段 */
  get(key: string): JsonValue | undefined {
    return Object.hasOwn(this.data, key) ? this.data[key] : undefined;
  }

  /** 内容中是否包含某字段 */
  has(key: string): boolean {
    return Object.hasOwn(this.data, key);
  }

  /** 导出快照：只含源数据，引用级成本 */
  snapshot(): NucleonSnapshot {
    return { ident: this.ident, payload: this.payload, common: this.common };
  }

  /** 从快照重建（重新展开） */
  static fromSnapshot(
    snapshot: NucleonSnapshot,
    options: NucleonOptions = {},
  ): Nucleon {
    return new Nucleon(
      snapshot.ident,
      snapshot.payload,
      snapshot.common,
      options,
    );
  }
}

/** 合并 + 两阶段展开；所有失败都包成 ParticleError */
function expandContent(
  ident: string,
  payload: JsonObject,
  common: JsonObject,
  options: NucleonOptions,
): JsonObject {
  const expander = options.expander ?? identityExpander;
  const defaults = options.puzzleDefaults ?? {};

  let merged: JsonObject;
  try {
    // 深拷贝，保证展开过程不会改到调用方的 payload/common
    merged = structuredClone({ ...payload, ...common });
  } catch (cause) {
    throw new ParticleError(
      `Nucleon 内容必须是可克隆的 JSON 数据 (ident=${ident})`,
      { cause },
    );
  }

  const rawPuzzles = isJsonObject(merged["puzzles"]) ? merged["puzzles"] : {};
  // 第一阶段看不到 puzzles 的展开结果，先占位成空对象（与经典实现一致）
  merged["puzzles"] = {};

  try {
    const expanded = expander(merged, {
      payload: merged,
      nucleon: merged,
      default: defaults,
    });
    if (!isJsonObject(expanded)) {
      throw new ParticleError(`Nucleon 展开结果必须是对象 (ident=${ident})`);
    }

    const expandedPuzzles = expander(rawPuzzles, {
      payload: expanded,
      nucleon: expanded,
      default: defaults,
    });
    if (!isJsonObject(expandedPuzzles)) {
      throw new ParticleError(
        `Nucleon 的 puzzles 展开结果必须是对象 (ident=${ident})`,
      );
    }

    expanded["puzzles"] = expandedPuzzles;
    return expanded;
  } catch (error) {
    if (error instanceof ParticleError) throw error;
    throw new ParticleError(`Nucleon 内容展开失败 (ident=${ident})`, {
      cause: error,
    });
  }
}
