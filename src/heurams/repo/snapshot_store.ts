/**
 * Deno 的 snapshot-only RepoStore
 *
 * 只读内容包（`repo.snapshot.json` + `package.json`） + 同目录用户状态
 * （`algodata.json`）。适合"分发内容、用户本地保存进度"的场景：
 *
 * - 内容包由 `pack_cli.ts` 生成，格式版本固定 v2；
 * - `load()` 只读快照（不解析 TOML），`algodata.json` 存在时用它覆盖快照里的
 *   用户状态（algodata 不参与 contentHash，所以指纹不变）；
 * - `saveAlgodata()` 用同目录临时文件 + rename 原子回写，目录必须已存在。
 *
 * 浏览器端对应 OPFS snapshot 布局（见 `opfs_store.ts` 的 `layout: "snapshot"`），
 * 共用同一套 `snapshot.ts` 编解码与校验。
 * @module
 */

import {
  decodePackageMeta,
  PACKAGE_FILE_NAMES,
  type PackageMeta,
} from "./pack.ts";
import {
  assertPackageSignature,
  type PackageSignature,
  SIGNATURE_FILE_NAME,
  verifyPackage,
} from "./signature.ts";
import { V2_FILE_NAMES } from "./paths.ts";
import {
  assertRepoSnapshot,
  decodeAlgodataFile,
  decodeRepoSnapshot,
  encodeAlgodataFile,
} from "./snapshot.ts";
import {
  type AlgodataEntry,
  RepoError,
  type RepoSnapshot,
  type RepoStore,
} from "./types.ts";

/** 内容包验签选项 */
export interface SnapshotRepoStoreOptions {
  /** 固定的 Ed25519 公钥（base64url raw 32B）；提供时校验 signature.json */
  verifyPublicKey?: string;
  /** 要求内容包必须带签名（需要同时提供 verifyPublicKey） */
  requireSignature?: boolean;
}

/** 内容包目录布局下的 RepoStore（Deno 文件系统） */
export class DenoSnapshotRepoStore implements RepoStore {
  readonly directory: string;
  readonly options: SnapshotRepoStoreOptions;

  constructor(
    directory: string,
    options: SnapshotRepoStoreOptions = {},
  ) {
    if (
      options.requireSignature === true && options.verifyPublicKey === undefined
    ) {
      throw new RepoError("requireSignature 需要同时提供 verifyPublicKey");
    }
    this.directory = directory;
    this.options = options;
  }

  /**
   * 读内容包快照，并按需叠加用户状态
   *
   * 文件按以下顺序读取/校验：
   * 1. `repo.snapshot.json` 必须存在且解码校验通过；
   * 2. `package.json` 可选；存在时校验 contentHash（以及包名）与快照一致；
   * 3. `algodata.json` 可选；存在时覆盖快照里的 algodata，并重新整体校验快照。
   */
  async load(): Promise<RepoSnapshot> {
    const snapshotPath = joinPath(
      this.directory,
      PACKAGE_FILE_NAMES.snapshot,
    );
    const snapshot = decodeRepoSnapshot(
      await readBytesRequired(snapshotPath, "内容包快照"),
    );

    const metaBytes = await readOptionalBytes(
      joinPath(this.directory, PACKAGE_FILE_NAMES.meta),
    );
    if (metaBytes !== null) {
      assertMetaMatchesSnapshot(
        decodeMetaFile(
          joinPath(this.directory, PACKAGE_FILE_NAMES.meta),
          metaBytes,
        ),
        snapshot,
      );
    }

    await this.verifySignatureIfPresent(snapshot);

    const algodataPath = joinPath(this.directory, V2_FILE_NAMES.algodata);
    const algodataBytes = await readOptionalBytes(algodataPath);
    if (algodataBytes === null) return snapshot;

    const entries = decodeUserAlgodata(algodataPath, algodataBytes);
    const merged: RepoSnapshot = { ...snapshot, algodata: entries };
    // algodata 不参与 contentHash，重新整体校验只是确认合并结果仍然合法
    assertRepoSnapshot(merged);
    return merged;
  }

  /**
   * 校验可选的 signature.json
   *
   * - 无签名文件：requireSignature 时抛错，否则跳过（兼容旧包）；
   * - 有签名文件：结构非法直接抛错；提供了 verifyPublicKey 时验签并比对公钥；
   *   未提供公钥时只做结构校验（调用方明确没有固定公钥）。
   */
  private async verifySignatureIfPresent(
    snapshot: RepoSnapshot,
  ): Promise<void> {
    const path = joinPath(this.directory, SIGNATURE_FILE_NAME);
    const bytes = await readOptionalBytes(path);
    if (bytes === null) {
      if (this.options.requireSignature === true) {
        throw new RepoError(`内容包缺少签名文件: ${path}`);
      }
      return;
    }

    let signature: PackageSignature;
    try {
      const value = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
      assertPackageSignature(value);
      signature = value;
    } catch (error) {
      throw new RepoError(`内容包签名格式非法: ${path}`, { cause: error });
    }

    const publicKey = this.options.verifyPublicKey;
    if (publicKey === undefined) return;
    if (signature.publicKey !== publicKey) {
      throw new RepoError("内容包签名公钥与固定公钥不匹配");
    }
    const valid = await verifyPackage(snapshot.contentHash, signature);
    if (!valid) {
      throw new RepoError(`内容包签名校验失败: ${path}`);
    }
  }

  /**
   * 原子回写用户状态（`algodata.json`）
   *
   * 目录必须已存在（通常是 `load()` 成功后）；写到同目录临时文件再 rename，
   * 避免写到一半留下坏文件。
   */
  async saveAlgodata(entries: readonly AlgodataEntry[]): Promise<void> {
    const bytes = encodeAlgodataFile(entries);
    await verifyDirectory(this.directory);
    await writeFileAtomic(
      joinPath(this.directory, V2_FILE_NAMES.algodata),
      bytes,
    );
  }
}

/** 读取并校验包元数据文件（`package.json`） */
export async function readPackageMeta(path: string): Promise<PackageMeta> {
  const bytes = await readBytesRequired(path, "包元数据");
  return decodeMetaFile(path, bytes);
}

// ============================================================================
// 校验
// ============================================================================

/** 包元数据里的 contentHash（与可选包名）必须与快照一致 */
function assertMetaMatchesSnapshot(
  meta: PackageMeta,
  snapshot: RepoSnapshot,
): void {
  if (meta.contentHash !== snapshot.contentHash) {
    throw new RepoError(
      `内容包不一致: package.json 的 contentHash (${meta.contentHash}) 与 repo.snapshot.json (${snapshot.contentHash}) 不匹配`,
    );
  }
  const manifestPackage = snapshot.manifest["package"];
  if (
    typeof manifestPackage === "string" &&
    manifestPackage.trim().length > 0 &&
    meta.package !== manifestPackage.trim()
  ) {
    throw new RepoError(
      `内容包不一致: package.json 的 package (${meta.package}) 与 manifest.package (${manifestPackage}) 不匹配`,
    );
  }
}

/** 解码包元数据字节并补上文件路径上下文 */
function decodeMetaFile(path: string, bytes: Uint8Array): PackageMeta {
  try {
    return decodePackageMeta(bytes);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new RepoError(`包元数据格式非法: ${path}: ${message}`, {
      cause: error,
    });
  }
}

/** 解码用户状态文件并补上文件路径上下文 */
function decodeUserAlgodata(
  path: string,
  bytes: Uint8Array,
): AlgodataEntry[] {
  try {
    return decodeAlgodataFile(bytes);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new RepoError(`用户状态文件格式非法: ${path}: ${message}`, {
      cause: error,
    });
  }
}

// ============================================================================
// 文件工具
// ============================================================================

function joinPath(directory: string, name: string): string {
  return directory.endsWith("/")
    ? `${directory}${name}`
    : `${directory}/${name}`;
}

/** 必读文件：缺失时给出明确错误（不暴露底层 NotFound） */
async function readBytesRequired(
  path: string,
  label: string,
): Promise<Uint8Array> {
  try {
    return await Deno.readFile(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      throw new RepoError(`缺少${label}: ${path}`);
    }
    throw new RepoError(`读取${label}失败: ${path}`, { cause: error });
  }
}

/** 可选文件：不存在返回 null，其他错误仍然抛 */
async function readOptionalBytes(path: string): Promise<Uint8Array | null> {
  try {
    return await Deno.readFile(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return null;
    throw new RepoError(`读取文件失败: ${path}`, { cause: error });
  }
}

/** 回写 algodata 前确认目录存在且确实是目录 */
async function verifyDirectory(directory: string): Promise<void> {
  let info: Deno.FileInfo;
  try {
    info = await Deno.stat(directory);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      throw new RepoError(`内容包目录不存在: ${directory}`);
    }
    throw new RepoError(`无法读取内容包目录: ${directory}`, { cause: error });
  }
  if (!info.isDirectory) {
    throw new RepoError(`内容包路径不是目录: ${directory}`);
  }
}

/** 同目录临时文件 + rename，保证原子替换 */
async function writeFileAtomic(
  path: string,
  data: Uint8Array,
): Promise<void> {
  const temp = `${path}.tmp-${crypto.randomUUID()}`;
  try {
    await Deno.writeFile(temp, data);
    await Deno.rename(temp, path);
  } catch (error) {
    try {
      await Deno.remove(temp);
    } catch {
      // 清理失败不影响主错误
    }
    throw new RepoError(`写入用户状态失败: ${path}`, { cause: error });
  }
}
