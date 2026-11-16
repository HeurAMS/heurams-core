/**
 * 附带资料（materials）模型与引用解析测试
 *
 * 覆盖：mime/材料名、引用三种写法、区间语义（中文/emoji/CRLF/跨行）、
 * offset 计算、越界/缺材料容错、materialIndex、v2 往返、快照/内容包携带。
 * @module
 */

import { assert, assertEquals, assertThrows } from "@std/assert";

import {
  isValidMaterialName,
  MATERIAL_MAX_FILE_BYTES,
  materialIndexFromSnapshot,
  materialLines,
  materialLineStarts,
  materialMimeByName,
  materialOffsetOfPoint,
  materialPointAtOffset,
  materialTextByteSize,
  parseMaterialFile,
  parseMaterialRange,
  parseMaterialRefValue,
  resolveMaterialRefs,
  resolveMaterialRefValue,
  validateMaterialsMap,
} from "./materials.ts";
import {
  createContentEnvelope,
  decodeContentEnvelope,
  encodeContentEnvelope,
} from "./envelope.ts";
import { snapshotFromV2Texts } from "./from_v2.ts";
import { packRepoSnapshot } from "./pack.ts";
import {
  decodeRepoSnapshot,
  encodeRepoSnapshot,
  sealRepoSnapshot,
} from "./snapshot.ts";
import { v2FilesFromSnapshot } from "./to_v2.ts";
import {
  REPO_FORMAT_VERSION,
  RepoError,
  type RepoSnapshot,
  type RepoSnapshotContent,
} from "./types.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** 一份带 materials 与各种 ref 写法的仓库内容 */
function materialContent(
  overrides: Partial<RepoSnapshotContent> = {},
): RepoSnapshotContent {
  return {
    formatVersion: REPO_FORMAT_VERSION,
    manifest: {
      format_version: REPO_FORMAT_VERSION,
      package: "materials-test",
      version: "1.0.0",
      title: "资料测试",
    },
    typedef: { common: { delimiter: "/" } },
    schedule: { schedule: ["recognition"], routes: { recognition: [] } },
    payload: [
      {
        ident: "u/001",
        data: { content: "临安", ref: "[1:1~1:3]@教材.txt" },
      },
      {
        ident: "u/002",
        data: {
          content: "世味",
          ref: {
            material: "笔记.md",
            ranges: ["2:1~2:3"],
            meta: { label: "重点" },
          },
        },
      },
      { ident: "u/003", data: { content: "无引用" } },
      {
        ident: "u/004",
        data: { content: "坏引用", ref: "[99:1~99:2]@教材.txt" },
      },
      {
        ident: "u/005",
        data: { content: "缺材料", ref: "[1:1~1:2]@缺失.txt" },
      },
    ],
    puzzles: [],
    algodata: [],
    materials: {
      "教材.txt": { mime: "text/plain", text: "第一行\n第二行\n第三行" },
      "笔记.md": { mime: "text/markdown", text: "# 标题\n正文内容" },
    },
    ...overrides,
  };
}

/** 去掉 materials 的内容（模拟老内容包） */
function withoutMaterials(
  content: RepoSnapshotContent,
): RepoSnapshotContent {
  const copy: RepoSnapshotContent = { ...content };
  delete copy.materials;
  return copy;
}

function v2Texts(snapshot: RepoSnapshot) {
  const files = v2FilesFromSnapshot(snapshot);
  return {
    manifest: files.manifest,
    typedef: files.typedef,
    schedule: files.schedule,
    payload: files.payload,
    algodata: files.algodata,
    puzzles: Object.entries(files.puzzles).map(([name, source]) => ({
      name,
      source,
    })),
  };
}

// ============================================================================
// mime / 材料名 / 条目校验
// ============================================================================

Deno.test("materials: mime 由扩展名决定", () => {
  assertEquals(materialMimeByName("教材.txt"), "text/plain");
  assertEquals(materialMimeByName("笔记.md"), "text/markdown");
  assertEquals(materialMimeByName("a.MD"), "text/markdown");
  assertEquals(materialMimeByName("a.TXT"), "text/plain");
  assertEquals(materialMimeByName("a.png"), null);
  assertEquals(materialMimeByName("教材"), null);
});

Deno.test("materials: 材料名校验（禁止引用分隔符/路径字符）", () => {
  for (const name of ["教材.txt", "笔记.md", "a b.txt", "a-b_c.md"]) {
    assert(isValidMaterialName(name), "应合法: " + name);
  }
  for (
    const name of [
      "",
      "教材",
      "a.png",
      "a@b.txt",
      "a＠b.txt",
      "a,b.txt",
      "a~b.txt",
      "a[b].txt",
      "a/b.txt",
      "a\\b.txt",
      " 教材.txt",
      "教材.txt ",
      ".md",
      "..",
    ]
  ) {
    assert(!isValidMaterialName(name), "应非法: " + JSON.stringify(name));
  }
});

Deno.test("materials: parseMaterialFile 校验 mime/text/meta/大小", () => {
  assertEquals(parseMaterialFile({ mime: "text/plain", text: "abc" }), {
    mime: "text/plain",
    text: "abc",
  });
  assertEquals(
    parseMaterialFile({
      mime: "text/markdown",
      text: "# t",
      meta: { label: "重点" },
    }),
    { mime: "text/markdown", text: "# t", meta: { label: "重点" } },
  );

  assertThrows(
    () => parseMaterialFile({ mime: "text/html", text: "x" }),
    RepoError,
    "mime",
  );
  assertThrows(
    () => parseMaterialFile({ mime: "text/plain", text: 1 }),
    RepoError,
    "text",
  );
  assertThrows(
    () => parseMaterialFile({ mime: "text/plain", text: "x", meta: [] }),
    RepoError,
    "meta",
  );
  assertThrows(() => parseMaterialFile("text/plain"), RepoError);
  assertThrows(
    () =>
      parseMaterialFile({
        mime: "text/plain",
        text: "a".repeat(MATERIAL_MAX_FILE_BYTES + 1),
      }),
    RepoError,
    "上限",
  );
});

Deno.test("materials: validateMaterialsMap 校验扩展名/大小/总大小", () => {
  const valid = validateMaterialsMap({
    "教材.txt": { mime: "text/plain", text: "中文" },
    "笔记.md": { mime: "text/markdown", text: "# 标题" },
  });
  assertEquals(Object.keys(valid).sort(), ["教材.txt", "笔记.md"]);
  assertEquals(valid["教材.txt"].mime, "text/plain");
  assertEquals(materialTextByteSize("中文"), encoder.encode("中文").byteLength);

  // mime 与扩展名不符
  assertThrows(
    () =>
      validateMaterialsMap({
        "教材.txt": { mime: "text/markdown", text: "x" },
      }),
    RepoError,
    "扩展名",
  );
  // 非法材料名
  assertThrows(
    () => validateMaterialsMap({ "教材": { mime: "text/plain", text: "x" } }),
    RepoError,
    "材料名",
  );
  // 非对象
  assertThrows(() => validateMaterialsMap([]), RepoError);
  assertThrows(() => validateMaterialsMap(null), RepoError);

  // 总大小超限：9 × 2 MiB = 18 MiB > 16 MiB
  const big: Record<string, { mime: "text/plain"; text: string }> = {};
  for (let index = 0; index < 9; index += 1) {
    big["m" + index + ".txt"] = {
      mime: "text/plain",
      text: "a".repeat(MATERIAL_MAX_FILE_BYTES),
    };
  }
  assertThrows(() => validateMaterialsMap(big), RepoError, "总大小");
});

// ============================================================================
// 引用解析
// ============================================================================

Deno.test("materials: 字符串 ref（单材料多区间 / 全角＠）", () => {
  assertEquals(parseMaterialRefValue("[1:1~2:3,4:2~4:5]@教材.txt"), [{
    material: "教材.txt",
    ranges: ["1:1~2:3", "4:2~4:5"],
  }]);
  assertEquals(parseMaterialRefValue("[ 1:1~1:2 ]＠笔记.md"), [{
    material: "笔记.md",
    ranges: ["1:1~1:2"],
  }]);
  // 首尾空白容错
  assertEquals(parseMaterialRefValue("  [1:1~1:2]@a.txt  "), [{
    material: "a.txt",
    ranges: ["1:1~1:2"],
  }]);
});

Deno.test("materials: 数组 / 对象形式（meta）", () => {
  assertEquals(
    parseMaterialRefValue([
      "[1:1~1:2]@教材.txt",
      { material: "笔记.md", ranges: "2:1~2:3" },
      {
        material: "笔记.md",
        ranges: ["3:1~3:2"],
        meta: { label: "重点" },
      },
    ]),
    [
      { material: "教材.txt", ranges: ["1:1~1:2"] },
      { material: "笔记.md", ranges: ["2:1~2:3"] },
      { material: "笔记.md", ranges: ["3:1~3:2"], meta: { label: "重点" } },
    ],
  );
});

Deno.test("materials: 非法 ref 形状被拒绝", () => {
  const invalid: unknown[] = [
    42,
    null,
    {},
    [],
    "教材.txt",
    "[1:1~1:2]教材.txt",
    "[]@教材.txt",
    "[1:1~1:2]@教材",
    "[1:1~1:2]@教材.png",
    "[1:1~1:2]@a@b.txt",
    ["[1:1~1:2]@教材.txt", 42],
    { material: 1, ranges: ["1:1~1:2"] },
    { material: "教材.txt" },
    { material: "教材.txt", ranges: [] },
    { material: "教材.txt", ranges: [1] },
    { material: "教材.txt", ranges: ["1:1~1:2"], meta: [] },
  ];
  for (const value of invalid) {
    assertThrows(
      () => parseMaterialRefValue(value),
      RepoError,
      undefined,
      "应拒绝: " + JSON.stringify(value),
    );
  }
});

// ============================================================================
// 区间语义 / offset
// ============================================================================

Deno.test("materials: 区间半开、UTF-16 列（中文/emoji）、跨行", () => {
  const text = "临安😀雨\n世味\n";
  assertEquals(materialLines(text), ["临安😀雨", "世味", ""]);
  assertEquals(materialLineStarts(text), [0, 6, 9]);

  const emoji = parseMaterialRange("1:3~1:5", text);
  assertEquals(emoji, {
    start: { line: 1, column: 3 },
    end: { line: 1, column: 5 },
    startOffset: 2,
    endOffset: 4,
  });
  assertEquals(text.slice(emoji.startOffset, emoji.endOffset), "😀");

  const crossLine = parseMaterialRange("1:5~2:2", text);
  assertEquals(crossLine.startOffset, 4);
  assertEquals(crossLine.endOffset, 7);
  assertEquals(
    text.slice(crossLine.startOffset, crossLine.endOffset),
    "雨\n世",
  );
});

Deno.test("materials: 兼容 CRLF（行内容不含 \\r）", () => {
  const text = "ab\r\ncd";
  assertEquals(materialLines(text), ["ab", "cd"]);
  assertEquals(materialLineStarts(text), [0, 4]);
  const range = parseMaterialRange("2:1~2:2", text);
  assertEquals(text.slice(range.startOffset, range.endOffset), "c");
  const cross = parseMaterialRange("1:2~2:1", text);
  assertEquals(text.slice(cross.startOffset, cross.endOffset), "b\r\n");
});

Deno.test("materials: 行列 ↔ offset 往返", () => {
  const text = "临安😀雨\n世味\n";
  assertEquals(materialOffsetOfPoint(text, { line: 1, column: 1 }), 0);
  assertEquals(materialOffsetOfPoint(text, { line: 2, column: 2 }), 7);
  assertEquals(materialPointAtOffset(text, 7), { line: 2, column: 2 });
  assertEquals(materialPointAtOffset(text, 0), { line: 1, column: 1 });
  assertEquals(materialPointAtOffset(text, text.length), {
    line: 3,
    column: 1,
  });
  assertThrows(
    () => materialOffsetOfPoint(text, { line: 4, column: 1 }),
    RepoError,
    "越界",
  );
  assertThrows(
    () => materialOffsetOfPoint(text, { line: 1, column: 7 }),
    RepoError,
    "越界",
  );
  assertThrows(() => materialPointAtOffset(text, -1), RepoError, "越界");
});

Deno.test("materials: 越界/空区间/格式非法被拒绝", () => {
  const text = "第一行\n第二行";
  const invalid = [
    "1:1~1:1",
    "0:1~1:1",
    "1:0~1:2",
    "4:1~4:2",
    "1:1~3:1",
    "1:1~2:9",
    "abc",
    "1:1-2:2",
  ];
  for (const range of invalid) {
    assertThrows(
      () => parseMaterialRange(range, text),
      RepoError,
      undefined,
      "应拒绝: " + range,
    );
  }
  assertThrows(
    () => parseMaterialRange("1:1~1:1", text),
    RepoError,
    "区间为空",
  );
});

Deno.test("materials: resolveMaterialRefs 计算 offset、缺材料/坏区间跳过", () => {
  const materials = {
    "教材.txt": { mime: "text/plain" as const, text: "第一行\n第二行\n第三行" },
    "笔记.md": { mime: "text/markdown" as const, text: "# 标题\n正文内容" },
  };
  const specs = parseMaterialRefValue(
    "[1:1~1:2,3:1~3:2]@教材.txt",
  );
  const resolved = resolveMaterialRefs(specs, materials);
  assertEquals(resolved.warnings, []);
  assertEquals(resolved.refs.length, 1);
  const ref = resolved.refs[0];
  assertEquals(ref.material, "教材.txt");
  assertEquals(ref.ranges.length, 2);
  assertEquals(
    materials["教材.txt"].text.slice(
      ref.ranges[1].startOffset,
      ref.ranges[1].endOffset,
    ),
    "第",
  );

  // 缺材料
  const missing = resolveMaterialRefValue("[1:1~1:2]@缺失.txt", materials);
  assertEquals(missing.refs, []);
  assertEquals(missing.warnings.length, 1);
  assert(missing.warnings[0].includes("材料不存在"));

  // 一条 ref 里混了坏区间：好的保留、坏的写 warning
  const mixed = resolveMaterialRefValue(
    "[99:1~99:2,1:1~1:2]@教材.txt",
    materials,
  );
  assertEquals(mixed.refs.length, 1);
  assertEquals(mixed.refs[0].ranges.length, 1);
  assertEquals(mixed.warnings.length, 1);

  // 所有区间都坏 → 整条 ref 跳过
  const allBad = resolveMaterialRefValue("[1:9~1:10]@教材.txt", materials);
  assertEquals(allBad.refs, []);
  assertEquals(allBad.warnings.length, 1);

  // 形状非法 → 容错为空 + warning
  const badShape = resolveMaterialRefValue(42, materials);
  assertEquals(badShape.refs, []);
  assertEquals(badShape.warnings.length, 1);
});

// ============================================================================
// materialIndex
// ============================================================================

Deno.test("materials: materialIndex 列出材料/有效 refs 并跳过坏引用", () => {
  const repo = sealRepoSnapshot(materialContent());
  const index = materialIndexFromSnapshot(repo);

  assertEquals(index.materials.map((entry) => entry.name), [
    "教材.txt",
    "笔记.md",
  ]);
  assertEquals(index.materials[0], {
    name: "教材.txt",
    mime: "text/plain",
    size: materialTextByteSize("第一行\n第二行\n第三行"),
  });
  assertEquals(index.materials[1].mime, "text/markdown");

  // 只有有效 refs 的单元进 units（u/004 越界、u/005 缺材料被跳过）
  assertEquals(index.units.map((unit) => unit.ident), ["u/001", "u/002"]);
  assertEquals(index.units[0].refs[0].ranges[0], {
    start: { line: 1, column: 1 },
    end: { line: 1, column: 3 },
    startOffset: 0,
    endOffset: 2,
  });
  assertEquals(index.units[1].refs[0].meta, { label: "重点" });

  assertEquals(index.warnings.length, 2);
  assert(index.warnings[0].startsWith("unit u/004"));
  assert(index.warnings[1].includes("材料不存在"));

  // 输出可 JSON 序列化（Dart 侧直接 JSON.parse）
  const roundtrip = JSON.parse(JSON.stringify(index));
  assertEquals(roundtrip, index);
});

Deno.test("materials: 无 materials 的仓库 materialIndex 为空", () => {
  const legacy = sealRepoSnapshot(withoutMaterials(materialContent({
    payload: [{ ident: "u/001", data: { content: "无引用" } }],
  })));
  assertEquals(materialIndexFromSnapshot(legacy), {
    materials: [],
    units: [],
    warnings: [],
  });
});

// ============================================================================
// RepoSnapshot / contentHash
// ============================================================================

Deno.test("materials: RepoSnapshot 编解码携带 materials", () => {
  const repo = sealRepoSnapshot(materialContent());
  const bytes = encodeRepoSnapshot(repo);
  assertEquals(decodeRepoSnapshot(bytes), repo);
  assert(decoder.decode(bytes).includes("教材.txt"));
  assertEquals(repo.materials?.["笔记.md"].mime, "text/markdown");
});

Deno.test("materials: 空 materials 不改变快照形状与内容", () => {
  const legacy = sealRepoSnapshot(withoutMaterials(materialContent()));
  const withEmpty = sealRepoSnapshot(materialContent({ materials: {} }));
  assertEquals(withEmpty, legacy);
  assertEquals("materials" in withEmpty, false);
});

// ============================================================================
// from_v2 / to_v2 往返
// ============================================================================

Deno.test("materials: v2 源文件往返（文本 / mime 由扩展名决定）", () => {
  const snapshot = sealRepoSnapshot(materialContent());
  const files = v2FilesFromSnapshot(snapshot);
  assertEquals(files.materials, {
    "教材.txt": "第一行\n第二行\n第三行",
    "笔记.md": "# 标题\n正文内容",
  });

  const fromFiles = snapshotFromV2Texts({
    ...v2Texts(snapshot),
    materials: files.materials,
  });
  assertEquals(fromFiles, snapshot);
  const materials = fromFiles.materials ?? {};
  assertEquals(materials["教材.txt"], {
    mime: "text/plain",
    text: "第一行\n第二行\n第三行",
  });
  assertEquals(materials["笔记.md"].mime, "text/markdown");
});

Deno.test("materials: 老快照（无 materials）往返后形状不变", () => {
  const legacy = sealRepoSnapshot(withoutMaterials(materialContent()));
  const files = v2FilesFromSnapshot(legacy);
  assertEquals(files.materials, {});
  const fromFiles = snapshotFromV2Texts({
    ...v2Texts(legacy),
    materials: files.materials,
  });
  assertEquals(fromFiles, legacy);
  assertEquals("materials" in fromFiles, false);
});

Deno.test("materials: v2 加载器拒绝不支持的资料扩展名", () => {
  const legacy = sealRepoSnapshot(withoutMaterials(materialContent({
    payload: [{ ident: "u/001", data: { content: "无引用" } }],
  })));
  assertThrows(
    () =>
      snapshotFromV2Texts({
        ...v2Texts(legacy),
        materials: { "图.png": "x" },
      }),
    RepoError,
    "扩展名",
  );
});

// ============================================================================
// 内容包 / envelope 携带
// ============================================================================

Deno.test("materials: pack + envelope 自动携带 materials", () => {
  const snapshot = sealRepoSnapshot(materialContent());
  const packed = packRepoSnapshot(snapshot);
  assertEquals(packed.snapshot.materials, snapshot.materials);
  assertEquals(packed.meta.contentHash, snapshot.contentHash);

  const envelope = createContentEnvelope(packed.meta, packed.snapshot);
  const decoded = decodeContentEnvelope(encodeContentEnvelope(envelope));
  assertEquals(decoded.snapshot.materials, snapshot.materials);
  assertEquals(decoded.snapshot.contentHash, snapshot.contentHash);
  assertEquals(decoded.meta.contentHash, snapshot.contentHash);
});
