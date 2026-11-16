/**
 * Repo v2 契约（纯类型，不依赖任何平台 API）
 *
 * 数据模型：
 *
 * - `payload` 是**有序数组**，每条单元 = `{ ident, data }`；
 *   顺序显式存在（数组天然保序），不再依赖对象键序，避免了整数样 ident 的重排问题；
 * - `algodata` 是唯一可变用户状态，按 ident 有序存放算法数据；
 * - `manifest / typedef / schedule` 是内容与策略声明（只读）；
 * - `puzzles` 是 repo/puzzles/*.lisp 的源码（有序；名字唯一）。
 *
 * 这个快照就是内核唯一认识的仓库形态：可以：
 * - 由 TOML 适配器从源仓库加载；
 * - 由 core/json_codec 编成字节（浏览器 OPFS / RPC 用），或反向解码；
 * - 直接喂给 `atomsFromRepo()` 组装运行时对象。
 *
 * @module
 */

import type { JsonObject } from "../core/mod.ts";
import type { PuzzleSource } from "../puzzles/ir.ts";
import type { MaterialFile } from "./materials.ts";

/** Repo v2 格式版本 */
export const REPO_FORMAT_VERSION = 2 as const;

/** 仓库格式版本号类型 */
export type RepoFormatVersion = typeof REPO_FORMAT_VERSION;

/** 一条内容单元：ident + 单元内容数据 */
export type RepoUnit = {
  ident: string;
  data: JsonObject;
};

/** 一条算法状态：[ident, { 算法名: 算法数据 }] */
export type AlgodataEntry = [string, JsonObject];

/** 仓库快照（纯 JsonValue 兼容，可直接进 core/json_codec） */
export type RepoSnapshot = {
  formatVersion: RepoFormatVersion;
  manifest: JsonObject;
  typedef: JsonObject;
  schedule: JsonObject;
  payload: RepoUnit[];
  /** repo/puzzles/*.lisp 的源码（按名称有序） */
  puzzles: PuzzleSource[];
  /**
   * 附带资料（材料名 → 文件内容；只有 .md/.txt）。可选：
   * 老内容包没有这一项，此时 contentHash 也不纳入 materials。
   */
  materials?: Record<string, MaterialFile>;
  algodata: AlgodataEntry[];
  /**
   * 内容指纹：manifest/typedef/schedule/payload/puzzles（以及非空 materials）
   * 的规范化 SHA-256。不含 algodata（用户状态可变）；由 `sealRepoSnapshot`
   * 统一计算。
   */
  contentHash: string;
};

/** 未盖内容指纹的快照（加载器构造中间态） */
export type RepoSnapshotContent = Omit<RepoSnapshot, "contentHash">;

/** 内容指纹覆盖的部分（不含 algodata，也不含 contentHash 自身） */
export type RepoContent = Pick<
  RepoSnapshot,
  | "formatVersion"
  | "manifest"
  | "typedef"
  | "schedule"
  | "payload"
  | "puzzles"
  | "materials"
>;

/**
 * 仓库存储端口
 *
 * 内核/上层只依赖它：`load` 给快照，`saveAlgodata` 回写唯一可变状态。
 * Deno fs、OPFS、IndexedDB、RPC 都是它的实现。
 */
export interface RepoStore {
  load(): Promise<RepoSnapshot>;
  saveAlgodata(entries: readonly AlgodataEntry[]): Promise<void>;
}

/** repo 层错误（格式、校验、迁移失败等） */
export class RepoError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "RepoError";
  }
}
