/**
 * 单文件内容包（`.heur` envelope）
 *
 * 内容包分发的旧形态是一组文件（`repo.snapshot.json` + `package.json` +
 * 可选 `signature.json`），目录形式读起来直观，但不便于"一个文件传给别人"。
 * 本模块把内容包收敛成**单个二进制文件**：
 *
 * ```text
 * ┌────────────┬─────────┬──────────────────────────────┐
 * │ "HEURAMS\0" │ 版本 1B │ gzip(canonical JSON envelope) │
 * └────────────┴─────────┴──────────────────────────────┘
 *      8 字节       1 字节             剩余全部
 * ```
 *
 * 设计取舍：
 *
 * - **magic + 版本头**：先看 9 字节就能拒绝非 `.heur` 文件与未来版本，
 *   不用把整包解压/解析一遍才发现不对；
 * - **gzip 用 Web Streams**（`CompressionStream` / `DecompressionStream`），
 *   Deno 与浏览器共用同一份实现，无第三方依赖；
 * - **gzip bomb 防护**：解码时流式累计解压输出，超过 `maxUncompressedBytes`
 *   （默认 64 MiB）立即中止并抛 {@link RepoError}，绝不把整包先解到内存；
 * - **内容与用户状态分离**：`snapshot.algodata` 必须为空，用户进度是本地
 *   sidecar（见 `envelope_deno.ts`），不会跟着内容包到处分发；
 * - **签名是可选字段**：签名语义与现有 `signature.ts` 完全一致（Ed25519 覆盖
 *   `contentHash`），本模块只负责携带与验签，不负责产生签名。
 *
 * 本模块是纯函数（只依赖 Web 标准 API，不 import Deno fs），打包/落盘见
 * `envelope_deno.ts`，CLI 接线见 `pack_cli.ts`。
 * @module
 */

import { jsonCodec, type JsonValue } from "../core/mod.ts";
import {
  assertPackageMeta,
  type PackageMeta,
  parsePackageMeta,
} from "./pack.ts";
import {
  assertPackageSignature,
  type PackageSignature,
  verifyPackage,
} from "./signature.ts";
import { assertRepoSnapshot } from "./snapshot.ts";
import { RepoError, type RepoSnapshot } from "./types.ts";

/** 内容包 envelope 的格式标识（写进 JSON 顶层 `format`） */
export const CONTENT_ENVELOPE_FORMAT = "heurams-package" as const;

/** 内容包 envelope 的格式版本（写进文件头的版本字节与 JSON 的 `formatVersion`） */
export const CONTENT_ENVELOPE_VERSION = 1 as const;

/** 内容包文件扩展名 */
export const CONTENT_ENVELOPE_EXTENSION = ".heur";

/** 内容包文件头的 magic：UTF-8 `"HEURAMS\0"`，共 8 字节 */
export const CONTENT_ENVELOPE_MAGIC: Uint8Array = new TextEncoder().encode(
  "HEURAMS\0",
);

/** 文件头长度：magic 8 字节 + 版本 1 字节 */
export const ENVELOPE_HEADER_BYTES = 9;

/** 解码时允许的最大解压后字节数（默认 64 MiB，gzip bomb 防护） */
export const DEFAULT_MAX_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;

/** 内容包 envelope（`.heur` 文件里的 JSON 主体） */
export interface ContentEnvelope {
  /** 固定为 {@link CONTENT_ENVELOPE_FORMAT} */
  format: typeof CONTENT_ENVELOPE_FORMAT;
  /** 固定为 {@link CONTENT_ENVELOPE_VERSION} */
  formatVersion: typeof CONTENT_ENVELOPE_VERSION;
  /** 包元数据 */
  meta: PackageMeta;
  /** 内容快照；`algodata` 必须为空（内容包不夹带用户状态） */
  snapshot: RepoSnapshot;
  /** 可选的 Ed25519 签名（覆盖 `snapshot.contentHash`） */
  signature?: PackageSignature;
}

/** envelope 允许的顶层字段（未知字段一律拒绝，避免未来版本静默丢数据） */
const ALLOWED_TOP_LEVEL_KEYS: ReadonlySet<string> = new Set([
  "format",
  "formatVersion",
  "meta",
  "snapshot",
  "signature",
]);

/**
 * 构造内容包 envelope 并做一致性校验
 *
 * - `meta` 会被规范化（校验 + 固定字段顺序 + 去掉首尾空白），保证相同语义的
 *   入参编码出相同字节；
 * - `snapshot` 以只读方式引用，不深拷贝也不修改（大快照复制没有收益）；
 * - 本函数**不产生签名**，只接收调用方已经签好的 {@link PackageSignature}。
 *
 * @throws {RepoError} meta/snapshot 非法、`contentHash` 不一致、包名不一致、
 *   `snapshot.algodata` 非空或签名结构非法时
 */
export function createContentEnvelope(
  meta: PackageMeta,
  snapshot: RepoSnapshot,
  signature?: PackageSignature,
): ContentEnvelope {
  const envelope: ContentEnvelope = {
    format: CONTENT_ENVELOPE_FORMAT,
    formatVersion: CONTENT_ENVELOPE_VERSION,
    meta: parsePackageMeta(meta),
    snapshot,
  };
  if (signature !== undefined) {
    assertPackageSignature(signature);
    envelope.signature = signature;
  }
  assertContentEnvelope(envelope);
  return envelope;
}

/**
 * 断言任意值是合法的 {@link ContentEnvelope}
 *
 * 校验顺序：顶层字段白名单 → format/version → meta → snapshot → 三者之间的
 * 一致性。解码后的数据来自不可信存储，所以这里的校验比 TypeScript 类型更严格。
 *
 * @throws {RepoError} 任意一项不满足时
 */
export function assertContentEnvelope(
  value: unknown,
): asserts value is ContentEnvelope {
  if (!isPlainObject(value)) {
    throw new RepoError("内容包 envelope 必须是对象");
  }

  for (const key of Object.keys(value)) {
    if (!ALLOWED_TOP_LEVEL_KEYS.has(key)) {
      throw new RepoError(`内容包 envelope 包含未知顶层字段: ${key}`);
    }
  }

  const format = value["format"];
  if (format !== CONTENT_ENVELOPE_FORMAT) {
    throw new RepoError(
      `内容包格式非法: ${String(format)}（期望 ${CONTENT_ENVELOPE_FORMAT}）`,
    );
  }
  const formatVersion = value["formatVersion"];
  if (formatVersion !== CONTENT_ENVELOPE_VERSION) {
    throw new RepoError(
      `不支持的内容包格式版本: ${
        String(formatVersion)
      }（当前仅支持 ${CONTENT_ENVELOPE_VERSION}）`,
    );
  }

  const meta = value["meta"];
  assertPackageMeta(meta);
  const snapshot = value["snapshot"];
  assertRepoSnapshot(snapshot);

  if (meta.contentHash !== snapshot.contentHash) {
    throw new RepoError(
      `内容包不一致: meta.contentHash (${meta.contentHash}) 与 snapshot.contentHash (${snapshot.contentHash}) 不匹配`,
    );
  }

  const manifestPackage = snapshot.manifest["package"];
  if (
    typeof manifestPackage === "string" &&
    manifestPackage.trim().length > 0 &&
    meta.package !== manifestPackage.trim()
  ) {
    throw new RepoError(
      `内容包不一致: meta.package (${meta.package}) 与 manifest.package (${manifestPackage}) 不匹配`,
    );
  }

  if (snapshot.algodata.length !== 0) {
    throw new RepoError(
      "内容包的 snapshot.algodata 必须为空（用户状态属于本地 sidecar，不随内容包分发）",
    );
  }

  const signature = value["signature"];
  if (signature !== undefined) {
    assertPackageSignature(signature);
  }
}

/** 把 envelope 编码成未压缩的 canonical JSON 字节（确定性：同一 envelope 字节相同） */
export function encodeContentEnvelope(envelope: ContentEnvelope): Uint8Array {
  assertContentEnvelope(envelope);
  return jsonCodec.encode(envelope as unknown as JsonValue);
}

/** 从未压缩 JSON 字节解码 envelope（并做与 {@link assertContentEnvelope} 相同的校验） */
export function decodeContentEnvelope(bytes: Uint8Array): ContentEnvelope {
  let value: JsonValue;
  try {
    value = jsonCodec.decode(bytes);
  } catch (error) {
    throw new RepoError("内容包 JSON 解码失败", { cause: error });
  }
  assertContentEnvelope(value);
  return value;
}

/**
 * 编码成可落盘的 `.heur` 字节：9 字节头 + gzip(canonical JSON)
 *
 * @param options.maxUncompressedBytes 只做正数校验；编码侧不据此限制包大小
 */
export async function encodeContentEnvelopeFile(
  envelope: ContentEnvelope,
  options: { maxUncompressedBytes?: number } = {},
): Promise<Uint8Array> {
  resolveMaxUncompressedBytes(options.maxUncompressedBytes);
  const payload = encodeContentEnvelope(envelope);
  const compressed = await gzip(payload);
  const header = buildHeader();
  const output = new Uint8Array(header.byteLength + compressed.byteLength);
  output.set(header, 0);
  output.set(compressed, header.byteLength);
  return output;
}

/**
 * 解码 `.heur` 字节
 *
 * 校验顺序：文件头（magic/版本/截断）→ 流式 gzip 解压（带大小上限）→
 * envelope 结构与一致性。坏 magic、未知版本、截断、非法 gzip、gzip bomb 全部抛
 * {@link RepoError}。
 */
export async function decodeContentEnvelopeFile(
  bytes: Uint8Array,
  options: { maxUncompressedBytes?: number } = {},
): Promise<ContentEnvelope> {
  const maxUncompressedBytes = resolveMaxUncompressedBytes(
    options.maxUncompressedBytes,
  );
  assertEnvelopeHeader(bytes);
  const payload = await gunzipWithLimit(
    bytes.subarray(ENVELOPE_HEADER_BYTES),
    maxUncompressedBytes,
  );
  return decodeContentEnvelope(payload);
}

/**
 * 校验 envelope 携带的签名
 *
 * - 没有 `signature` 字段时返回 `false`（兼容未签名内容包）；
 * - 有签名时调用现有 {@link verifyPackage}，签名语义与内容包目录里的
 *   `signature.json` 完全一致（Ed25519 覆盖 `snapshot.contentHash`）。
 *
 * **契约：绝不 throw**（与 {@link verifyPackage} 一致），验签失败统一返回 `false`。
 */
export async function verifyContentEnvelopeSignature(
  envelope: ContentEnvelope,
): Promise<boolean> {
  const signature = envelope.signature;
  if (signature === undefined) return false;
  return await verifyPackage(envelope.snapshot.contentHash, signature);
}

// ============================================================================
// 文件头
// ============================================================================

function buildHeader(): Uint8Array {
  const header = new Uint8Array(ENVELOPE_HEADER_BYTES);
  header.set(CONTENT_ENVELOPE_MAGIC, 0);
  header[CONTENT_ENVELOPE_MAGIC.length] = CONTENT_ENVELOPE_VERSION;
  return header;
}

/** 校验 magic / 版本 / 是否截断，失败抛 {@link RepoError} */
function assertEnvelopeHeader(bytes: Uint8Array): void {
  if (bytes.length < ENVELOPE_HEADER_BYTES) {
    throw new RepoError(
      `内容包文件被截断: 至少需要 ${ENVELOPE_HEADER_BYTES} 字节文件头，实际 ${bytes.length} 字节`,
    );
  }
  for (let index = 0; index < CONTENT_ENVELOPE_MAGIC.length; index += 1) {
    if (bytes[index] !== CONTENT_ENVELOPE_MAGIC[index]) {
      throw new RepoError(
        '不是内容包文件: magic 不匹配（期望 UTF-8 "HEURAMS\\0"）',
      );
    }
  }
  const version = bytes[CONTENT_ENVELOPE_MAGIC.length];
  if (version !== CONTENT_ENVELOPE_VERSION) {
    throw new RepoError(
      `不支持的内容包版本: ${version}（当前仅支持 ${CONTENT_ENVELOPE_VERSION}）`,
    );
  }
}

// ============================================================================
// gzip（Web Streams）
// ============================================================================

/**
 * 把字节包成单块 ReadableStream，供 Compression/DecompressionStream 使用
 *
 * 返回 `ReadableStream<BufferSource>`：WebCrypto/流规范里 transform 的 writable 是
 * `WritableStream<BufferSource>`，用这个宽类型才能直接 `pipeThrough`（TS 的
 * TypedArray 泛型比运行时更挑剔）。复制一份是为了拿到 `ArrayBuffer` 背书的视图，
 * 避免 `SharedArrayBuffer` 泛型不匹配。
 */
function bytesToStream(bytes: Uint8Array): ReadableStream<BufferSource> {
  const copy: Uint8Array<ArrayBuffer> = new Uint8Array(bytes);
  return new ReadableStream<BufferSource>({
    start(controller) {
      controller.enqueue(copy);
      controller.close();
    },
  });
}

/** gzip 压缩（流式收集；失败抛 {@link RepoError}） */
async function gzip(bytes: Uint8Array): Promise<Uint8Array> {
  let stream: ReadableStream<Uint8Array>;
  try {
    stream = bytesToStream(bytes).pipeThrough(new CompressionStream("gzip"));
  } catch (error) {
    throw new RepoError(
      "内容包 gzip 压缩失败（当前运行时不支持 CompressionStream）",
      {
        cause: error,
      },
    );
  }
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
    }
  } catch (error) {
    throw new RepoError("内容包 gzip 压缩失败", { cause: error });
  }
  return concatChunks(chunks, total);
}

/**
 * 流式 gzip 解压，解压输出超过 `maxUncompressedBytes` 立即中止
 *
 * 关键点：**一边读一边累计**，而不是先解压到 arrayBuffer 再量大小；否则
 * gzip bomb 在"检查大小"之前就已经把内存吃掉了。
 */
async function gunzipWithLimit(
  bytes: Uint8Array,
  maxUncompressedBytes: number,
): Promise<Uint8Array> {
  let stream: ReadableStream<Uint8Array>;
  try {
    stream = bytesToStream(bytes).pipeThrough(new DecompressionStream("gzip"));
  } catch (error) {
    throw new RepoError(
      "内容包 gzip 解压失败（当前运行时不支持 DecompressionStream）",
      { cause: error },
    );
  }
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxUncompressedBytes) {
        // 超限就停止拉取，避免继续解压吃掉内存
        try {
          await reader.cancel();
        } catch {
          // 取消失败不影响主错误
        }
        throw new RepoError(
          `内容包解压后超过大小上限: 已超过 ${maxUncompressedBytes} 字节（gzip bomb 防护）`,
        );
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof RepoError) throw error;
    throw new RepoError(
      "内容包 gzip 解压失败（文件损坏或不是合法的 gzip 数据）",
      { cause: error },
    );
  }
  return concatChunks(chunks, total);
}

function concatChunks(
  chunks: readonly Uint8Array[],
  totalBytes: number,
): Uint8Array {
  const output = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

// ============================================================================
// 参数校验 / 工具
// ============================================================================

/** 校验并返回 maxUncompressedBytes（缺省用 64 MiB；非正数直接报错） */
function resolveMaxUncompressedBytes(value: number | undefined): number {
  if (value === undefined) return DEFAULT_MAX_UNCOMPRESSED_BYTES;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new RepoError(
      `maxUncompressedBytes 必须是正数，收到: ${String(value)}`,
    );
  }
  return value;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
