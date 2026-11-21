/**
 * 早期哈希工具 barrel (infra, 非学习主线)
 *
 * 一次性 API 与流式类都从这里导出, 外部不必直接引用具体文件:
 * - `xxh32`: 非加密高速 32 位哈希 (XXH32), 适合校验 / 去重 / 缓存键;
 * - `md5`: 兼容历史数据的 RFC 1321 MD5 实现 (含流式类).
 *
 * 当前没有生产入口引用 (repo 内容指纹走 repo/content_hash.ts 的 SHA-256);
 * 本模块保留为通用工具, 所有权由 `infra/hasher/*_test.ts` 登记 —— 如果后续
 * 仍无正式接入点, 删除周连同测试一起清理即可.
 * @module
 */

export { MD5, md5, md5Canonical, md5Hex } from "./hasher/md5.ts";
export { XXH32, xxh32, xxh32Canonical, xxh32Hex } from "./hasher/xxh32.ts";
