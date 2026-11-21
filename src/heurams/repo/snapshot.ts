/**
 * 仓库快照的编解码与运行时校验
 *
 * 快照是纯 `JsonValue`，所以这里只做两件事：运行时校验 + 交给 core/json_codec。
 * 校验比 TypeScript 类型更严格（解码后的数据来自不可信存储，必须显式信任边界）。
 * @module
 */

import {
  decodeText,
  jsonCodec,
  type JsonObject,
  type JsonValue,
} from "../core/mod.ts";
import { computeRepoContentHash, isContentHash } from "./content_hash.ts";
import { validateMaterialsMap } from "./materials.ts";
import {
  type AlgodataEntry,
  REPO_FORMAT_VERSION,
  type RepoContent,
  RepoError,
  type RepoFormatVersion,
  type RepoSnapshot,
  type RepoSnapshotContent,
} from "./types.ts";

export interface SnapshotValidationOptions {
  /**
   * 是否重新计算并比对 contentHash。
   *
   * 内容包在打包/远端加载时已经比对过；移动端启动时每次重算 950 条内容的
   * SHA-256 是纯浪费（QuickJS 下可达秒级）。运行时桥可以关闭这一项。
   */
  verifyContentHash?: boolean;
}

/** 可盖章的仓库内容：不含 algodata（用户状态）与 contentHash（指纹本身） */
export type RepoSealContent = Omit<RepoSnapshotContent, "algodata">;

/**
 * 校验任意值是否是合法的仓库**内容**（不含 algodata / contentHash）
 *
 * 内容包加载与宿主构造内容共用这一层校验。内核桥的 `sealRepo` 用它接受
 * 宿主生成的预置单元集内容（例如 KiriMemo 的日记条目），再由
 * {@link sealRepoSnapshot} 盖指纹；任何字段错误都以 RepoError 拒绝。
 */
export function assertRepoContent(
  value: unknown,
): asserts value is RepoSealContent {
  if (!isPlainObject(value)) {
    throw new RepoError("RepoSnapshot 必须是对象");
  }
  if (value["formatVersion"] !== REPO_FORMAT_VERSION) {
    throw new RepoError(
      `不支持的仓库格式版本: ${String(value["formatVersion"])}（期望 ${
        String(REPO_FORMAT_VERSION)
      }）`,
    );
  }

  assertObjectField(value, "manifest");
  assertObjectField(value, "typedef");
  assertObjectField(value, "schedule");

  const payload = value["payload"];
  if (!Array.isArray(payload)) {
    throw new RepoError("RepoSnapshot.payload 必须是数组");
  }
  const idents = new Set<string>();
  payload.forEach((unit, index) => {
    if (!isPlainObject(unit)) {
      throw new RepoError(`payload[${index}] 必须是对象`);
    }
    const ident = unit["ident"];
    if (typeof ident !== "string" || ident.length === 0) {
      throw new RepoError(`payload[${index}].ident 必须是非空字符串`);
    }
    if (idents.has(ident)) {
      throw new RepoError(`payload 里出现重复 ident: ${ident}`);
    }
    idents.add(ident);
    assertObjectField(unit, "data", `payload[${index}].data`);
  });

  const puzzles = value["puzzles"];
  if (!Array.isArray(puzzles)) {
    throw new RepoError("RepoSnapshot.puzzles 必须是数组");
  }
  const puzzleNames = new Set<string>();
  puzzles.forEach((puzzle, index) => {
    if (!isPlainObject(puzzle)) {
      throw new RepoError(`puzzles[${index}] 必须是对象`);
    }
    const name = puzzle["name"];
    const source = puzzle["source"];
    if (typeof name !== "string" || name.length === 0) {
      throw new RepoError(`puzzles[${index}].name 必须是非空字符串`);
    }
    if (typeof source !== "string" || source.trim().length === 0) {
      throw new RepoError(`puzzle ${name} 的源码为空`);
    }
    if (puzzleNames.has(name)) {
      throw new RepoError(`puzzles 里出现重复 name: ${name}`);
    }
    puzzleNames.add(name);
  });

  const materials = value["materials"];
  if (materials !== undefined) {
    try {
      validateMaterialsMap(materials);
    } catch (error) {
      throw new RepoError(
        "RepoSnapshot.materials 非法: " + errorMessage(error),
        { cause: error },
      );
    }
  }
}

/**
 * 校验 algodata 条目列表（[ident, data] 二元组、ident 非空且唯一、data 为对象）
 *
 * algodata 是唯一来自宿主存储/云端/备份的**可变用户状态**，损坏形态比内容包
 * 更常见。桥层用它把"algodata 结构损坏"稳定映射为 BAD_ALGODATA（可清档自愈），
 * 避免和内容包问题一起被误报成不可自愈的 BAD_REPO。
 */
export function assertAlgodataEntries(
  value: unknown,
): asserts value is AlgodataEntry[] {
  if (!Array.isArray(value)) {
    throw new RepoError("RepoSnapshot.algodata 必须是数组");
  }
  const idents = new Set<string>();
  value.forEach((entry, index) => {
    if (!Array.isArray(entry) || entry.length !== 2) {
      throw new RepoError(`algodata[${index}] 必须是 [ident, data] 二元组`);
    }
    const [ident, data] = entry as unknown[];
    if (typeof ident !== "string" || ident.length === 0) {
      throw new RepoError(`algodata[${index}] 的 ident 必须是非空字符串`);
    }
    if (idents.has(ident)) {
      throw new RepoError(`algodata 里出现重复 ident: ${ident}`);
    }
    idents.add(ident);
    if (!isPlainObject(data)) {
      throw new RepoError(`algodata[${index}] 的 data 必须是对象`);
    }
  });
}

/** 校验完整快照：内容 + algodata + contentHash（可选重算比对） */
export function assertRepoSnapshot(
  value: unknown,
  options: SnapshotValidationOptions = {},
): asserts value is RepoSnapshot {
  assertRepoContent(value);
  const record = value as unknown as Record<string, unknown>;

  assertAlgodataEntries(record["algodata"]);

  const contentHash = record["contentHash"];
  if (!isContentHash(contentHash)) {
    throw new RepoError("RepoSnapshot.contentHash 缺失或格式非法");
  }
  if (options.verifyContentHash !== false) {
    const expected = computeRepoContentHash(
      value as unknown as RepoContent,
    );
    if (contentHash !== expected) {
      throw new RepoError(
        `RepoSnapshot.contentHash 与内容不匹配（期望 ${expected}，收到 ${contentHash}）`,
      );
    }
  }
}

/**
 * 把宿主构造的内容 JSON 文本解码、校验并盖指纹
 *
 * 输入只认内容字段（formatVersion / manifest / typedef / schedule / payload /
 * puzzles / 可选 materials）；`algodata` 与 `contentHash` 即使出现也一律忽略
 * （algodata 是用户状态，不属于内容；指纹由内核重算）。返回快照的 algodata 为
 * 空数组，宿主用返回的 contentHash 作为学习进度命名空间。
 */
export function sealRepoContentText(text: string): RepoSnapshot {
  const value = decodeText(text);
  assertRepoContent(value);
  const content: RepoSealContent = {
    formatVersion: value.formatVersion,
    manifest: value.manifest,
    typedef: value.typedef,
    schedule: value.schedule,
    payload: value.payload,
    puzzles: value.puzzles,
  };
  if (value.materials !== undefined) {
    content.materials = value.materials;
  }
  return sealRepoSnapshot({ ...content, algodata: [] });
}

/**
 * 给内容盖指纹，得到完整快照
 *
 * 加载器（classic/v2）构造完内容后统一走这里；校验也在内部完成。
 */
export function sealRepoSnapshot(base: RepoSnapshotContent): RepoSnapshot {
  const normalized = normalizeSnapshotContent(base);
  const contentHash = computeRepoContentHash(normalized);
  const snapshot: RepoSnapshot = { ...normalized, contentHash };
  assertRepoSnapshot(snapshot);
  return snapshot;
}

/**
 * 规范化待盖指纹的内容：空 materials 视同"没有材料"
 *
 * 这样老内容包（无 materials 字段）与显式传空 map 的输入得到同一个快照形状
 * 和同一个 contentHash，不会因为多一个空对象而改指纹。
 */
function normalizeSnapshotContent(
  base: RepoSnapshotContent,
): RepoSnapshotContent {
  const materials = base.materials;
  if (materials === undefined || Object.keys(materials).length > 0) {
    return base;
  }
  const normalized: RepoSnapshotContent = { ...base };
  delete normalized.materials;
  return normalized;
}

/** 取错误信息文本（统一断言层的 cause 包装） */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 把快照编码成字节（纯内存，无 fs） */
export function encodeRepoSnapshot(snapshot: RepoSnapshot): Uint8Array {
  assertRepoSnapshot(snapshot);
  return jsonCodec.encode(snapshot as JsonValue);
}

/** 从字节解码并校验快照 */
export function decodeRepoSnapshot(
  bytes: Uint8Array,
  options: SnapshotValidationOptions = {},
): RepoSnapshot {
  const value = jsonCodec.decode(bytes);
  assertRepoSnapshot(value, options);
  return value;
}

/** 从 JSON 文本解码并校验快照（宿主已经持有文本时免去 UTF-8 往返）。 */
export function decodeRepoSnapshotText(
  text: string,
  options: SnapshotValidationOptions = {},
): RepoSnapshot {
  const value = decodeText(text);
  assertRepoSnapshot(value, options);
  return value;
}

/** algodata 文件的形状：{ format_version, algodata: Entry[] } */
type AlgodataFile = {
  format_version: RepoFormatVersion;
  algodata: AlgodataEntry[];
};

/** 编码 algodata 文件（唯一可变状态） */
export function encodeAlgodataFile(
  entries: readonly AlgodataEntry[],
): Uint8Array {
  const file: AlgodataFile = {
    format_version: REPO_FORMAT_VERSION,
    algodata: entries.map(([ident, data]) => [ident, data]),
  };
  return jsonCodec.encode(file as JsonValue);
}

/** 解码 algodata 文件并校验 */
export function decodeAlgodataFile(bytes: Uint8Array): AlgodataEntry[] {
  const value = jsonCodec.decode(bytes);
  if (!isPlainObject(value)) {
    throw new RepoError("algodata 文件必须是对象");
  }
  if (value["format_version"] !== REPO_FORMAT_VERSION) {
    throw new RepoError(
      `algodata 文件版本不支持: ${String(value["format_version"])}`,
    );
  }
  const entries = value["algodata"];
  if (!Array.isArray(entries)) {
    throw new RepoError("algodata 文件缺少 algodata 数组");
  }
  return entries.map((entry, index) => {
    if (!Array.isArray(entry) || entry.length !== 2) {
      throw new RepoError(`algodata[${index}] 必须是二元组`);
    }
    const [ident, data] = entry as unknown[];
    if (typeof ident !== "string" || !isPlainObject(data)) {
      throw new RepoError(`algodata[${index}] 格式非法`);
    }
    return [ident, data as JsonObject] as AlgodataEntry;
  });
}

// ============================================================================
// 内部工具
// ============================================================================

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertObjectField(
  object: Record<string, unknown>,
  key: string,
  label = key,
): void {
  if (!isPlainObject(object[key])) {
    throw new RepoError(`RepoSnapshot.${label} 必须是对象`);
  }
}
