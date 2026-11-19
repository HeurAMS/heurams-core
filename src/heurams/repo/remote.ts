/**
 * 远端内容包加载（HTTP 目录式分发）
 *
 * 远端目录布局与 `pack_cli.ts` 的本地产物一致（另加可选的 `signature.json`）：
 *
 * ```
 * <baseUrl>/
 *   package.json         必需，包元数据（PackageMeta）
 *   repo.snapshot.json   必需，内容快照（algodata 为空）
 *   algodata.json        可选，旁路用户/初始状态（{ format_version, algodata }）
 *   signature.json       可选，内容包 Ed25519 签名（见 signature.ts）
 * ```
 *
 * 加载顺序（任一失败都抛 {@link RepoError}，并带上具体 URL/原因）：
 *
 * 1. 拉取并解析 `package.json` / `repo.snapshot.json`；
 * 2. 两者互校验：`meta.contentHash === snapshot.contentHash`，
 *    且 `meta.package === manifest.package`（与 `DenoSnapshotRepoStore` 一致）；
 * 3. 可选 `algodata.json` 存在时解码，合并进 `snapshot.algodata`（algodata 不参与
 *    contentHash，指纹不变，合并后再整体校验一次）；
 * 4. 可选 `signature.json` 存在时按 {@link RemoteFetchOptions.verify} 策略验签。
 *
 * 本模块不碰 fs / Deno 平台 API：只依赖 `fetch`（可注入）与 WebCrypto，
 * 浏览器、Deno、测试可以共用同一份实现。基址必须带 `http(s)` 协议；尾斜杠可有可无，
 * 文件 URL 统一用 `new URL(fileName, base)` 拼接；基址里的 query 会保留到每个文件
 * 请求（便于 `?token=...` 式分发）。
 * @module
 */

import { jsonCodec, type JsonValue } from "../core/mod.ts";
import {
  type ContentEnvelope,
  decodeContentEnvelopeFile,
  DEFAULT_MAX_UNCOMPRESSED_BYTES,
  verifyContentEnvelopeSignature,
} from "./envelope.ts";
import {
  decodePackageMeta,
  PACKAGE_FILE_NAMES,
  type PackageMeta,
} from "./pack.ts";
import { V2_FILE_NAMES } from "./paths.ts";
import {
  assertPackageSignature,
  type PackageSignature,
  SIGNATURE_FILE_NAME,
  verifyPackage,
} from "./signature.ts";
import {
  assertRepoSnapshot,
  decodeAlgodataFile,
  decodeRepoSnapshot,
} from "./snapshot.ts";
import { type AlgodataEntry, RepoError, type RepoSnapshot } from "./types.ts";

/**
 * 远端内容包目录布局里的文件名
 *
 * 前 3 个与本地内容包/`DenoSnapshotRepoStore` 共用，`signature.json` 是分发加固
 * 新增的文件名（见 `signature.ts`）。
 */
export const REMOTE_PACKAGE_FILE_NAMES = {
  meta: PACKAGE_FILE_NAMES.meta,
  snapshot: PACKAGE_FILE_NAMES.snapshot,
  algodata: V2_FILE_NAMES.algodata,
  signature: SIGNATURE_FILE_NAME,
} as const;

/** 远端内容包（已通过 contentHash/包名/签名校验的内存形态） */
export interface RemotePackage {
  /** 包元数据（来自 `package.json`） */
  meta: PackageMeta;
  /**
   * 内容快照（来自 `repo.snapshot.json`）
   *
   * 若远端目录提供了可选 `algodata.json`，其条目会合并进 `snapshot.algodata`
   * （algodata 不参与 contentHash，合并后指纹不变）；否则 `snapshot.algodata`
   * 保持内容包原样的空数组。
   */
  snapshot: RepoSnapshot;
  /** 可选的旁路 algodata 条目（存在 `algodata.json` 时与 `snapshot.algodata` 相同） */
  algodata?: AlgodataEntry[];
  /** 可选的签名对象（存在 `signature.json` 时原样返回，`verify: false` 时也返回） */
  signature?: PackageSignature;
}

/** 远端加载选项 */
export interface RemoteFetchOptions {
  /** 可注入的 fetch 实现（测试 mock / 代理；默认全局 `fetch`） */
  fetch?: typeof fetch;
  /**
   * 单次 HTTP 请求超时（毫秒，正数）
   *
   * 通过 `AbortSignal.timeout` 传给注入的 fetch；依赖 fetch 尊重 signal
   * （标准 fetch 会）。不设置则不超时。
   */
  timeoutMs?: number;
  /**
   * 单个文件响应体上限（字节，默认 64 MiB）。超过时先看 content-length，
   * 缺失则流式累计，超限立即取消读取并抛 {@link RepoError}。
   */
  maxBytes?: number;
  /**
   * 验签策略（三态）：
   *
   * - `false`：完全不验签（有签名文件也只解析不验证，便于离线/兼容场景）；
   * - 未设置（默认）：有 `signature.json` 就验签、没有则放行（兼容未签名内容包）；
   * - `true`：**必须**带签名且验证通过，缺少 `signature.json` 直接报错。
   */
  verify?: boolean;
}

/** fetch 实现的类型别名（`RemoteFetchOptions.fetch` 的默认值） */
type FetchImplementation = typeof fetch;

/** 单个远端文件默认上限：64 MiB（内容快照 ~数百 KB，留足余量） */
export const DEFAULT_MAX_REMOTE_BYTES = 64 * 1024 * 1024;

function normalizeMaxBytes(value: number | undefined): number {
  if (value === undefined) return DEFAULT_MAX_REMOTE_BYTES;
  if (!Number.isFinite(value) || value <= 0 || !Number.isInteger(value)) {
    throw new RepoError(
      "maxBytes 必须是正整数字节数（got: " + String(value) + "）",
    );
  }
  return value;
}

/**
 * 从远端基址加载内容包
 *
 * @param baseUrl 内容包目录的 http(s) 基址（尾斜杠可有可无）
 * @param options 注入的 fetch / 超时 / 验签策略
 * @returns 校验通过的 `meta` + `snapshot`（含可选 `algodata` / `signature`）
 * @throws {RepoError} URL 非法、HTTP 非 2xx、JSON/格式非法、contentHash 不匹配、
 *   签名缺失（verify=true）或验签失败时
 */
export async function fetchRemotePackage(
  baseUrl: string,
  options: RemoteFetchOptions = {},
): Promise<RemotePackage> {
  const base = parseBaseUrl(baseUrl);
  const fetchImpl = options.fetch ?? fetch;
  const timeoutMs = normalizeTimeoutMs(options.timeoutMs);
  const maxBytes = normalizeMaxBytes(options.maxBytes);

  // 1) 必需文件：包元数据 + 内容快照
  const metaUrl = resolveFileUrl(base, REMOTE_PACKAGE_FILE_NAMES.meta);
  const snapshotUrl = resolveFileUrl(
    base,
    REMOTE_PACKAGE_FILE_NAMES.snapshot,
  );
  const metaBytes = await requestRequiredFile(
    metaUrl,
    fetchImpl,
    timeoutMs,
    maxBytes,
  );
  const snapshotBytes = await requestRequiredFile(
    snapshotUrl,
    fetchImpl,
    timeoutMs,
    maxBytes,
  );
  const meta = decodeRemoteMeta(metaBytes, metaUrl);
  const snapshot = decodeRemoteSnapshot(snapshotBytes, snapshotUrl);
  assertMetaMatchesSnapshot(meta, snapshot);

  // 2) 可选 algodata.json：解码后合并进快照（不影响 contentHash）
  const algodataUrl = resolveFileUrl(
    base,
    REMOTE_PACKAGE_FILE_NAMES.algodata,
  );
  const algodataBytes = await requestOptionalFile(
    algodataUrl,
    fetchImpl,
    timeoutMs,
    maxBytes,
  );
  let mergedSnapshot = snapshot;
  let algodata: AlgodataEntry[] | undefined;
  if (algodataBytes !== null) {
    algodata = decodeRemoteAlgodata(algodataBytes, algodataUrl);
    mergedSnapshot = { ...snapshot, algodata };
    // 合并结果仍需满足快照契约（contentHash 只覆盖内容，所以指纹不变）
    assertRepoSnapshot(mergedSnapshot);
  }

  // 3) 可选 signature.json：按三态策略验签
  const signatureUrl = resolveFileUrl(
    base,
    REMOTE_PACKAGE_FILE_NAMES.signature,
  );
  const signatureBytes = await requestOptionalFile(
    signatureUrl,
    fetchImpl,
    timeoutMs,
    maxBytes,
  );
  const signature = signatureBytes === null
    ? undefined
    : decodeRemoteSignature(signatureBytes, signatureUrl);
  if (signature !== undefined) {
    if (options.verify !== false) {
      const valid = await verifyPackage(
        mergedSnapshot.contentHash,
        signature,
      );
      if (!valid) {
        throw new RepoError(
          `内容包签名验证失败: ${signatureUrl.href}（内容可能被篡改或公钥不匹配）`,
        );
      }
    }
  } else if (options.verify === true) {
    throw new RepoError(
      `内容包缺少签名文件: ${signatureUrl.href}（verify=true 要求内容包必须带 ${SIGNATURE_FILE_NAME}）`,
    );
  }

  const remotePackage: RemotePackage = {
    meta,
    snapshot: mergedSnapshot,
  };
  if (algodata !== undefined) remotePackage.algodata = algodata;
  if (signature !== undefined) remotePackage.signature = signature;
  return remotePackage;
}

/**
 * 便捷函数：只取远端内容包快照
 *
 * 等价于 `(await fetchRemotePackage(baseUrl, options)).snapshot`，即包含可选
 * `algodata.json` 合并结果、并已按 `options.verify` 完成验签。
 *
 * @throws {RepoError} 与 {@link fetchRemotePackage} 相同
 */
export async function fetchRemoteSnapshot(
  baseUrl: string,
  options: RemoteFetchOptions = {},
): Promise<RepoSnapshot> {
  const remotePackage = await fetchRemotePackage(baseUrl, options);
  return remotePackage.snapshot;
}

// ============================================================================
// URL / 超时
// ============================================================================

/** 解析并规范化基址：只允许 http(s)，路径补尾斜杠，去掉 hash */
function parseBaseUrl(baseUrl: string): URL {
  let base: URL;
  try {
    base = new URL(baseUrl);
  } catch (cause) {
    throw new RepoError(`远端内容包基址不是合法 URL: ${baseUrl}`, { cause });
  }
  if (base.protocol !== "http:" && base.protocol !== "https:") {
    throw new RepoError(
      `远端内容包基址必须是 http(s) URL: ${baseUrl}`,
    );
  }
  base.hash = "";
  if (!base.pathname.endsWith("/")) {
    base.pathname = `${base.pathname}/`;
  }
  return base;
}

/** 文件 URL = 基址目录 + 文件名；保留基址 query（分发 token 等） */
function resolveFileUrl(base: URL, fileName: string): URL {
  const url = new URL(fileName, base);
  url.search = base.search;
  return url;
}

/** 校验超时参数：未设置返回 undefined；否则必须是有限正数 */
function normalizeTimeoutMs(
  timeoutMs: number | undefined,
): number | undefined {
  if (timeoutMs === undefined) return undefined;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RepoError(
      `timeoutMs 必须是正数（毫秒）: ${String(timeoutMs)}`,
    );
  }
  return timeoutMs;
}

// ============================================================================
// HTTP
// ============================================================================

/** 拉取必需文件（非 2xx 一律报错） */
async function requestRequiredFile(
  url: URL,
  fetchImpl: FetchImplementation,
  timeoutMs: number | undefined,
  maxBytes: number,
): Promise<Uint8Array> {
  const bytes = await requestBytes(url, fetchImpl, timeoutMs, false, maxBytes);
  // requestBytes 对必需文件不会返回 null（404 走非 2xx 错误分支）
  if (bytes === null) {
    throw new RepoError(`远端内容包缺少必需文件: ${url.href}`);
  }
  return bytes;
}

/** 拉取可选文件（404 = 不存在返回 null；其他非 2xx 仍然报错） */
async function requestOptionalFile(
  url: URL,
  fetchImpl: FetchImplementation,
  timeoutMs: number | undefined,
  maxBytes: number,
): Promise<Uint8Array | null> {
  return await requestBytes(url, fetchImpl, timeoutMs, true, maxBytes);
}

/**
 * 发一个 GET 请求并读出 body
 *
 * @param optional `true` 时 404 视为"文件不存在"返回 null；其余非 2xx 都报错
 */
async function requestBytes(
  url: URL,
  fetchImpl: FetchImplementation,
  timeoutMs: number | undefined,
  optional: boolean,
  maxBytes: number,
): Promise<Uint8Array | null> {
  const signal = timeoutMs === undefined
    ? undefined
    : AbortSignal.timeout(timeoutMs);

  let response: Response;
  try {
    response = await fetchImpl(
      url.href,
      signal === undefined ? undefined : { signal },
    );
  } catch (cause) {
    if (signal !== undefined && signal.aborted) {
      throw new RepoError(
        `拉取远端内容包超时（超过 ${timeoutMs}ms）: ${url.href}`,
        { cause },
      );
    }
    throw new RepoError(`拉取远端内容包失败: ${url.href}`, { cause });
  }

  if (optional && response.status === 404) {
    await discardResponseBody(response);
    return null;
  }
  if (!response.ok) {
    await discardResponseBody(response);
    throw new RepoError(
      `拉取远端内容包失败: HTTP ${response.status}: ${url.href}`,
    );
  }
  // 先看 Content-Length（有的话可以立刻拒绝，避免下载大文件）
  const declared = response.headers.get("content-length");
  if (declared !== null) {
    const declaredBytes = Number(declared);
    if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
      await discardResponseBody(response);
      throw new RepoError(
        `远端内容包文件超过大小上限: ${url.href}（` +
          `Content-Length ${declaredBytes} > maxBytes ${maxBytes}）`,
      );
    }
  }
  try {
    return await readResponseBytes(response, url, maxBytes);
  } catch (cause) {
    if (cause instanceof RepoError) throw cause;
    throw new RepoError(
      `读取远端内容包响应失败: ${url.href}`,
      { cause },
    );
  }
}

/** 流式读取并累计大小；没有 body 时退回 arrayBuffer 后检查长度。 */
async function readResponseBytes(
  response: Response,
  url: URL,
  maxBytes: number,
): Promise<Uint8Array> {
  const body = response.body;
  if (body === null) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > maxBytes) {
      throw new RepoError(
        `远端内容包文件超过大小上限: ${url.href}（${bytes.byteLength} > maxBytes ${maxBytes}）`,
      );
    }
    return bytes;
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new RepoError(
          `远端内容包文件超过大小上限: ${url.href}（> maxBytes ${maxBytes}）`,
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/** 丢弃不用的响应体（失败不影响主错误） */
async function discardResponseBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // 丢弃响应体失败不影响主错误
  }
}

// ============================================================================
// 解码 / 校验
// ============================================================================

/** 解码 `package.json` 并补上 URL 上下文 */
function decodeRemoteMeta(bytes: Uint8Array, url: URL): PackageMeta {
  try {
    return decodePackageMeta(bytes);
  } catch (cause) {
    throw new RepoError(
      `远端 package.json 格式非法: ${url.href}: ${errorMessage(cause)}`,
      { cause },
    );
  }
}

/** 解码 `repo.snapshot.json`（含 contentHash 校验）并补上 URL 上下文 */
function decodeRemoteSnapshot(
  bytes: Uint8Array,
  url: URL,
): RepoSnapshot {
  try {
    return decodeRepoSnapshot(bytes);
  } catch (cause) {
    throw new RepoError(
      `远端 repo.snapshot.json 格式非法: ${url.href}: ${errorMessage(cause)}`,
      { cause },
    );
  }
}

/** 解码可选 `algodata.json` 并补上 URL 上下文 */
function decodeRemoteAlgodata(
  bytes: Uint8Array,
  url: URL,
): AlgodataEntry[] {
  try {
    return decodeAlgodataFile(bytes);
  } catch (cause) {
    throw new RepoError(
      `远端 algodata.json 格式非法: ${url.href}: ${errorMessage(cause)}`,
      { cause },
    );
  }
}

/** 解码可选 `signature.json` 并校验签名对象结构 */
function decodeRemoteSignature(
  bytes: Uint8Array,
  url: URL,
): PackageSignature {
  let value: JsonValue;
  try {
    value = jsonCodec.decode(bytes);
  } catch (cause) {
    throw new RepoError(
      `远端 signature.json 不是有效的 JSON: ${url.href}: ${
        errorMessage(cause)
      }`,
      { cause },
    );
  }
  try {
    assertPackageSignature(value);
  } catch (cause) {
    throw new RepoError(
      `远端 signature.json 签名结构非法: ${url.href}: ${errorMessage(cause)}`,
      { cause },
    );
  }
  return value;
}

/** 包元数据与快照必须描述同一个内容包（与 DenoSnapshotRepoStore 的校验一致） */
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

/** 统一取错误文案（cause 不一定是 Error） */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 远端单文件 `.heur` 加载选项 */
export interface RemoteEnvelopeOptions {
  /** 可注入 fetch */
  fetch?: typeof fetch;
  /** 单次请求超时（毫秒，正数） */
  timeoutMs?: number;
  /**
   * 验签策略（三态）：
   * - false：不验签；
   * - 未设置：有签名就验、无签名放行；
   * - true：必须带签名且通过。
   */
  verify?: boolean;
  /** 解压后最大字节数（gzip bomb 防护） */
  maxUncompressedBytes?: number;
}

/**
 * 直接加载单文件 `.heur` 内容包
 *
 * @param url `.heur` 文件的 http(s) URL
 * @throws {RepoError} URL/HTTP/格式/解压超限/验签失败
 */
export async function fetchRemoteEnvelope(
  url: string,
  options: RemoteEnvelopeOptions = {},
): Promise<ContentEnvelope> {
  let target: URL;
  try {
    target = new URL(url);
  } catch (cause) {
    throw new RepoError(`非法的远端内容包 URL: ${url}`, { cause });
  }
  if (target.protocol !== "http:" && target.protocol !== "https:") {
    throw new RepoError(
      `远端内容包 URL 必须是 http(s): ${target.href}`,
    );
  }
  const fetchImpl = options.fetch ?? fetch;
  const timeoutMs = normalizeTimeoutMs(options.timeoutMs);
  const bytes = await requestBytes(
    target,
    fetchImpl,
    timeoutMs,
    false,
    DEFAULT_MAX_REMOTE_BYTES,
  );
  if (bytes === null) throw new RepoError(`内容包不存在: ${target.href}`);
  const envelope = await decodeContentEnvelopeFile(bytes, {
    maxUncompressedBytes: options.maxUncompressedBytes ??
      DEFAULT_MAX_UNCOMPRESSED_BYTES,
  });

  if (options.verify !== false) {
    if (envelope.signature === undefined) {
      if (options.verify === true) {
        throw new RepoError(`远端内容包缺少签名: ${target.href}`);
      }
    } else if (!(await verifyContentEnvelopeSignature(envelope))) {
      throw new RepoError(`远端内容包签名校验失败: ${target.href}`);
    }
  }
  return envelope;
}
