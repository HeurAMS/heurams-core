/**
 * Web demo 的仓库打开逻辑
 *
 * 支持两种分发形态：
 * - v2 源目录（manifest.toml 等）→ DenoRepoStore；
 * - 内容包目录（repo.snapshot.json + package.json）→ DenoSnapshotRepoStore。
 * @module
 */

import { DenoRepoStore } from "../repo/deno_store.ts";
import { DenoSnapshotRepoStore } from "../repo/snapshot_store.ts";
import type { RepoStore } from "../repo/types.ts";

/** 按目录内容选择 store；两种格式都不存在时报清晰错误 */
export async function openWebRepoStore(directory: string): Promise<RepoStore> {
  if (await exists(`${directory}/manifest.toml`)) {
    return new DenoRepoStore(directory);
  }
  if (await exists(`${directory}/repo.snapshot.json`)) {
    return new DenoSnapshotRepoStore(directory);
  }
  throw new Error(
    `仓库目录既没有 manifest.toml（v2 源）也没有 repo.snapshot.json（内容包）: ${directory}`,
  );
}

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
}
