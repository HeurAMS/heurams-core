/**
 * 远端内容包 RepoStore
 *
 * 目录式 HTTP 内容包（`package.json` + `repo.snapshot.json` + 可选
 * `algodata.json` / `signature.json`）的只读 RepoStore。
 * 用户状态仍应保存在本地（Deno/OPFS）；这里只负责拉内容，`saveAlgodata` 直接拒绝。
 * @module
 */

import { fetchRemoteSnapshot, type RemoteFetchOptions } from "./remote.ts";
import {
  type AlgodataEntry,
  RepoError,
  type RepoSnapshot,
  type RepoStore,
} from "./types.ts";

/** 远端只读 RepoStore */
export class RemoteSnapshotRepoStore implements RepoStore {
  readonly baseUrl: string;
  readonly options: RemoteFetchOptions;

  constructor(baseUrl: string, options: RemoteFetchOptions = {}) {
    this.baseUrl = baseUrl;
    this.options = options;
  }

  load(): Promise<RepoSnapshot> {
    return fetchRemoteSnapshot(this.baseUrl, this.options);
  }

  saveAlgodata(_entries: readonly AlgodataEntry[]): Promise<void> {
    return Promise.reject(
      new RepoError("远端内容包是只读的，用户状态请写回本地 store"),
    );
  }
}
