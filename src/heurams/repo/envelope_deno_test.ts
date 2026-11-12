/**
 * 单文件内容包（`.heur`）的 Deno 文件系统适配器测试
 *
 * 全部使用临时目录与合成快照，不依赖真实 build 产物。
 * 文件系统测试在测试定义里声明 read/write 权限（并用 ignore 兜底：裸
 * `deno test` 没授权时跳过，而不是失败）。
 * @module
 */

import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";

import {
  CONTENT_ENVELOPE_MAGIC,
  type ContentEnvelope,
  createContentEnvelope,
  ENVELOPE_HEADER_BYTES,
} from "./envelope.ts";
import {
  DenoEnvelopeRepoStore,
  readContentEnvelopeFile,
  writeContentEnvelopeFile,
} from "./envelope_deno.ts";
import type { PackageMeta } from "./pack.ts";
import { generatePackageKeyPair, signPackage } from "./signature.ts";
import {
  decodeAlgodataFile,
  encodeAlgodataFile,
  sealRepoSnapshot,
} from "./snapshot.ts";
import {
  type AlgodataEntry,
  REPO_FORMAT_VERSION,
  RepoError,
  type RepoSnapshot,
  type RepoSnapshotContent,
} from "./types.ts";

// ============================================================================
// 合成夹具
// ============================================================================

/** 最小合法内容（不含 contentHash），结构照搬 v2 仓库 */
function sampleContent(
  overrides: Partial<RepoSnapshotContent> = {},
): RepoSnapshotContent {
  return {
    formatVersion: REPO_FORMAT_VERSION,
    manifest: {
      format_version: REPO_FORMAT_VERSION,
      package: "pkg-envelope",
      version: "1.2.3",
      title: "envelope fs 测试仓库",
      author: "tester",
      desc: "repo/envelope_deno_test.ts 的合成仓库",
    },
    typedef: { common: { delimiter: "/" } },
    schedule: { schedule: ["final_review"] },
    payload: [
      { ident: "u/001", data: { content: "临安/春雨/初霁/" } },
      { ident: "u/002", data: { content: "世味/年来/薄似纱/" } },
    ],
    puzzles: [{
      name: "demo",
      source: '(puzzle (text (get payload "content")))',
    }],
    algodata: [],
    ...overrides,
  };
}

const snapshot: RepoSnapshot = sealRepoSnapshot(sampleContent());

/** 合成包元数据（与 snapshot 一致） */
function sampleMeta(target: RepoSnapshot = snapshot): PackageMeta {
  return {
    formatVersion: REPO_FORMAT_VERSION,
    package: "pkg-envelope",
    version: "1.2.3",
    contentHash: target.contentHash,
  };
}

/** 未签名 envelope */
function unsignedEnvelope(): ContentEnvelope {
  return createContentEnvelope(sampleMeta(), snapshot);
}

/** 模块级密钥对与有效签名：只读复用 */
const keyPair = await generatePackageKeyPair();
const validSignature = await signPackage(
  snapshot.contentHash,
  keyPair.privateKey,
);

/** 有 read/write 权限时运行文件系统测试（裸 deno test 下自动跳过） */
const fsPermissions =
  (await Deno.permissions.query({ name: "read" })).state === "granted" &&
  (await Deno.permissions.query({ name: "write" })).state === "granted";

/** 临时目录 + 清理兜底 */
async function withTempDir(
  fn: (directory: string) => Promise<void>,
): Promise<void> {
  const directory = await Deno.makeTempDir({ prefix: "heurams-envelope-" });
  try {
    await fn(directory);
  } finally {
    try {
      await Deno.remove(directory, { recursive: true });
    } catch {
      // 清理失败不影响测试结论
    }
  }
}

function joinPath(directory: string, name: string): string {
  return directory.endsWith("/")
    ? `${directory}${name}`
    : `${directory}/${name}`;
}

/** 读目录里的文件名（排序，便于断言没有临时文件残留） */
async function readDirNames(directory: string): Promise<string[]> {
  const names: string[] = [];
  for await (const entry of Deno.readDir(directory)) {
    names.push(entry.name);
  }
  return names.sort();
}

// ============================================================================
// 文件读写
// ============================================================================

Deno.test({
  name: "fs: write/read roundtrip，返回字节数且文件头正确",
  ignore: !fsPermissions,
  permissions: { read: true, write: true },
  fn: async () => {
    await withTempDir(async (directory) => {
      const path = joinPath(directory, "pkg.heur");
      const envelope = unsignedEnvelope();

      const byteLength = await writeContentEnvelopeFile(path, envelope);
      assert(byteLength > ENVELOPE_HEADER_BYTES);

      const fileBytes = await Deno.readFile(path);
      assertEquals(fileBytes.byteLength, byteLength);
      assertEquals(
        fileBytes.subarray(0, CONTENT_ENVELOPE_MAGIC.length),
        CONTENT_ENVELOPE_MAGIC,
      );
      assertEquals(
        fileBytes[CONTENT_ENVELOPE_MAGIC.length],
        1,
      );

      assertEquals(await readContentEnvelopeFile(path), envelope);
    });
  },
});

Deno.test({
  name: "fs: 文件不存在时 read 抛 RepoError",
  ignore: !fsPermissions,
  permissions: { read: true, write: true },
  fn: async () => {
    await withTempDir(async (directory) => {
      await assertRejects(
        () => readContentEnvelopeFile(joinPath(directory, "missing.heur")),
        RepoError,
        "不存在",
      );
    });
  },
});

Deno.test({
  name: "fs: 内容损坏（坏 magic / 坏 gzip / 超限）抛 RepoError",
  ignore: !fsPermissions,
  permissions: { read: true, write: true },
  fn: async () => {
    await withTempDir(async (directory) => {
      const path = joinPath(directory, "pkg.heur");

      // 完全不是 envelope
      await Deno.writeFile(path, new TextEncoder().encode("not a heur file"));
      await assertRejects(
        () => readContentEnvelopeFile(path),
        RepoError,
        "损坏",
      );

      // 文件头正确、后面是垃圾字节（坏 gzip）
      const garbage = new Uint8Array(ENVELOPE_HEADER_BYTES + 4);
      garbage.set(CONTENT_ENVELOPE_MAGIC, 0);
      garbage[CONTENT_ENVELOPE_MAGIC.length] = 1;
      garbage.set([0xde, 0xad, 0xbe, 0xef], ENVELOPE_HEADER_BYTES);
      await Deno.writeFile(path, garbage);
      await assertRejects(
        () => readContentEnvelopeFile(path),
        RepoError,
        "损坏",
      );

      // 合法文件但解压上限被调到极小
      await writeContentEnvelopeFile(path, unsignedEnvelope());
      await assertRejects(
        () => readContentEnvelopeFile(path, { maxUncompressedBytes: 1 }),
        RepoError,
        "大小上限",
      );
    });
  },
});

// ============================================================================
// 验签
// ============================================================================

Deno.test({
  name: "fs: 固定公钥验签通过；公钥不匹配 / 签名无效都拒绝",
  ignore: !fsPermissions,
  permissions: { read: true, write: true },
  fn: async () => {
    await withTempDir(async (directory) => {
      const path = joinPath(directory, "signed.heur");
      const envelope = createContentEnvelope(
        sampleMeta(),
        snapshot,
        validSignature,
      );
      await writeContentEnvelopeFile(path, envelope);

      // 固定公钥匹配 → 通过
      assertEquals(
        await readContentEnvelopeFile(path, {
          verifyPublicKey: keyPair.publicKey,
        }),
        envelope,
      );

      // 固定公钥不匹配 → 拒绝
      const otherKeyPair = await generatePackageKeyPair();
      await assertRejects(
        () =>
          readContentEnvelopeFile(path, {
            verifyPublicKey: otherKeyPair.publicKey,
          }),
        RepoError,
        "公钥",
      );

      // 公钥匹配但签名覆盖的是别的 contentHash → 验签失败
      const wrongSignature = await signPackage(
        `sha256:${"0".repeat(64)}`,
        keyPair.privateKey,
      );
      await writeContentEnvelopeFile(
        path,
        createContentEnvelope(sampleMeta(), snapshot, wrongSignature),
      );
      await assertRejects(
        () =>
          readContentEnvelopeFile(path, {
            verifyPublicKey: keyPair.publicKey,
          }),
        RepoError,
        "签名校验失败",
      );
    });
  },
});

Deno.test({
  name: "fs: requireSignature 需要公钥；缺签名拒绝；无签名默认跳过",
  ignore: !fsPermissions,
  permissions: { read: true, write: true },
  fn: async () => {
    await withTempDir(async (directory) => {
      const path = joinPath(directory, "pkg.heur");
      const unsigned = unsignedEnvelope();
      await writeContentEnvelopeFile(path, unsigned);

      // 选项本身不自洽：构造即报错
      assertThrows(
        () => new DenoEnvelopeRepoStore(path, { requireSignature: true }),
        RepoError,
        "verifyPublicKey",
      );
      await assertRejects(
        () => readContentEnvelopeFile(path, { requireSignature: true }),
        RepoError,
        "verifyPublicKey",
      );

      // 未签名 + 只给公钥（不强制）→ 兼容旧包，跳过验签
      assertEquals(
        await readContentEnvelopeFile(path, {
          verifyPublicKey: keyPair.publicKey,
        }),
        unsigned,
      );

      // 未签名 + requireSignature → 拒绝
      await assertRejects(
        () =>
          readContentEnvelopeFile(path, {
            verifyPublicKey: keyPair.publicKey,
            requireSignature: true,
          }),
        RepoError,
        "缺少签名",
      );

      // 有签名 + requireSignature → 通过
      await writeContentEnvelopeFile(
        path,
        createContentEnvelope(sampleMeta(), snapshot, validSignature),
      );
      assertEquals(
        await readContentEnvelopeFile(path, {
          verifyPublicKey: keyPair.publicKey,
          requireSignature: true,
        }),
        createContentEnvelope(sampleMeta(), snapshot, validSignature),
      );
    });
  },
});

// ============================================================================
// DenoEnvelopeRepoStore
// ============================================================================

Deno.test({
  name: "fs: store.load 无 sidecar 时返回内容快照（algodata 为空）",
  ignore: !fsPermissions,
  permissions: { read: true, write: true },
  fn: async () => {
    await withTempDir(async (directory) => {
      const path = joinPath(directory, "pkg.heur");
      await writeContentEnvelopeFile(path, unsignedEnvelope());

      const loaded = await new DenoEnvelopeRepoStore(path).load();
      assertEquals(loaded, snapshot);
      assertEquals(loaded.algodata, []);
      assertEquals(loaded.contentHash, snapshot.contentHash);
    });
  },
});

Deno.test({
  name: "fs: sidecar 合并用户状态且 contentHash 不变",
  ignore: !fsPermissions,
  permissions: { read: true, write: true },
  fn: async () => {
    await withTempDir(async (directory) => {
      const path = joinPath(directory, "pkg.heur");
      await writeContentEnvelopeFile(path, unsignedEnvelope());

      const entries: AlgodataEntry[] = [
        ["u/001", { "SM-2": { real_rept: 3, interval: 6 } }],
      ];
      await Deno.writeFile(
        `${path}.algodata.json`,
        encodeAlgodataFile(entries),
      );

      const loaded = await new DenoEnvelopeRepoStore(path).load();
      assertEquals(loaded.algodata, entries);
      // 用户状态不参与 contentHash，指纹与内容项必须保持不变
      assertEquals(loaded.contentHash, snapshot.contentHash);
      assertEquals(loaded.payload, snapshot.payload);
      assertEquals(loaded.puzzles, snapshot.puzzles);
    });
  },
});

Deno.test({
  name: "fs: saveAlgodata 原子写 sidecar，重新 load 可见",
  ignore: !fsPermissions,
  permissions: { read: true, write: true },
  fn: async () => {
    await withTempDir(async (directory) => {
      const path = joinPath(directory, "pkg.heur");
      await writeContentEnvelopeFile(path, unsignedEnvelope());
      const store = new DenoEnvelopeRepoStore(path);

      const entries: AlgodataEntry[] = [
        ["u/002", { "SM-2": { real_rept: 9, interval: Infinity } }],
      ];
      await store.saveAlgodata(entries);

      // sidecar 文件内容可解码，且默认路径就是 <envelope>.algodata.json
      const sidecarBytes = await Deno.readFile(`${path}.algodata.json`);
      assertEquals(decodeAlgodataFile(sidecarBytes), entries);
      // 没有临时文件残留
      assertEquals(await readDirNames(directory), [
        "pkg.heur",
        "pkg.heur.algodata.json",
      ]);

      const reloaded = await store.load();
      assertEquals(reloaded.algodata, entries);
      assertEquals(reloaded.contentHash, snapshot.contentHash);
    });
  },
});

Deno.test({
  name: "fs: 自定义 statePath 读写 sidecar",
  ignore: !fsPermissions,
  permissions: { read: true, write: true },
  fn: async () => {
    await withTempDir(async (directory) => {
      const path = joinPath(directory, "pkg.heur");
      const statePath = joinPath(directory, "custom-state.json");
      await writeContentEnvelopeFile(path, unsignedEnvelope());

      const store = new DenoEnvelopeRepoStore(path, { statePath });
      assertEquals(store.statePath, statePath);

      const entries: AlgodataEntry[] = [
        ["u/001", { "SM-2": { real_rept: 1 } }],
      ];
      await store.saveAlgodata(entries);
      assertEquals(decodeAlgodataFile(await Deno.readFile(statePath)), entries);

      // 自定义状态路径生效：默认 sidecar 不存在也照样能 load
      assertEquals((await store.load()).algodata, entries);
    });
  },
});

Deno.test({
  name: "fs: sidecar 损坏时 load 抛 RepoError",
  ignore: !fsPermissions,
  permissions: { read: true, write: true },
  fn: async () => {
    await withTempDir(async (directory) => {
      const path = joinPath(directory, "pkg.heur");
      await writeContentEnvelopeFile(path, unsignedEnvelope());
      await Deno.writeFile(
        `${path}.algodata.json`,
        new TextEncoder().encode("{broken json"),
      );
      await assertRejects(
        () => new DenoEnvelopeRepoStore(path).load(),
        RepoError,
        "用户状态文件格式非法",
      );
    });
  },
});

Deno.test({
  name: "fs: 写入原子性（重复写覆盖、无临时残留、父目录缺失报错）",
  ignore: !fsPermissions,
  permissions: { read: true, write: true },
  fn: async () => {
    await withTempDir(async (directory) => {
      const path = joinPath(directory, "pkg.heur");
      const envelope = unsignedEnvelope();

      const firstLength = await writeContentEnvelopeFile(path, envelope);
      // 重复写必须原子覆盖旧文件，字节数一致
      const secondLength = await writeContentEnvelopeFile(path, envelope);
      assertEquals(secondLength, firstLength);
      assertEquals(await readContentEnvelopeFile(path), envelope);
      assertEquals(await readDirNames(directory), ["pkg.heur"]);

      // 父目录不存在：明确报错，而不是悄悄建目录或写错位置
      await assertRejects(
        () =>
          writeContentEnvelopeFile(
            joinPath(directory, "missing-dir/pkg.heur"),
            envelope,
          ),
        RepoError,
        "写入内容包文件失败",
      );
    });
  },
});
