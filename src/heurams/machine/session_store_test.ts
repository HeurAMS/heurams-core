/**
 * 会话持久化（SessionStore）测试
 *
 * 覆盖三层：
 * - 机器层契约：`createStoredSession` / `assertStoredSession` / `MemorySessionStore`
 *   的深拷贝隔离、缺失、非法结构、ident 重复、JSON 往返；
 * - Deno 文件系统实现：临时目录 roundtrip、缺失、损坏、结构非法、原子写（无临时文件
 *   残留、覆盖保存）、自动建目录、自定义文件名；每个用例只申请 read/write 权限；
 * - OPFS 实现：内存假目录 roundtrip、缺失、损坏、clear（removeEntry 与空标记回退两条
 *   路径）、writable close 失败不覆盖旧文件、同步句柄回退。
 *
 * repo 层的两个测试放在这里而不是各自 `_test.ts`：本任务只允许创建
 * `machine/session_store_test.ts` 一个测试文件，测试跨层 import 只发生在测试侧，
 * 不影响生产依赖方向（repo → machine）。
 *
 * @module
 */

import { assert, assertEquals, assertRejects } from "@std/assert";

import { jsonCodec, type JsonValue } from "../core/mod.ts";
import {
  assertStoredSession,
  createStoredSession,
  MemorySessionStore,
  SESSION_FORMAT_VERSION,
  type StoredSession,
} from "./session_store.ts";
import { ExpanderState, ProcessionState, RouterState } from "./states.ts";
import { MachineError, type MachineSnapshot } from "./types.ts";
import {
  DEFAULT_SESSION_FILE_NAME,
  DenoSessionStore,
} from "../repo/session_store_deno.ts";
import {
  DEFAULT_OPFS_SESSION_FILE_NAME,
  OpfsSessionStore,
} from "../repo/session_store_opfs.ts";
import {
  type OpfsDirectoryHandleLike,
  type OpfsFileHandleLike,
  type OpfsFileLike,
  type OpfsSyncAccessHandleLike,
  type OpfsWritableLike,
  type OpfsWriteData,
} from "../repo/opfs_store.ts";
import { RepoError } from "../repo/types.ts";

// ============================================================================
// 夹具：结构合法的机器快照
// ============================================================================

/** 会话里的原子 ident（与快照 router.atoms 保持一致） */
const ATOM_IDENTS = ["/atom/a", "/atom/b"] as const;

/**
 * 构造一个结构合法的机器快照
 *
 * 只用于持久化测试（不跑机器）：形状与 `LearningMachine.snapshot()` 一致，
 * 其中 `minRate: Infinity` / `minRatings: [Infinity]` 故意保留特殊数字，
 * 用来验证 codec 路径的保真度。
 */
function makeMachineSnapshot(): MachineSnapshot {
  return {
    formatVersion: 1,
    router: {
      state: RouterState.QUICK_REVIEW,
      finalized: false,
      atoms: [...ATOM_IDENTS],
      processions: [{
        route: RouterState.QUICK_REVIEW,
        name: "quick_review",
        cursor: 0,
        state: ProcessionState.ACTIVE,
        atoms: [...ATOM_IDENTS],
      }],
    },
    position: {
      procession: 0,
      atom: "/atom/a",
      expander: {
        atom: "/atom/a",
        route: RouterState.QUICK_REVIEW,
        puzzles: [{ puzzleType: "cloze", alia: "Cloze" }],
        cursor: 0,
        minRatings: [Infinity],
        state: ExpanderState.EXAMMODE,
      },
      puzzle: null,
    },
    runtime: {
      "/atom/a": { locked: false, minRate: Infinity, newActivation: true },
      "/atom/b": { locked: false, minRate: 5, newActivation: false },
    },
    repoContentHash: "sha256:fixture",
    seed: "seed-fixture",
  };
}

/** 构造一个合法会话 */
function makeSession(): StoredSession {
  return createStoredSession(makeMachineSnapshot(), ATOM_IDENTS);
}

/** 构造一个包含 NaN / -0 的会话（特殊数字保真用） */
function makeSpecialNumberSession(): StoredSession {
  const session = makeSession();
  session.machine.runtime["/atom/a"] = {
    locked: false,
    minRate: NaN,
    newActivation: true,
  };
  session.machine.runtime["/atom/b"] = {
    locked: false,
    minRate: -0,
    newActivation: false,
  };
  return session;
}

/** 断言会话里的特殊数字按 Object.is 保真 */
function assertSpecialNumbers(session: StoredSession): void {
  assert(
    Number.isNaN(session.machine.runtime["/atom/a"].minRate),
    "NaN 未保真",
  );
  assert(
    Object.is(session.machine.runtime["/atom/b"].minRate, -0),
    "-0 未保真",
  );
  assertEquals(
    session.machine.position.expander?.minRatings,
    [Infinity],
  );
}

/** 断言普通会话里的 Infinity（minRate / minRatings）经持久化后保真 */
function assertInfinityPreserved(session: StoredSession): void {
  assertEquals(session.machine.runtime["/atom/a"].minRate, Infinity);
  assertEquals(session.machine.position.expander?.minRatings, [Infinity]);
}

// ============================================================================
// 角色一：机器层契约（createStoredSession / assertStoredSession / MemorySessionStore）
// ============================================================================

Deno.test("session_store: 初始为空，clear 幂等", async () => {
  const store = new MemorySessionStore();
  assertEquals(await store.load(), null);
  await store.clear();
  assertEquals(await store.load(), null);
});

Deno.test("session_store: save 后 load 返回等价会话", async () => {
  const store = new MemorySessionStore();
  const session = makeSession();
  await store.save(session);

  const loaded = await store.load();
  assert(loaded !== null);
  assertEquals(loaded, session);
  assertEquals(loaded.formatVersion, SESSION_FORMAT_VERSION);
  assertEquals(loaded.atomIdents, [...ATOM_IDENTS]);
  assertEquals(loaded.machine, session.machine);
});

Deno.test("session_store: save 深拷贝，外部修改原对象不影响已保存会话", async () => {
  const store = new MemorySessionStore();
  const session = makeSession();
  await store.save(session);

  session.machine.runtime["/atom/a"].minRate = -1;
  session.machine.router.atoms.push("/atom/c");
  session.atomIdents.push("/atom/c");

  const loaded = await store.load();
  assert(loaded !== null);
  assertEquals(
    loaded.machine.runtime["/atom/a"].minRate,
    Infinity,
  );
  assertEquals(loaded.machine.router.atoms, [...ATOM_IDENTS]);
  assertEquals(loaded.atomIdents, [...ATOM_IDENTS]);
});

Deno.test("session_store: load 返回拷贝，修改返回值不影响内部状态", async () => {
  const store = new MemorySessionStore();
  await store.save(makeSession());

  const first = await store.load();
  assert(first !== null);
  first.machine.runtime["/atom/a"].minRate = 1;
  first.atomIdents.length = 0;

  const second = await store.load();
  assertEquals(second, makeSession());
});

Deno.test("session_store: save 覆盖上一条会话", async () => {
  const store = new MemorySessionStore();
  await store.save(makeSession());

  const next = createStoredSession(
    {
      ...makeMachineSnapshot(),
      repoContentHash: "sha256:next",
    },
    ["/atom/new"],
  );
  await store.save(next);

  const loaded = await store.load();
  assertEquals(loaded, next);
  assertEquals(loaded?.machine.repoContentHash, "sha256:next");
});

Deno.test("session_store: 内存存储保真特殊数字（NaN / -0 / Infinity）", async () => {
  const store = new MemorySessionStore();
  await store.save(makeSpecialNumberSession());

  const loaded = await store.load();
  assert(loaded !== null);
  assertSpecialNumbers(loaded);
});

Deno.test("session_store: createStoredSession 拷贝 ident 表并校验结构", () => {
  const idents: string[] = [...ATOM_IDENTS];
  const session = createStoredSession(makeMachineSnapshot(), idents);
  assertEquals(session.formatVersion, SESSION_FORMAT_VERSION);
  assertEquals(session.atomIdents, [...ATOM_IDENTS]);

  idents.push("/atom/c");
  assertEquals(
    session.atomIdents,
    [...ATOM_IDENTS],
    "ident 表不应与外部数组共享",
  );

  let error: unknown;
  try {
    createStoredSession(makeMachineSnapshot(), ["/atom/a", "/atom/a"]);
  } catch (thrown) {
    error = thrown;
  }
  assert(error instanceof MachineError, "重复 ident 应抛 MachineError");
  assert(error.message.includes("重复 ident"), error.message);
});

Deno.test("session_store: 合法会话可经 json_codec 往返（含特殊数字）", () => {
  const session = makeSpecialNumberSession();
  const decoded = jsonCodec.decode(
    jsonCodec.encode(session as unknown as JsonValue),
  );

  assertStoredSession(decoded);
  assertSpecialNumbers(decoded);
  assertEquals(decoded.atomIdents, [...ATOM_IDENTS]);
  assertEquals(
    decoded.machine.repoContentHash,
    session.machine.repoContentHash,
  );
});

Deno.test("session_store: assertStoredSession 接收合法会话与 JSON 解码值", () => {
  const session = makeSession();
  assertStoredSession(session);
  assertStoredSession(
    jsonCodec.decode(jsonCodec.encode(session as unknown as JsonValue)),
  );
});

Deno.test("session_store: assertStoredSession 严格拒绝非法结构", () => {
  const valid = makeSession();
  const machine = valid.machine;
  const cases: Array<[label: string, value: unknown, expected: string]> = [
    ["非对象", null, "会话必须是对象"],
    ["数组", [], "会话必须是对象"],
    ["版本不是 1", { ...valid, formatVersion: 2 }, "不支持的会话格式版本"],
    [
      "缺 atomIdents",
      { formatVersion: 1, machine: valid.machine },
      "atomIdents",
    ],
    ["atomIdents 不是数组", { ...valid, atomIdents: "a" }, "atomIdents"],
    [
      "ident 非字符串",
      { ...valid, atomIdents: ["/atom/a", 1] },
      "atomIdents[1]",
    ],
    ["ident 为空串", { ...valid, atomIdents: [""] }, "非空字符串"],
    [
      "ident 重复",
      { ...valid, atomIdents: ["/atom/a", "/atom/a"] },
      "重复 ident",
    ],
    ["缺 machine", { formatVersion: 1, atomIdents: [] }, "machine"],
    ["machine 非对象", { ...valid, machine: null }, "machine"],
    [
      "机器快照版本非法",
      { ...valid, machine: { ...machine, formatVersion: 2 } },
      "机器快照版本",
    ],
    [
      "机器快照缺 router",
      { ...valid, machine: { ...machine, router: null } },
      "router",
    ],
    [
      "机器快照缺 position",
      { ...valid, machine: { ...machine, position: undefined } },
      "position",
    ],
    [
      "机器快照缺 runtime",
      { ...valid, machine: { ...machine, runtime: undefined } },
      "runtime",
    ],
    [
      "runtime 标志不是对象",
      { ...valid, machine: { ...machine, runtime: { "/atom/a": 1 } } },
      "标志不是对象",
    ],
    [
      "repoContentHash 类型非法",
      { ...valid, machine: { ...machine, repoContentHash: 1 } },
      "repoContentHash",
    ],
    [
      "seed 为空串",
      { ...valid, machine: { ...machine, seed: "" } },
      "seed",
    ],
  ];

  for (const [label, value, expected] of cases) {
    let thrown: unknown;
    try {
      assertStoredSession(value);
    } catch (error) {
      thrown = error;
    }
    assert(thrown instanceof MachineError, `${label}: 应抛 MachineError`);
    assert(
      thrown.message.includes(expected),
      `${label}: 消息应包含「${expected}」，实际: ${thrown.message}`,
    );
  }
});

Deno.test("session_store: 内存存储 save 非法会话抛 MachineError", async () => {
  const store = new MemorySessionStore();
  const bad = {
    ...makeSession(),
    formatVersion: 2,
  } as unknown as StoredSession;
  await assertRejects(() => store.save(bad), MachineError, "版本");
  assertEquals(await store.load(), null, "非法保存不应写入状态");
});

// ============================================================================
// 角色二：Deno 文件系统实现（每个用例独立临时目录 + 按需申请 fs 权限）
// ============================================================================

/** 有 read/write 权限时运行文件系统测试（裸 deno test 下自动跳过） */
const fsPermissions =
  (await Deno.permissions.query({ name: "read" })).state === "granted" &&
  (await Deno.permissions.query({ name: "write" })).state === "granted";

/** 建临时目录并在结束后递归清理 */
async function withTempDir(
  run: (directory: string) => Promise<void>,
): Promise<void> {
  const directory = await Deno.makeTempDir({
    prefix: "heurams-session-store-",
  });
  try {
    await run(directory);
  } finally {
    await Deno.remove(directory, { recursive: true });
  }
}

/** 读目录里的文件名（排序，便于断言） */
async function readDirNames(directory: string): Promise<string[]> {
  const names: string[] = [];
  for await (const entry of Deno.readDir(directory)) {
    names.push(entry.name);
  }
  return names.sort();
}

Deno.test({
  name: "deno_session_store: 目录不存在也能 load，save 自动建目录并可往返",
  ignore: !fsPermissions,
  permissions: { read: true, write: true },
  fn: () =>
    withTempDir(async (root) => {
      const directory = `${root}/nested/user-state`;
      const store = new DenoSessionStore(directory);
      assertEquals(store.path, `${directory}/${DEFAULT_SESSION_FILE_NAME}`);
      assertEquals(await store.load(), null, "目录不存在应视为没有会话");

      const session = makeSession();
      await store.save(session);
      const loaded = await store.load();
      assertEquals(loaded, session);
      assert(loaded !== null, "读取会话失败");
      assertInfinityPreserved(loaded);
    }),
});

Deno.test({
  name: "deno_session_store: 缺失会话返回 null，clear 幂等",
  ignore: !fsPermissions,
  permissions: { read: true, write: true },
  fn: () =>
    withTempDir(async (root) => {
      const store = new DenoSessionStore(root);
      assertEquals(await store.load(), null);

      await store.clear();
      assertEquals(await store.load(), null);
      assertEquals(await readDirNames(root), [], "clear 不应留下文件");
    }),
});

Deno.test({
  name: "deno_session_store: 支持自定义文件名",
  ignore: !fsPermissions,
  permissions: { read: true, write: true },
  fn: () =>
    withTempDir(async (root) => {
      const store = new DenoSessionStore(root, "progress.json");
      await store.save(makeSession());
      assertEquals(await readDirNames(root), ["progress.json"]);
      assertEquals(await store.load(), makeSession());
    }),
});

Deno.test({
  name: "deno_session_store: 文件不是 JSON 时抛 RepoError",
  ignore: !fsPermissions,
  permissions: { read: true, write: true },
  fn: () =>
    withTempDir(async (root) => {
      const store = new DenoSessionStore(root);
      await Deno.writeTextFile(store.path, "{ 不是 JSON");
      await assertRejects(() => store.load(), RepoError, "损坏");
    }),
});

Deno.test({
  name: "deno_session_store: JSON 合法但结构非法时抛 RepoError",
  ignore: !fsPermissions,
  permissions: { read: true, write: true },
  fn: () =>
    withTempDir(async (root) => {
      const store = new DenoSessionStore(root);
      const bad = jsonCodec.encode({
        formatVersion: 2,
        atomIdents: [],
        machine: {},
      });
      await Deno.writeFile(store.path, bad);
      await assertRejects(() => store.load(), RepoError, "格式非法");
    }),
});

Deno.test({
  name: "deno_session_store: 覆盖保存原子替换，不残留临时文件",
  ignore: !fsPermissions,
  permissions: { read: true, write: true },
  fn: () =>
    withTempDir(async (root) => {
      const store = new DenoSessionStore(root);
      await store.save(makeSession());
      await store.save(makeSpecialNumberSession());

      assertEquals(
        await readDirNames(root),
        [DEFAULT_SESSION_FILE_NAME],
        "原子写不应留下 tmp 文件",
      );
      const loaded = await store.load();
      assert(loaded !== null, "读取会话失败");
      assertSpecialNumbers(loaded);
      assertEquals(loaded?.atomIdents, [...ATOM_IDENTS]);
    }),
});

Deno.test({
  name: "deno_session_store: 特殊数字经文件往返保真",
  ignore: !fsPermissions,
  permissions: { read: true, write: true },
  fn: () =>
    withTempDir(async (root) => {
      const store = new DenoSessionStore(root);
      await store.save(makeSpecialNumberSession());
      const loaded = await store.load();
      assertEquals(loaded, makeSpecialNumberSession());
      assert(loaded !== null, "读取会话失败");
      assertSpecialNumbers(loaded);
    }),
});

Deno.test({
  name: "deno_session_store: save 非法会话抛 RepoError 且不落盘",
  ignore: !fsPermissions,
  permissions: { read: true, write: true },
  fn: () =>
    withTempDir(async (root) => {
      const store = new DenoSessionStore(root);
      const bad = {
        ...makeSession(),
        formatVersion: 2,
      } as unknown as StoredSession;
      await assertRejects(() => store.save(bad), RepoError, "格式非法");
      assertEquals(await store.load(), null);
    }),
});

Deno.test({
  name: "deno_session_store: clear 后 load 返回 null，可再次 save",
  ignore: !fsPermissions,
  permissions: { read: true, write: true },
  fn: () =>
    withTempDir(async (root) => {
      const store = new DenoSessionStore(root);
      await store.save(makeSession());
      await store.clear();

      assertEquals(await store.load(), null);
      assertEquals(await readDirNames(root), []);
      await store.clear(); // 再次 clear 仍然幂等

      const next = createStoredSession(makeMachineSnapshot(), ["/atom/new"]);
      await store.save(next);
      assertEquals(await store.load(), next);
    }),
});

Deno.test({
  name: "deno_session_store: 目录路径被文件占用时 save 抛 RepoError",
  ignore: !fsPermissions,
  permissions: { read: true, write: true },
  fn: () =>
    withTempDir(async (root) => {
      const blocker = `${root}/blocked`;
      await Deno.writeTextFile(blocker, "占位");
      const store = new DenoSessionStore(blocker);
      await assertRejects(() => store.save(makeSession()), RepoError, "目录");
    }),
});

// ============================================================================
// 角色三：OPFS 实现（内存假目录，不需要浏览器 / 文件系统权限）
// ============================================================================

const encoder = new TextEncoder();

/** 内存版文件（OpfsFileLike） */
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

/** 内存版文件句柄（writable close 时才提交，模拟 OPFS 原子语义） */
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
        directory.files.set(name, mergeChunks(chunks));
        return Promise.resolve();
      },
    });
  }
}

/** 内存版目录（最小 OpfsDirectoryHandleLike；没有 removeEntry） */
class MemoryDirectory implements OpfsDirectoryHandleLike {
  readonly files = new Map<string, Uint8Array>();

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
}

/** 支持 removeEntry 的目录（模拟真实 FileSystemDirectoryHandle） */
class RemovableMemoryDirectory extends MemoryDirectory {
  removeEntry(name: string): Promise<void> {
    if (!this.files.delete(name)) return Promise.reject(notFound(name));
    return Promise.resolve();
  }
}

/** 只有同步句柄的文件（模拟只支持 createSyncAccessHandle 的 worker 环境） */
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

/** 只有同步句柄的目录 */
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

/** close 必定失败的文件句柄（验证不覆盖旧文件） */
class FailingCloseFileHandle implements OpfsFileHandleLike {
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
    return Promise.resolve({
      write(): Promise<void> {
        return Promise.resolve();
      },
      close(): Promise<void> {
        return Promise.reject(new Error("模拟 close 提交失败"));
      },
    });
  }
}

/** close 必定失败的目录 */
class FailingCloseDirectory extends MemoryDirectory {
  override getFileHandle(
    name: string,
    options: { create?: boolean } = {},
  ): Promise<OpfsFileHandleLike> {
    if (!this.files.has(name)) {
      if (!options.create) return Promise.reject(notFound(name));
      this.files.set(name, new Uint8Array());
    }
    return Promise.resolve(new FailingCloseFileHandle(this, name));
  }
}

/** 构造 NotFoundError（DOMException 结构兼容） */
function notFound(name: string): Error {
  const error = new Error(`NotFound: ${name}`);
  error.name = "NotFoundError";
  return error;
}

/** 可写入数据 -> 字节 */
function toBytes(data: OpfsWriteData): Uint8Array {
  if (typeof data === "string") return encoder.encode(data);
  if (data instanceof Uint8Array) return data.slice();
  return new Uint8Array(data);
}

/** 合并 writable 期间暂存的分块 */
function mergeChunks(chunks: readonly Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return merged;
}

Deno.test("opfs_session_store: save/load 往返（默认文件名）", async () => {
  const directory = new MemoryDirectory();
  const store = new OpfsSessionStore(directory);
  await store.save(makeSession());

  assertEquals(
    directory.files.has(DEFAULT_OPFS_SESSION_FILE_NAME),
    true,
    "save 应在 close 后提交文件",
  );
  const loaded = await store.load();
  assertEquals(loaded, makeSession());
  assert(loaded !== null, "读取会话失败");
  assertInfinityPreserved(loaded);
});

Deno.test("opfs_session_store: 文件不存在返回 null", async () => {
  const store = new OpfsSessionStore(new MemoryDirectory());
  assertEquals(await store.load(), null);
});

Deno.test("opfs_session_store: 支持自定义文件名", async () => {
  const directory = new MemoryDirectory();
  const store = new OpfsSessionStore(directory, "progress.json");
  await store.save(makeSession());

  assertEquals([...directory.files.keys()], ["progress.json"]);
  assertEquals(await store.load(), makeSession());
});

Deno.test("opfs_session_store: 文件损坏时抛 RepoError", async () => {
  const directory = new MemoryDirectory();
  directory.files.set(
    DEFAULT_OPFS_SESSION_FILE_NAME,
    encoder.encode("{ 坏掉的 JSON"),
  );
  await assertRejects(
    () => new OpfsSessionStore(directory).load(),
    RepoError,
    "损坏",
  );
});

Deno.test("opfs_session_store: JSON 合法但结构非法时抛 RepoError", async () => {
  const directory = new MemoryDirectory();
  directory.files.set(
    DEFAULT_OPFS_SESSION_FILE_NAME,
    jsonCodec.encode({ formatVersion: 1, atomIdents: "nope", machine: {} }),
  );
  await assertRejects(
    () => new OpfsSessionStore(directory).load(),
    RepoError,
    "格式非法",
  );
});

Deno.test("opfs_session_store: clear 删除文件，之后可再次 save", async () => {
  const directory = new RemovableMemoryDirectory();
  const store = new OpfsSessionStore(directory);
  await store.save(makeSession());
  await store.clear();

  assertEquals(directory.files.has(DEFAULT_OPFS_SESSION_FILE_NAME), false);
  assertEquals(await store.load(), null);
  await store.clear(); // 文件已不存在也应幂等

  const next = createStoredSession(makeMachineSnapshot(), ["/atom/new"]);
  await store.save(next);
  assertEquals(await store.load(), next);
});

Deno.test("opfs_session_store: 句柄没有 removeEntry 时 clear 写空标记", async () => {
  const directory = new MemoryDirectory();
  const store = new OpfsSessionStore(directory);
  await store.save(makeSession());
  await store.clear();

  assertEquals(await store.load(), null, "空标记应视为没有会话");
  const marker = directory.files.get(DEFAULT_OPFS_SESSION_FILE_NAME);
  assertEquals(marker?.byteLength, 0, "回退路径应留下 0 字节标记");

  await store.save(makeSpecialNumberSession());
  const loaded = await store.load();
  assert(loaded !== null, "读取会话失败");
  assertSpecialNumbers(loaded);
});

Deno.test("opfs_session_store: writable close 失败不覆盖旧会话", async () => {
  const directory = new FailingCloseDirectory();
  const oldSession = makeSession();
  directory.files.set(
    DEFAULT_OPFS_SESSION_FILE_NAME,
    jsonCodec.encode(oldSession as unknown as JsonValue),
  );

  const store = new OpfsSessionStore(directory);
  await assertRejects(() => store.save(makeSpecialNumberSession()), RepoError);

  // close 没提交，旧字节原样保留
  assertEquals(await store.load(), oldSession);
});

Deno.test("opfs_session_store: 只有同步句柄时回退读写", async () => {
  const directory = new SyncOnlyDirectory();
  const store = new OpfsSessionStore(directory);
  await store.save(makeSession());

  const loaded = await store.load();
  assertEquals(loaded, makeSession());
  assert(loaded !== null, "读取会话失败");
  assertInfinityPreserved(loaded);
});

Deno.test("opfs_session_store: save 非法会话抛 RepoError 且不写文件", async () => {
  const directory = new MemoryDirectory();
  const store = new OpfsSessionStore(directory);
  const bad = {
    ...makeSession(),
    atomIdents: ["/atom/a", 1],
  } as unknown as StoredSession;
  await assertRejects(() => store.save(bad), RepoError, "格式非法");
  assertEquals(directory.files.size, 0);
});

Deno.test("opfs_session_store: 特殊数字经 OPFS 往返保真", async () => {
  const directory = new MemoryDirectory();
  const store = new OpfsSessionStore(directory);
  await store.save(makeSpecialNumberSession());

  const loaded = await store.load();
  assertEquals(loaded, makeSpecialNumberSession());
  assert(loaded !== null, "读取会话失败");
  assertSpecialNumbers(loaded);
});
