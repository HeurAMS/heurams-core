/**
 * XXH32 哈希测试
 *
 * 参考向量由 xxhsum 0.8.4 生成 (`xxhsum -H0` / `-s#`, 大端校验和输出), 覆盖:
 * 空输入 / 短串 / 跨 16 字节块边界 / UTF-8 多字节, 以及流式类分块 / reset /
 * seed 归一化 / canonical 转换。barrel `infra/hasher.ts` 也由本测试直接引用,
 * 保证这对通用哈希工具始终有测试登记 (它没有生产入口)。
 * @module
 */

import { assert, assertEquals } from "@std/assert";

import { XXH32, xxh32, xxh32Canonical, xxh32Hex } from "../hasher.ts";

const encoder = new TextEncoder();
const encode = (text: string): Uint8Array => encoder.encode(text);

/** 参考向量: [标签, 输入, seed, XXH32 十六进制] */
const VECTORS: readonly (readonly [string, Uint8Array, number, string])[] = [
  ["空输入", new Uint8Array(), 0, "02cc5d05"],
  ["a", encode("a"), 0, "550d7456"],
  ["abc", encode("abc"), 0, "32d153ff"],
  ["abcdef", encode("abcdef"), 0, "8b7cd587"],
  ["hello world", encode("hello world"), 0, "cebb6622"],
  [
    "43 字节 (跨 16 字节块边界)",
    encode("The quick brown fox jumps over the lazy dog"),
    0,
    "e85ea4de",
  ],
  ["恰好 16 字节", encode("0123456789abcdef"), 0, "c2c45b69"],
  ["17 字节", encode("0123456789abcdefg"), 0, "cc79b217"],
  ["100 字节", encode("0123456789".repeat(10)), 0, "f0f82db6"],
  ["UTF-8 中文", encode("中文"), 0, "f8608541"],
  ["UTF-8 emoji", encode("🎉"), 0, "58ee1909"],
  ["空输入 seed 12345", new Uint8Array(), 12345, "a9458298"],
  ["abc seed 12345", encode("abc"), 12345, "6e79e829"],
  ["中文 seed 42", encode("中文"), 42, "cc9d839f"],
  [
    "43 字节 seed 1",
    encode("The quick brown fox jumps over the lazy dog"),
    1,
    "234f8471",
  ],
];

/** 取十六进制表示 (用于 canonical 断言) */
const hex = (data: Uint8Array): string =>
  [...data].map((byte) => byte.toString(16).padStart(2, "0")).join("");

Deno.test("xxh32: 一次性 API 对照 xxhsum 参考向量", () => {
  for (const [label, input, seed, want] of VECTORS) {
    assertEquals(xxh32Hex(input, seed), want, label);
    assertEquals(xxh32(input, seed), Number.parseInt(want, 16), label);
  }
});

Deno.test("xxh32: 字符串输入按 UTF-8 编码, 与 Uint8Array 等价", () => {
  assertEquals(xxh32(""), 0x02cc5d05);
  assertEquals(xxh32("abc"), 0x32d153ff);
  assertEquals(xxh32("中文"), 0xf8608541);
  assertEquals(xxh32("🎉"), 0x58ee1909);
  assertEquals(xxh32("中文"), xxh32(encode("中文")));
  assertEquals(xxh32("🎉"), xxh32(encode("🎉")));
  assertEquals(xxh32Hex("abc", 12345), "6e79e829");
});

Deno.test("xxh32: Uint8Array 视图 (subarray) 与独立缓冲一致", () => {
  const text = "The quick brown fox jumps over the lazy dog";
  const raw = encode("prefix" + text + "suffix");
  const view = raw.subarray("prefix".length, "prefix".length + text.length);
  assertEquals(view.length, 43);
  assertEquals(xxh32Hex(view), "e85ea4de");
  assertEquals(xxh32(view), xxh32(text));
});

Deno.test("xxh32: 流式类分块等价于一次性 API", () => {
  const reordered = new Map(VECTORS.map(([label, input, seed, want]) => [
    label,
    [input, seed, want] as const,
  ]));
  const names = [
    "空输入",
    "43 字节 (跨 16 字节块边界)",
    "100 字节",
    "abc seed 12345",
    "UTF-8 中文",
    "UTF-8 emoji",
  ];
  for (const name of names) {
    const [input, seed, want] = reordered.get(name)!;
    for (const chunkSize of [1, 2, 3, 5, 7, 15, 16, 17, 43, 100, 256]) {
      const stream = new XXH32(seed);
      for (let offset = 0; offset < input.length; offset += chunkSize) {
        stream.update(input.subarray(offset, offset + chunkSize));
      }
      assertEquals(stream.digestHex(), want, name + " chunk=" + chunkSize);
    }
  }
});

Deno.test("xxh32: 流式 digest 非破坏, 可继续 update; reset 可重来", () => {
  const stream = new XXH32();
  stream.update("abc");
  assertEquals(stream.digestHex(), "32d153ff");
  // digest 不消耗状态: 再取一次结果相同, 且可以继续拼接
  assertEquals(stream.digestHex(), "32d153ff");
  stream.update("def");
  assertEquals(stream.digestHex(), "8b7cd587");

  stream.reset();
  stream.update("a");
  assertEquals(stream.digestHex(), "550d7456");

  // reset 可换 seed; 空 update 不改变状态
  stream.reset(12345);
  stream.update("");
  assertEquals(stream.digestHex(), "a9458298");
});

Deno.test("xxh32: seed 影响结果, 且按 uint32 归一化", () => {
  const base = xxh32("abc");
  assert(xxh32("abc", 1) !== base);
  assert(xxh32("abc", 12345) !== base);

  // seed 视为无符号 32 位: 2^32 == 0, -1 == 0xffffffff
  assertEquals(xxh32("abc", 2 ** 32), xxh32("abc", 0));
  assertEquals(xxh32("abc", -1), xxh32("abc", 0xffffffff));
  // 超范围 seed 直接按 uint32 截断 (与 C 版 XXH32 一致), 不抛错
  assertEquals(xxh32("abc", 2 ** 32 + 1), xxh32("abc", 1));
  assertEquals(xxh32("abc", 2 ** 53), xxh32("abc", 0));
});

Deno.test("xxh32: canonical 是 4 字节大端序列, 与 hex 输出一致", () => {
  assertEquals(
    xxh32Canonical(0x32d153ff),
    new Uint8Array([
      0x32,
      0xd1,
      0x53,
      0xff,
    ]),
  );
  for (const [label, input, seed, want] of VECTORS) {
    assertEquals(hex(xxh32Canonical(xxh32(input, seed))), want, label);
  }
  // canonical 不修改返回值以外的状态 (整数入参)
  assertEquals(xxh32Canonical(0x00000001), new Uint8Array([0, 0, 0, 1]));
});
