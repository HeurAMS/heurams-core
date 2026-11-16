/**
 * contentHash / SHA-256 测试
 * @module
 */

import { assert, assertEquals, assertThrows } from "@std/assert";

import { jsonCodec, type JsonValue } from "../core/mod.ts";
import {
  computeRepoContentHash,
  CONTENT_HASH_PREFIX,
  isContentHash,
  sha256Hex,
} from "./content_hash.ts";
import {
  decodeRepoSnapshot,
  encodeRepoSnapshot,
  sealRepoSnapshot,
} from "./snapshot.ts";
import {
  REPO_FORMAT_VERSION,
  RepoError,
  type RepoSnapshot,
  type RepoSnapshotContent,
} from "./types.ts";

const encoder = new TextEncoder();

Deno.test("SHA-256: 标准测试向量", () => {
  assertEquals(
    sha256Hex(encoder.encode("")),
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  );
  assertEquals(
    sha256Hex(encoder.encode("abc")),
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  );
  assertEquals(
    sha256Hex(
      encoder.encode(
        "abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq",
      ),
    ),
    "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1",
  );
});

Deno.test("SHA-256: 与 crypto.subtle 交叉验证", async () => {
  for (
    const text of [
      "",
      "hello",
      "临安春雨初霁",
      "a".repeat(63),
      "a".repeat(64),
      "a".repeat(65),
      'lisp:(string-replace (get payload "content") "/" "")',
    ]
  ) {
    const bytes = encoder.encode(text);
    const expected = new Uint8Array(
      await crypto.subtle.digest("SHA-256", bytes),
    );
    const expectedHex = [...expected].map((byte) =>
      byte.toString(16).padStart(2, "0")
    ).join("");
    assertEquals(sha256Hex(bytes), expectedHex);
  }
});

/** 最小仓库内容（不含 algodata 与 contentHash） */
function minimalContent(
  overrides: Partial<RepoSnapshotContent> = {},
): RepoSnapshotContent {
  return {
    formatVersion: REPO_FORMAT_VERSION,
    manifest: { format_version: 2, title: "测试" },
    typedef: { common: { delimiter: "/" } },
    schedule: { schedule: ["final_review"], routes: { final_review: [] } },
    payload: [
      { ident: "a", data: { content: "A" } },
      { ident: "b", data: { content: "B" } },
    ],
    puzzles: [],
    algodata: [],
    ...overrides,
  };
}

Deno.test("contentHash: 形状与稳定性", () => {
  const first = sealRepoSnapshot(minimalContent());
  assert(isContentHash(first.contentHash));
  assert(first.contentHash.startsWith(CONTENT_HASH_PREFIX));

  // 对象键插入顺序不影响指纹
  const reordered = sealRepoSnapshot(minimalContent({
    manifest: { title: "测试", format_version: 2 },
    typedef: { common: { delimiter: "/" } },
  }));
  assertEquals(reordered.contentHash, first.contentHash);

  // payload 顺序有语义，改顺序必须改指纹
  const reorderedPayload = sealRepoSnapshot(minimalContent({
    payload: [
      { ident: "b", data: { content: "B" } },
      { ident: "a", data: { content: "A" } },
    ],
  }));
  assert(reorderedPayload.contentHash !== first.contentHash);

  // algodata 是可变用户状态，不影响内容指纹
  const withState = sealRepoSnapshot(minimalContent({
    algodata: [["a", { "SM-2": { real_rept: 3 } }]],
  }));
  assertEquals(withState.contentHash, first.contentHash);
});

Deno.test("contentHash: 附带资料只在非空时纳入（老包指纹不变）", () => {
  // 这份内容在材质功能加入前就算过：老包必须得到同一个指纹
  const legacyContent: RepoSnapshotContent = {
    formatVersion: REPO_FORMAT_VERSION,
    manifest: {
      format_version: 2,
      package: "legacy-hash",
      title: "老包",
    },
    typedef: { common: { delimiter: "/" } },
    schedule: { schedule: ["final_review"], routes: { final_review: [] } },
    payload: [{
      ident: "u/001",
      data: { content: "临安/春雨", note: ["陆游"] },
    }],
    puzzles: [],
    algodata: [],
  };
  const legacyHash =
    "sha256:f5e66bdbcaff241dbb2d26e3132e67b79c877321eb4f963704933a49a623d112";

  assertEquals(computeRepoContentHash(legacyContent), legacyHash);
  const legacy = sealRepoSnapshot(legacyContent);
  assertEquals(legacy.contentHash, legacyHash);
  assertEquals("materials" in legacy, false);

  // 显式空 materials = 没有材料：形状与指纹都不变
  const withEmpty = sealRepoSnapshot({ ...legacyContent, materials: {} });
  assertEquals(withEmpty.contentHash, legacyHash);
  assertEquals("materials" in withEmpty, false);

  // 非空 materials 纳入指纹，且稳定
  const materials = {
    "教材.txt": { mime: "text/plain" as const, text: "第一行\n第二行" },
  };
  const withMaterials = sealRepoSnapshot({ ...legacyContent, materials });
  assert(withMaterials.contentHash !== legacyHash);
  assertEquals(
    sealRepoSnapshot(structuredClone({ ...legacyContent, materials }))
      .contentHash,
    withMaterials.contentHash,
  );

  // 材料文本、文件名、meta 都参与指纹
  const changedText = sealRepoSnapshot({
    ...legacyContent,
    materials: {
      "教材.txt": { mime: "text/plain", text: "第一行\n第二行（改）" },
    },
  });
  assert(changedText.contentHash !== withMaterials.contentHash);

  const changedName = sealRepoSnapshot({
    ...legacyContent,
    materials: {
      "课本.txt": { mime: "text/plain", text: "第一行\n第二行" },
    },
  });
  assert(changedName.contentHash !== withMaterials.contentHash);

  const withMeta = sealRepoSnapshot({
    ...legacyContent,
    materials: {
      "教材.txt": {
        mime: "text/plain",
        text: "第一行\n第二行",
        meta: { label: "重点" },
      },
    },
  });
  assert(withMeta.contentHash !== withMaterials.contentHash);
});

Deno.test("contentHash: 内容改动可被检测", () => {
  const snapshot = sealRepoSnapshot(minimalContent());
  const changed = computeRepoContentHash(minimalContent({
    typedef: { common: { delimiter: "|" } },
  }));
  assert(changed !== snapshot.contentHash);
});

Deno.test("RepoSnapshot: encode/decode 校验指纹，篡改会被拒绝", () => {
  const snapshot = sealRepoSnapshot(minimalContent());
  const bytes = encodeRepoSnapshot(snapshot);
  assertEquals(decodeRepoSnapshot(bytes), snapshot);

  // 绕过 encode 的校验，直接伪造一份"内容改了但指纹没改"的 JSON
  const tampered: RepoSnapshot = {
    ...snapshot,
    payload: [
      { ident: "a", data: { content: "被改过的内容" } },
      { ident: "b", data: { content: "B" } },
    ],
  };
  const tamperedBytes = jsonCodec.encode(tampered as JsonValue);
  assertThrows(
    () => decodeRepoSnapshot(tamperedBytes),
    RepoError,
    "contentHash",
  );

  // 重新盖指纹后就是合法快照
  assertEquals(
    decodeRepoSnapshot(
      encodeRepoSnapshot(sealRepoSnapshot(tampered)),
    ),
    sealRepoSnapshot(tampered),
  );
});

Deno.test("contentHash: 非有限数字与特殊值也能稳定编码", () => {
  const withSpecial = minimalContent({
    typedef: {
      values: {
        inf: Number.POSITIVE_INFINITY,
        nan: Number.NaN,
        negZero: -0,
      },
    },
  });
  const first = sealRepoSnapshot(withSpecial);
  const second = sealRepoSnapshot(structuredClone(withSpecial));
  assertEquals(first.contentHash, second.contentHash);
  assert(isContentHash(first.contentHash));
});
