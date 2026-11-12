/**
 * 浏览器 OPFS 上的 SessionStore
 *
 * 结构与 `repo/opfs_store.ts` 保持同一套最小句柄抽象：只依赖
 * `OpfsDirectoryHandleLike` / `OpfsFileHandleLike` 的一小部分（`getFileHandle` /
 * `getFile` / `createWritable`），不 import 任何 DOM 类型，测试里可以换成内存假目录。
 *
 * 语义与 Deno 版一致：
 * - 编码用 `core/json_codec`（`Infinity` / `NaN` 等快照值保真）；
 * - **原子写**：OPFS 的 writable stream 在 `close()` 时提交，中途失败不会覆盖旧文件；
 *   只有同步句柄的 worker 环境回退到 `createSyncAccessHandle`（truncate + write + flush
 *   + close）；
 * - `load()` 文件不存在返回 `null`；字节不是 JSON 或结构非法抛 {@link RepoError}；
 * - `clear()` 优先调目录句柄的 `removeEntry`；最小接口没有 `removeEntry` 时，回退为写
 *   一个 0 字节文件作为"无会话"标记（`load()` 把空文件视为没有会话）。
 *
 * @module
 */

import { jsonCodec, type JsonValue } from "../core/mod.ts";
import {
  assertStoredSession,
  type SessionStore,
  type StoredSession,
} from "../machine/session_store.ts";
import {
  type OpfsDirectoryHandleLike,
  type OpfsFileHandleLike,
  type OpfsSyncAccessHandleLike,
  type OpfsWritableLike,
  type OpfsWriteData,
} from "./opfs_store.ts";
import { RepoError } from "./types.ts";

/** 默认会话文件名（与 Deno 版同名，便于跨宿主迁移） */
export const DEFAULT_OPFS_SESSION_FILE_NAME = "session.json";

/** OPFS 目录句柄的删除能力（真实 FileSystemDirectoryHandle 结构兼容） */
interface OpfsRemoveEntryLike {
  removeEntry(name: string, options?: { recursive?: boolean }): Promise<void>;
}

/** 浏览器 OPFS 上的会话存储 */
export class OpfsSessionStore implements SessionStore {
  /** 会话文件所在目录句柄 */
  readonly directory: OpfsDirectoryHandleLike;
  /** 会话文件名（默认 `session.json`） */
  readonly fileName: string;

  constructor(
    directory: OpfsDirectoryHandleLike,
    fileName: string = DEFAULT_OPFS_SESSION_FILE_NAME,
  ) {
    this.directory = directory;
    this.fileName = fileName;
  }

  /**
   * 读取会话
   *
   * @returns 文件不存在、或是 `clear()` 回退写下的空标记时为 `null`
   * @throws RepoError 读取失败、字节不是合法 JSON、结构不是合法会话
   */
  async load(): Promise<StoredSession | null> {
    const bytes = await readOptionalBytes(this.directory, this.fileName);
    if (bytes === null || bytes.byteLength === 0) return null;
    return decodeStoredSession(this.fileName, bytes);
  }

  /**
   * 保存会话（整体覆盖，writable close 提交）
   *
   * 目录句柄必须指向已存在的 OPFS 目录（OPFS 的 `getFileHandle(create)` 不会递归
   * 建目录；需要子目录时由调用方先 `getDirectoryHandle(name, { create: true })`）。
   *
   * @throws RepoError 会话结构非法、无法编码为 JSON、写入失败
   */
  async save(session: StoredSession): Promise<void> {
    const bytes = encodeStoredSession(session);
    await writeFile(this.directory, this.fileName, bytes);
  }

  /**
   * 清除会话（幂等）
   *
   * 文件不存在时静默成功；目录句柄不支持 `removeEntry` 时写空标记作回退。
   */
  async clear(): Promise<void> {
    if (hasRemoveEntry(this.directory)) {
      try {
        await this.directory.removeEntry(this.fileName);
      } catch (error) {
        if (!isNotFoundError(error)) {
          throw wrapError("删除会话文件", this.fileName, error);
        }
      }
      return;
    }
    // 最小目录接口没有 removeEntry：写 0 字节作为“无会话”标记
    await writeFile(this.directory, this.fileName, new Uint8Array(0));
  }
}

// ============================================================================
// 编码 / 解码
// ============================================================================

/** 会话 -> codec 字节；校验失败和编码失败都包成 RepoError */
function encodeStoredSession(session: StoredSession): Uint8Array {
  try {
    assertStoredSession(session);
  } catch (error) {
    throw new RepoError(`会话数据格式非法: ${messageOf(error)}`, {
      cause: error,
    });
  }
  try {
    return jsonCodec.encode(session as unknown as JsonValue);
  } catch (error) {
    throw new RepoError(`会话数据无法编码为 JSON: ${messageOf(error)}`, {
      cause: error,
    });
  }
}

/** codec 字节 -> 会话；损坏 = 不是合法 JSON，非法 = JSON 但不是会话结构 */
function decodeStoredSession(
  name: string,
  bytes: Uint8Array,
): StoredSession {
  let value: unknown;
  try {
    value = jsonCodec.decode(bytes);
  } catch (error) {
    throw new RepoError(
      `会话文件损坏（不是有效 JSON）: ${name}: ${messageOf(error)}`,
      { cause: error },
    );
  }
  try {
    assertStoredSession(value);
  } catch (error) {
    throw new RepoError(
      `会话文件格式非法: ${name}: ${messageOf(error)}`,
      { cause: error },
    );
  }
  return value;
}

// ============================================================================
// OPFS 读写工具（opfs_store.ts 里的同名 helper 未导出，这里实现最小版本）
// ============================================================================

/** 文件不存在时返回 null，其他错误仍然是 RepoError */
async function readOptionalBytes(
  directory: OpfsDirectoryHandleLike,
  name: string,
): Promise<Uint8Array | null> {
  let handle: OpfsFileHandleLike;
  try {
    handle = await directory.getFileHandle(name);
  } catch (error) {
    if (isNotFoundError(error)) return null;
    throw wrapError("读取会话文件", name, error);
  }
  try {
    const file = await handle.getFile();
    return new Uint8Array(await file.arrayBuffer());
  } catch (error) {
    throw wrapError("读取会话文件", name, error);
  }
}

/**
 * 写文件
 *
 * 优先 writable stream（`close()` 时 OPFS 原子提交）；只有同步句柄的 worker
 * 环境没有 `createWritable()` 时回退到 `createSyncAccessHandle()`。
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
    throw wrapError("写入会话文件", name, error);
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
      `写入会话文件失败: ${name}（句柄既不支持 createWritable 也不支持 createSyncAccessHandle）`,
    );
  } catch (error) {
    throw wrapError("写入会话文件", name, error);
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
  const bytes = toBytes(data);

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

/** 把可写入数据统一成字节 */
function toBytes(data: OpfsWriteData): Uint8Array {
  if (typeof data === "string") return new TextEncoder().encode(data);
  if (data instanceof Uint8Array) return data;
  return new Uint8Array(data);
}

/** 目录句柄是否提供 removeEntry（真实 FileSystemDirectoryHandle 有） */
function hasRemoveEntry(
  directory: OpfsDirectoryHandleLike,
): directory is OpfsDirectoryHandleLike & OpfsRemoveEntryLike {
  return typeof (directory as { removeEntry?: unknown }).removeEntry ===
    "function";
}

/** OPFS 的文件不存在错误（DOMException NotFoundError） */
function isNotFoundError(error: unknown): boolean {
  return typeof error === "object" && error !== null &&
    (error as { name?: unknown }).name === "NotFoundError";
}

/** 补上下文并统一成 RepoError（已经是 RepoError 的原样返回） */
function wrapError(
  action: string,
  name: string,
  error: unknown,
): RepoError {
  if (error instanceof RepoError) return error;
  return new RepoError(`${action}失败: ${name}`, { cause: error });
}

/** 提取错误消息（错误不一定是 Error 实例） */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
