/**
 * OPFS RepoStore 测试
 *
 * 用内存目录假实现验证 source / snapshot / auto 三种布局、algodata 回写和
 * contentHash 保真；不需要浏览器，也不需要文件系统权限。
 * @module
 */

import { assertEquals, assertRejects } from "@std/assert";

import {
  isOpfsSupported,
  openOpfsRepoStore,
  type OpfsDirectoryHandleLike,
  type OpfsFileHandleLike,
  type OpfsFileLike,
  OpfsRepoStore,
  type OpfsSyncAccessHandleLike,
  type OpfsWritableLike,
  type OpfsWriteData,
  writeOpfsSnapshot,
  writeOpfsSource,
} from "./opfs_store.ts";
import { V2_FILE_NAMES } from "./paths.ts";
import { sealRepoSnapshot } from "./snapshot.ts";
import { v2FilesFromSnapshot } from "./to_v2.ts";
import {
  type AlgodataEntry,
  REPO_FORMAT_VERSION,
  RepoError,
  type RepoSnapshot,
} from "./types.ts";

const encoder = new TextEncoder();

// ============================================================================
// 内存版 File System Access 假实现
// ============================================================================

class MemoryFile implements OpfsFileLike {
  readonly bytes: Uint8Array;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
  }

  text(): Promise<string> {
    return Promise.resolve(new TextDecoder().decode(this.bytes));
  }

  arrayBuffer(): Promise<ArrayBuffer> {
    return Promise.resolve(this.bytes.slice().buffer as ArrayBuffer);
  }
}

class MemoryFileHandle implements OpfsFileHandleLike {
  readonly #directory: MemoryDirectory;
  readonly #name: string;

  constructor(directory: MemoryDirectory, name: string) {
    this.#directory = directory;
    this.#name = name;
  }

  getFile(): Promise<OpfsFileLike> {
    return Promise.resolve(
      new MemoryFile(this.#directory.files.get(this.#name) ?? new Uint8Array()),
    );
  }

  createWritable(): Promise<OpfsWritableLike> {
    const chunks: Uint8Array[] = [];
    const directory = this.#directory;
    const name = this.#name;
    return Promise.resolve({
      write(data: OpfsWriteData): Promise<void> {
        chunks.push(toBytes(data));
        return Promise.resolve();
      },
      close(): Promise<void> {
        const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
        const merged = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
          merged.set(chunk, offset);
          offset += chunk.length;
        }
        directory.files.set(name, merged);
        return Promise.resolve();
      },
    });
  }
}

class MemoryDirectory implements OpfsDirectoryHandleLike {
  readonly files = new Map<string, Uint8Array>();
  readonly directories = new Map<string, MemoryDirectory>();

  getFileHandle(
    name: string,
    options: { create?: boolean } = {},
  ): Promise<OpfsFileHandleLike> {
    if (!this.files.has(name)) {
      if (!options.create) return Promise.reject(notFound(name));
      this.files.set(name, new Uint8Array());
    }
    return Promise.resolve(new MemoryFileHandle(this, name));
  }

  getDirectoryHandle(
    name: string,
    options: { create?: boolean } = {},
  ): Promise<OpfsDirectoryHandleLike> {
    let directory = this.directories.get(name);
    if (directory === undefined) {
      if (!options.create) return Promise.reject(notFound(name));
      directory = new MemoryDirectory();
      this.directories.set(name, directory);
    }
    return Promise.resolve(directory);
  }
}

function notFound(name: string): Error {
  const error = new Error(`NotFound: ${name}`);
  error.name = "NotFoundError";
  return error;
}

function toBytes(data: OpfsWriteData): Uint8Array {
  if (typeof data === "string") return encoder.encode(data);
  if (data instanceof Uint8Array) return data.slice();
  return new Uint8Array(data.slice(0));
}

/** 只有同步访问句柄的目录（模拟只支持同步句柄的浏览器 worker 环境） */
class SyncOnlyDirectory extends MemoryDirectory {
  override getFileHandle(
    name: string,
    options: { create?: boolean } = {},
  ): Promise<OpfsFileHandleLike> {
    if (!this.files.has(name)) {
      if (!options.create) return Promise.reject(notFound(name));
      this.files.set(name, new Uint8Array());
    }
    return Promise.resolve(new SyncOnlyFileHandle(this, name));
  }
}

/** 只有 getFile + createSyncAccessHandle 的文件句柄 */
class SyncOnlyFileHandle implements OpfsFileHandleLike {
  readonly #directory: MemoryDirectory;
  readonly #name: string;

  constructor(directory: MemoryDirectory, name: string) {
    this.#directory = directory;
    this.#name = name;
  }

  getFile(): Promise<OpfsFileLike> {
    return Promise.resolve(
      new MemoryFile(this.#directory.files.get(this.#name) ?? new Uint8Array()),
    );
  }

  createSyncAccessHandle(): Promise<OpfsSyncAccessHandleLike> {
    let buffer = new Uint8Array(0);
    const directory = this.#directory;
    const name = this.#name;
    return Promise.resolve({
      write(chunk: Uint8Array, options?: { at?: number }): number {
        const at = options?.at ?? buffer.length;
        if (at + chunk.length > buffer.length) {
          const next = new Uint8Array(at + chunk.length);
          next.set(buffer);
          buffer = next;
        }
        buffer.set(chunk, at);
        return chunk.length;
      },
      truncate(size: number): void {
        const next = new Uint8Array(size);
        next.set(buffer.subarray(0, Math.min(size, buffer.length)));
        buffer = next;
      },
      flush(): void {},
      close(): void {
        directory.files.set(name, buffer.slice());
      },
    });
  }
}

// ============================================================================
// 夹具
// ============================================================================

function makeRepo(): RepoSnapshot {
  return sealRepoSnapshot({
    formatVersion: REPO_FORMAT_VERSION,
    manifest: { format_version: 2, title: "OPFS 测试" },
    typedef: { common: { delimiter: "/" } },
    schedule: { schedule: ["final_review"], routes: { final_review: [] } },
    payload: [
      { ident: "u1", data: { content: "A" } },
      { ident: "u2", data: { content: "B" } },
    ],
    puzzles: [],
    algodata: [["u1", { "SM-2": { real_rept: 0 } }]],
  });
}

function updatedAlgodata(): AlgodataEntry[] {
  return [
    ["u1", { "SM-2": { real_rept: 2 } }],
    ["u2", { "SM-2": { real_rept: 0 } }],
  ];
}

// ============================================================================
// 测试
// ============================================================================

Deno.test("OPFS source 布局：加载、algodata 回写、指纹不变", async () => {
  const repo = makeRepo();
  const directory = new MemoryDirectory();
  await writeOpfsSource(directory, v2FilesFromSnapshot(repo));

  const store = new OpfsRepoStore(directory);
  const loaded = await store.load();
  assertEquals(loaded, repo);

  await store.saveAlgodata(updatedAlgodata());
  const reloaded = await store.load();
  assertEquals(reloaded.algodata, updatedAlgodata());
  assertEquals(reloaded.contentHash, repo.contentHash);
  assertEquals(reloaded.payload, repo.payload);
});

Deno.test("OPFS snapshot 布局：编译产物 + 独立 algodata", async () => {
  const repo = makeRepo();
  const files = v2FilesFromSnapshot(repo);
  const directory = new MemoryDirectory();
  directory.files.set(V2_FILE_NAMES.snapshot, files.snapshot);
  directory.files.set(V2_FILE_NAMES.algodata, files.algodata);

  const store = new OpfsRepoStore(directory);
  const loaded = await store.load();
  assertEquals(loaded, repo);

  await store.saveAlgodata(updatedAlgodata());
  const reloaded = await store.load();
  assertEquals(reloaded.algodata, updatedAlgodata());
  assertEquals(reloaded.contentHash, repo.contentHash);
});

Deno.test("OPFS auto：source 与 snapshot 都在时优先 source", async () => {
  const repo = makeRepo();
  const directory = new MemoryDirectory();
  await writeOpfsSource(directory, v2FilesFromSnapshot(repo));
  // 放一个坏掉的 snapshot 产物：如果 auto 选 snapshot 就会解析失败
  directory.files.set(V2_FILE_NAMES.snapshot, encoder.encode("{"));

  const loaded = await new OpfsRepoStore(directory).load();
  assertEquals(loaded, repo);
});

Deno.test("OPFS writeOpfsSnapshot：导入编译产物后可按 snapshot 布局读取", async () => {
  const repo = makeRepo();
  const directory = new MemoryDirectory();
  await writeOpfsSnapshot(directory, repo);
  assertEquals(directory.files.has(V2_FILE_NAMES.manifest), false);

  const loaded = await new OpfsRepoStore(directory).load();
  assertEquals(loaded, repo);
});

Deno.test("OPFS source 布局：algodata 缺失时为空数组", async () => {
  const repo = makeRepo();
  const directory = new MemoryDirectory();
  await writeOpfsSource(directory, v2FilesFromSnapshot(repo));
  directory.files.delete(V2_FILE_NAMES.algodata);

  const loaded = await new OpfsRepoStore(directory).load();
  assertEquals(loaded.algodata, []);
  assertEquals(loaded.payload, repo.payload);
});

Deno.test("OPFS sync 回退：只有 createSyncAccessHandle 时仍可读写", async () => {
  const repo = makeRepo();
  const directory = new SyncOnlyDirectory();
  await writeOpfsSource(directory, v2FilesFromSnapshot(repo));

  const store = new OpfsRepoStore(directory);
  assertEquals(await store.load(), repo);

  await store.saveAlgodata(updatedAlgodata());
  const reloaded = await store.load();
  assertEquals(reloaded.algodata, updatedAlgodata());
  assertEquals(reloaded.contentHash, repo.contentHash);
});

Deno.test("OPFS：空目录 / 缺文件报 RepoError", async () => {
  await assertRejects(
    () => new OpfsRepoStore(new MemoryDirectory()).load(),
    RepoError,
    "OPFS 仓库目录",
  );

  const sourceOnly = new MemoryDirectory();
  await assertRejects(
    () => new OpfsRepoStore(sourceOnly, { layout: "source" }).load(),
    RepoError,
    "读取文件",
  );
});

Deno.test("OPFS：特征检测与不支持的运行时", async () => {
  if (isOpfsSupported()) return; // 有 OPFS 的运行时不测负例
  await assertRejects(
    () => openOpfsRepoStore(),
    RepoError,
    "不支持 OPFS",
  );
});

Deno.test("OPFS：contentHash 篡改会被 decode 拒绝", async () => {
  const repo = makeRepo();
  const files = v2FilesFromSnapshot(repo);
  const directory = new MemoryDirectory();
  directory.files.set(V2_FILE_NAMES.snapshot, files.snapshot);

  // 伪造数据（合法 JSON，但内容与指纹不符）
  const tampered = encoder.encode(
    new TextDecoder().decode(files.snapshot).replace("OPFS 测试", "被篡改"),
  );
  directory.files.set(V2_FILE_NAMES.snapshot, tampered);
  await assertRejects(
    () => new OpfsRepoStore(directory).load(),
    RepoError,
    "contentHash",
  );
});
