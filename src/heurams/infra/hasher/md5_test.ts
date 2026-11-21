import { assertEquals } from "@std/assert";
import { createHash } from "node:crypto";
import { MD5, md5, md5Canonical, md5Hex } from "../hasher.ts";

// RFC 1321 附录 A.5 的测试集
const VECTORS: [string, string][] = [
  ["", "d41d8cd98f00b204e9800998ecf8427e"],
  ["a", "0cc175b9c0f1b6a831c399e269772661"],
  ["abc", "900150983cd24fb0d6963f7d28e17f72"],
  ["message digest", "f96b697d7cb7938d525a2f31aaf161d0"],
  ["abcdefghijklmnopqrstuvwxyz", "c3fcd3d76192e4007dfb496cca67e13b"],
  [
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789",
    "d174ab98d277d9f5a5611c2c9f419d9f",
  ],
  [
    "12345678901234567890123456789012345678901234567890123456789012345678901234567890",
    "57edf4a22be3c955ac49da2e2107b67a",
  ],
];

const refHex = (data: Uint8Array) =>
  createHash("md5").update(data).digest("hex");

Deno.test("md5 匹配 RFC 1321 测试向量", () => {
  for (const [input, want] of VECTORS) assertEquals(md5Hex(input), want, input);
});

Deno.test("md5 摘要为 16 字节且 UTF-8 编码字符串", () => {
  const digest = md5("中文");
  assertEquals(digest.length, 16);
  assertEquals(md5Hex("中文"), refHex(new TextEncoder().encode("中文")));
});

Deno.test("md5 匹配 node:crypto, 覆盖各种填充边界", () => {
  // 0..160 字节覆盖 55/56/63/64 等边界
  for (let len = 0; len <= 160; len++) {
    const data = new Uint8Array(len);
    for (let i = 0; i < len; i++) data[i] = (i * 37 + len) & 0xff;
    assertEquals(md5Hex(data), refHex(data), `len=${len}`);
  }
});

Deno.test("MD5 流式与其一次性结果一致", () => {
  const data = new Uint8Array(1000);
  for (let i = 0; i < data.length; i++) data[i] = (i * 91 + 7) & 0xff;
  const want = refHex(data);

  for (const chunk of [1, 7, 63, 64, 65, 128, 333]) {
    const h = new MD5();
    for (let i = 0; i < data.length; i += chunk) {
      h.update(data.subarray(i, i + chunk));
    }
    assertEquals(h.digestHex(), want, `chunk=${chunk}`);
  }

  // 空输入与分多次喂入空片段
  assertEquals(
    new MD5().update("").update(new Uint8Array(0)).digestHex(),
    VECTORS[0][1],
  );
});

Deno.test("MD5.digest 非破坏性, reset 可复用", () => {
  const h = new MD5().update("abc");
  assertEquals(h.digestHex(), h.digestHex());
  h.reset();
  assertEquals(h.update("abc").digestHex(), VECTORS[2][1]);
});

Deno.test("md5Canonical 按字反转字节序", () => {
  // "abc" 首字 0x98500190, 大端表示即 98 50 01 90
  assertEquals(Array.from(md5Canonical(md5("abc")).slice(0, 4)), [
    0x98,
    0x50,
    0x01,
    0x90,
  ]);
});
