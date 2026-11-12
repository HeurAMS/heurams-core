/**
 * Deno 文件系统上的 SessionStore
 *
 * 把一个会话文件（默认 `<directory>/session.json`）整体读写：
 *
 * - **编码**用 `core/json_codec`（不是 `JSON.stringify`）：学习机快照的
 *   `AtomRuntime.minRate` 可能是 `Infinity`（尚未评分）、`NaN` 等特殊数字，
 *   codec 用标签把它们原样往返，普通 JSON 会丢值；
 * - **写入**走同目录临时文件 + `Deno.rename`：同一文件系统内 rename 是原子的，
 *   进程中断也不会留下半截 `session.json`；
 * - **目录**：`save()` 会自动 `mkdir -p`（会话目录常常是第一次保存时才创建）；
 *   `load()` 不要求目录存在，文件缺失返回 `null`；`clear()` 幂等。
 *
 * 这些文件属于用户状态而不是仓库内容：出错统一抛 {@link RepoError}，由上层决定
 * 提示/回退；格式损坏和"没有会话"必须区分开，前者不能静默当作空会话。
 *
 * @module
 */

import { jsonCodec, type JsonValue } from "../core/mod.ts";
import {
  assertStoredSession,
  type SessionStore,
  type StoredSession,
} from "../machine/session_store.ts";
import { RepoError } from "./types.ts";

/** 默认会话文件名 */
export const DEFAULT_SESSION_FILE_NAME = "session.json";

/** Deno 文件系统上的会话存储 */
export class DenoSessionStore implements SessionStore {
  /** 会话文件所在目录 */
  readonly directory: string;
  /** 会话文件名（目录下的文件名，默认 `session.json`） */
  readonly fileName: string;

  constructor(directory: string, fileName: string = DEFAULT_SESSION_FILE_NAME) {
    this.directory = directory;
    this.fileName = fileName;
  }

  /** 会话文件完整路径 */
  get path(): string {
    return joinPath(this.directory, this.fileName);
  }

  /**
   * 读取会话
   *
   * @returns 没有会话（目录或文件不存在）时为 `null`
   * @throws RepoError 读取失败、字节不是合法 JSON、结构不是合法会话
   */
  async load(): Promise<StoredSession | null> {
    const path = this.path;
    let bytes: Uint8Array;
    try {
      bytes = await Deno.readFile(path);
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return null;
      throw new RepoError(`读取会话文件失败: ${path}`, { cause: error });
    }
    return decodeStoredSession(path, bytes);
  }

  /**
   * 保存会话（整体覆盖，原子替换）
   *
   * 目录不存在时自动创建（`mkdir -p`）。
   *
   * @throws RepoError 会话结构非法、无法编码为 JSON、目录/文件写入失败
   */
  async save(session: StoredSession): Promise<void> {
    const path = this.path;
    const bytes = encodeStoredSession(session);
    try {
      await Deno.mkdir(this.directory, { recursive: true });
    } catch (error) {
      throw new RepoError(`创建会话目录失败: ${this.directory}`, {
        cause: error,
      });
    }
    await writeFileAtomic(path, bytes);
  }

  /**
   * 清除会话（幂等）
   *
   * 文件不存在时静默成功；目录本身保留（里面可能还有仓库/其他用户状态）。
   */
  async clear(): Promise<void> {
    const path = this.path;
    try {
      await Deno.remove(path);
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return;
      throw new RepoError(`删除会话文件失败: ${path}`, { cause: error });
    }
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
  path: string,
  bytes: Uint8Array,
): StoredSession {
  let value: unknown;
  try {
    value = jsonCodec.decode(bytes);
  } catch (error) {
    throw new RepoError(
      `会话文件损坏（不是有效 JSON）: ${path}: ${messageOf(error)}`,
      { cause: error },
    );
  }
  try {
    assertStoredSession(value);
  } catch (error) {
    throw new RepoError(
      `会话文件格式非法: ${path}: ${messageOf(error)}`,
      { cause: error },
    );
  }
  return value;
}

// ============================================================================
// 文件工具
// ============================================================================

/** 拼接目录与文件名（目录可以带或不带结尾斜杠） */
function joinPath(directory: string, name: string): string {
  return directory.endsWith("/")
    ? `${directory}${name}`
    : `${directory}/${name}`;
}

/**
 * 原子写：同目录临时文件 + rename
 *
 * 临时文件名带随机后缀，避免并发保存互相踩；写入/rename 失败时清理临时文件，
 * 已存在的旧会话文件保持不变（不会出现半截新文件）。
 */
async function writeFileAtomic(
  path: string,
  data: Uint8Array,
): Promise<void> {
  const temp = `${path}.tmp-${crypto.randomUUID()}`;
  try {
    await Deno.writeFile(temp, data);
    await Deno.rename(temp, path);
  } catch (error) {
    try {
      await Deno.remove(temp);
    } catch {
      // 清理失败不影响主错误
    }
    throw new RepoError(`写入会话文件失败: ${path}`, { cause: error });
  }
}

/** 提取错误消息（错误不一定是 Error 实例） */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
