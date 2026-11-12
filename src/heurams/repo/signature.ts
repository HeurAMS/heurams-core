/**
 * 内容包签名（Ed25519 / WebCrypto）
 *
 * 内容包分发有两层完整性保证：
 *
 * 1. `contentHash`（`sha256:...`，见 `content_hash.ts`）保证**内容自洽**：
 *    内容被改动后指纹就对不上；
 * 2. Ed25519 签名保证 **contentHash 来自可信发布者**：攻击者改了内容可以重算
 *    contentHash，但没有发布者私钥就无法伪造签名。
 *
 * 签名消息 = `contentHash` 字符串的 UTF-8 字节（例如 `sha256:1a2b...`，
 * 不含换行/前缀/额外序列化）。签名对象可以原样存成内容包目录里的
 * `signature.json`（线格式）：
 *
 * ```json
 * {
 *   "algorithm": "Ed25519",
 *   "publicKey": "<base64url 的 raw 32 字节公钥>",
 *   "signature": "<base64url 的 raw 64 字节签名>"
 * }
 * ```
 *
 * 密钥编码约定（RFC 4648 §5 **base64url，无 `=` 填充**，URL/JSON/文件名安全）：
 *
 * - 公钥：raw 32 字节（RFC 8032 的 `x`），可直接 import 成 `verify` 密钥；
 * - 私钥：PKCS#8 DER（当前 WebCrypto 导出为 48 字节），只能由发布者保管。
 *   签名时从私钥的 JWK 导出里取 `x` 还原公钥，所以 {@link signPackage} 只需要
 *   私钥字符串也能填好签名对象的 `publicKey` 字段。
 *
 * 实现只依赖 WebCrypto（`crypto.subtle`）与 `btoa`/`atob`，不碰 fs / Deno，
 * 浏览器与 Deno 共用。运行时若没有 Ed25519 支持，会抛清晰的 {@link RepoError}。
 * @module
 */

import { isContentHash } from "./content_hash.ts";
import { RepoError } from "./types.ts";

/** 内容包签名算法（当前只支持 Ed25519） */
export const PACKAGE_SIGNATURE_ALGORITHM = "Ed25519" as const;

/** 签名文件在内容包目录里的固定文件名 */
export const SIGNATURE_FILE_NAME = "signature.json";

/** Ed25519 raw 公钥字节数（RFC 8032） */
export const ED25519_PUBLIC_KEY_BYTES = 32;

/** Ed25519 签名字节数（RFC 8032） */
export const ED25519_SIGNATURE_BYTES = 64;

/** base64url 的形状：只允许 RFC 4648 §5 字母表，且不带 `=` 填充 */
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

const textEncoder = new TextEncoder();

/** WebCrypto 的 BufferSource 要求底层是 ArrayBuffer（不能是 SharedArrayBuffer） */
type ByteArray = Uint8Array<ArrayBuffer>;

/**
 * 内容包签名（`signature.json` 的线格式）
 *
 * 只覆盖 `contentHash`，不覆盖包名/版本/algodata；字段含义见模块文档。
 * 允许附加未知字段（解析时忽略），便于未来加扩展而不破坏旧读取方。
 */
export interface PackageSignature {
  /** 固定为 Ed25519 */
  algorithm: typeof PACKAGE_SIGNATURE_ALGORITHM;
  /** base64url 编码的 raw 32 字节 Ed25519 公钥 */
  publicKey: string;
  /** base64url 编码的 raw 64 字节 Ed25519 签名 */
  signature: string;
}

/**
 * 发布者密钥对（均 base64url 字符串）
 *
 * 只应把 `publicKey` 分发给用户；`privateKey` 必须妥善保管，泄露等于任何人都能
 * 伪造你的内容包签名。
 */
export interface PackageKeyPair {
  /** base64url 编码的 raw 32 字节公钥 */
  publicKey: string;
  /** base64url 编码的 PKCS#8 DER 私钥 */
  privateKey: string;
}

/**
 * 生成一对新的 Ed25519 发布者密钥
 *
 * @returns base64url 编码的 `{ publicKey, privateKey }`；每次调用都生成全新密钥
 * @throws {RepoError} 当前运行时的 WebCrypto 不支持 Ed25519 时抛出
 */
export async function generatePackageKeyPair(): Promise<PackageKeyPair> {
  const subtle = requireSubtleCrypto();
  let generated: CryptoKeyPair | CryptoKey;
  try {
    generated = await subtle.generateKey(
      { name: PACKAGE_SIGNATURE_ALGORITHM },
      true,
      ["sign", "verify"],
    );
  } catch (cause) {
    throw new RepoError(unsupportedEd25519Message(), { cause });
  }
  if (!("publicKey" in generated)) {
    throw new RepoError("Ed25519 generateKey 未同时返回公钥与私钥");
  }
  const keyPair = generated;

  try {
    const publicKeyBytes = new Uint8Array(
      await subtle.exportKey("raw", keyPair.publicKey),
    );
    const privateKeyBytes = new Uint8Array(
      await subtle.exportKey("pkcs8", keyPair.privateKey),
    );
    return {
      publicKey: encodeBase64Url(publicKeyBytes),
      privateKey: encodeBase64Url(privateKeyBytes),
    };
  } catch (cause) {
    throw new RepoError("导出 Ed25519 密钥失败", { cause });
  }
}

/**
 * 给内容指纹签名
 *
 * @param contentHash 被签名的内容指纹（必须是 `sha256:` + 64 位十六进制）
 * @param privateKey base64url 编码的 PKCS#8 DER 私钥（由
 *   {@link generatePackageKeyPair} 或外部安全工具生成）
 * @returns 带算法/公钥/签名的 {@link PackageSignature}（不修改入参）
 * @throws {RepoError} contentHash 形状非法、私钥无法解析或运行时缺少 Ed25519 时
 */
export async function signPackage(
  contentHash: string,
  privateKey: string,
): Promise<PackageSignature> {
  if (!isContentHash(contentHash)) {
    throw new RepoError(
      `不能对非法的 contentHash 签名（期望 sha256: + 64 位十六进制）: ${
        String(contentHash)
      }`,
    );
  }
  if (privateKey.length === 0) {
    throw new RepoError(
      "Ed25519 私钥不能为空（应为 base64url 编码的 PKCS#8 DER）",
    );
  }
  const subtle = requireSubtleCrypto();

  let publicKeyBytes: ByteArray;
  let signatureBytes: ByteArray;
  try {
    // 私钥必须 extractable 才能导出 JWK 取回 x（公钥）；私钥字节本来就在调用方手里
    const key = await subtle.importKey(
      "pkcs8",
      decodeBase64Url(privateKey),
      { name: PACKAGE_SIGNATURE_ALGORITHM },
      true,
      ["sign"],
    );
    publicKeyBytes = await exportRawPublicKey(subtle, key);
    signatureBytes = new Uint8Array(
      await subtle.sign(
        { name: PACKAGE_SIGNATURE_ALGORITHM },
        key,
        textEncoder.encode(contentHash),
      ),
    );
  } catch (cause) {
    if (cause instanceof RepoError) throw cause;
    throw new RepoError(
      "Ed25519 私钥格式非法（应为 base64url 编码的 PKCS#8 DER）",
      { cause },
    );
  }

  if (signatureBytes.length !== ED25519_SIGNATURE_BYTES) {
    throw new RepoError(
      `Ed25519 签名长度异常: 期望 ${ED25519_SIGNATURE_BYTES} 字节，收到 ${signatureBytes.length} 字节`,
    );
  }
  return {
    algorithm: PACKAGE_SIGNATURE_ALGORITHM,
    publicKey: encodeBase64Url(publicKeyBytes),
    signature: encodeBase64Url(signatureBytes),
  };
}

/**
 * 校验内容包签名
 *
 * **契约：绝不 throw。** 未知算法、坏 key、坏签名、坏 contentHash、运行时缺少
 * Ed25519 支持等一律返回 `false`，方便调用方把"验签失败"和"网络/IO 失败"分开处理。
 *
 * @param contentHash 被签名的内容指纹（UTF-8 字节就是签名消息）
 * @param signature 待校验的签名对象（不修改入参）
 * @returns 签名有效时为 `true`
 */
export async function verifyPackage(
  contentHash: string,
  signature: PackageSignature,
): Promise<boolean> {
  try {
    assertPackageSignature(signature);
    // contentHash 形状是签名协议的一部分，形状不对视为坏数据
    if (!isContentHash(contentHash)) return false;
    const subtle = requireSubtleCrypto();
    const publicKeyBytes = decodeBase64Url(signature.publicKey);
    const signatureBytes = decodeBase64Url(signature.signature);
    const publicKey = await subtle.importKey(
      "raw",
      publicKeyBytes,
      { name: PACKAGE_SIGNATURE_ALGORITHM },
      false,
      ["verify"],
    );
    return await subtle.verify(
      { name: PACKAGE_SIGNATURE_ALGORITHM },
      publicKey,
      signatureBytes,
      textEncoder.encode(contentHash),
    );
  } catch {
    // 契约要求：验签过程中任何异常都收敛成 false
    return false;
  }
}

/**
 * 断言任意值是合法的 {@link PackageSignature}
 *
 * 校验：对象、`algorithm === "Ed25519"`、公钥恰好 32 字节、签名恰好 64 字节、
 * 均为无填充 base64url。未知附加字段会被忽略。
 *
 * @throws {RepoError} 结构/长度/编码不合法时
 */
export function assertPackageSignature(
  value: unknown,
): asserts value is PackageSignature {
  if (!isPlainObject(value)) {
    throw new RepoError("内容包签名必须是对象");
  }
  const algorithm = value["algorithm"];
  if (algorithm !== PACKAGE_SIGNATURE_ALGORITHM) {
    throw new RepoError(
      `不支持的内容包签名算法: ${
        String(algorithm)
      }（仅支持 ${PACKAGE_SIGNATURE_ALGORITHM}）`,
    );
  }
  assertBase64UrlBytes(
    value["publicKey"],
    "publicKey",
    ED25519_PUBLIC_KEY_BYTES,
  );
  assertBase64UrlBytes(
    value["signature"],
    "signature",
    ED25519_SIGNATURE_BYTES,
  );
}

// ============================================================================
// 内部工具
// ============================================================================

/** 取 WebCrypto；不存在时抛带上下文的错误（而不是 undefined 崩溃） */
function requireSubtleCrypto(): SubtleCrypto {
  const subtle = globalThis.crypto?.subtle;
  if (subtle === undefined) {
    throw new RepoError(
      "当前运行时没有 crypto.subtle，无法使用 Ed25519 内容包签名",
    );
  }
  return subtle;
}

/** 运行时缺少 Ed25519 支持时的统一错误文案 */
function unsupportedEd25519Message(): string {
  return "当前运行时的 WebCrypto 不支持 Ed25519，无法使用内容包签名（需要 Deno 2.x 或现代浏览器）";
}

/**
 * 从私钥派生 raw 公钥
 *
 * WebCrypto 没有 "private -> public" 的接口，但 Ed25519 私钥的 JWK 导出里带有
 * 公钥字段 `x`（RFC 8037）；所以先以 extractable 导入私钥再导出 JWK。
 */
async function exportRawPublicKey(
  subtle: SubtleCrypto,
  privateKey: CryptoKey,
): Promise<ByteArray> {
  const jwk = await subtle.exportKey("jwk", privateKey);
  const exportedPublicKey = jwk.x;
  if (typeof exportedPublicKey !== "string") {
    throw new RepoError("无法从 Ed25519 私钥导出公钥（JWK 缺少 x 字段）");
  }
  const publicKeyBytes = decodeBase64Url(exportedPublicKey);
  if (publicKeyBytes.length !== ED25519_PUBLIC_KEY_BYTES) {
    throw new RepoError(
      `Ed25519 公钥长度异常: 期望 ${ED25519_PUBLIC_KEY_BYTES} 字节，收到 ${publicKeyBytes.length} 字节`,
    );
  }
  return publicKeyBytes;
}

/** 断言字段是无填充 base64url 且解码后长度恰好为 expectedBytes */
function assertBase64UrlBytes(
  value: unknown,
  field: string,
  expectedBytes: number,
): void {
  if (typeof value !== "string") {
    throw new RepoError(`内容包签名的 ${field} 必须是 base64url 字符串`);
  }
  if (!BASE64URL_PATTERN.test(value)) {
    throw new RepoError(
      `内容包签名的 ${field} 不是合法的无填充 base64url（只允许 A-Za-z0-9_-）`,
    );
  }
  // 无填充 base64url 的字符数由字节数唯一确定，先按长度拒绝再解码
  const expectedLength = Math.ceil((expectedBytes * 4) / 3);
  if (value.length !== expectedLength) {
    throw new RepoError(
      `内容包签名的 ${field} 长度不对: 期望 ${expectedBytes} 字节（${expectedLength} 字符），收到 ${value.length} 字符`,
    );
  }
}

/** 字节 → 无填充 base64url（RFC 4648 §5） */
function encodeBase64Url(bytes: Uint8Array): string {
  // 分块避免 String.fromCharCode(...largeArray) 爆栈
  const chunkSize = 0x8000;
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(
      ...bytes.subarray(offset, offset + chunkSize),
    );
  }
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/** 无填充 base64url → 字节；非法字符由 atob 抛错，调用方负责兜底 */
function decodeBase64Url(text: string): ByteArray {
  const base64 = text.replace(/-/g, "+").replace(/_/g, "/");
  const paddingLength = (4 - (base64.length % 4)) % 4;
  const binary = atob(base64 + "=".repeat(paddingLength));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
