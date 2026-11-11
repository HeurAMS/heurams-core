/**
 * XXH32: 高效率并行化 hash
 */

const PRIME32_1 = 0x9e3779b1;
const PRIME32_2 = 0x85ebca77;
const PRIME32_3 = 0xc2b2ae3d;
const PRIME32_4 = 0x27d4eb2f;
const PRIME32_5 = 0x165667b1;

const rotl32 = (x: number, r: number): number =>
  ((x << r) | (x >>> (32 - r))) >>> 0;

// Math.imul 返回 signed int32, 所以 >>> 0
const mul32 = (a: number, b: number): number => Math.imul(a, b) >>> 0;

// 读取字节流小端序 u32
// 拼装字节以处理非对齐访问
const readLE32 = (buf: Uint8Array, off: number): number =>
  (buf[off] | (buf[off + 1] << 8) | (buf[off + 2] << 16) |
    (buf[off + 3] << 24)) >>> 0;

// 累加器一轮: acc += lane*P2; acc = rotl(acc,13); acc *= P1
const round32 = (acc: number, lane: number): number =>
  mul32(rotl32((acc + mul32(lane, PRIME32_2)) >>> 0, 13), PRIME32_1);

// 初始化累加器
const initAccs = (acc: Uint32Array, seed: number): void => {
  acc[0] = (seed + PRIME32_1 + PRIME32_2) >>> 0;
  acc[1] = (seed + PRIME32_2) >>> 0;
  acc[2] = seed >>> 0;
  acc[3] = (seed - PRIME32_1) >>> 0;
};

/**
 * 主循环, 使用 4 条互不依赖的链交错推进
 * 返回已经消费到的偏移量; 消费量恒为 16*floor(len/16)
 */
const consumeLong = (
  acc: Uint32Array,
  buf: Uint8Array,
  off: number,
  len: number,
): number => {
  let a0 = acc[0], a1 = acc[1], a2 = acc[2], a3 = acc[3];
  const limit = off + len - 15;
  let i = off;
  do {
    a0 = round32(a0, readLE32(buf, i));
    i += 4;
    a1 = round32(a1, readLE32(buf, i));
    i += 4;
    a2 = round32(a2, readLE32(buf, i));
    i += 4;
    a3 = round32(a3, readLE32(buf, i));
    i += 4;
  } while (i < limit);
  acc[0] = a0;
  acc[1] = a1;
  acc[2] = a2;
  acc[3] = a3;
  return i;
};

// 合并累加器
const mergeAccs = (acc: Uint32Array): number =>
  (rotl32(acc[0], 1) + rotl32(acc[1], 7) + rotl32(acc[2], 12) +
    rotl32(acc[3], 18)) >>> 0;

// 收尾雪崩
const avalanche = (h: number): number => {
  let x = (h ^ (h >>> 15)) >>> 0;
  x = mul32(x, PRIME32_2);
  x = (x ^ (x >>> 13)) >>> 0;
  x = mul32(x, PRIME32_3);
  return (x ^ (x >>> 16)) >>> 0;
};

// 尾部消费并进行雪崩
const finalize = (
  h32: number,
  buf: Uint8Array,
  off: number,
  len: number,
): number => {
  let h = h32 >>> 0;
  let i = off;
  const end = off + len;
  while (end - i >= 4) {
    h = mul32(
      rotl32((h + mul32(readLE32(buf, i), PRIME32_3)) >>> 0, 17),
      PRIME32_4,
    );
    i += 4;
  }
  while (i < end) {
    h = mul32(rotl32((h + mul32(buf[i], PRIME32_5)) >>> 0, 11), PRIME32_1);
    i += 1;
  }
  return avalanche(h);
};

const toBytes = (input: Uint8Array | string): Uint8Array =>
  typeof input === "string" ? new TextEncoder().encode(input) : input;

// 返回 32 位 u32
export function xxh32(input: Uint8Array | string, seed = 0): number {
  const data = toBytes(input);
  const len = data.length;
  const sd = seed >>> 0;
  let h32: number;
  let off = 0;

  if (len >= 16) {
    const acc = new Uint32Array(4);
    initAccs(acc, sd);
    off = consumeLong(acc, data, 0, len);
    h32 = mergeAccs(acc);
  } else {
    h32 = (sd + PRIME32_5) >>> 0;
  }

  h32 = (h32 + len) >>> 0;
  return finalize(h32, data, off, len - off);
}

// 返回 8 位十六进制小写, 与 xxhsum -H0 输出一致
export const xxh32Hex = (input: Uint8Array | string, seed = 0): string =>
  xxh32(input, seed).toString(16).padStart(8, "0");

// Canonical (big endian) representation 规范序列化
export const xxh32Canonical = (hash: number): Uint8Array => {
  const out = new Uint8Array(4);
  const h = hash >>> 0;
  out[0] = h >>> 24;
  out[1] = (h >>> 16) & 0xff;
  out[2] = (h >>> 8) & 0xff;
  out[3] = h & 0xff;
  return out;
};

/* 流式 API */

const STRIPE = 16;
const BUF_SIZE = 16;

export class XXH32 {
  #acc = new Uint32Array(4);
  #buf = new Uint8Array(BUF_SIZE);
  #bufSize = 0;
  #totalLen = 0; // 模 2^32 累加
  #largeLen = 0; // 是否出现过 >= 16 字节(或累积长度 >= 16), 0/1

  constructor(seed = 0) {
    this.reset(seed);
  }

  reset(seed = 0): this {
    const sd = seed >>> 0;
    initAccs(this.#acc, sd);
    this.#bufSize = 0;
    this.#totalLen = 0;
    this.#largeLen = 0;
    return this;
  }

  update(input: Uint8Array | string): this {
    const data = toBytes(input);
    const len = data.length;
    if (len === 0) return this;

    const before = this.#totalLen;
    this.#totalLen = (before + len) >>> 0;
    if (len >= 16 || before + len >= 16) this.#largeLen = 1;

    // 装不满一个 16 字节缓冲, 直接攒着 (对应 C 的严格小于判断)
    if (len < BUF_SIZE - this.#bufSize) {
      this.#buf.set(data.subarray(0, len), this.#bufSize);
      this.#bufSize += len;
      return this;
    }

    let i = 0;
    if (this.#bufSize > 0) {
      const need = BUF_SIZE - this.#bufSize;
      this.#buf.set(data.subarray(0, need), this.#bufSize);
      i = need;
      consumeLong(this.#acc, this.#buf, 0, STRIPE);
      this.#bufSize = 0;
    }

    if (len - i >= BUF_SIZE) {
      i = consumeLong(this.#acc, data, i, len - i);
    }

    if (i < len) {
      this.#buf.set(data.subarray(i, len), 0);
      this.#bufSize = len - i;
    }
    return this;
  }

  // 非破坏性摘要
  digest(): number {
    let h32 = this.#largeLen
      ? mergeAccs(this.#acc)
      : (this.#acc[2] + PRIME32_5) >>> 0;
    h32 = (h32 + this.#totalLen) >>> 0;
    return finalize(h32, this.#buf, 0, this.#bufSize);
  }

  digestHex(): string {
    return this.digest().toString(16).padStart(8, "0");
  }
}
