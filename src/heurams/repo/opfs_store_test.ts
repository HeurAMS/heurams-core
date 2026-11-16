/**
 * OPFS RepoStore 测试
 *
 * 用内存目录假实现验证 source / snapshot / auto 三种布局、algodata 回写和
 * contentHash 保真；不需要浏览器，也不需要文件系统权限。
 * @module
 */

import { assert, assertEquals, assertRejects } from "@std/assert";

import {
  isOpfsSupported,
  openOpfsRepoStore,
  type OpfsDirectoryEntryLike,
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

  async *values(): AsyncIterableIterator<OpfsDirectoryEntryLike> {
    for (const name of this.files.keys()) {
      yield { name, kind: "file" };
    }
    for (const name of this.directories.keys()) {
      yield { name, kind: "directory" };
    }
  }
}

/** 没有目录枚举能力的句柄（模拟只实现 getFile/getDirectory 的嵌入式环境） */
class NoEnumerationDirectory implements OpfsDirectoryHandleLike {
  readonly #inner: MemoryDirectory;

  constructor(inner: MemoryDirectory) {
    this.#inner = inner;
  }

  getFileHandle(
    name: string,
    options: { create?: boolean } = {},
  ): Promise<OpfsFileHandleLike> {
    return this.#inner.getFileHandle(name, options);
  }

  async getDirectoryHandle(
    name: string,
    options: { create?: boolean } = {},
  ): Promise<OpfsDirectoryHandleLike> {
    const inner = await this.#inner.getDirectoryHandle(name, options);
    return new NoEnumerationDirectory(inner as MemoryDirectory);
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

/** 带一个 Lisp 谜题的仓库（puzzles 非空） */
function makePuzzleRepo(): RepoSnapshot {
  return sealRepoSnapshot({
    formatVersion: REPO_FORMAT_VERSION,
    manifest: { format_version: 2, title: "OPFS puzzles 测试" },
    typedef: { common: { delimiter: "/", puzzles: { Typer: "typing" } } },
    schedule: { schedule: ["recognition"], routes: { recognition: [] } },
    payload: [{ ident: "u1", data: { content: "A" } }],
    puzzles: [{
      name: "typing",
      source: '(puzzle (text "hello"))',
    }],
    algodata: [],
  });
}

/** 带附带资料的仓库（materials 非空） */
function makeMaterialRepo(): RepoSnapshot {
  return sealRepoSnapshot({
    formatVersion: REPO_FORMAT_VERSION,
    manifest: { format_version: 2, title: "OPFS materials 测试" },
    typedef: { common: { delimiter: "/" } },
    schedule: { schedule: ["recognition"], routes: { recognition: [] } },
    payload: [{
      ident: "u1",
      data: { content: "A", ref: "[1:1~1:2]@教材.txt" },
    }],
    puzzles: [],
    algodata: [],
    materials: {
      "教材.txt": { mime: "text/plain", text: "第一行\n第二行" },
      "笔记.md": { mime: "text/markdown", text: "# 标题" },
    },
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

Deno.test("OPFS source 布局：puzzles 读写往返，contentHash 覆盖 puzzles", async () => {
  const repo = makePuzzleRepo();
  const files = v2FilesFromSnapshot(repo);
  const directory = new MemoryDirectory();
  await writeOpfsSource(directory, files);

  // 写：files.puzzles → puzzles/<name>.lisp
  const puzzleDirectory = directory.directories.get(V2_FILE_NAMES.puzzles);
  assert(puzzleDirectory !== undefined);
  assert(puzzleDirectory.files.has("typing.lisp"));

  // 读：往返后 puzzles / contentHash 都不丢
  const loaded = await new OpfsRepoStore(directory).load();
  assertEquals(loaded, repo);
  assertEquals(loaded.puzzles, repo.puzzles);
  assertEquals(loaded.contentHash, repo.contentHash);

  // contentHash 确实把 puzzles 算进去（同样的内容、去掉 puzzles → 指纹不同）
  const withoutPuzzles = sealRepoSnapshot({
    formatVersion: repo.formatVersion,
    manifest: repo.manifest,
    typedef: repo.typedef,
    schedule: repo.schedule,
    payload: repo.payload,
    puzzles: [],
    algodata: [],
  });
  assert(withoutPuzzles.contentHash !== repo.contentHash);
});

Deno.test("OPFS source 布局：materials 读写往返", async () => {
  const repo = makeMaterialRepo();
  const directory = new MemoryDirectory();
  await writeOpfsSource(directory, v2FilesFromSnapshot(repo));

  // 写：materials/教材.txt、materials/笔记.md
  const materialDirectory = directory.directories.get(V2_FILE_NAMES.materials);
  assert(materialDirectory !== undefined);
  assert(materialDirectory.files.has("教材.txt"));
  assert(materialDirectory.files.has("笔记.md"));

  // 读：往返后 materials/mime/contentHash 都不丢
  const loaded = await new OpfsRepoStore(directory).load();
  assertEquals(loaded, repo);
  assertEquals(loaded.materials, repo.materials);
  assertEquals(loaded.contentHash, repo.contentHash);

  // 没有材料时不创建 materials 目录
  const plainDirectory = new MemoryDirectory();
  await writeOpfsSource(plainDirectory, v2FilesFromSnapshot(makeRepo()));
  assertEquals(plainDirectory.directories.has(V2_FILE_NAMES.materials), false);
  const plainLoaded = await new OpfsRepoStore(plainDirectory).load();
  assertEquals("materials" in plainLoaded, false);
});

Deno.test("OPFS source 布局：没有 puzzles 目录时按空处理", async () => {
  const repo = makeRepo(); // puzzles: []
  const directory = new MemoryDirectory();
  await writeOpfsSource(directory, v2FilesFromSnapshot(repo));

  // 空 puzzles 不创建目录
  assertEquals(directory.directories.has(V2_FILE_NAMES.puzzles), false);
  const loaded = await new OpfsRepoStore(directory).load();
  assertEquals(loaded.puzzles, []);
  assertEquals(loaded, repo);
});

Deno.test("OPFS source 布局：句柄不支持目录枚举时 puzzles 按空处理", async () => {
  const repo = makePuzzleRepo();
  const inner = new MemoryDirectory();
  await writeOpfsSource(inner, v2FilesFromSnapshot(repo));
  assert(inner.directories.has(V2_FILE_NAMES.puzzles));

  // 句柄只实现 getFileHandle/getDirectoryHandle，没有 values()
  const loaded = await new OpfsRepoStore(new NoEnumerationDirectory(inner))
    .load();
  assertEquals(loaded.puzzles, []);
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
