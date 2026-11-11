/**
 * MD5: RFC 1321 消息摘要
 *
 * Deno 未把 MD5 放进 WebCrypto (它已被视为不安全), 这里给出纯 TS 实现
 * 只用于非安全场景: 去重、缓存键、与既有校验值对齐
 */

const BLOCK = 64;

// 左移量表: 按步号直接索引 (每轮 16 步, 每 4 步循环一轮移位量)
// deno-fmt-ignore
const SHIFT = new Uint8Array([
   7, 12, 17, 22,  7, 12, 17, 22,  7, 12, 17, 22,  7, 12, 17, 22,
   5,  9, 14, 20,  5,  9, 14, 20,  5,  9, 14, 20,  5,  9, 14, 20,
   4, 11, 16, 23,  4, 11, 16, 23,  4, 11, 16, 23,  4, 11, 16, 23,
   6, 10, 15, 21,  6, 10, 15, 21,  6, 10, 15, 21,  6, 10, 15, 21,
]);

// K[i] = floor(abs(sin(i+1)) * 2^32), 直接固化避免运行时算三角函数
// deno-fmt-ignore
const K = new Uint32Array([
  0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501,
  0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
  0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
  0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed, 0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
  0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
  0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
  0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
  0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391,
]);

// 初始寄存器 a, b, c, d (little endian 字序)
const INIT = new Uint32Array([0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476]);

const rotl32 = (x: number, r: number): number =>
  ((x << r) | (x >>> (32 - r))) >>> 0;

// 读取字节流小端序 u32, 不依赖对齐与 DataView
const readLE32 = (buf: Uint8Array, off: number): number =>
  (buf[off] | (buf[off + 1] << 8) | (buf[off + 2] << 16) |
    (buf[off + 3] << 24)) >>> 0;

/**
 * 压缩一个 64 字节块到 state
 * w 是复用的 16 字消息缓冲区, 避免每次分配
 */
const compress = (
  state: Uint32Array,
  w: Uint32Array,
  buf: Uint8Array,
  off: number,
): void => {
  for (let i = 0; i < 16; i++) w[i] = readLE32(buf, off + (i << 2));

  let a = state[0], b = state[1], c = state[2], d = state[3];

  for (let i = 0; i < 64; i++) {
    const round = i >>> 4;
    let f: number;
    let g: number;
    if (round === 0) {
      f = (b & c) | (~b & d);
      g = i;
    } else if (round === 1) {
      f = (d & b) | (~d & c);
      g = (5 * i + 1) & 15;
    } else if (round === 2) {
      f = b ^ c ^ d;
      g = (3 * i + 5) & 15;
    } else {
      f = c ^ (b | ~d);
      g = (7 * i) & 15;
    }
    // 括号内最多 < 2^34, 不会越过 2^53, 最后统一 >>> 0 取模
    const sum = (a + f + K[i] + w[g]) >>> 0;
    const nx = (b + rotl32(sum, SHIFT[i])) >>> 0;
    // 每步的目标寄存器依次是 a, d, c, b; 这里固定写入 a 并把寄存器组右移,
    // 使下一步的目标仍落在 a 上 (旧 d 已参与 sum, 可以丢弃)
    const od = d;
    d = c;
    c = b;
    b = nx;
    a = od;
  }

  state[0] = (state[0] + a) >>> 0;
  state[1] = (state[1] + b) >>> 0;
  state[2] = (state[2] + c) >>> 0;
  state[3] = (state[3] + d) >>> 0;
};

// 写入 64 位小端比特长度: 字节数 / 2^29 即高 32 位
const writeBitLen = (out: Uint8Array, off: number, byteLen: number): void => {
  const lo = (byteLen % 0x20000000) * 8;
  const hi = Math.floor(byteLen / 0x20000000);
  out[off] = lo & 0xff;
  out[off + 1] = (lo >>> 8) & 0xff;
  out[off + 2] = (lo >>> 16) & 0xff;
  out[off + 3] = (lo >>> 24) & 0xff;
  out[off + 4] = hi & 0xff;
  out[off + 5] = (hi >>> 8) & 0xff;
  out[off + 6] = (hi >>> 16) & 0xff;
  out[off + 7] = (hi >>> 24) & 0xff;
};

/**
 * 收尾: 填充 0x80 / 0x00 至 56 (mod 64), 补比特长度, 压缩剩余 1~2 块
 * 会修改 state, 调用方需要保留原状态时请先拷贝
 */
const finish = (
  state: Uint32Array,
  w: Uint32Array,
  buf: Uint8Array,
  bufSize: number,
  totalLen: number,
): void => {
  const tail = new Uint8Array(128);
  tail.set(buf.subarray(0, bufSize));
  tail[bufSize] = 0x80;
  const end = bufSize < 56 ? BLOCK : BLOCK * 2;
  writeBitLen(tail, end - 8, totalLen);
  if (end > BLOCK) compress(state, w, tail, 0);
  compress(state, w, tail, end - BLOCK);
};

// 寄存器状态 -> 16 字节摘要 (a,b,c,d 各自小端)
const stateToBytes = (state: Uint32Array): Uint8Array => {
  const out = new Uint8Array(16);
  for (let i = 0; i < 4; i++) {
    const v = state[i];
    out[i << 2] = v & 0xff;
    out[(i << 2) + 1] = (v >>> 8) & 0xff;
    out[(i << 2) + 2] = (v >>> 16) & 0xff;
    out[(i << 2) + 3] = v >>> 24;
  }
  return out;
};

const toBytes = (input: Uint8Array | string): Uint8Array =>
  typeof input === "string" ? new TextEncoder().encode(input) : input;

// 返回 16 字节原始摘要 (与 RFC 1321 输出字节一致)
export function md5(input: Uint8Array | string): Uint8Array {
  const data = toBytes(input);
  const len = data.length;
  const state = INIT.slice();
  const w = new Uint32Array(16);
  let i = 0;
  while (len - i >= BLOCK) {
    compress(state, w, data, i);
    i += BLOCK;
  }
  finish(state, w, data.subarray(i), len - i, len);
  return stateToBytes(state);
}

// 返回 32 位十六进制小写, 与 md5sum 输出一致
export const md5Hex = (input: Uint8Array | string): string =>
  Array.from(md5(input), (b) => b.toString(16).padStart(2, "0")).join("");

/**
 * Canonical (big endian) representation 规范序列化
 * 摘要按 4 个小端字定义, 这里把每个字反转成大端, 便于按 "a b c d" 数值对拍
 */
export const md5Canonical = (hash: Uint8Array): Uint8Array => {
  const out = new Uint8Array(16);
  for (let i = 0; i < 4; i++) {
    const base = i << 2;
    out[base] = hash[base + 3];
    out[base + 1] = hash[base + 2];
    out[base + 2] = hash[base + 1];
    out[base + 3] = hash[base];
  }
  return out;
};

/* 流式 API */

export class MD5 {
  #state = INIT.slice();
  #buf = new Uint8Array(BLOCK);
  #bufSize = 0;
  #totalLen = 0; // 字节数, 超过 2^53 的输入不在支持范围
  #w = new Uint32Array(16);

  constructor() {
    this.reset();
  }

  reset(): this {
    this.#state.set(INIT);
    this.#bufSize = 0;
    this.#totalLen = 0;
    return this;
  }

  update(input: Uint8Array | string): this {
    const data = toBytes(input);
    const len = data.length;
    if (len === 0) return this;
    this.#totalLen += len;

    let i = 0;
    // 先喂满上次剩下的半个块
    if (this.#bufSize > 0) {
      const need = BLOCK - this.#bufSize;
      if (len < need) {
        this.#buf.set(data, this.#bufSize);
        this.#bufSize += len;
        return this;
      }
      this.#buf.set(data.subarray(0, need), this.#bufSize);
      i = need;
      compress(this.#state, this.#w, this.#buf, 0);
      this.#bufSize = 0;
    }

    while (len - i >= BLOCK) {
      compress(this.#state, this.#w, data, i);
      i += BLOCK;
    }

    if (i < len) {
      this.#buf.set(data.subarray(i), 0);
      this.#bufSize = len - i;
    }
    return this;
  }

  // 非破坏性摘要
  digest(): Uint8Array {
    const state = this.#state.slice();
    finish(state, this.#w, this.#buf, this.#bufSize, this.#totalLen);
    return stateToBytes(state);
  }

  digestHex(): string {
    return Array.from(this.digest(), (b) => b.toString(16).padStart(2, "0"))
      .join("");
  }
}
