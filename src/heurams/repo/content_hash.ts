/**
 * 仓库内容指纹（contentHash）
 *
 * `contentHash` 只覆盖**内容与策略**：manifest / typedef / schedule / payload / puzzles，
 * 以及**非空**的 materials（附带资料）；**不含 algodata**（用户状态每次学习
 * 都会变，不能算进仓库身份）。老内容包没有 materials 字段，指纹保持不变。
 *
 * 目的：会话快照里记录这个指纹，恢复时核对"仓库内容没变"，避免用户在学习中途
 * 换了一份仓库却继续套旧进度。
 *
 * 实现是纯同步的：
 * - 先做**规范化编码**（对象键排序、数组保序、数字/字符串带类型前缀），
 *   保证同一份数据不受 TOML 解析顺序/序列化顺序影响；
 * - 再走纯 TypeScript 的 SHA-256（不依赖 `crypto.subtle` 的异步/Promise），
 *   这样 classic 加载、v2 加载、OPFS 加载、浏览器都能用同一个同步 API。
 *
 * @module
 */

import type { JsonObject, JsonValue } from "../core/mod.ts";
import type { RepoContent } from "./types.ts";

/** contentHash 的前缀 */
export const CONTENT_HASH_PREFIX = "sha256:";

/** SHA-256 摘要的十六进制长度 */
const SHA256_HEX_LENGTH = 64;

/** 计算仓库内容指纹，形如 `sha256:...` */
export function computeRepoContentHash(content: RepoContent): string {
  const canonical: JsonObject = {
    formatVersion: content.formatVersion,
    manifest: content.manifest,
    typedef: content.typedef,
    schedule: content.schedule,
    payload: content.payload,
    puzzles: content.puzzles,
  };
  const materials = content.materials;
  // 只在非空时纳入：老快照（无 materials）的指纹必须保持不变
  if (materials !== undefined && Object.keys(materials).length > 0) {
    canonical["materials"] = materials;
  }
  return CONTENT_HASH_PREFIX + sha256Hex(
    new TextEncoder().encode(canonicalEncode(canonical)),
  );
}

/** 判断字符串是否是合法的 contentHash 形状 */
export function isContentHash(value: unknown): value is string {
  return typeof value === "string" &&
    value.startsWith(CONTENT_HASH_PREFIX) &&
    value.length === CONTENT_HASH_PREFIX.length + SHA256_HEX_LENGTH &&
    /^[0-9a-f]+$/.test(value.slice(CONTENT_HASH_PREFIX.length));
}

/**
 * 规范化编码（稳定、无歧义）
 *
 * 每个值都带类型前缀，避免"字符串 `null`"和 `null`、"数字 1"和"字符串 1"撞车；
 * 对象键排序，数组顺序保留（payload 顺序有语义）。
 */
function canonicalEncode(value: JsonValue): string {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "b:1" : "b:0";
  if (typeof value === "string") return `s:${JSON.stringify(value)}`;
  if (typeof value === "number") {
    if (Number.isNaN(value)) return "n:NaN";
    if (value === Infinity) return "n:Infinity";
    if (value === -Infinity) return "n:-Infinity";
    if (Object.is(value, -0)) return "n:-0";
    return `n:${String(value)}`;
  }
  if (Array.isArray(value)) {
    return `a:[${value.map((item) => canonicalEncode(item)).join(",")}]`;
  }
  const keys = Object.keys(value).sort();
  const fields = keys.map((key) =>
    `${JSON.stringify(key)}:${canonicalEncode(value[key])}`
  );
  return `o:{${fields.join(",")}}`;
}

// ============================================================================
// 纯 TypeScript SHA-256
// ============================================================================

/** SHA-256 轮常量 */
const K = new Uint32Array([
  0x428a2f98,
  0x71374491,
  0xb5c0fbcf,
  0xe9b5dba5,
  0x3956c25b,
  0x59f111f1,
  0x923f82a4,
  0xab1c5ed5,
  0xd807aa98,
  0x12835b01,
  0x243185be,
  0x550c7dc3,
  0x72be5d74,
  0x80deb1fe,
  0x9bdc06a7,
  0xc19bf174,
  0xe49b69c1,
  0xefbe4786,
  0x0fc19dc6,
  0x240ca1cc,
  0x2de92c6f,
  0x4a7484aa,
  0x5cb0a9dc,
  0x76f988da,
  0x983e5152,
  0xa831c66d,
  0xb00327c8,
  0xbf597fc7,
  0xc6e00bf3,
  0xd5a79147,
  0x06ca6351,
  0x14292967,
  0x27b70a85,
  0x2e1b2138,
  0x4d2c6dfc,
  0x53380d13,
  0x650a7354,
  0x766a0abb,
  0x81c2c92e,
  0x92722c85,
  0xa2bfe8a1,
  0xa81a664b,
  0xc24b8b70,
  0xc76c51a3,
  0xd192e819,
  0xd6990624,
  0xf40e3585,
  0x106aa070,
  0x19a4c116,
  0x1e376c08,
  0x2748774c,
  0x34b0bcb5,
  0x391c0cb3,
  0x4ed8aa4a,
  0x5b9cca4f,
  0x682e6ff3,
  0x748f82ee,
  0x78a5636f,
  0x84c87814,
  0x8cc70208,
  0x90befffa,
  0xa4506ceb,
  0xbef9a3f7,
  0xc67178f2,
]);

/** SHA-256 初始向量 */
const INITIAL_HASH = new Uint32Array([
  0x6a09e667,
  0xbb67ae85,
  0x3c6ef372,
  0xa54ff53a,
  0x510e527f,
  0x9b05688c,
  0x1f83d9ab,
  0x5be0cd19,
]);

/** 计算 SHA-256 并返回小写十六进制 */
export function sha256Hex(data: Uint8Array): string {
  const hash = sha256Words(data);
  let hex = "";
  for (const word of hash) hex += word.toString(16).padStart(8, "0");
  return hex;
}

/** 计算 SHA-256 摘要（32 字节） */
function sha256Words(data: Uint8Array): Uint32Array {
  const paddedLength = ((data.length + 9 + 63) >> 6) << 6;
  const padded = new Uint8Array(paddedLength);
  padded.set(data);
  padded[data.length] = 0x80;

  const bitLength = data.length * 8;
  const hi = Math.floor(bitLength / 0x1_0000_0000);
  const lo = bitLength % 0x1_0000_0000;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLength - 8, hi);
  view.setUint32(paddedLength - 4, lo);

  const hash = INITIAL_HASH.slice();
  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let index = 0; index < 16; index += 1) {
      const base = offset + index * 4;
      w[index] = (padded[base] << 24) | (padded[base + 1] << 16) |
        (padded[base + 2] << 8) | padded[base + 3];
    }
    for (let index = 16; index < 64; index += 1) {
      const s0 = rotr(w[index - 15], 7) ^ rotr(w[index - 15], 18) ^
        (w[index - 15] >>> 3);
      const s1 = rotr(w[index - 2], 17) ^ rotr(w[index - 2], 19) ^
        (w[index - 2] >>> 10);
      w[index] = (w[index - 16] + s0 + w[index - 7] + s1) >>> 0;
    }

    let a = hash[0];
    let b = hash[1];
    let c = hash[2];
    let d = hash[3];
    let e = hash[4];
    let f = hash[5];
    let g = hash[6];
    let h = hash[7];

    for (let index = 0; index < 64; index += 1) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + K[index] + w[index]) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    hash[0] = (hash[0] + a) >>> 0;
    hash[1] = (hash[1] + b) >>> 0;
    hash[2] = (hash[2] + c) >>> 0;
    hash[3] = (hash[3] + d) >>> 0;
    hash[4] = (hash[4] + e) >>> 0;
    hash[5] = (hash[5] + f) >>> 0;
    hash[6] = (hash[6] + g) >>> 0;
    hash[7] = (hash[7] + h) >>> 0;
  }

  return hash;
}

/** 32 位循环右移 */
function rotr(value: number, shift: number): number {
  return ((value >>> shift) | (value << (32 - shift))) >>> 0;
}
