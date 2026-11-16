/**
 * Repo 层（纯数据部分）
 *
 * 这里只导出与平台无关的契约/转换/组装；文件系统适配器见 `deno_store.ts`
 * （浏览器 OPFS / RPC 各自实现 `RepoStore`，内核不感知）。
 * @module
 */

export * from "./types.ts";
export * from "./materials.ts";
export * from "./paths.ts";
export * from "./snapshot.ts";
export * from "./content_hash.ts";
export * from "./opfs_store.ts";
export * from "./from_classic.ts";
export * from "./migrate_templates.ts";
export * from "./from_v2.ts";
export * from "./to_v2.ts";
export * from "./assemble.ts";
export * from "./pack.ts";
export * from "./signature.ts";
export * from "./remote.ts";
export * from "./remote_store.ts";
export * from "./envelope.ts";
export * from "./session.ts";
export * from "./legacy_guard.ts";
export * from "./toml_util.ts";
