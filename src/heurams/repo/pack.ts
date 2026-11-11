/**
 * 仓库分发：内容包（content package）
 *
 * 可分发的仓库 = **内容包 + 用户状态**：
 *
 * - 内容包只包含只读内容（manifest / typedef / schedule / payload / puzzles）与元数据，
 *   用 `repo.snapshot.json`（内容快照）和 `package.json`（包元数据）两个文件描述；
 * - 用户状态（algodata）**永远不进内容包**；需要初始进度时，另行写
 *   `algodata.seed.json`（seed 只用于可选初始化，不属于内容的一部分）；
 * - `contentHash` 只覆盖内容与策略（见 `content_hash.ts`），所以剥离 algodata
 *   之后快照仍然合法、指纹保持不变。
 *
 * 本模块全部是纯函数（不碰 fs / Deno）：打包流程见 `pack_cli.ts`，
 * 内容包的 Deno 加载/回写见 `snapshot_store.ts`。
 * @module
 */

import { jsonCodec, type JsonObject } from "../core/mod.ts";
import { CONTENT_HASH_PREFIX, isContentHash } from "./content_hash.ts";
import { assertRepoSnapshot, encodeRepoSnapshot } from "./snapshot.ts";
import {
  type AlgodataEntry,
  REPO_FORMAT_VERSION,
  RepoError,
  type RepoSnapshot,
} from "./types.ts";

/** 内容包里各文件的固定文件名 */
export const PACKAGE_FILE_NAMES = {
  /** 内容快照（algodata 为空） */
  snapshot: "repo.snapshot.json",
  /** 包元数据（确定性 JSON，无时间戳） */
  meta: "package.json",
  /** 可选初始状态（不是内容的一部分） */
  seed: "algodata.seed.json",
} as const;

/** 未显式指定且 manifest.version 缺失时使用的默认包版本 */
export const DEFAULT_PACKAGE_VERSION = "0.1.0";

/** contentHash 缩略（去掉 `sha256:` 前缀后的十六进制）取多少位做目录名 */
const CONTENT_HASH_SHORT_LENGTH = 12;

/**
 * 包元数据
 *
 * 字段顺序固定（见 {@link encodePackageMeta}），且不含打包时间等易变信息，
 * 保证相同输入打包出相同字节。
 */
export interface PackageMeta {
  /** 仓库内容格式版本（与 RepoSnapshot.formatVersion 一致） */
  formatVersion: 2;
  /** 包名（来自 manifest.package） */
  package: string;
  /** 包版本（CLI 传入、manifest.version 或默认 {@link DEFAULT_PACKAGE_VERSION}） */
  version: string;
  /** 内容指纹（RepoSnapshot.contentHash；不覆盖 algodata） */
  contentHash: string;
  /** 可选标题（来自 manifest.title） */
  title?: string;
  /** 可选作者（来自 manifest.author） */
  author?: string;
  /** 可选描述（来自 manifest.desc） */
  desc?: string;
}

/** 打包选项 */
export interface PackRepoOptions {
  /** 显式指定包版本；缺省时依次回退 manifest.version、{@link DEFAULT_PACKAGE_VERSION} */
  version?: string;
}

/** 打包结果：内容数据 + 可直接写盘的确定性字节 */
export interface PackedContentPackage {
  meta: PackageMeta;
  /** 剥离 algodata 后的内容快照（contentHash 与原快照一致） */
  snapshot: RepoSnapshot;
  /** `encodeRepoSnapshot(snapshot)` 的字节 */
  snapshotBytes: Uint8Array;
  /** 标准 JSON UTF-8 字节（无时间戳，确定性） */
  metaBytes: Uint8Array;
  /** 源仓库的状态（仅用于可选 seed，不进入内容包） */
  sourceAlgodata: AlgodataEntry[];
}

/**
 * 把源仓库快照打包成可分发的内容包（纯函数）
 *
 * - 内容包里的 `snapshot.algodata` 恒为 `[]`，但 `contentHash` 沿用源快照
 *   （contentHash 不覆盖 algodata，剥离后仍然合法）；
 * - 源仓库的 algodata 原样放进 `sourceAlgodata`，调用方可选择写成 seed；
 * - meta 的字节是确定性的：相同入参得到完全相同的 `metaBytes`。
 *
 * @param source 已通过校验的 v2 仓库快照
 * @param options 打包选项
 * @throws {RepoError} 源快照非法、manifest.package 缺失或 version 为空时抛出
 */
export function packRepoSnapshot(
  source: RepoSnapshot,
  options: PackRepoOptions = {},
): PackedContentPackage {
  // 源快照必须先合法（含 contentHash 校验），避免把坏仓库包装成"看起来能分发"的包
  assertRepoSnapshot(source);

  const manifestPackage = requireManifestString(source.manifest, "package");
  const version = normalizeVersion(
    options.version ??
      readOptionalManifestString(source.manifest, "version") ??
      DEFAULT_PACKAGE_VERSION,
  );

  const meta: PackageMeta = {
    formatVersion: REPO_FORMAT_VERSION,
    package: manifestPackage,
    version,
    contentHash: source.contentHash,
  };
  const title = readOptionalManifestString(source.manifest, "title");
  const author = readOptionalManifestString(source.manifest, "author");
  const desc = readOptionalManifestString(source.manifest, "desc");
  if (title !== undefined) meta.title = title;
  if (author !== undefined) meta.author = author;
  if (desc !== undefined) meta.desc = desc;

  // 剥离 algodata：contentHash 不覆盖它，所以剥离后快照依然合法且指纹不变
  const snapshot: RepoSnapshot = { ...source, algodata: [] };
  assertRepoSnapshot(snapshot);

  return {
    meta,
    snapshot,
    snapshotBytes: encodeRepoSnapshot(snapshot),
    metaBytes: encodePackageMeta(meta),
    sourceAlgodata: copyAlgodata(source.algodata),
  };
}

/**
 * 编码包元数据（确定性：字段顺序固定、无时间戳、紧凑 JSON）
 *
 * 返回标准 UTF-8 JSON 字节，可被任何工具读取。
 */
export function encodePackageMeta(meta: PackageMeta): Uint8Array {
  assertPackageMeta(meta);
  const wire: JsonObject = {
    formatVersion: meta.formatVersion,
    package: meta.package,
    version: meta.version,
    contentHash: meta.contentHash,
  };
  if (meta.title !== undefined) wire["title"] = meta.title;
  if (meta.author !== undefined) wire["author"] = meta.author;
  if (meta.desc !== undefined) wire["desc"] = meta.desc;
  return jsonCodec.encode(wire);
}

/** 从字节解码包元数据并校验 */
export function decodePackageMeta(bytes: Uint8Array): PackageMeta {
  const value = jsonCodec.decode(bytes);
  return parsePackageMeta(value);
}

/** 校验并规范化任意值是否是合法的 PackageMeta */
export function parsePackageMeta(value: unknown): PackageMeta {
  assertPackageMeta(value);
  const meta: PackageMeta = {
    formatVersion: REPO_FORMAT_VERSION,
    package: value["package"].trim(),
    version: value["version"].trim(),
    contentHash: value["contentHash"],
  };
  const title = optionalMetaString(value, "title");
  const author = optionalMetaString(value, "author");
  const desc = optionalMetaString(value, "desc");
  if (title !== undefined) meta.title = title;
  if (author !== undefined) meta.author = author;
  if (desc !== undefined) meta.desc = desc;
  return meta;
}

/** 断言任意值是合法的 PackageMeta（格式版本、必填字段、contentHash 形状） */
export function assertPackageMeta(
  value: unknown,
): asserts value is PackageMeta {
  if (!isPlainObject(value)) {
    throw new RepoError("包元数据必须是对象");
  }
  const formatVersion = value["formatVersion"];
  if (formatVersion !== REPO_FORMAT_VERSION) {
    throw new RepoError(
      `不支持的包元数据 formatVersion: ${
        String(formatVersion)
      }（期望 ${REPO_FORMAT_VERSION}）`,
    );
  }
  requireNonEmptyString(value["package"], "package");
  requireNonEmptyString(value["version"], "version");
  const contentHash = value["contentHash"];
  if (typeof contentHash !== "string" || !isContentHash(contentHash)) {
    throw new RepoError("包元数据的 contentHash 缺失或格式非法");
  }
  for (const key of ["title", "author", "desc"] as const) {
    if (value[key] !== undefined) {
      requireNonEmptyString(value[key], key);
    }
  }
}

/** 内容包目录名：`<package>-<version>-<contentHash 十六进制前 12 位>` */
export function packageDirectoryName(meta: PackageMeta): string {
  return `${sanitizePathSegment(meta.package)}-${
    sanitizePathSegment(meta.version)
  }-${contentHashShort(meta.contentHash)}`;
}

/**
 * contentHash 的短标识：取 `sha256:` 之后十六进制的前 12 位
 *
 * 不用整串是因为目录名要跨平台可读；也不带冒号（Windows 不允许）。
 */
export function contentHashShort(contentHash: string): string {
  if (!isContentHash(contentHash)) {
    throw new RepoError(
      `contentHash 格式非法，无法生成包目录名: ${contentHash}`,
    );
  }
  return contentHash.slice(
    CONTENT_HASH_PREFIX.length,
    CONTENT_HASH_PREFIX.length + CONTENT_HASH_SHORT_LENGTH,
  );
}

// ============================================================================
// 内部工具
// ============================================================================

/** 复制 algodata 条目数组（条目本身保留原引用，打包不修改源数据） */
function copyAlgodata(entries: readonly AlgodataEntry[]): AlgodataEntry[] {
  return entries.map(([ident, data]): AlgodataEntry => [ident, data]);
}

/** manifest 必填字符串字段（每个包都必须有身份，不猜默认值） */
function requireManifestString(manifest: JsonObject, key: string): string {
  const value = manifest[key];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new RepoError(
      `manifest.${key} 缺失或不是非空字符串，无法生成内容包`,
    );
  }
  return value.trim();
}

/** manifest 可选字符串字段：缺失/空串/非字符串都视为未设置 */
function readOptionalManifestString(
  manifest: JsonObject,
  key: string,
): string | undefined {
  const value = manifest[key];
  return typeof value === "string" && value.trim().length > 0
    ? value
    : undefined;
}

/** 规范化版本：去掉首尾空白；不允许为空 */
function normalizeVersion(version: string): string {
  if (typeof version !== "string" || version.trim().length === 0) {
    throw new RepoError("包版本不能为空（用 --version 指定或删掉该参数）");
  }
  return version.trim();
}

/** meta 可选字符串：存在时必须是非空字符串 */
function optionalMetaString(
  meta: PackageMeta,
  key: "title" | "author" | "desc",
): string | undefined {
  const value = meta[key];
  if (value === undefined) return undefined;
  return requireNonEmptyString(value, key);
}

/** 必填非空字符串 */
function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new RepoError(`包元数据的 ${field} 必须是非空字符串`);
  }
  return value;
}

/** 目录名安全化：换行/空白/路径分隔符/Windows 保留字符统一成 `-` */
function sanitizePathSegment(value: string): string {
  const sanitized = value
    .trim()
    .replace(/[/\\:*?"<>|\s]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return sanitized.length === 0 ? "repo" : sanitized;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
