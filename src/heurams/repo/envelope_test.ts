/**
 * 单文件内容包（`.heur` envelope）纯逻辑测试
 *
 * 全部是内存操作（不碰 fs / 网络）；唯一的外部依赖是 WebCrypto（Ed25519 签名）。
 * 夹具照搬 `repo/pack_test.ts` 的合成 v2 快照，保证 envelope 与内容包语义一致。
 * @module
 */

import {
  assert,
  assertEquals,
  assertFalse,
  assertRejects,
  assertThrows,
} from "@std/assert";

import {
  assertContentEnvelope,
  CONTENT_ENVELOPE_EXTENSION,
  CONTENT_ENVELOPE_FORMAT,
  CONTENT_ENVELOPE_MAGIC,
  CONTENT_ENVELOPE_VERSION,
  type ContentEnvelope,
  createContentEnvelope,
  decodeContentEnvelope,
  decodeContentEnvelopeFile,
  DEFAULT_MAX_UNCOMPRESSED_BYTES,
  encodeContentEnvelope,
  encodeContentEnvelopeFile,
  ENVELOPE_HEADER_BYTES,
  verifyContentEnvelopeSignature,
} from "./envelope.ts";
import type { PackageMeta } from "./pack.ts";
import { fetchRemoteEnvelope } from "./remote.ts";
import { generatePackageKeyPair, signPackage } from "./signature.ts";
import { sealRepoSnapshot } from "./snapshot.ts";
import {
  type AlgodataEntry,
  REPO_FORMAT_VERSION,
  RepoError,
  type RepoSnapshot,
  type RepoSnapshotContent,
} from "./types.ts";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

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
      title: "envelope 测试仓库",
      author: "tester",
      desc: "repo/envelope_test.ts 的合成仓库",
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

/** 合成内容快照（已盖 contentHash） */
function sampleSnapshot(
  overrides: Partial<RepoSnapshotContent> = {},
): RepoSnapshot {
  return sealRepoSnapshot(sampleContent(overrides));
}

/** 合成包元数据，默认与快照一致 */
function sampleMeta(
  snapshot: RepoSnapshot,
  overrides: Partial<PackageMeta> = {},
): PackageMeta {
  return {
    formatVersion: REPO_FORMAT_VERSION,
    package: "pkg-envelope",
    version: "1.2.3",
    contentHash: snapshot.contentHash,
    ...overrides,
  };
}

/** 一条用户状态（内容包必须拒绝它） */
function sampleUserAlgodata(): AlgodataEntry[] {
  return [["u/001", { "SM-2": { real_rept: 1, interval: 6 } }]];
}

/** 模块级密钥对与有效签名：只读复用，测试内不修改 */
const keyPair = await generatePackageKeyPair();
const baseSnapshot = sampleSnapshot();
const validSignature = await signPackage(
  baseSnapshot.contentHash,
  keyPair.privateKey,
);

/** 改写 base64url 中间一个字符（末尾字符可能含填充位，改了不改变字节） */
function tamperBase64Url(value: string): string {
  const index = 10;
  const replacement = value[index] === "A" ? "B" : "A";
  return `${value.slice(0, index)}${replacement}${value.slice(index + 1)}`;
}

// ============================================================================
// 常量 / 构造
// ============================================================================

Deno.test("常量: magic 是 UTF-8 HEURAMS\\0，文件头 9 字节，版本 1", () => {
  assertEquals(CONTENT_ENVELOPE_MAGIC, textEncoder.encode("HEURAMS\0"));
  assertEquals(CONTENT_ENVELOPE_MAGIC.length, 8);
  assertEquals(ENVELOPE_HEADER_BYTES, 9);
  assertEquals(CONTENT_ENVELOPE_VERSION, 1);
  assertEquals(CONTENT_ENVELOPE_FORMAT, "heurams-package");
  assertEquals(CONTENT_ENVELOPE_EXTENSION, ".heur");
  assertEquals(DEFAULT_MAX_UNCOMPRESSED_BYTES, 64 * 1024 * 1024);
});

Deno.test("create: 组装 format/formatVersion/meta/snapshot，不修改入参", () => {
  const snapshot = sampleSnapshot();
  const meta = sampleMeta(snapshot);
  const metaBefore = structuredClone(meta);
  const snapshotBefore = structuredClone(snapshot);

  const envelope = createContentEnvelope(meta, snapshot);

  assertEquals(envelope.format, CONTENT_ENVELOPE_FORMAT);
  assertEquals(envelope.formatVersion, CONTENT_ENVELOPE_VERSION);
  assertEquals(envelope.meta, meta);
  assertEquals(envelope.snapshot, snapshot);
  assertEquals("signature" in envelope, false);
  // 入参不能被修改
  assertEquals(meta, metaBefore);
  assertEquals(snapshot, snapshotBefore);
});

Deno.test("create: 规范化 meta 字段顺序并能原样随签名传入", () => {
  const snapshot = sampleSnapshot();
  const envelope = createContentEnvelope(
    // 故意乱序 + 带首尾空白，规范化后必须与 manifest.package 一致
    {
      version: "1.2.3",
      contentHash: snapshot.contentHash,
      formatVersion: REPO_FORMAT_VERSION,
      package: "  pkg-envelope  ",
    },
    snapshot,
    validSignature,
  );

  assertEquals(envelope.meta.package, "pkg-envelope");
  assertEquals(envelope.signature, validSignature);
  // 字段顺序固定：format → formatVersion → meta(formatVersion/package/version/contentHash)
  const text = textDecoder.decode(encodeContentEnvelope(envelope));
  assert(
    text.startsWith(
      '{"format":"heurams-package","formatVersion":1,"meta":{"formatVersion":2,"package":"pkg-envelope","version":"1.2.3","contentHash":"',
    ),
    `envelope 字段顺序不稳定: ${text.slice(0, 120)}`,
  );
});

Deno.test("create: meta.contentHash 与 snapshot.contentHash 不一致时拒绝", () => {
  const snapshot = sampleSnapshot();
  const meta = sampleMeta(snapshot, {
    contentHash: `sha256:${"b".repeat(64)}`,
  });
  assertThrows(
    () => createContentEnvelope(meta, snapshot),
    RepoError,
    "contentHash",
  );
});

Deno.test("create: meta.package 与 manifest.package 不一致时拒绝", () => {
  const snapshot = sampleSnapshot();
  const meta = sampleMeta(snapshot, { package: "other-pkg" });
  assertThrows(
    () => createContentEnvelope(meta, snapshot),
    RepoError,
    "manifest.package",
  );
});

Deno.test("create: snapshot.algodata 非空时拒绝（内容与用户状态分离）", () => {
  const snapshot = sampleSnapshot({ algodata: sampleUserAlgodata() });
  assertThrows(
    () => createContentEnvelope(sampleMeta(snapshot), snapshot),
    RepoError,
    "algodata",
  );
});

Deno.test("create: 非法 meta / 非法签名结构被拒绝", () => {
  const snapshot = sampleSnapshot();
  assertThrows(
    () =>
      createContentEnvelope(
        sampleMeta(snapshot, { version: "   " }),
        snapshot,
      ),
    RepoError,
    "version",
  );
  assertThrows(
    () =>
      createContentEnvelope(sampleMeta(snapshot), snapshot, {
        algorithm: "Ed25519",
        publicKey: "A",
        signature: "A",
      }),
    RepoError,
    "publicKey",
  );
});

// ============================================================================
// assertContentEnvelope
// ============================================================================

Deno.test("assert: 拒绝未知顶层字段（避免未来版本静默丢字段）", () => {
  const envelope = createContentEnvelope(
    sampleMeta(baseSnapshot),
    baseSnapshot,
  );
  const tampered: unknown = { ...envelope, extraField: true };
  assertThrows(
    () => assertContentEnvelope(tampered),
    RepoError,
    "未知顶层字段",
  );
});

Deno.test("assert: 拒绝错误的 format / formatVersion / 非对象", () => {
  const envelope = createContentEnvelope(
    sampleMeta(baseSnapshot),
    baseSnapshot,
  );
  assertThrows(
    () => assertContentEnvelope({ ...envelope, format: "zip" }),
    RepoError,
    "格式非法",
  );
  assertThrows(
    () => assertContentEnvelope({ ...envelope, formatVersion: 2 }),
    RepoError,
    "格式版本",
  );
  assertThrows(() => assertContentEnvelope("not-envelope"), RepoError);
  assertThrows(() => assertContentEnvelope(null), RepoError);
});

Deno.test("assert: 拒绝签名结构非法", () => {
  const envelope = createContentEnvelope(
    sampleMeta(baseSnapshot),
    baseSnapshot,
  );
  assertThrows(
    () =>
      assertContentEnvelope({
        ...envelope,
        signature: { algorithm: "RSA", publicKey: "A", signature: "B" },
      }),
    RepoError,
    "算法",
  );
});

Deno.test("assert: 拒绝 contentHash 一致但 algodata 非空的 envelope", () => {
  const snapshot = sampleSnapshot({ algodata: sampleUserAlgodata() });
  const envelope = {
    format: CONTENT_ENVELOPE_FORMAT,
    formatVersion: CONTENT_ENVELOPE_VERSION,
    meta: sampleMeta(snapshot),
    snapshot,
  };
  assertThrows(
    () => assertContentEnvelope(envelope),
    RepoError,
    "algodata",
  );
});

// ============================================================================
// 编码 / 解码（未压缩 JSON）
// ============================================================================

Deno.test("encode: 同一 envelope 字节确定，且不修改入参", () => {
  const envelope = createContentEnvelope(
    sampleMeta(baseSnapshot),
    baseSnapshot,
    validSignature,
  );
  const before = structuredClone(envelope);

  const first = encodeContentEnvelope(envelope);
  const second = encodeContentEnvelope(envelope);
  assertEquals(first, second);
  assertEquals(envelope, before);

  // 两次独立构造的等价 envelope 也必须编码出相同字节
  const again = createContentEnvelope(
    sampleMeta(baseSnapshot),
    baseSnapshot,
    validSignature,
  );
  assertEquals(encodeContentEnvelope(again), first);
});

Deno.test("decode: encode → decode roundtrip 保持 deep equal", () => {
  const envelope = createContentEnvelope(
    sampleMeta(baseSnapshot),
    baseSnapshot,
    validSignature,
  );
  const decoded = decodeContentEnvelope(encodeContentEnvelope(envelope));
  assertEquals(decoded, envelope);
  assertEquals(decoded.snapshot.contentHash, baseSnapshot.contentHash);
});

Deno.test("decode: 非法 JSON / 非对象 JSON / 一致性破坏都拒绝", () => {
  assertThrows(
    () => decodeContentEnvelope(textEncoder.encode("{not json")),
    RepoError,
    "JSON",
  );
  assertThrows(
    () => decodeContentEnvelope(textEncoder.encode("[]")),
    RepoError,
    "对象",
  );

  const envelope = createContentEnvelope(
    sampleMeta(baseSnapshot),
    baseSnapshot,
  );
  const tampered: ContentEnvelope = structuredClone(envelope);
  tampered.meta = {
    ...tampered.meta,
    contentHash: `sha256:${"c".repeat(64)}`,
  };
  assertThrows(
    () => decodeContentEnvelope(textEncoder.encode(JSON.stringify(tampered))),
    RepoError,
    "contentHash",
  );
});

// ============================================================================
// 文件格式（头 + gzip）
// ============================================================================

Deno.test("file: 9 字节头 + gzip，roundtrip 还原同一 envelope", async () => {
  const envelope = createContentEnvelope(
    sampleMeta(baseSnapshot),
    baseSnapshot,
    validSignature,
  );
  const bytes = await encodeContentEnvelopeFile(envelope);

  assert(bytes.byteLength > ENVELOPE_HEADER_BYTES);
  assertEquals(
    bytes.subarray(0, CONTENT_ENVELOPE_MAGIC.length),
    CONTENT_ENVELOPE_MAGIC,
  );
  assertEquals(bytes[CONTENT_ENVELOPE_MAGIC.length], CONTENT_ENVELOPE_VERSION);

  const decoded = await decodeContentEnvelopeFile(bytes);
  assertEquals(decoded, envelope);
  // 解出来的内容快照仍然是合法的 RepoSnapshot
  assertEquals(decoded.snapshot.algodata, []);
});

Deno.test("file: 文件编码确定（同一 envelope 两次编码相同）", async () => {
  const envelope = createContentEnvelope(
    sampleMeta(baseSnapshot),
    baseSnapshot,
  );
  const first = await encodeContentEnvelopeFile(envelope);
  const second = await encodeContentEnvelopeFile(envelope);
  assertEquals(first, second);
});

Deno.test("file: 坏 magic / 未知版本 / 截断都抛 RepoError", async () => {
  const bytes = await encodeContentEnvelopeFile(
    createContentEnvelope(sampleMeta(baseSnapshot), baseSnapshot),
  );

  const badMagic = Uint8Array.from(bytes);
  badMagic[0] = 0;
  await assertRejects(
    () => decodeContentEnvelopeFile(badMagic),
    RepoError,
    "magic",
  );

  const badVersion = Uint8Array.from(bytes);
  badVersion[CONTENT_ENVELOPE_MAGIC.length] = 2;
  await assertRejects(
    () => decodeContentEnvelopeFile(badVersion),
    RepoError,
    "版本",
  );

  // 连文件头都不完整
  await assertRejects(
    () => decodeContentEnvelopeFile(bytes.subarray(0, 4)),
    RepoError,
    "截断",
  );
  // 只有文件头、没有 gzip 数据
  await assertRejects(
    () => decodeContentEnvelopeFile(bytes.subarray(0, ENVELOPE_HEADER_BYTES)),
    RepoError,
  );
  // 文件头之后是垃圾字节（不是 gzip）
  const garbage = new Uint8Array(ENVELOPE_HEADER_BYTES + 4);
  garbage.set(CONTENT_ENVELOPE_MAGIC, 0);
  garbage[CONTENT_ENVELOPE_MAGIC.length] = CONTENT_ENVELOPE_VERSION;
  garbage.set([0xde, 0xad, 0xbe, 0xef], ENVELOPE_HEADER_BYTES);
  await assertRejects(() => decodeContentEnvelopeFile(garbage), RepoError);
});

Deno.test("file: 解压输出超过 maxUncompressedBytes 立即拒绝（gzip bomb 防护）", async () => {
  const envelope = createContentEnvelope(
    sampleMeta(baseSnapshot),
    baseSnapshot,
  );
  const bytes = await encodeContentEnvelopeFile(envelope);
  const payloadBytes = encodeContentEnvelope(envelope).byteLength;

  // 恰好等于上限：放行
  const decoded = await decodeContentEnvelopeFile(bytes, {
    maxUncompressedBytes: payloadBytes,
  });
  assertEquals(decoded, envelope);

  // 比上限少 1 字节：必须拒绝
  await assertRejects(
    () =>
      decodeContentEnvelopeFile(bytes, {
        maxUncompressedBytes: payloadBytes - 1,
      }),
    RepoError,
    "大小上限",
  );
});

Deno.test("file: maxUncompressedBytes 必须是正数（编码/解码都校验）", async () => {
  const envelope = createContentEnvelope(
    sampleMeta(baseSnapshot),
    baseSnapshot,
  );
  const bytes = await encodeContentEnvelopeFile(envelope);
  for (const invalid of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    await assertRejects(
      () =>
        decodeContentEnvelopeFile(bytes, {
          maxUncompressedBytes: invalid,
        }),
      RepoError,
      "maxUncompressedBytes",
    );
    await assertRejects(
      () =>
        encodeContentEnvelopeFile(envelope, {
          maxUncompressedBytes: invalid,
        }),
      RepoError,
      "maxUncompressedBytes",
    );
  }
});

// ============================================================================
// 签名
// ============================================================================

Deno.test("signature: 有签名验签通过，无签名返回 false", async () => {
  const signed = createContentEnvelope(
    sampleMeta(baseSnapshot),
    baseSnapshot,
    validSignature,
  );
  const unsigned = createContentEnvelope(
    sampleMeta(baseSnapshot),
    baseSnapshot,
  );

  assert(await verifyContentEnvelopeSignature(signed));
  assertFalse(await verifyContentEnvelopeSignature(unsigned));
});

Deno.test("signature: 篡改签名/公钥后验签失败", async () => {
  const signed = createContentEnvelope(
    sampleMeta(baseSnapshot),
    baseSnapshot,
    validSignature,
  );

  const badSignature: ContentEnvelope = structuredClone(signed);
  badSignature.signature = {
    ...validSignature,
    signature: tamperBase64Url(validSignature.signature),
  };
  assertFalse(await verifyContentEnvelopeSignature(badSignature));

  const otherKeyPair = await generatePackageKeyPair();
  const wrongKey: ContentEnvelope = structuredClone(signed);
  wrongKey.signature = { ...validSignature, publicKey: otherKeyPair.publicKey };
  assertFalse(await verifyContentEnvelopeSignature(wrongKey));
});

Deno.test("envelope: fetchRemoteEnvelope 直接加载 .heur（mock fetch）", async () => {
  const snapshot = sampleSnapshot();
  const envelope = createContentEnvelope(sampleMeta(snapshot), snapshot);
  const fileBytes = await encodeContentEnvelopeFile(envelope);
  const remote = await fetchRemoteEnvelope("https://example.com/pkg.heur", {
    fetch: (input) => {
      assertEquals(String(input), "https://example.com/pkg.heur");
      return Promise.resolve(
        new Response(fileBytes as unknown as BodyInit, { status: 200 }),
      );
    },
  });
  assertEquals(remote.meta.contentHash, snapshot.contentHash);
  assertEquals(remote.snapshot.payload, snapshot.payload);
});

Deno.test("envelope: fetchRemoteEnvelope verify=true 拒绝无签名", async () => {
  const snapshot = sampleSnapshot();
  const envelope = createContentEnvelope(sampleMeta(snapshot), snapshot);
  const fileBytes = await encodeContentEnvelopeFile(envelope);
  await assertRejects(
    () =>
      fetchRemoteEnvelope("https://example.com/pkg.heur", {
        fetch: () =>
          Promise.resolve(
            new Response(fileBytes as unknown as BodyInit, { status: 200 }),
          ),
        verify: true,
      }),
    RepoError,
    "签名",
  );
});
