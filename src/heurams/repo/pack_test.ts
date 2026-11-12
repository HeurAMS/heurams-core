/**
 * 仓库分发打包测试（纯函数 + 文件系统 + CLI）
 *
 * 全部使用合成的 v2 快照/临时目录，不依赖真实 cngk build。
 * 文件系统测试在测试定义里声明 read/write 权限（并额外用 ignore 兜底：
 * 裸 `deno test` 没授权时跳过，而不是失败）。
 * @module
 */

import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";

import {
  contentHashShort,
  decodePackageMeta,
  DEFAULT_PACKAGE_VERSION,
  encodePackageMeta,
  PACKAGE_FILE_NAMES,
  packageDirectoryName,
  type PackageMeta,
  packRepoSnapshot,
  parsePackageMeta,
} from "./pack.ts";
import {
  main,
  PackCliUsageError,
  parsePackArgs,
  writePackageDirectory,
} from "./pack_cli.ts";
import { CONTENT_ENVELOPE_EXTENSION } from "./envelope.ts";
import { readContentEnvelopeFile } from "./envelope_deno.ts";
import {
  generatePackageKeyPair,
  SIGNATURE_FILE_NAME,
  signPackage,
} from "./signature.ts";
import { DenoSnapshotRepoStore, readPackageMeta } from "./snapshot_store.ts";
import {
  decodeAlgodataFile,
  decodeRepoSnapshot,
  encodeAlgodataFile,
  encodeRepoSnapshot,
  sealRepoSnapshot,
} from "./snapshot.ts";
import { V2_FILE_NAMES } from "./paths.ts";
import {
  type AlgodataEntry,
  REPO_FORMAT_VERSION,
  RepoError,
  type RepoSnapshot,
  type RepoSnapshotContent,
} from "./types.ts";
import { v2FilesFromSnapshot } from "./to_v2.ts";

const textDecoder = new TextDecoder();

// ============================================================================
// 合成夹具
// ============================================================================

/** 一条用户状态（algodata 不参与 contentHash，但有些内容必须被剥离） */
function sampleUserAlgodata(): AlgodataEntry[] {
  return [
    ["u/001", { "SM-2": { real_rept: 1, interval: Infinity, next_date: 43 } }],
    ["u/002", { "SM-2": { real_rept: 2, interval: 6, next_date: 44 } }],
  ];
}

/** 最小内容（不含 contentHash），结构照搬 v2 仓库 */
function sampleContent(
  overrides: Partial<RepoSnapshotContent> = {},
): RepoSnapshotContent {
  return {
    formatVersion: REPO_FORMAT_VERSION,
    manifest: {
      format_version: REPO_FORMAT_VERSION,
      package: "pkg-test",
      version: "1.2.3",
      title: "打包测试仓库",
      author: "tester",
      desc: "repo/pack_test.ts 的合成仓库",
    },
    typedef: {
      common: {
        delimiter: "/",
        tts_text: 'lisp:(get payload "content")',
        puzzles: { Typer: { __origin__: "typing" } },
      },
    },
    schedule: {
      schedule: ["final_review"],
      routes: { final_review: [["Typer", 1]] },
    },
    payload: [
      { ident: "u/001", data: { content: "临安/春雨/初霁/" } },
      { ident: "u/002", data: { content: "世味/年来/薄似纱/" } },
    ],
    puzzles: [{
      name: "demo",
      source: '(puzzle (text (get payload "content")))',
    }],
    algodata: sampleUserAlgodata(),
    ...overrides,
  };
}

/** 合成源仓库快照（已盖 contentHash） */
function sampleSnapshot(): RepoSnapshot {
  return sealRepoSnapshot(sampleContent());
}

/** 有 read/write 权限时运行文件系统测试（裸 deno test 下自动跳过） */
const fsPermissions =
  (await Deno.permissions.query({ name: "read" })).state === "granted" &&
  (await Deno.permissions.query({ name: "write" })).state === "granted";

// ============================================================================
// pack：纯函数
// ============================================================================

Deno.test("pack: 剥离 algodata，contentHash 不变，快照字节可解码", () => {
  const source = sampleSnapshot();
  const packed = packRepoSnapshot(source);

  // 内容包里的 algodata 必须为空；指纹只覆盖内容，所以不变
  assertEquals(packed.snapshot.algodata, []);
  assertEquals(packed.snapshot.contentHash, source.contentHash);
  assertEquals(packed.snapshot.formatVersion, REPO_FORMAT_VERSION);

  // 字节就是 encodeRepoSnapshot(snapshot)，且解码后仍是同一个快照
  assertEquals(packed.snapshotBytes, encodeRepoSnapshot(packed.snapshot));
  assertEquals(decodeRepoSnapshot(packed.snapshotBytes), packed.snapshot);

  // 打包不能改源快照
  assertEquals(source.algodata, sampleUserAlgodata());
});

Deno.test("pack: meta 来自 manifest，版本默认 0.1.0", () => {
  const source = sealRepoSnapshot(sampleContent({
    manifest: {
      format_version: REPO_FORMAT_VERSION,
      package: "pkg-test",
      title: "只有标题",
      author: "作者",
      desc: "描述",
    },
  }));
  const packed = packRepoSnapshot(source);
  const expected: PackageMeta = {
    formatVersion: 2,
    package: "pkg-test",
    version: DEFAULT_PACKAGE_VERSION,
    contentHash: source.contentHash,
    title: "只有标题",
    author: "作者",
    desc: "描述",
  };
  assertEquals(packed.meta, expected);
  assertEquals(decodePackageMeta(packed.metaBytes), expected);

  // 字段顺序稳定：formatVersion/package/version/contentHash 在前，可选字段在后
  const text = textDecoder.decode(packed.metaBytes);
  assert(
    text.startsWith(
      `{"formatVersion":2,"package":"pkg-test","version":"${DEFAULT_PACKAGE_VERSION}","contentHash":"${source.contentHash}"`,
    ),
    `meta 字段顺序不是约定的稳定顺序: ${text}`,
  );
});

Deno.test("pack: 版本回退顺序为显式 > manifest.version > 默认", () => {
  // sample 的 manifest.version 是字符串 "1.2.3"
  assertEquals(packRepoSnapshot(sampleSnapshot()).meta.version, "1.2.3");

  const explicit = packRepoSnapshot(sampleSnapshot(), { version: "9.9.9" });
  assertEquals(explicit.meta.version, "9.9.9");

  const fallback = packRepoSnapshot(sealRepoSnapshot(sampleContent({
    manifest: { format_version: REPO_FORMAT_VERSION, package: "pkg-test" },
  })));
  assertEquals(fallback.meta.version, DEFAULT_PACKAGE_VERSION);

  // 空版本是调用方错误
  assertThrows(
    () => packRepoSnapshot(sampleSnapshot(), { version: "   " }),
    RepoError,
    "版本不能为空",
  );
});

Deno.test("pack: 相同输入产生完全相同的字节（无时间戳）", () => {
  const first = packRepoSnapshot(sampleSnapshot());
  const second = packRepoSnapshot(sampleSnapshot());

  assertEquals(first.metaBytes, second.metaBytes);
  assertEquals(first.snapshotBytes, second.snapshotBytes);

  const metaText = textDecoder.decode(first.metaBytes);
  assert(!metaText.includes("packedAt"), "meta 不应含打包时间");
  assert(!metaText.includes("timestamp"), "meta 不应含时间戳");
});

Deno.test("pack: 源 algodata 只留在 sourceAlgodata，不进入内容包", () => {
  const source = sampleSnapshot();
  const packed = packRepoSnapshot(source);

  // 原样保留源状态（供 CLI 可选写 seed）
  assertEquals(packed.sourceAlgodata, source.algodata);
  assertEquals(packed.sourceAlgodata.length, 2);

  // seed 编码后能原样解回（含 Infinity）
  assertEquals(
    decodeAlgodataFile(encodeAlgodataFile(packed.sourceAlgodata)),
    source.algodata,
  );

  // 内容快照字节里不能出现用户状态的键
  const snapshotText = textDecoder.decode(packed.snapshotBytes);
  assert(!snapshotText.includes("real_rept"), "源 algodata 泄漏进内容包");
  assert(!snapshotText.includes("next_date"), "源 algodata 泄漏进内容包");
  assertEquals(decodeRepoSnapshot(packed.snapshotBytes).algodata, []);
});

Deno.test("pack: 包目录名 = package-version-contentHash 十六进制前 12 位", () => {
  const packed = packRepoSnapshot(sampleSnapshot());
  const short = contentHashShort(packed.meta.contentHash);

  assert(/^[0-9a-f]{12}$/.test(short), `短指纹格式非法: ${short}`);
  assert(!short.includes(":"), "目录名里不应带 sha256: 前缀");
  assertEquals(
    packageDirectoryName(packed.meta),
    `pkg-test-1.2.3-${short}`,
  );
});

Deno.test("pack: manifest.package 缺失或非法时拒绝打包", () => {
  const missing = sealRepoSnapshot(sampleContent({
    manifest: { format_version: REPO_FORMAT_VERSION, title: "没有包名" },
  }));
  assertThrows(
    () => packRepoSnapshot(missing),
    RepoError,
    "manifest.package",
  );

  const empty = sealRepoSnapshot(sampleContent({
    manifest: { format_version: REPO_FORMAT_VERSION, package: "  " },
  }));
  assertThrows(
    () => packRepoSnapshot(empty),
    RepoError,
    "manifest.package",
  );
});

Deno.test("meta: 非法包元数据被拒绝", () => {
  const meta = decodePackageMeta(packRepoSnapshot(sampleSnapshot()).metaBytes);
  assertEquals(parsePackageMeta(meta), meta);

  assertThrows(
    () => parsePackageMeta({ ...meta, formatVersion: 1 }),
    RepoError,
    "formatVersion",
  );
  assertThrows(
    () => parsePackageMeta({ ...meta, contentHash: "sha256:not-hex" }),
    RepoError,
    "contentHash",
  );
  assertThrows(
    () =>
      parsePackageMeta({
        formatVersion: 2,
        version: "0.1.0",
        contentHash: meta.contentHash,
      }),
    RepoError,
    "package",
  );
  assertThrows(() => parsePackageMeta(null), RepoError, "对象");
});

// ============================================================================
// snapshot_store：文件系统（per-test read/write 权限）
// ============================================================================

/** 把内容包的两个内容文件写进目录（还没写用户状态） */
async function writeContentPackageFixture(
  directory: string,
  snapshot: RepoSnapshot,
): Promise<void> {
  const packed = packRepoSnapshot(snapshot);
  await Deno.mkdir(directory, { recursive: true });
  await Deno.writeFile(
    `${directory}/${PACKAGE_FILE_NAMES.snapshot}`,
    packed.snapshotBytes,
  );
  await Deno.writeFile(
    `${directory}/${PACKAGE_FILE_NAMES.meta}`,
    packed.metaBytes,
  );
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
  name: "snapshot_store: 无 algodata.json 时 load 得到空 algodata",
  ignore: !fsPermissions,
  permissions: { read: true, write: true },
  fn: async () => {
    const root = await Deno.makeTempDir({ prefix: "heurams-pack-store-" });
    try {
      const source = sampleSnapshot();
      await writeContentPackageFixture(root, source);
      const store = new DenoSnapshotRepoStore(root);
      const loaded = await store.load();

      assertEquals(loaded.algodata, []);
      assertEquals(loaded.contentHash, source.contentHash);
      assertEquals(loaded.payload, source.payload);
      assertEquals(loaded.puzzles, source.puzzles);

      // package.json 可单独读取校验
      const meta = await readPackageMeta(
        `${root}/${PACKAGE_FILE_NAMES.meta}`,
      );
      assertEquals(meta.contentHash, source.contentHash);
      assertEquals(meta.package, "pkg-test");
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
});

Deno.test({
  name: "snapshot_store: 用户 algodata.json 覆盖状态且 contentHash 不变",
  ignore: !fsPermissions,
  permissions: { read: true, write: true },
  fn: async () => {
    const root = await Deno.makeTempDir({ prefix: "heurams-pack-store-" });
    try {
      const source = sampleSnapshot();
      const userEntries: AlgodataEntry[] = [
        ["u/001", { "SM-2": { real_rept: 7, interval: Infinity } }],
      ];
      await writeContentPackageFixture(root, source);
      await Deno.writeFile(
        `${root}/${V2_FILE_NAMES.algodata}`,
        encodeAlgodataFile(userEntries),
      );

      const loaded = await new DenoSnapshotRepoStore(root).load();
      assertEquals(loaded.algodata, userEntries);
      // 用户状态不参与 contentHash，指纹必须保持不变
      assertEquals(loaded.contentHash, source.contentHash);
      assertEquals(loaded.payload, source.payload);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
});

Deno.test({
  name: "snapshot_store: Ed25519 签名验签（缺签/坏签/固定公钥）",
  ignore: !fsPermissions,
  permissions: { read: true, write: true },
  fn: async () => {
    const root = await Deno.makeTempDir({ prefix: "heurams-pack-sign-" });
    try {
      const source = sampleSnapshot();
      const keyPair = await generatePackageKeyPair();
      const signature = await signPackage(
        source.contentHash,
        keyPair.privateKey,
      );
      await writeContentPackageFixture(root, source);
      await Deno.writeFile(
        `${root}/${SIGNATURE_FILE_NAME}`,
        new TextEncoder().encode(JSON.stringify(signature)),
      );

      // 固定公钥 → 校验通过
      const verified = await new DenoSnapshotRepoStore(root, {
        verifyPublicKey: keyPair.publicKey,
        requireSignature: true,
      }).load();
      assertEquals(verified.contentHash, source.contentHash);

      // 固定公钥不匹配 → 拒绝
      const other = await generatePackageKeyPair();
      await assertRejects(
        () =>
          new DenoSnapshotRepoStore(root, {
            verifyPublicKey: other.publicKey,
          }).load(),
        RepoError,
      );

      // 签名内容与快照 contentHash 不匹配 → 验签失败
      const wrongSignature = await signPackage(
        "sha256:0000000000000000000000000000000000000000000000000000000000000000",
        keyPair.privateKey,
      );
      await Deno.writeFile(
        `${root}/${SIGNATURE_FILE_NAME}`,
        new TextEncoder().encode(JSON.stringify(wrongSignature)),
      );
      await assertRejects(
        () =>
          new DenoSnapshotRepoStore(root, {
            verifyPublicKey: keyPair.publicKey,
          }).load(),
        RepoError,
      );

      // requireSignature 但缺签名 → 拒绝
      await Deno.remove(`${root}/${SIGNATURE_FILE_NAME}`);
      await assertRejects(
        () =>
          new DenoSnapshotRepoStore(root, {
            verifyPublicKey: keyPair.publicKey,
            requireSignature: true,
          }).load(),
        RepoError,
        "签名",
      );
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
});

Deno.test({
  name: "snapshot_store: saveAlgodata 原子写并重载正确",
  ignore: !fsPermissions,
  permissions: { read: true, write: true },
  fn: async () => {
    const root = await Deno.makeTempDir({ prefix: "heurams-pack-store-" });
    try {
      await writeContentPackageFixture(root, sampleSnapshot());
      const store = new DenoSnapshotRepoStore(root);
      const first: AlgodataEntry[] = [
        ["u/001", { "SM-2": { real_rept: 1, interval: Infinity } }],
      ];
      await store.saveAlgodata(first);
      assertEquals((await store.load()).algodata, first);

      // 目录里不能留下临时文件
      const names = await readDirNames(root);
      for (const name of names) {
        assert(!name.includes(".tmp-"), `残留临时文件: ${name}`);
      }

      // 再次回写（覆盖）
      const second: AlgodataEntry[] = [
        ["u/002", { "SM-2": { real_rept: 9, interval: 6 } }],
      ];
      await store.saveAlgodata(second);
      assertEquals((await store.load()).algodata, second);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
});

Deno.test({
  name: "snapshot_store: package.json 的 contentHash/package 不匹配时拒绝",
  ignore: !fsPermissions,
  permissions: { read: true, write: true },
  fn: async () => {
    const root = await Deno.makeTempDir({ prefix: "heurams-pack-store-" });
    try {
      const source = sampleSnapshot();
      await writeContentPackageFixture(root, source);
      const metaPath = `${root}/${PACKAGE_FILE_NAMES.meta}`;
      const meta = decodePackageMeta(await Deno.readFile(metaPath));

      // 指纹不匹配
      await Deno.writeFile(
        metaPath,
        encodePackageMeta({
          ...meta,
          contentHash: `sha256:${"0".repeat(64)}`,
        }),
      );
      await assertRejects(
        () => new DenoSnapshotRepoStore(root).load(),
        RepoError,
        "contentHash",
      );

      // 内容指纹对上但包名与 manifest 不一致
      await Deno.writeFile(
        metaPath,
        encodePackageMeta({ ...meta, package: "other-package" }),
      );
      await assertRejects(
        () => new DenoSnapshotRepoStore(root).load(),
        RepoError,
        "package",
      );
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
});

Deno.test({
  name: "snapshot_store: 缺快照 / 目录不存在时错误清晰",
  ignore: !fsPermissions,
  permissions: { read: true, write: true },
  fn: async () => {
    const root = await Deno.makeTempDir({ prefix: "heurams-pack-store-" });
    try {
      await assertRejects(
        () => new DenoSnapshotRepoStore(root).load(),
        RepoError,
        PACKAGE_FILE_NAMES.snapshot,
      );

      const missing = new DenoSnapshotRepoStore(`${root}/not-created`);
      await assertRejects(
        () => missing.saveAlgodata([]),
        RepoError,
        "不存在",
      );
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
});

Deno.test({
  name: "snapshot_store: 用户状态文件格式非法时拒绝",
  ignore: !fsPermissions,
  permissions: { read: true, write: true },
  fn: async () => {
    const root = await Deno.makeTempDir({ prefix: "heurams-pack-store-" });
    try {
      await writeContentPackageFixture(root, sampleSnapshot());
      await Deno.writeTextFile(
        `${root}/${V2_FILE_NAMES.algodata}`,
        "{ not json",
      );
      await assertRejects(
        () => new DenoSnapshotRepoStore(root).load(),
        RepoError,
        "用户状态文件格式非法",
      );
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
});

// ============================================================================
// CLI：文件系统（per-test read/write 权限）
// ============================================================================

/** 把快照写成 DenoRepoStore 能读的 v2 源仓库目录 */
async function writeV2SourceRepo(
  directory: string,
  snapshot: RepoSnapshot,
): Promise<void> {
  const files = v2FilesFromSnapshot(snapshot);
  await Deno.mkdir(directory, { recursive: true });
  await Promise.all([
    Deno.writeTextFile(
      `${directory}/${V2_FILE_NAMES.manifest}`,
      files.manifest,
    ),
    Deno.writeTextFile(`${directory}/${V2_FILE_NAMES.typedef}`, files.typedef),
    Deno.writeTextFile(
      `${directory}/${V2_FILE_NAMES.schedule}`,
      files.schedule,
    ),
    Deno.writeTextFile(`${directory}/${V2_FILE_NAMES.payload}`, files.payload),
  ]);
  await Deno.writeFile(
    `${directory}/${V2_FILE_NAMES.algodata}`,
    files.algodata,
  );
  await Deno.writeFile(
    `${directory}/${V2_FILE_NAMES.snapshot}`,
    files.snapshot,
  );

  const puzzleNames = Object.keys(files.puzzles).sort();
  if (puzzleNames.length > 0) {
    const puzzleDirectory = `${directory}/puzzles`;
    await Deno.mkdir(puzzleDirectory, { recursive: true });
    for (const name of puzzleNames) {
      await Deno.writeTextFile(
        `${puzzleDirectory}/${name}.lisp`,
        files.puzzles[name],
      );
    }
  }
}

Deno.test({
  name: "CLI: 默认打包到 <out>/<package>-<version>-<hash>/ 并写出内容包",
  ignore: !fsPermissions,
  permissions: { read: true, write: true },
  fn: async () => {
    const root = await Deno.makeTempDir({ prefix: "heurams-pack-cli-" });
    try {
      const sourceDirectory = `${root}/repo`;
      const outDirectory = `${root}/packages`;
      const source = sampleSnapshot();
      await writeV2SourceRepo(sourceDirectory, source);

      assertEquals(
        await main(["--repo", sourceDirectory, "--out", outDirectory]),
        0,
      );

      const packageNames = await readDirNames(outDirectory);
      assertEquals(packageNames.length, 1);
      const packageName = packageNames[0];
      assert(
        /^pkg-test-1\.2\.3-[0-9a-f]{12}$/.test(packageName),
        `包目录名不符合约定: ${packageName}`,
      );

      const target = `${outDirectory}/${packageName}`;
      // 默认只写内容包的两个文件（不含 seed）
      assertEquals(
        await readDirNames(target),
        [PACKAGE_FILE_NAMES.meta, PACKAGE_FILE_NAMES.snapshot].sort(),
      );

      const meta = await readPackageMeta(
        `${target}/${PACKAGE_FILE_NAMES.meta}`,
      );
      const snapshotBytes = await Deno.readFile(
        `${target}/${PACKAGE_FILE_NAMES.snapshot}`,
      );
      const packaged = decodeRepoSnapshot(snapshotBytes);
      assertEquals(meta.contentHash, packaged.contentHash);
      assertEquals(meta.package, "pkg-test");
      assertEquals(meta.version, "1.2.3");
      assertEquals(packaged.algodata, []);
      assertEquals(packaged.payload, source.payload);

      // 产出目录能直接被 snapshot-only store 加载
      const store = new DenoSnapshotRepoStore(target);
      const loaded = await store.load();
      assertEquals(loaded.payload, source.payload);
      assertEquals(loaded.puzzles, source.puzzles);
      assertEquals(loaded.algodata, []);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
});

Deno.test({
  name: "CLI: --version 覆盖 manifest.version",
  ignore: !fsPermissions,
  permissions: { read: true, write: true },
  fn: async () => {
    const root = await Deno.makeTempDir({ prefix: "heurams-pack-cli-" });
    try {
      const sourceDirectory = `${root}/repo`;
      const outDirectory = `${root}/packages`;
      await writeV2SourceRepo(sourceDirectory, sampleSnapshot());

      assertEquals(
        await main([
          "--repo",
          sourceDirectory,
          "--out",
          outDirectory,
          "--version",
          "9.9.9",
        ]),
        0,
      );

      const packageNames = await readDirNames(outDirectory);
      assertEquals(packageNames.length, 1);
      assert(packageNames[0].startsWith("pkg-test-9.9.9-"));
      const meta = await readPackageMeta(
        `${outDirectory}/${packageNames[0]}/${PACKAGE_FILE_NAMES.meta}`,
      );
      assertEquals(meta.version, "9.9.9");
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
});

Deno.test({
  name: "CLI: --include-state 写 seed，内容包 algodata 仍为空",
  ignore: !fsPermissions,
  permissions: { read: true, write: true },
  fn: async () => {
    const root = await Deno.makeTempDir({ prefix: "heurams-pack-cli-" });
    try {
      const sourceDirectory = `${root}/repo`;
      const outDirectory = `${root}/packages`;
      const source = sampleSnapshot();
      await writeV2SourceRepo(sourceDirectory, source);

      assertEquals(
        await main([
          "--repo",
          sourceDirectory,
          "--out",
          outDirectory,
          "--include-state",
        ]),
        0,
      );

      const packageNames = await readDirNames(outDirectory);
      assertEquals(packageNames.length, 1);
      const target = `${outDirectory}/${packageNames[0]}`;
      assertEquals(
        await readDirNames(target),
        [
          PACKAGE_FILE_NAMES.meta,
          PACKAGE_FILE_NAMES.seed,
          PACKAGE_FILE_NAMES.snapshot,
        ].sort(),
      );

      // seed 内容 = 源 algodata；内容快照里仍必须是空 algodata
      const seedBytes = await Deno.readFile(
        `${target}/${PACKAGE_FILE_NAMES.seed}`,
      );
      assertEquals(decodeAlgodataFile(seedBytes), source.algodata);
      const snapshotBytes = await Deno.readFile(
        `${target}/${PACKAGE_FILE_NAMES.snapshot}`,
      );
      assertEquals(decodeRepoSnapshot(snapshotBytes).algodata, []);

      // seed 可以当作用户初始状态使用：放进 algodata.json 后加载
      await Deno.copyFile(
        `${target}/${PACKAGE_FILE_NAMES.seed}`,
        `${target}/${V2_FILE_NAMES.algodata}`,
      );
      const loaded = await new DenoSnapshotRepoStore(target).load();
      assertEquals(loaded.algodata, source.algodata);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
});

Deno.test({
  name: "CLI: --envelope 额外写单文件 .heur，可读回",
  ignore: !fsPermissions,
  permissions: { read: true, write: true },
  fn: async () => {
    const root = await Deno.makeTempDir({ prefix: "heurams-pack-cli-" });
    try {
      const sourceDirectory = `${root}/repo`;
      const outDirectory = `${root}/packages`;
      const source = sampleSnapshot();
      await writeV2SourceRepo(sourceDirectory, source);

      assertEquals(
        await main([
          "--repo",
          sourceDirectory,
          "--out",
          outDirectory,
          "--envelope",
        ]),
        0,
      );

      const packageNames = await readDirNames(outDirectory);
      assertEquals(packageNames.length, 2); // 目录 + .heur
      const heurName = packageNames.find((name) =>
        name.endsWith(CONTENT_ENVELOPE_EXTENSION)
      );
      assert(heurName !== undefined);
      const envelope = await readContentEnvelopeFile(
        `${outDirectory}/${heurName}`,
      );
      assertEquals(envelope.meta.contentHash, source.contentHash);
      assertEquals(envelope.snapshot.contentHash, source.contentHash);
      assertEquals(envelope.snapshot.algodata, []);
      assertEquals(envelope.snapshot.payload, source.payload);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
});

Deno.test({
  name: "CLI: --sign-key 写 signature.json，snapshot store 可验签",
  ignore: !fsPermissions,
  permissions: { read: true, write: true },
  fn: async () => {
    const root = await Deno.makeTempDir({ prefix: "heurams-pack-cli-" });
    try {
      const sourceDirectory = `${root}/repo`;
      const outDirectory = `${root}/packages`;
      await writeV2SourceRepo(sourceDirectory, sampleSnapshot());
      const keyPair = await generatePackageKeyPair();
      const keyPath = `${root}/key.txt`;
      await Deno.writeTextFile(keyPath, `${keyPair.privateKey}\n`);

      assertEquals(
        await main([
          "--repo",
          sourceDirectory,
          "--out",
          outDirectory,
          "--sign-key",
          keyPath,
        ]),
        0,
      );

      const packageNames = await readDirNames(outDirectory);
      assertEquals(packageNames.length, 1);
      const target = `${outDirectory}/${packageNames[0]}`;
      assert(
        (await readDirNames(target)).includes(SIGNATURE_FILE_NAME),
        "应写出 signature.json",
      );

      const loaded = await new DenoSnapshotRepoStore(target, {
        verifyPublicKey: keyPair.publicKey,
        requireSignature: true,
      }).load();
      assertEquals(loaded.payload, sampleSnapshot().payload);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
});

Deno.test({
  name: "CLI: 目标目录已存在默认拒绝，--force 覆盖",
  ignore: !fsPermissions,
  permissions: { read: true, write: true },
  fn: async () => {
    const root = await Deno.makeTempDir({ prefix: "heurams-pack-cli-" });
    try {
      const sourceDirectory = `${root}/repo`;
      const outDirectory = `${root}/packages`;
      await writeV2SourceRepo(sourceDirectory, sampleSnapshot());
      const baseArgs = ["--repo", sourceDirectory, "--out", outDirectory];

      assertEquals(await main([...baseArgs, "--include-state"]), 0);
      const packageNames = await readDirNames(outDirectory);
      assertEquals(packageNames.length, 1);
      const target = `${outDirectory}/${packageNames[0]}`;
      assert(
        (await readDirNames(target)).includes(PACKAGE_FILE_NAMES.seed),
        "第一次应写出 seed",
      );

      // 先删一个文件，验证 --force 真的重写；不带 seed 覆盖时旧 seed 应被清掉
      await Deno.remove(`${target}/${PACKAGE_FILE_NAMES.snapshot}`);
      assertEquals(await main(baseArgs), 1);
      assert(
        !(await readDirNames(target)).includes(PACKAGE_FILE_NAMES.snapshot),
        "拒绝时不应写文件",
      );

      assertEquals(await main([...baseArgs, "--force"]), 0);
      assert(
        (await readDirNames(target)).includes(PACKAGE_FILE_NAMES.snapshot),
      );
      assert(
        !(await readDirNames(target)).includes(PACKAGE_FILE_NAMES.seed),
        "强制覆盖后不应残留旧 seed",
      );
      // 覆盖后仍是合法内容包
      await new DenoSnapshotRepoStore(target).load();
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
});

Deno.test({
  name: "CLI: 源仓库不存在时退出码 1",
  ignore: !fsPermissions,
  permissions: { read: true, write: true },
  fn: async () => {
    const root = await Deno.makeTempDir({ prefix: "heurams-pack-cli-" });
    try {
      assertEquals(
        await main([
          "--repo",
          `${root}/does-not-exist`,
          "--out",
          `${root}/packages`,
        ]),
        1,
      );
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
});

// ============================================================================
// CLI：参数（不碰文件系统，不需要权限）
// ============================================================================

Deno.test("CLI: 默认参数指向 build/repo-cngk 与 build/packages", () => {
  const args = parsePackArgs([]);
  assert(
    args.repo.endsWith("/build/repo-cngk"),
    `默认源仓库异常: ${args.repo}`,
  );
  assert(args.out.endsWith("/build/packages"), `默认输出目录异常: ${args.out}`);
  assertEquals(args.force, false);
  assertEquals(args.includeState, false);
  assertEquals(args.version, undefined);
});

Deno.test("CLI: 参数错误退出码 2", async () => {
  assertEquals(await main(["--bogus"]), 2);
  assertEquals(await main(["--repo"]), 2);
  assertEquals(await main(["--version", "  "]), 2);
  assertThrows(
    () => parsePackArgs(["-x"]),
    PackCliUsageError,
    "未知参数",
  );

  // deno task 会把 `--` 分隔符原样传入，CLI 需要容忍
  const withSeparator = parsePackArgs(["--", "--force", "--include-state"]);
  assertEquals(withSeparator.force, true);
  assertEquals(withSeparator.includeState, true);

  const args = parsePackArgs([
    "--repo",
    "/tmp/repo",
    "--out",
    "/tmp/out",
    "--version",
    "0.2.0",
    "--force",
    "--include-state",
  ]);
  assertEquals(args.repo, "/tmp/repo");
  assertEquals(args.out, "/tmp/out");
  assertEquals(args.version, "0.2.0");
  assertEquals(args.force, true);
  assertEquals(args.includeState, true);
});

// ============================================================================
// writePackageDirectory：纯路径/覆盖辅助（需要 fs 权限）
// ============================================================================

Deno.test({
  name: "writePackageDirectory: 返回写出的文件字节数，force 可覆盖",
  ignore: !fsPermissions,
  permissions: { read: true, write: true },
  fn: async () => {
    const root = await Deno.makeTempDir({ prefix: "heurams-pack-write-" });
    try {
      const target = `${root}/pkg`;
      const packed = packRepoSnapshot(sampleSnapshot());

      const written = await writePackageDirectory(target, packed, {
        includeState: true,
      });
      assertEquals(
        written.map((file) => file.name),
        [
          PACKAGE_FILE_NAMES.snapshot,
          PACKAGE_FILE_NAMES.meta,
          PACKAGE_FILE_NAMES.seed,
        ],
      );
      assertEquals(written[0].bytes, packed.snapshotBytes.byteLength);
      assertEquals(written[1].bytes, packed.metaBytes.byteLength);
      assertEquals(
        written[2].bytes,
        encodeAlgodataFile(packed.sourceAlgodata).byteLength,
      );

      // 已存在：默认拒绝；force 允许，且清掉本次不写的旧 seed
      await assertRejects(
        () => writePackageDirectory(target, packed),
        RepoError,
        "已存在",
      );
      const forced = await writePackageDirectory(target, packed, {
        force: true,
      });
      assertEquals(forced.length, 2);
      assert(
        !(await readDirNames(target)).includes(PACKAGE_FILE_NAMES.seed),
        "--force 不带 includeState 时应清掉旧 seed",
      );
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
});
