/**
 * 内容包 Ed25519 签名/验签测试
 *
 * 全部走 WebCrypto，不碰 fs / 网络；密钥对与基础签名在模块级生成一次，其余测试
 * 各自构造篡改样本。base64url 解码用测试自己的实现，避免与被测代码共用同一份
 * 潜在 bug。
 * @module
 */

import {
  assert,
  assertEquals,
  assertFalse,
  assertNotEquals,
  assertRejects,
  assertThrows,
} from "@std/assert";

import {
  assertPackageSignature,
  ED25519_PUBLIC_KEY_BYTES,
  ED25519_SIGNATURE_BYTES,
  generatePackageKeyPair,
  PACKAGE_SIGNATURE_ALGORITHM,
  type PackageSignature,
  signPackage,
  verifyPackage,
} from "./signature.ts";
import { RepoError } from "./types.ts";

/** 固定的合法 contentHash（形状合法即可，不要求真的对应某份内容） */
const CONTENT_HASH = `sha256:${"a".repeat(64)}`;

/** 模块级密钥对与基础签名：只读复用，测试内不修改 */
const keyPair = await generatePackageKeyPair();
const signature = await signPackage(CONTENT_HASH, keyPair.privateKey);

/** 测试用 base64url 解码（独立实现） */
function decodeBase64Url(text: string): Uint8Array {
  const base64 = text.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(base64 + "=".repeat((4 - (base64.length % 4)) % 4));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

/**
 * 改写中间一个字符
 *
 * 不能改末尾字符：base64 末尾字符的低位可能是填充位，atob 会忽略，改了也解出
 * 相同字节；中间字符一定对应真实数据位。
 */
function tamperBase64Url(value: string): string {
  const index = 10;
  const replacement = value[index] === "A" ? "B" : "A";
  return `${value.slice(0, index)}${replacement}${value.slice(index + 1)}`;
}

const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

// ============================================================================
// 密钥生成
// ============================================================================

Deno.test("generate: 公钥是 raw 32 字节、私钥是 PKCS#8 DER，均为无填充 base64url", async () => {
  const pair = await generatePackageKeyPair();

  const publicKeyBytes = decodeBase64Url(pair.publicKey);
  assertEquals(publicKeyBytes.length, ED25519_PUBLIC_KEY_BYTES);
  // WebCrypto 导出的 Ed25519 PKCS#8 是 16 字节头 + 32 字节种子 = 48 字节
  assertEquals(decodeBase64Url(pair.privateKey).length, 48);

  for (const value of [pair.publicKey, pair.privateKey]) {
    assert(BASE64URL_PATTERN.test(value), `不是 base64url: ${value}`);
    assert(!value.includes("="), "base64url 不应带填充");
  }
});

Deno.test("generate: 每次生成的密钥对都不同，交叉验签失败", async () => {
  const first = await generatePackageKeyPair();
  const second = await generatePackageKeyPair();

  assertNotEquals(first.publicKey, second.publicKey);
  assertNotEquals(first.privateKey, second.privateKey);

  // 用 first 的签名 + second 的公钥不能通过
  const firstSignature = await signPackage(CONTENT_HASH, first.privateKey);
  assertFalse(
    await verifyPackage(CONTENT_HASH, {
      ...firstSignature,
      publicKey: second.publicKey,
    }),
  );
});

// ============================================================================
// 签名 / 验签
// ============================================================================

Deno.test("sign: 签名对象结构合法，公钥与 generate 输出一致", () => {
  assertEquals(signature.algorithm, PACKAGE_SIGNATURE_ALGORITHM);
  assertEquals(
    decodeBase64Url(signature.publicKey).length,
    ED25519_PUBLIC_KEY_BYTES,
  );
  assertEquals(
    decodeBase64Url(signature.signature).length,
    ED25519_SIGNATURE_BYTES,
  );
  // signPackage 从私钥的 JWK 里取出的公钥必须就是密钥对里的公钥
  assertEquals(signature.publicKey, keyPair.publicKey);
  // 结构自检通过
  assertPackageSignature(signature);
});

Deno.test("sign/verify: 同一 contentHash roundtrip 验签通过", async () => {
  assert(await verifyPackage(CONTENT_HASH, signature));
});

Deno.test("sign: Ed25519 是确定性签名，同一输入两次结果完全相同", async () => {
  const again = await signPackage(CONTENT_HASH, keyPair.privateKey);
  assertEquals(again, signature);

  const otherHash = `sha256:${"c".repeat(64)}`;
  const other = await signPackage(otherHash, keyPair.privateKey);
  assertNotEquals(other.signature, signature.signature);
});

Deno.test("verify: contentHash 被篡改后验签失败", async () => {
  const tamperedHash = `sha256:${"b".repeat(64)}`;
  assertFalse(await verifyPackage(tamperedHash, signature));
  assertFalse(
    await verifyPackage(`${CONTENT_HASH} `, signature),
    "尾随空格也是不同的消息",
  );
});

Deno.test("verify: 签名字节被篡改后验签失败", async () => {
  const tampered: PackageSignature = {
    ...signature,
    signature: tamperBase64Url(signature.signature),
  };
  assertNotEquals(tampered.signature, signature.signature);
  assertFalse(await verifyPackage(CONTENT_HASH, tampered));
});

Deno.test("verify: 公钥不匹配（换 key）后验签失败", async () => {
  const otherKeyPair = await generatePackageKeyPair();
  assertFalse(
    await verifyPackage(CONTENT_HASH, {
      ...signature,
      publicKey: otherKeyPair.publicKey,
    }),
  );
});

Deno.test("verify: 坏公钥一律返回 false 且不 throw", async () => {
  const badPublicKeys = [
    "",
    "!!!not-base64url!!!",
    signature.publicKey.slice(1), // 长度少一个字符
    signature.publicKey + "A", // 长度多一个字符
    signature.publicKey + "=", // 带填充
    "A".repeat(Math.ceil((ED25519_PUBLIC_KEY_BYTES * 4) / 3)), // 长度对但不是有效公钥
  ];
  for (const publicKey of badPublicKeys) {
    assertFalse(
      await verifyPackage(CONTENT_HASH, { ...signature, publicKey }),
      `坏公钥不应通过: ${publicKey}`,
    );
  }
});

Deno.test("verify: 坏签名一律返回 false 且不 throw", async () => {
  const badSignatures = [
    "",
    "!!!not-base64url!!!",
    signature.signature.slice(1),
    signature.signature + "A",
    signature.signature + "=",
    "A".repeat(Math.ceil((ED25519_SIGNATURE_BYTES * 4) / 3)), // 长度对但不是有效签名
  ];
  for (const value of badSignatures) {
    assertFalse(
      await verifyPackage(CONTENT_HASH, { ...signature, signature: value }),
      `坏签名不应通过: ${value}`,
    );
  }
});

Deno.test("verify: contentHash 形状非法时返回 false 且不 throw", async () => {
  const badHashes = [
    "",
    "hello",
    "sha256:",
    `sha256:${"a".repeat(63)}`,
    `sha256:${"g".repeat(64)}`,
    `sha256:${"A".repeat(64)}`,
  ];
  for (const contentHash of badHashes) {
    assertFalse(await verifyPackage(contentHash, signature));
  }
});

Deno.test("verify: 签名对象本身非法时返回 false 且不 throw", async () => {
  const malformed: unknown[] = [
    null,
    undefined,
    42,
    "signature",
    [],
    {},
    {
      algorithm: "RSA",
      publicKey: signature.publicKey,
      signature: signature.signature,
    },
    { algorithm: "Ed25519", publicKey: 42, signature: signature.signature },
  ];
  for (const value of malformed) {
    assertFalse(
      await verifyPackage(CONTENT_HASH, value as unknown as PackageSignature),
    );
  }
});

// ============================================================================
// 参数错误 / 入参不可变
// ============================================================================

Deno.test("sign: contentHash 形状非法时抛 RepoError", async () => {
  for (const contentHash of ["", "hello", "sha256:xyz"]) {
    await assertRejects(
      () => signPackage(contentHash, keyPair.privateKey),
      RepoError,
      "contentHash",
    );
  }
});

Deno.test("sign: 私钥为空 / 非 base64url / 不是 PKCS#8 时抛 RepoError", async () => {
  await assertRejects(
    () => signPackage(CONTENT_HASH, ""),
    RepoError,
    "私钥",
  );
  await assertRejects(
    () => signPackage(CONTENT_HASH, "!!!not-base64url!!!"),
    RepoError,
  );
  await assertRejects(
    () => signPackage(CONTENT_HASH, "AAAA"),
    RepoError,
    "私钥格式非法",
  );
});

Deno.test("assertPackageSignature: 接受合法对象（忽略未知字段）", () => {
  assertPackageSignature({ ...signature, version: 1 });
});

Deno.test("assertPackageSignature: 非法结构抛 RepoError", () => {
  const cases: Array<[unknown, string]> = [
    [null, "对象"],
    [[], "对象"],
    [{ ...signature, algorithm: "RSA" }, "算法"],
    [{ ...signature, publicKey: 42 }, "publicKey"],
    [{ ...signature, publicKey: signature.publicKey + "A" }, "长度"],
    [{ ...signature, signature: signature.signature.slice(0, 10) }, "长度"],
    [{ ...signature, signature: signature.signature + "=" }, "base64url"],
  ];
  for (const [value, message] of cases) {
    assertThrows(
      () => assertPackageSignature(value),
      RepoError,
      message,
    );
  }
});

Deno.test("verify: 不修改签名对象入参", async () => {
  const signatureCopy = structuredClone(signature);
  const contentHashCopy = CONTENT_HASH;
  await verifyPackage(contentHashCopy, signatureCopy);
  assertEquals(signatureCopy, signature);
  assertEquals(contentHashCopy, CONTENT_HASH);
});
