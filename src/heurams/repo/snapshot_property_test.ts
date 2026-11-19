/**
 * RepoSnapshot 属性测试（固定 seed 的确定性随机）
 *
 * 随机构造小型 repo（manifest / typedef / schedule / payload / puzzles /
 * materials / algodata），验证 `repo/snapshot.ts` 的编解码与指纹契约：
 *
 * - `sealRepoSnapshot` → `encodeRepoSnapshot` → `decodeRepoSnapshot` 语义等价
 *   （字节解码与文本解码两条路径）；
 * - `contentHash` 对同一内容稳定（对象键序无关），内容改一个字节 / 一个字段必变；
 * - `contentHash` 不含可变用户状态 algodata；
 * - 随机 algodata（含 NSP-0 的 `Infinity`、NaN / -0）编解码不炸；Python 风格
 *   裸特殊数字文本可被 `parseTolerantJson` 解析并继续无损编码；
 * - 损坏 / 被篡改的快照被显式拒绝（可关闭 contentHash 重算），不静默接受。
 *
 * @module
 */

import { assert, assertEquals, assertThrows } from "@std/assert";

import {
  CodecError,
  jsonCodec,
  type JsonObject,
  type JsonValue,
} from "../core/mod.ts";
import {
  assertJsonEquivalent,
  chance,
  createRng,
  describeJson,
  int,
  jsonToTolerantText,
  pick,
  randomArray,
  randomJsonObject,
  randomString,
  type Rng,
  setJsonEntry,
} from "../testing/random.ts";
import {
  computeRepoContentHash,
  isContentHash,
  sha256Hex,
} from "./content_hash.ts";
import {
  MATERIAL_MIME_MARKDOWN,
  MATERIAL_MIME_PLAIN,
  type MaterialFile,
} from "./materials.ts";
import {
  assertRepoSnapshot,
  decodeAlgodataFile,
  decodeRepoSnapshot,
  decodeRepoSnapshotText,
  encodeAlgodataFile,
  encodeRepoSnapshot,
  sealRepoSnapshot,
} from "./snapshot.ts";
import {
  type AlgodataEntry,
  REPO_FORMAT_VERSION,
  RepoError,
  type RepoSnapshot,
  type RepoSnapshotContent,
} from "./types.ts";
import { parseTolerantJson } from "./tolerant_json.ts";

/** 固定 seed（各用例用偏移区分） */
const SEED = 0x5eed_5e11;

/** 读取自有属性值（`__proto__` 键不会读到原型） */
function getOwn(object: JsonObject, key: string): JsonValue {
  const descriptor = Object.getOwnPropertyDescriptor(object, key);
  assert(descriptor !== undefined && "value" in descriptor);
  return descriptor.value as JsonValue;
}

/** 递归反转对象键的插入顺序（数组顺序保持），验证指纹对键序不敏感 */
function reverseObjectKeys(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map(reverseObjectKeys);
  if (typeof value === "object" && value !== null) {
    const reversed: JsonObject = {};
    for (const key of Object.keys(value).reverse()) {
      setJsonEntry(reversed, key, reverseObjectKeys(getOwn(value, key)));
    }
    return reversed;
  }
  return value;
}

/** 生成随机 algodata 条目（数据里刻意带 NSP-0 的 Infinity / NaN 等特殊值） */
function randomAlgodataEntries(rng: Rng, count: number): AlgodataEntry[] {
  return randomArray(rng, count, (localRng, index) => {
    const data = randomJsonObject(localRng, {
      maxDepth: 2,
      maxContainerLength: 3,
    });
    if (chance(localRng, 0.6)) {
      setJsonEntry(data, "NSP-0", {
        real_rept: int(localRng, 0, 20),
        rept: 0,
        interval: pick(localRng, [1, Number.POSITIVE_INFINITY]),
        important: int(localRng, 0, 1),
        last_date: int(localRng, 0, 5_000),
        next_date: pick(localRng, [5_001, Number.POSITIVE_INFINITY]),
        is_activated: int(localRng, 0, 1),
        last_modify: int(localRng, 0, 1_000_000_000),
      });
    }
    return [`state-${index}`, data];
  });
}

/** 生成随机附带资料（大部分情况没有 materials） */
function randomMaterials(rng: Rng): Record<string, MaterialFile> | undefined {
  if (chance(rng, 0.4)) return undefined;
  if (chance(rng, 0.2)) return {};
  const count = int(rng, 1, 2);
  const materials: Record<string, MaterialFile> = {};
  for (let index = 0; index < count; index += 1) {
    const markdown = chance(rng);
    const file: MaterialFile = {
      mime: markdown ? MATERIAL_MIME_MARKDOWN : MATERIAL_MIME_PLAIN,
      text: randomString(rng, { maxLength: 20 }),
    };
    if (chance(rng, 0.4)) {
      file.meta = randomJsonObject(rng, { maxDepth: 1, maxContainerLength: 2 });
    }
    materials[`material-${index}${markdown ? ".md" : ".txt"}`] = file;
  }
  return materials;
}

/** 构造随机 repo 内容（未盖 contentHash） */
function randomRepoContent(rng: Rng): RepoSnapshotContent {
  const unitCount = int(rng, 0, 4);
  const payload = randomArray(rng, unitCount, (localRng, index) => ({
    ident: `unit-${index}`,
    data: randomJsonObject(localRng, { maxDepth: 3, maxContainerLength: 3 }),
  }));

  const puzzleCount = int(rng, 0, 3);
  const puzzles = randomArray(rng, puzzleCount, (localRng, index) => ({
    name: `puzzle-${index}`,
    // 源码必须非空且 trim 后非空
    source: `lisp:${randomString(localRng, { maxLength: 16 })}`,
  }));

  const content: RepoSnapshotContent = {
    formatVersion: REPO_FORMAT_VERSION,
    manifest: randomJsonObject(rng, { maxDepth: 2 }),
    typedef: randomJsonObject(rng, { maxDepth: 2 }),
    schedule: randomJsonObject(rng, { maxDepth: 2 }),
    payload,
    puzzles,
    algodata: randomAlgodataEntries(rng, int(rng, 0, 4)),
  };
  const materials = randomMaterials(rng);
  if (materials !== undefined) content.materials = materials;
  return content;
}

/** 把内容序列化成 `RepoSnapshotContent`（去掉 contentHash） */
function contentOf(snapshot: RepoSnapshot): RepoSnapshotContent {
  const content = structuredClone(snapshot) as unknown as Record<
    string,
    unknown
  >;
  delete content["contentHash"];
  return content as unknown as RepoSnapshotContent;
}

/** 随机挑一处内容做"改一个字节"级别的变异（保证内容真的变了） */
function mutateSomeContent(
  rng: Rng,
  content: RepoSnapshotContent,
): RepoSnapshotContent {
  const mutated = structuredClone(content);
  const targets: Array<() => void> = [
    () => setJsonEntry(mutated.manifest, "__hash_probe__", "changed"),
    () => setJsonEntry(mutated.typedef, "__hash_probe__", "changed"),
    () => setJsonEntry(mutated.schedule, "__hash_probe__", "changed"),
  ];
  if (mutated.payload.length > 0) {
    const unit = mutated.payload[int(rng, 0, mutated.payload.length - 1)];
    targets.push(() => setJsonEntry(unit.data, "__hash_probe__", "changed"));
  }
  if (mutated.puzzles.length > 0) {
    const puzzle = mutated.puzzles[int(rng, 0, mutated.puzzles.length - 1)];
    targets.push(() => {
      puzzle.source += "x";
    });
  }
  const materials = mutated.materials;
  if (materials !== undefined && Object.keys(materials).length > 0) {
    const name = Object.keys(materials)[0];
    targets.push(() => {
      materials[name].text += "x";
    });
  }
  // 至少有一处目标（manifest 永远存在）
  pick(rng, targets)();
  return mutated;
}

Deno.test("快照属性: seal→encode→decode 在字节 / 文本两条路径上都等价", () => {
  const rng = createRng(SEED);
  for (let example = 0; example < 200; example += 1) {
    const content = randomRepoContent(rng);
    const label = `seed=0x${SEED.toString(16)} 第 ${example} 例 content=${
      describeJson(content as unknown as JsonValue).slice(0, 200)
    }`;
    const sealed = sealRepoSnapshot(content);
    assert(isContentHash(sealed.contentHash), `${label} contentHash 形状非法`);

    const bytes = encodeRepoSnapshot(sealed);
    const fromBytes = decodeRepoSnapshot(bytes);
    assertJsonEquivalent(
      fromBytes,
      sealed as unknown as JsonValue,
      `${label} 字节解码结果不一致`,
    );
    // 解码后重新算指纹必须与记录一致
    assertEquals(
      computeRepoContentHash(fromBytes),
      sealed.contentHash,
      `${label} 解码后 contentHash 重算不一致`,
    );

    const fromText = decodeRepoSnapshotText(new TextDecoder().decode(bytes));
    assertJsonEquivalent(
      fromText,
      sealed as unknown as JsonValue,
      `${label} 文本解码结果不一致`,
    );
  }
});

Deno.test("快照属性: contentHash 稳定且对内容改动敏感（algodata 除外）", () => {
  const rng = createRng(SEED + 1);
  for (let example = 0; example < 200; example += 1) {
    const content = randomRepoContent(rng);
    const label = `seed=0x${SEED.toString(16)} 第 ${example} 例`;
    const sealed = sealRepoSnapshot(content);

    // 1. 同一内容重复 seal 指纹相同
    assertEquals(
      sealRepoSnapshot(content).contentHash,
      sealed.contentHash,
      `${label} 同一内容指纹不稳定`,
    );
    // 2. 对象键序不影响指纹（规范化编码会排序键）
    const reordered = reverseObjectKeys(
      content as unknown as JsonValue,
    ) as unknown as RepoSnapshotContent;
    assertEquals(
      sealRepoSnapshot(reordered).contentHash,
      sealed.contentHash,
      `${label} 对象键序改变了指纹`,
    );
    // 3. 内容改一处（一个键 / 一个字符）指纹必变
    const mutated = mutateSomeContent(rng, contentOf(sealed));
    assert(
      computeRepoContentHash(mutated) !== sealed.contentHash,
      `${label} 内容改动后指纹未变: ${
        describeJson(mutated as unknown as JsonValue)
      }`,
    );
    // 4. algodata 是可变用户状态：换掉 algodata 指纹不变，但快照数据仍往返
    const withOtherState = contentOf(sealed);
    withOtherState.algodata = randomAlgodataEntries(rng, int(rng, 0, 3));
    const resealed = sealRepoSnapshot(withOtherState);
    assertEquals(
      resealed.contentHash,
      sealed.contentHash,
      `${label} algodata 不应进入 contentHash`,
    );
    assertJsonEquivalent(
      decodeRepoSnapshot(encodeRepoSnapshot(resealed)) as unknown as JsonValue,
      resealed as unknown as JsonValue,
      `${label} algodata 变化后往返不一致`,
    );
  }
});

Deno.test("快照属性: 空 materials 视同没有材料（老包指纹不变）", () => {
  const rng = createRng(SEED + 2);
  const content = randomRepoContent(rng);
  const withoutMaterials: RepoSnapshotContent = structuredClone(content);
  delete withoutMaterials.materials;
  const withEmptyMaterials: RepoSnapshotContent = structuredClone(content);
  withEmptyMaterials.materials = {};

  const a = sealRepoSnapshot(withoutMaterials);
  const b = sealRepoSnapshot(withEmptyMaterials);
  assertEquals(a.contentHash, b.contentHash);
  assertEquals(b.materials, undefined);
});

Deno.test("快照属性: 随机 algodata 编解码不炸，Python 风格裸特殊数字可解析", () => {
  const rng = createRng(SEED + 3);
  for (let example = 0; example < 200; example += 1) {
    const entries = randomAlgodataEntries(rng, int(rng, 0, 4));
    const label = `seed=0x${SEED.toString(16)} 第 ${example} 例`;

    // 1. 标准编解码往返
    const bytes = encodeAlgodataFile(entries);
    const decoded = decodeAlgodataFile(bytes);
    assertJsonEquivalent(
      decoded as unknown as JsonValue,
      entries as unknown as JsonValue,
      `${label} algodata 往返不一致`,
    );

    // 2. Python json.dump 风格的裸 Infinity / NaN / -0.0 文本
    const file: JsonObject = {
      format_version: REPO_FORMAT_VERSION,
      algodata: entries as unknown as JsonValue,
    };
    const tolerantText = jsonToTolerantText(file);
    const parsed = parseTolerantJson(tolerantText);
    assertJsonEquivalent(parsed, file, `${label} tolerant JSON 解析结果不一致`);
    const reparsedEntries = decodeAlgodataFile(jsonCodec.encode(parsed));
    assertJsonEquivalent(
      reparsedEntries as unknown as JsonValue,
      entries as unknown as JsonValue,
      `${label} tolerant 路径 algodata 往返不一致`,
    );
  }
});

Deno.test("快照属性: SHA-256 对单 bit 改动敏感", () => {
  const rng = createRng(SEED + 4);
  for (let example = 0; example < 200; example += 1) {
    const length = int(rng, 1, 64);
    const bytes = new Uint8Array(length);
    for (let index = 0; index < length; index += 1) {
      bytes[index] = int(rng, 0, 255);
    }
    const before = sha256Hex(bytes);
    const flipped = bytes.slice();
    const position = int(rng, 0, length - 1);
    const bit = int(rng, 0, 7);
    flipped[position] ^= 1 << bit;
    assert(
      sha256Hex(flipped) !== before,
      `seed=0x${
        SEED.toString(16)
      } 第 ${example} 例 第 ${position} 字节 bit${bit} 翻转后 SHA-256 未变`,
    );
  }
});

Deno.test("快照属性: 损坏 / 篡改的快照被显式拒绝", () => {
  const rng = createRng(SEED + 5);
  for (let example = 0; example < 150; example += 1) {
    const sealed = sealRepoSnapshot(randomRepoContent(rng));
    const label = `seed=0x${SEED.toString(16)} 第 ${example} 例`;

    // 随机挑一种"确定非法"的篡改，必须抛 RepoError（不能静默接受）
    const broken: Array<() => unknown> = [
      () => ({ ...sealed, formatVersion: 1 }),
      () => ({ ...sealed, formatVersion: 3 }),
      () => {
        const clone = structuredClone(sealed);
        const unit = clone.payload[0] ??
          { ident: "dup", data: {} };
        clone.payload.push(structuredClone(unit));
        return clone;
      },
      () => ({ ...sealed, algodata: "not-an-array" }),
      () => {
        const clone = structuredClone(sealed);
        clone.algodata = [[`dup-${example}`, {}], [`dup-${example}`, {}]];
        return clone;
      },
      () => ({ ...sealed, puzzles: [{ name: "p", source: "   " }] }),
      () => ({ ...sealed, contentHash: "sha256:" + "0".repeat(64) }),
      () => ({ ...sealed, contentHash: "not-a-hash" }),
      () => {
        const clone = structuredClone(sealed) as unknown as Record<
          string,
          unknown
        >;
        delete clone["payload"];
        return clone;
      },
    ];
    const value = pick(rng, broken)();
    const error = assertThrows(
      () => assertRepoSnapshot(value),
      RepoError,
      undefined,
      `${label} 非法快照没有被拒绝: ${
        describeJson(value as JsonValue).slice(0, 200)
      }`,
    );
    assert(error instanceof RepoError, `${label} 应抛 RepoError`);

    // 被篡改 contentHash 的快照：默认拒绝，关闭校验时接受
    const tamperedValue = {
      ...sealed,
      contentHash: "sha256:" + "0".repeat(64),
    };
    assertThrows(() => assertRepoSnapshot(tamperedValue), RepoError);
    assertRepoSnapshot(tamperedValue, { verifyContentHash: false });

    // 截断 / 非法 UTF-8 字节：解码层抛 CodecError，不返回半截数据
    const bytes = encodeRepoSnapshot(sealed);
    if (bytes.length > 4) {
      assertThrows(
        () => decodeRepoSnapshot(bytes.slice(0, bytes.length - 4)),
        CodecError,
        undefined,
        `${label} 截断字节应被拒绝`,
      );
    }
    assertThrows(
      () => decodeRepoSnapshot(new Uint8Array([0xff, 0xfe])),
      CodecError,
    );
  }
});
