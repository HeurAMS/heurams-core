/**
 * 会话持久化契约（SessionStore）
 *
 * 一个可持久化的会话 = **学习机快照**（{@link MachineSnapshot}） + **会话原子 ident 表**。
 * ident 表单独存一份，是因为恢复时要由 repo 层按 ident 重新组装原子：机器快照里的
 * `router.atoms` / `runtime` 只记录调度状态，不含 payload 内容；显式保存会话原子表，
 * repo/session 层才能比较"旧会话 + 新仓库"的差异（原子被删/改名/内容版本变化）。
 *
 * 这一层只做**结构校验**（格式版本、字段类型、ident 非空且唯一）；机器快照是否
 * "可恢复"（router/position 的引用一致性、谜题实例合法性、seed 等）仍由
 * `LearningMachine.fromSnapshot()` 自己校验——机器层不重复造第二套语义校验。
 * 仓库内容指纹（`machine.repoContentHash`）也只做类型校验，比对由 repo/session 层负责。
 *
 * 平台实现：
 * - {@link MemorySessionStore}：纯内存，测试/预览/不支持持久化的宿主；
 * - `repo/session_store_deno.ts`：Deno 文件系统（json_codec 编码 + 同目录 tmp/rename）；
 * - `repo/session_store_opfs.ts`：浏览器 OPFS（writable close 提交）。
 *
 * @module
 */

import { MachineError, type MachineSnapshot } from "./types.ts";

/** 会话持久化格式版本（与机器快照自己的 `formatVersion` 独立演进） */
export const SESSION_FORMAT_VERSION = 1 as const;

/**
 * 持久化的会话
 *
 * 纯 JsonValue 兼容，可直接交给 `core/json_codec` 编码成字节。
 */
export type StoredSession = {
  /** 持久化格式版本 */
  formatVersion: 1;
  /** 本会话包含的原子 ident（非空字符串、唯一；顺序为会话创建时的原子顺序） */
  atomIdents: string[];
  /** 学习机快照（恢复时交给 `LearningMachine.fromSnapshot`） */
  machine: MachineSnapshot;
};

/**
 * 会话存储端口
 *
 * 三个实现（内存 / Deno 文件系统 / OPFS）共享同一语义：
 * - `load()`：没有保存过会话时返回 `null`（不是错误）；
 * - `save()`：整体覆盖上一条会话（原子替换，不会留下半截数据）；
 * - `clear()`：幂等删除，之后 `load()` 返回 `null`。
 */
export interface SessionStore {
  load(): Promise<StoredSession | null>;
  save(session: StoredSession): Promise<void>;
  clear(): Promise<void>;
}

/**
 * 组装一个会话对象
 *
 * ident 表会拷贝一份（外部数组之后修改不影响会话）；`machine` 保持引用语义
 * （不做深拷贝），需要与调用方隔离时交给 {@link MemorySessionStore} 或存储实现的
 * 序列化/深拷贝行为。
 *
 * @throws MachineError ident 表或机器快照结构非法（提前失败，不等到 save）
 */
export function createStoredSession(
  machine: MachineSnapshot,
  atomIdents: readonly string[],
): StoredSession {
  const session: StoredSession = {
    formatVersion: SESSION_FORMAT_VERSION,
    atomIdents: [...atomIdents],
    machine,
  };
  assertStoredSession(session);
  return session;
}

/**
 * 严格校验会话结构（断言函数）
 *
 * 校验范围刻意只到"结构"：会话版本、ident 表、机器快照信封字段。语义上的可恢复性
 * 由 `LearningMachine.fromSnapshot()` 负责，避免两处校验逻辑各自漂移。
 *
 * @throws MachineError 结构非法
 */
export function assertStoredSession(
  value: unknown,
): asserts value is StoredSession {
  if (!isPlainObject(value)) {
    throw new MachineError("会话必须是对象");
  }
  if (value["formatVersion"] !== SESSION_FORMAT_VERSION) {
    throw new MachineError(
      `不支持的会话格式版本: ${String(value["formatVersion"])}`,
    );
  }
  assertAtomIdents(value["atomIdents"]);
  assertMachineSnapshotShape(value["machine"]);
}

/**
 * 内存会话存储
 *
 * 深拷贝隔离：`save()` 时克隆入参、`load()` 时克隆返回值，外部对快照对象的修改
 * 不会影响已保存的会话（也避免调用方拿到内部状态后原地修改）。
 */
export class MemorySessionStore implements SessionStore {
  #session: StoredSession | null = null;

  load(): Promise<StoredSession | null> {
    return Promise.resolve(
      this.#session === null ? null : cloneSession(this.#session),
    );
  }

  save(session: StoredSession): Promise<void> {
    // Promise 接口保持"以 rejection 报告输入非法"的语义（不向调用方同步抛）
    try {
      assertStoredSession(session);
    } catch (error) {
      return Promise.reject(error);
    }
    this.#session = cloneSession(session);
    return Promise.resolve();
  }

  clear(): Promise<void> {
    this.#session = null;
    return Promise.resolve();
  }
}

// ============================================================================
// 内部校验
// ============================================================================

/** 是否普通对象（排除 null / 数组） */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** ident 表：字符串数组，元素非空且唯一 */
function assertAtomIdents(value: unknown): void {
  if (!Array.isArray(value)) {
    throw new MachineError("会话缺少 atomIdents 数组");
  }
  const seen = new Set<string>();
  for (let index = 0; index < value.length; index += 1) {
    const ident: unknown = value[index];
    if (typeof ident !== "string" || ident.length === 0) {
      throw new MachineError(`atomIdents[${index}] 必须是非空字符串`);
    }
    if (seen.has(ident)) {
      throw new MachineError(`atomIdents 里出现重复 ident: ${ident}`);
    }
    seen.add(ident);
  }
}

/**
 * 机器快照的"信封"结构校验
 *
 * 与 `LearningMachine` 恢复前的信封检查保持同一层：版本 + 必备对象字段 +
 * runtime 标志形状 + 两个可选/可空标量；更深的状态一致性交给机器自己校验。
 */
function assertMachineSnapshotShape(value: unknown): void {
  if (!isPlainObject(value)) {
    throw new MachineError("会话缺少 machine 对象");
  }
  if (value["formatVersion"] !== 1) {
    throw new MachineError(
      `不支持的机器快照版本: ${String(value["formatVersion"])}`,
    );
  }
  if (!isPlainObject(value["router"])) {
    throw new MachineError("机器快照缺少 router");
  }
  if (!isPlainObject(value["position"])) {
    throw new MachineError("机器快照缺少 position");
  }
  const runtime = value["runtime"];
  if (!isPlainObject(runtime)) {
    throw new MachineError("机器快照缺少 runtime");
  }
  for (const [ident, flags] of Object.entries(runtime)) {
    if (!isPlainObject(flags)) {
      throw new MachineError(`机器快照 runtime 中 ${ident} 的标志不是对象`);
    }
  }
  const repoContentHash = value["repoContentHash"];
  if (repoContentHash !== null && typeof repoContentHash !== "string") {
    throw new MachineError("机器快照 repoContentHash 必须是字符串或 null");
  }
  const seed = value["seed"];
  if (seed !== undefined && (typeof seed !== "string" || seed.length === 0)) {
    throw new MachineError("机器快照 seed 必须是非空字符串");
  }
}

/**
 * 会话深拷贝
 *
 * structuredClone 保留 `NaN` / `±Infinity` / `-0` / `undefined`，和 json_codec
 * 的保真目标一致，但不需要先过一遍字节流。
 */
function cloneSession(session: StoredSession): StoredSession {
  return structuredClone(session);
}
