/**
 * 单文件内容包（`.heur`）的 Deno 文件系统适配器
 *
 * 两件事：
 *
 * - `writeContentEnvelopeFile` / `readContentEnvelopeFile`：把 `.heur` 当普通文件
 *   读写（写入用同目录临时文件 + rename 原子替换，读取带可选的固定公钥验签）；
 * - {@link DenoEnvelopeRepoStore}：把 `.heur` 当作只读内容源，把用户状态
 *   （algodata）放在同目录的 sidecar 文件里。`load()` 每次重新读盘，所以内容包
 *   更新后无需重建 store 实例。
 *
 * 内容与用户状态分离的好处：`.heur` 可以被任意复制/分发而不会带上别人的进度；
 * sidecar 默认是 `<envelope 路径>.algodata.json`，可用 `statePath` 改到别处。
 *
 * 文件系统约定：写入不会自动创建父目录（避免悄悄在错误位置建目录）；调用方
 * 需要先确保目录存在（pack CLI 已经 `Deno.mkdir(..., { recursive: true })`）。
 * @module
 */

import {
  type ContentEnvelope,
  decodeContentEnvelopeFile,
  encodeContentEnvelopeFile,
  verifyContentEnvelopeSignature,
} from "./envelope.ts";
import {
  assertRepoSnapshot,
  decodeAlgodataFile,
  encodeAlgodataFile,
} from "./snapshot.ts";
import {
  type AlgodataEntry,
  RepoError,
  type RepoSnapshot,
  type RepoStore,
} from "./types.ts";

/** 读取 `.heur` 的选项 */
export interface ReadEnvelopeOptions {
  /** 解压后允许的最大字节数（默认 64 MiB；gzip bomb 防护） */
  maxUncompressedBytes?: number;
  /** 固定的 Ed25519 公钥（base64url raw 32B）；提供时验签并比对签名公钥 */
  verifyPublicKey?: string;
  /** 要求内容包必须带签名（需要同时提供 verifyPublicKey） */
  requireSignature?: boolean;
}

/** sidecar 用户状态文件的后缀：`<envelope 路径>.algodata.json` */
const STATE_FILE_SUFFIX = ".algodata.json";

/**
 * 原子写入 `.heur` 文件
 *
 * 先写同目录临时文件再 rename；失败时清理临时文件，避免留下半个包。
 *
 * @returns 写入的字节数（文件头 + gzip 后的总长度）
 * @throws {RepoError} 编码失败、目录不存在、写入/rename 失败时
 */
export async function writeContentEnvelopeFile(
  path: string,
  envelope: ContentEnvelope,
  options: { maxUncompressedBytes?: number } = {},
): Promise<number> {
  const bytes = await encodeContentEnvelopeFile(envelope, options);
  await writeFileAtomic(path, bytes, "写入内容包文件失败");
  return bytes.byteLength;
}

/**
 * 读取并校验 `.heur` 文件（按需验签）
 *
 * - 文件不存在 / 损坏 / 版本不支持一律转成带路径上下文的 {@link RepoError}；
 * - `verifyPublicKey` 存在时：有签名则比对公钥并验签，无签名默认跳过
 *   （兼容未签名旧包），但 `requireSignature` 时缺签名直接报错；
 * - `requireSignature` 必须搭配 `verifyPublicKey`（构造选项时即校验）。
 *
 * @throws {RepoError} 读盘、解码、选项或验签失败时
 */
export async function readContentEnvelopeFile(
  path: string,
  options: ReadEnvelopeOptions = {},
): Promise<ContentEnvelope> {
  assertReadEnvelopeOptions(options);

  let bytes: Uint8Array;
  try {
    bytes = await Deno.readFile(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      throw new RepoError(`内容包文件不存在: ${path}`);
    }
    throw new RepoError(`读取内容包文件失败: ${path}`, { cause: error });
  }

  let envelope: ContentEnvelope;
  try {
    envelope = await decodeContentEnvelopeFile(bytes, {
      maxUncompressedBytes: options.maxUncompressedBytes,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new RepoError(`内容包文件损坏: ${path}: ${message}`, {
      cause: error,
    });
  }

  await verifySignatureIfPresent(envelope, path, options);
  return envelope;
}

/** sidecar-store 的选项：读取选项 + 用户状态文件路径 */
export interface EnvelopeRepoStoreOptions extends ReadEnvelopeOptions {
  /** 用户状态 sidecar，默认 `${envelopePath}.algodata.json` */
  statePath?: string;
}

/**
 * 单文件内容包 + sidecar 用户状态的 {@link RepoStore}
 *
 * - `load()` 每次重新读 `.heur` 与 sidecar（内容包可能被替换，不缓存）；
 * - sidecar 不存在时返回内容快照（algodata 为空）；
 * - sidecar 存在时用它覆盖 algodata 并重新整体校验快照（contentHash 不变）。
 */
export class DenoEnvelopeRepoStore implements RepoStore {
  /** `.heur` 文件路径 */
  readonly envelopePath: string;
  /** 读取/验签选项 */
  readonly options: EnvelopeRepoStoreOptions;
  /** 用户状态 sidecar 路径 */
  readonly statePath: string;

  constructor(
    envelopePath: string,
    options: EnvelopeRepoStoreOptions = {},
  ) {
    assertReadEnvelopeOptions(options);
    this.envelopePath = envelopePath;
    this.options = options;
    this.statePath = options.statePath ?? `${envelopePath}${STATE_FILE_SUFFIX}`;
  }

  /**
   * 读内容包快照，并按需叠加 sidecar 用户状态
   *
   * @throws {RepoError} 内容包/ sidecar 缺失或损坏、验签失败、合并后快照非法时
   */
  async load(): Promise<RepoSnapshot> {
    const envelope = await readContentEnvelopeFile(
      this.envelopePath,
      this.options,
    );
    const sidecarBytes = await readOptionalSidecar(this.statePath);
    if (sidecarBytes === null) return envelope.snapshot;

    let entries: AlgodataEntry[];
    try {
      entries = decodeAlgodataFile(sidecarBytes);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new RepoError(
        `用户状态文件格式非法: ${this.statePath}: ${message}`,
        { cause: error },
      );
    }

    const merged: RepoSnapshot = { ...envelope.snapshot, algodata: entries };
    // algodata 不参与 contentHash，重新整体校验只是确认合并结果仍然合法
    try {
      assertRepoSnapshot(merged);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new RepoError(
        `合并用户状态后的快照非法: ${this.statePath}: ${message}`,
        { cause: error },
      );
    }
    return merged;
  }

  /**
   * 原子回写 sidecar 用户状态
   *
   * 目录必须已存在（通常是 `load()` 成功后；`load()` 能找到 `.heur` 就说明目录在）。
   *
   * @throws {RepoError} 编码失败或写盘失败时
   */
  async saveAlgodata(entries: readonly AlgodataEntry[]): Promise<void> {
    const bytes = encodeAlgodataFile(entries);
    await writeFileAtomic(this.statePath, bytes, "写入用户状态失败");
  }
}

// ============================================================================
// 校验
// ============================================================================

/** `requireSignature` 必须搭配 `verifyPublicKey`，否则配置本身没有意义 */
function assertReadEnvelopeOptions(options: ReadEnvelopeOptions): void {
  if (
    options.requireSignature === true &&
    options.verifyPublicKey === undefined
  ) {
    throw new RepoError("requireSignature 需要同时提供 verifyPublicKey");
  }
}

/**
 * 按需校验 envelope 签名
 *
 * - 无签名：`requireSignature` 时抛错，否则跳过（兼容未签名旧包）；
 * - 有签名且提供固定公钥：公钥必须匹配且签名必须通过；
 * - 有签名但未提供公钥：只做结构校验（解码时已完成），不做密码学验证。
 */
async function verifySignatureIfPresent(
  envelope: ContentEnvelope,
  path: string,
  options: ReadEnvelopeOptions,
): Promise<void> {
  const publicKey = options.verifyPublicKey;
  const signature = envelope.signature;
  if (signature === undefined) {
    if (options.requireSignature === true) {
      throw new RepoError(`内容包缺少签名: ${path}`);
    }
    return;
  }
  if (publicKey === undefined) return;
  if (signature.publicKey !== publicKey) {
    throw new RepoError(`内容包签名公钥与固定公钥不匹配: ${path}`);
  }
  const valid = await verifyContentEnvelopeSignature(envelope);
  if (!valid) {
    throw new RepoError(`内容包签名校验失败: ${path}`);
  }
}

// ============================================================================
// 文件工具
// ============================================================================

/** 读 sidecar：不存在返回 null，其他错误仍抛带路径上下文的 RepoError */
async function readOptionalSidecar(
  path: string,
): Promise<Uint8Array | null> {
  try {
    return await Deno.readFile(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return null;
    throw new RepoError(`读取用户状态文件失败: ${path}`, { cause: error });
  }
}

/** 同目录临时文件 + rename，保证原子替换；失败时清理临时文件 */
async function writeFileAtomic(
  path: string,
  data: Uint8Array,
  failureLabel: string,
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
    throw new RepoError(`${failureLabel}: ${path}`, { cause: error });
  }
}
