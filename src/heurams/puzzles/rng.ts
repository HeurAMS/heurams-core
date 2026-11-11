/**
 * 谜题物化的确定性随机
 *
 * machine 的 `random` 只用于轨道抽题；谜题内容（挖空位置/选项顺序等）的随机
 * 必须由 `(seed, 题 id)` 派生，保证：
 *
 * - 同一会话/同一题重放得到同一个题面；
 * - 快照恢复/重新物化不会换题；
 * - 不依赖全局 `Math.random` 状态。
 *
 * 这里用 xmur3 + mulberry32，足够快且跨平台一致（不用于安全用途）。
 * @module
 */

/** 生成一个会话 seed（不要求密码学强度，只要求不重复） */
export function createSeed(): string {
  const cryptoLike = globalThis as {
    crypto?: { randomUUID?: () => string };
  };
  if (typeof cryptoLike.crypto?.randomUUID === "function") {
    return cryptoLike.crypto.randomUUID();
  }
  // 兜底：时间 + Math.random；只在没有 crypto.randomUUID 的环境
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

/** 把 seed 派生成一个 PRNG（同一 seed → 同一序列） */
export function createDeterministicRandom(seed: string): () => number {
  let state = hashSeed(seed) | 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 0x100000000;
  };
}

/** xmur3 字符串哈希 */
function hashSeed(text: string): number {
  let hash = 1779033703 ^ text.length;
  for (let index = 0; index < text.length; index += 1) {
    hash = Math.imul(hash ^ text.charCodeAt(index), 3432918353);
    hash = (hash << 13) | (hash >>> 19);
  }
  hash = Math.imul(hash ^ (hash >>> 16), 2246822507);
  hash = Math.imul(hash ^ (hash >>> 13), 3266489909);
  return (hash ^ (hash >>> 16)) >>> 0;
}
