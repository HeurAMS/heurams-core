/**
 * OPFS 仓库存储（现代浏览器）
 *
 * 用 File System Access API 的 **origins-private file system (OPFS)** 持久化仓库与
 * 用户状态。它只依赖文件系统接口的一小部分（`getFileHandle` / `getFile` /
 * `createWritable`），所以：
 *
 * - 浏览器里可以直接传 `navigator.storage.getDirectory()` 给的句柄；
 * - 测试里可以传一个内存假目录，完全不碰真实 OPFS；
 * - 不 import 任何 DOM 类型，不要求 `lib.dom`。
 *
 * 支持两种布局（`layout`）：
 *
 * - `"source"`：v2 源文件（manifest/typedef/schedule/payload.toml + algodata.json +
 *   可选的 puzzles/*.lisp + materials/*.md/*.txt），适合开发/可编辑仓库；
 * - `"snapshot"`：编译产物（`repo.snapshot.json` + algodata.json），适合只分发
 *   内容的浏览器场景、不解析 TOML；
 * - `"auto"`（默认）：有 `manifest.toml` 就当 source，否则有 `repo.snapshot.json`
 *   就当 snapshot。两者都在时优先 source（开发时源文件是最新的）。
 *
 * `saveAlgodata` 在两种布局下都写同一个 `algodata.json`；OPFS 的 writable stream
 * 在 `close()` 时由实现保证原子替换（File System Access API 行为）。
 *
 * @module
 */

import {
  assertRepoSnapshot,
  decodeAlgodataFile,
  decodeRepoSnapshot,
  encodeAlgodataFile,
  encodeRepoSnapshot,
} from "./snapshot.ts";
import { V2_FILE_NAMES } from "./paths.ts";
import { snapshotFromV2Texts } from "./from_v2.ts";
import { isValidMaterialName, MATERIAL_EXTENSIONS } from "./materials.ts";
import type { PuzzleSource } from "../puzzles/ir.ts";
import { type V2RepoFiles } from "./to_v2.ts";
import {
  type AlgodataEntry,
  RepoError,
  type RepoSnapshot,
  type RepoStore,
} from "./types.ts";

/** 最小文件句柄（FileSystemFileHandle 结构兼容） */
export interface OpfsFileLike {
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

/** 可写入的数据类型（FileSystemWriteChunkType 的子集） */
export type OpfsWriteData = string | Uint8Array | ArrayBuffer;

/** 最小 writable stream（FileSystemWritableFileStream 结构兼容） */
export interface OpfsWritableLike {
  write(data: OpfsWriteData): Promise<void>;
  close(): Promise<void>;
}

/**
 * 同步访问句柄的最小结构（FileSystemSyncAccessHandle；部分浏览器的 worker 场景）
 *
 * 部分浏览器/worker 环境没有 `createWritable()`，只有 `createSyncAccessHandle()`
 * （同步、worker-only）。写文件时优先 writable stream，不可用再回退到它。
 */
export interface OpfsSyncAccessHandleLike {
  write(
    buffer: Uint8Array,
    options?: { at?: number },
  ): number;
  truncate(size: number): void;
  flush(): void;
  close(): void;
}

/** 最小文件句柄（FileSystemFileHandle 结构兼容） */
export interface OpfsFileHandleLike {
  getFile(): Promise<OpfsFileLike>;
  createWritable?(): Promise<OpfsWritableLike>;
  createSyncAccessHandle?(): Promise<OpfsSyncAccessHandleLike>;
}

/** 目录条目（FileSystemHandle 的最小子集，只需名字与类型） */
export interface OpfsDirectoryEntryLike {
  readonly name: string;
  readonly kind: "file" | "directory";
}

/** 最小目录句柄（FileSystemDirectoryHandle 结构兼容） */
export interface OpfsDirectoryHandleLike {
  getFileHandle(
    name: string,
    options?: { create?: boolean },
  ): Promise<OpfsFileHandleLike>;
  getDirectoryHandle?(
    name: string,
    options?: { create?: boolean },
  ): Promise<OpfsDirectoryHandleLike>;
  /**
   * 目录枚举（FileSystemDirectoryHandle.values() 的结构子集）。
   *
   * 部分嵌入式/测试句柄没有枚举能力：此时 source 布局按"没有 puzzles/"处理，
   * 不抛错（但也就读不到 puzzles，指纹会相应地只覆盖其余内容）。
   */
  values?(): AsyncIterableIterator<OpfsDirectoryEntryLike>;
}

/** OPFS 仓库布局 */
export type OpfsRepoLayout = "auto" | "source" | "snapshot";

/** OpfsRepoStore 选项 */
export interface OpfsRepoStoreOptions {
  layout?: OpfsRepoLayout;
}

/**
 * OPFS 上的 RepoStore
 *
 * @param directory 仓库所在目录句柄（OPFS 子目录或根目录）
 */
export class OpfsRepoStore implements RepoStore {
  readonly directory: OpfsDirectoryHandleLike;
  readonly layout: OpfsRepoLayout;

  constructor(
    directory: OpfsDirectoryHandleLike,
    options: OpfsRepoStoreOptions = {},
  ) {
    this.directory = directory;
    this.layout = options.layout ?? "auto";
  }

  async load(): Promise<RepoSnapshot> {
    const layout = await this.#resolveLayout();
    return layout === "source"
      ? await this.#loadSource()
      : await this.#loadSnapshot();
  }

  async saveAlgodata(entries: readonly AlgodataEntry[]): Promise<void> {
    await writeFile(
      this.directory,
      V2_FILE_NAMES.algodata,
      encodeAlgodataFile(entries),
    );
  }

  /** 决定 auto 布局实际走 source 还是 snapshot */
  async #resolveLayout(): Promise<"source" | "snapshot"> {
    if (this.layout === "source" || this.layout === "snapshot") {
      return this.layout;
    }
    if (await fileExists(this.directory, V2_FILE_NAMES.manifest)) {
      return "source";
    }
    if (await fileExists(this.directory, V2_FILE_NAMES.snapshot)) {
      return "snapshot";
    }
    throw new RepoError(
      `OPFS 仓库目录既没有 ${V2_FILE_NAMES.manifest} 也没有 ${V2_FILE_NAMES.snapshot}（空目录或布局不对）`,
    );
  }

  async #loadSource(): Promise<RepoSnapshot> {
    const [manifest, typedef, schedule, payload, algodata, puzzles, materials] =
      await Promise
        .all([
          readTextFile(this.directory, V2_FILE_NAMES.manifest),
          readTextFile(this.directory, V2_FILE_NAMES.typedef),
          readTextFile(this.directory, V2_FILE_NAMES.schedule),
          readTextFile(this.directory, V2_FILE_NAMES.payload),
          readOptionalBytes(this.directory, V2_FILE_NAMES.algodata),
          readPuzzleSources(this.directory),
          readMaterialTexts(this.directory),
        ]);
    return snapshotFromV2Texts({
      manifest,
      typedef,
      schedule,
      payload,
      algodata,
      puzzles,
      materials,
    });
  }

  async #loadSnapshot(): Promise<RepoSnapshot> {
    const base = decodeRepoSnapshot(
      await readBytesFile(this.directory, V2_FILE_NAMES.snapshot),
    );
    const algodataBytes = await readOptionalBytes(
      this.directory,
      V2_FILE_NAMES.algodata,
    );
    if (algodataBytes === null) return base;

    const snapshot: RepoSnapshot = {
      ...base,
      algodata: decodeAlgodataFile(algodataBytes),
    };
    // contentHash 只覆盖内容/策略，algodata 变化后仍然有效
    assertRepoSnapshot(snapshot);
    return snapshot;
  }
}

/** 打开 OPFS 仓库（多一层子目录） */
export interface OpenOpfsRepoStoreOptions extends OpfsRepoStoreOptions {
  /** OPFS 根目录下的子目录名；省略则直接用根目录 */
  directoryName?: string;
  /** 子目录不存在时是否创建（默认 false） */
  create?: boolean;
}

/** 当前运行环境是否提供 OPFS 根目录入口（现代浏览器普遍支持） */
export function isOpfsSupported(): boolean {
  return typeof getNavigatorStorage()?.getDirectory === "function";
}

/**
 * 在现代浏览器里打开 OPFS 仓库
 *
 * @throws RepoError 运行时不支持 OPFS，或子目录不存在
 */
export async function openOpfsRepoStore(
  options: OpenOpfsRepoStoreOptions = {},
): Promise<OpfsRepoStore> {
  const storage = getNavigatorStorage();
  const getDirectory = storage?.getDirectory;
  if (typeof getDirectory !== "function" || storage === undefined) {
    throw new RepoError(
      "当前运行时不支持 OPFS（navigator.storage.getDirectory 不可用）",
    );
  }

  const root = await getDirectory.call(storage);
  let directory = root;
  if (options.directoryName !== undefined && options.directoryName !== "") {
    if (typeof root.getDirectoryHandle !== "function") {
      throw new RepoError("OPFS 目录句柄不支持 getDirectoryHandle");
    }
    directory = await root.getDirectoryHandle(options.directoryName, {
      create: options.create ?? false,
    });
  }
  return new OpfsRepoStore(directory, { layout: options.layout });
}

/**
 * 把一个快照写成 OPFS 的 snapshot 布局（编译产物 + algodata）
 *
 * 用于浏览器：把构建/下载得到的快照导入 OPFS。
 */
export async function writeOpfsSnapshot(
  directory: OpfsDirectoryHandleLike,
  snapshot: RepoSnapshot,
): Promise<void> {
  await Promise.all([
    writeFile(
      directory,
      V2_FILE_NAMES.snapshot,
      encodeRepoSnapshot(snapshot),
    ),
    writeFile(
      directory,
      V2_FILE_NAMES.algodata,
      encodeAlgodataFile(snapshot.algodata),
    ),
  ]);
}

/**
 * 把 v2 源文件写成 OPFS 的 source 布局
 *
 * 用于在浏览器里导入可编辑仓库（开发/调试）。
 */
export async function writeOpfsSource(
  directory: OpfsDirectoryHandleLike,
  files: V2RepoFiles,
): Promise<void> {
  await Promise.all([
    writeText(directory, V2_FILE_NAMES.manifest, files.manifest),
    writeText(directory, V2_FILE_NAMES.typedef, files.typedef),
    writeText(directory, V2_FILE_NAMES.schedule, files.schedule),
    writeText(directory, V2_FILE_NAMES.payload, files.payload),
    writeFile(directory, V2_FILE_NAMES.algodata, files.algodata),
    writeFile(directory, V2_FILE_NAMES.snapshot, files.snapshot),
    writePuzzleSources(directory, files.puzzles),
    writeMaterialTexts(directory, files.materials),
  ]);
}

// ============================================================================
// 内部工具
// ============================================================================

interface NavigatorStorageLike {
  getDirectory?: () => Promise<OpfsDirectoryHandleLike>;
}

function getNavigatorStorage(): NavigatorStorageLike | undefined {
  const global = globalThis as {
    navigator?: { storage?: NavigatorStorageLike };
  };
  return global.navigator?.storage;
}

async function fileExists(
  directory: OpfsDirectoryHandleLike,
  name: string,
): Promise<boolean> {
  try {
    await directory.getFileHandle(name);
    return true;
  } catch (error) {
    if (isNotFoundError(error)) return false;
    throw wrapError(`检查文件`, name, error);
  }
}

async function readTextFile(
  directory: OpfsDirectoryHandleLike,
  name: string,
): Promise<string> {
  try {
    const handle = await directory.getFileHandle(name);
    const file = await handle.getFile();
    return await file.text();
  } catch (error) {
    throw wrapError(`读取文件`, name, error);
  }
}

async function readBytesFile(
  directory: OpfsDirectoryHandleLike,
  name: string,
): Promise<Uint8Array> {
  try {
    const handle = await directory.getFileHandle(name);
    const file = await handle.getFile();
    return new Uint8Array(await file.arrayBuffer());
  } catch (error) {
    throw wrapError(`读取文件`, name, error);
  }
}

async function readOptionalBytes(
  directory: OpfsDirectoryHandleLike,
  name: string,
): Promise<Uint8Array | null> {
  try {
    const handle = await directory.getFileHandle(name);
    const file = await handle.getFile();
    return new Uint8Array(await file.arrayBuffer());
  } catch (error) {
    if (isNotFoundError(error)) return null;
    throw wrapError(`读取文件`, name, error);
  }
}

/** 取可选子目录；目录不存在或句柄不支持目录 API 时返回 null */
async function getOptionalDirectory(
  directory: OpfsDirectoryHandleLike,
  name: string,
): Promise<OpfsDirectoryHandleLike | null> {
  const getDirectoryHandle = directory.getDirectoryHandle?.bind(directory);
  if (getDirectoryHandle === undefined) return null;
  try {
    return await getDirectoryHandle(name);
  } catch (error) {
    if (isNotFoundError(error)) return null;
    throw wrapError(`读取目录`, name, error);
  }
}

/** 读取 puzzles/*.lisp（没有该目录/句柄不能枚举时返回空数组；按文件名排序） */
async function readPuzzleSources(
  directory: OpfsDirectoryHandleLike,
): Promise<PuzzleSource[]> {
  const puzzleDirectory = await getOptionalDirectory(
    directory,
    V2_FILE_NAMES.puzzles,
  );
  if (puzzleDirectory === null) return [];

  const files = await listPuzzleFileNames(puzzleDirectory);
  return await Promise.all(
    files.map(async (file) => {
      const name = file.slice(0, -V2_FILE_NAMES.puzzleExtension.length);
      if (name.length === 0) {
        throw new RepoError(`非法的 puzzle 文件名: ${file}`);
      }
      return {
        name,
        source: await readTextFile(puzzleDirectory, file),
      };
    }),
  );
}

/** 枚举目录里的 .lisp 文件名（按名字排序保证 contentHash 确定性） */
async function listPuzzleFileNames(
  directory: OpfsDirectoryHandleLike,
): Promise<string[]> {
  const values = directory.values?.bind(directory);
  if (values === undefined) return [];
  const names: string[] = [];
  try {
    for await (const entry of values()) {
      if (entry.kind !== "file") continue;
      if (!entry.name.endsWith(V2_FILE_NAMES.puzzleExtension)) continue;
      names.push(entry.name);
    }
  } catch (error) {
    throw wrapError(`枚举 puzzle 目录`, V2_FILE_NAMES.puzzles, error);
  }
  return names.sort();
}

/** 写入 puzzles/<name>.lisp（puzzles 为空时不创建目录） */
async function writePuzzleSources(
  directory: OpfsDirectoryHandleLike,
  puzzles: Record<string, string>,
): Promise<void> {
  const names = Object.keys(puzzles).sort();
  if (names.length === 0) return;

  const getDirectoryHandle = directory.getDirectoryHandle?.bind(directory);
  if (getDirectoryHandle === undefined) {
    throw new RepoError(
      `写入 ${V2_FILE_NAMES.puzzles}/ 失败: 目录句柄不支持 getDirectoryHandle`,
    );
  }

  let puzzleDirectory: OpfsDirectoryHandleLike;
  try {
    puzzleDirectory = await getDirectoryHandle(V2_FILE_NAMES.puzzles, {
      create: true,
    });
  } catch (error) {
    throw wrapError(`创建 puzzle 目录`, V2_FILE_NAMES.puzzles, error);
  }

  await Promise.all(
    names.map(async (name) => {
      if (
        name.length === 0 || name.includes("/") || name.includes("\\") ||
        name.includes("..")
      ) {
        throw new RepoError(`非法的 puzzle 名（不能当文件名）: ${name}`);
      }
      await writeText(
        puzzleDirectory,
        `${name}${V2_FILE_NAMES.puzzleExtension}`,
        puzzles[name],
      );
    }),
  );
}

/**
 * 读取 materials/*.md、*.txt（没有该目录/句柄不能枚举时返回空对象；按文件名排序）
 *
 * 其它扩展名忽略；非法的材料名直接报错（材料名会进 ref 语法，不能含糊）。
 */
async function readMaterialTexts(
  directory: OpfsDirectoryHandleLike,
): Promise<Record<string, string>> {
  const materialDirectory = await getOptionalDirectory(
    directory,
    V2_FILE_NAMES.materials,
  );
  if (materialDirectory === null) return {};

  const files = await listMaterialFileNames(materialDirectory);
  const materials: Record<string, string> = {};
  for (const file of files) {
    if (!isValidMaterialName(file)) {
      throw new RepoError("非法的材料文件名: " + file);
    }
    materials[file] = await readTextFile(materialDirectory, file);
  }
  return materials;
}

/** 枚举目录里的 .md / .txt 文件名（排序保证 contentHash 确定性） */
async function listMaterialFileNames(
  directory: OpfsDirectoryHandleLike,
): Promise<string[]> {
  const values = directory.values?.bind(directory);
  if (values === undefined) return [];
  const names: string[] = [];
  try {
    for await (const entry of values()) {
      if (entry.kind !== "file") continue;
      const lower = entry.name.toLowerCase();
      if (
        !MATERIAL_EXTENSIONS.some((extension) => lower.endsWith(extension))
      ) {
        continue;
      }
      names.push(entry.name);
    }
  } catch (error) {
    throw wrapError(
      "枚举 materials 目录",
      V2_FILE_NAMES.materials,
      error,
    );
  }
  return names.sort();
}

/** 写入 materials/<name>（没有材料时不创建目录） */
async function writeMaterialTexts(
  directory: OpfsDirectoryHandleLike,
  materials: Record<string, string>,
): Promise<void> {
  const names = Object.keys(materials).sort();
  if (names.length === 0) return;

  const getDirectoryHandle = directory.getDirectoryHandle?.bind(directory);
  if (getDirectoryHandle === undefined) {
    throw new RepoError(
      "写入 " + V2_FILE_NAMES.materials +
        "/ 失败: 目录句柄不支持 getDirectoryHandle",
    );
  }

  let materialDirectory: OpfsDirectoryHandleLike;
  try {
    materialDirectory = await getDirectoryHandle(V2_FILE_NAMES.materials, {
      create: true,
    });
  } catch (error) {
    throw wrapError("创建 materials 目录", V2_FILE_NAMES.materials, error);
  }

  await Promise.all(
    names.map(async (name) => {
      if (!isValidMaterialName(name)) {
        throw new RepoError("非法的材料名（不能当文件名）: " + name);
      }
      await writeText(materialDirectory, name, materials[name]);
    }),
  );
}

async function writeText(
  directory: OpfsDirectoryHandleLike,
  name: string,
  data: string,
): Promise<void> {
  await writeFile(directory, name, data);
}

/**
 * 写文件
 *
 * 优先用 writable stream（`close()` 时 OPFS 原子提交）；只有同步句柄的 worker 等环境
 * 没有 `createWritable()` 时回退到 `createSyncAccessHandle()`。
 */
async function writeFile(
  directory: OpfsDirectoryHandleLike,
  name: string,
  data: OpfsWriteData,
): Promise<void> {
  let handle: OpfsFileHandleLike;
  try {
    handle = await directory.getFileHandle(name, { create: true });
  } catch (error) {
    throw wrapError(`写入文件`, name, error);
  }

  try {
    if (typeof handle.createWritable === "function") {
      await writeViaWritable(await handle.createWritable(), data);
      return;
    }
    if (typeof handle.createSyncAccessHandle === "function") {
      writeViaSyncAccess(await handle.createSyncAccessHandle(), data);
      return;
    }
    throw new RepoError(
      `写入文件失败: ${name}（句柄既不支持 createWritable 也不支持 createSyncAccessHandle）`,
    );
  } catch (error) {
    throw wrapError(`写入文件`, name, error);
  }
}

/** 通过 writable stream 写入（File System Access 标准路径） */
async function writeViaWritable(
  writable: OpfsWritableLike,
  data: OpfsWriteData,
): Promise<void> {
  let failure: unknown;
  try {
    await writable.write(data);
  } catch (error) {
    failure = error;
  }
  try {
    await writable.close();
  } catch (error) {
    failure ??= error;
  }
  if (failure !== undefined) throw failure;
}

/** 通过同步访问句柄写入（worker 回退路径） */
function writeViaSyncAccess(
  handle: OpfsSyncAccessHandleLike,
  data: OpfsWriteData,
): void {
  const bytes = typeof data === "string"
    ? new TextEncoder().encode(data)
    : data instanceof Uint8Array
    ? data
    : new Uint8Array(data);

  let failure: unknown;
  try {
    handle.truncate(0);
    handle.write(bytes, { at: 0 });
    handle.flush();
  } catch (error) {
    failure = error;
  }
  try {
    handle.close();
  } catch (error) {
    failure ??= error;
  }
  if (failure !== undefined) throw failure;
}

/** OPFS 的文件不存在错误（DOMException NotFoundError） */
function isNotFoundError(error: unknown): boolean {
  return typeof error === "object" && error !== null &&
    (error as { name?: unknown }).name === "NotFoundError";
}

function wrapError(action: string, path: string, error: unknown): RepoError {
  if (error instanceof RepoError) return error;
  return new RepoError(`${action}失败: ${path}`, { cause: error });
}
