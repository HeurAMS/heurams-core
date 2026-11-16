/**
 * v2 源文件 → RepoSnapshot（纯函数）
 *
 * v2 的 payload 是 `[[unit]]` 数组：顺序天然、ident 显式，不依赖 JS 对象键序。
 * algodata 是 core/json_codec 编码的字节文件（`{format_version, algodata: Entry[]}`）。
 * @module
 */

import type { JsonObject } from "../core/mod.ts";
import type { PuzzleSource } from "../puzzles/ir.ts";
import { assertNoLegacyTemplates } from "./legacy_guard.ts";
import {
  type MaterialFile,
  materialMimeByName,
  type MaterialsMap,
  validateMaterialsMap,
} from "./materials.ts";
import { decodeAlgodataFile, sealRepoSnapshot } from "./snapshot.ts";
import { parseTomlObject } from "./toml_util.ts";
import {
  REPO_FORMAT_VERSION,
  RepoError,
  type RepoSnapshot,
  type RepoUnit,
} from "./types.ts";

/** v2 源文件文本输入（algodata 可选） */
export interface V2RepoTexts {
  manifest: string;
  typedef: string;
  schedule: string;
  payload: string;
  /** algodata.json 字节；没有用户状态时省略 */
  algodata?: Uint8Array | null;
  /** puzzles/*.lisp 源（可选） */
  puzzles?: readonly PuzzleSource[] | null;
  /**
   * materials/ 目录里的附带资料（材料名 → 文本；mime 由扩展名决定）。
   * 没有 materials/ 目录时省略或传 null。
   */
  materials?: Readonly<Record<string, string>> | null;
}

/** 把 v2 源文件文本解析成 RepoSnapshot */
export function snapshotFromV2Texts(texts: V2RepoTexts): RepoSnapshot {
  const manifest = parseTomlObject(texts.manifest, "manifest.toml");
  if (manifest["format_version"] !== REPO_FORMAT_VERSION) {
    throw new RepoError(
      `manifest.toml 的 format_version 必须是 ${REPO_FORMAT_VERSION}，收到: ${
        String(manifest["format_version"])
      }`,
    );
  }
  const typedef = parseTomlObject(texts.typedef, "typedef.toml");
  const schedule = parseTomlObject(texts.schedule, "schedule.toml");

  const payloadParsed = parseTomlObject(texts.payload, "payload.toml");
  const units = payloadParsed["unit"];
  if (!Array.isArray(units)) {
    throw new RepoError("payload.toml 缺少 unit 数组（应为 [[unit]] 表数组）");
  }
  const payload = units.map((entry, index) => parseUnit(entry, index));

  const algodata = texts.algodata === undefined || texts.algodata === null
    ? []
    : decodeAlgodataFile(texts.algodata);

  const puzzles = normalizePuzzleSources(texts.puzzles);
  const materials = normalizeMaterialTexts(texts.materials);

  assertNoLegacyTemplates(typedef, "typedef");
  assertNoLegacyTemplates(schedule, "schedule");
  for (const unit of payload) {
    assertNoLegacyTemplates(unit.data, `payload.${unit.ident}`);
  }
  for (const [ident, data] of algodata) {
    assertNoLegacyTemplates(data, `algodata.${ident}`);
  }
  const content = {
    formatVersion: REPO_FORMAT_VERSION,
    manifest,
    typedef,
    schedule,
    payload,
    puzzles,
    algodata,
    ...(materials === undefined ? {} : { materials }),
  };
  return sealRepoSnapshot(content);
}

/** 材料名 → 文本 的输入规范化成 MaterialFile 映射（空输入视同没有材料） */
function normalizeMaterialTexts(
  input: Readonly<Record<string, string>> | null | undefined,
): MaterialsMap | undefined {
  if (input === null || input === undefined) return undefined;
  const names = Object.keys(input);
  if (names.length === 0) return undefined;
  const materials: MaterialsMap = {};
  for (const name of names) {
    const mime = materialMimeByName(name);
    if (mime === null) {
      throw new RepoError(
        "不支持的资料扩展名: " + name + "（仅支持 .md / .txt）",
      );
    }
    const material: MaterialFile = { mime, text: input[name] };
    materials[name] = material;
  }
  return validateMaterialsMap(materials);
}

/** 校验/复制 puzzle 源列表 */
function normalizePuzzleSources(
  sources: readonly PuzzleSource[] | null | undefined,
): PuzzleSource[] {
  if (sources === null || sources === undefined) return [];
  const seen = new Set<string>();
  return sources.map((source, index) => {
    if (typeof source.name !== "string" || source.name.length === 0) {
      throw new RepoError(`puzzles[${index}].name 必须是非空字符串`);
    }
    if (
      typeof source.source !== "string" || source.source.trim().length === 0
    ) {
      throw new RepoError(`puzzle ${source.name} 的源码为空`);
    }
    if (seen.has(source.name)) {
      throw new RepoError(`重复的 puzzle 名: ${source.name}`);
    }
    seen.add(source.name);
    return { name: source.name, source: source.source };
  });
}

/** 解析单条 payload unit */
function parseUnit(entry: unknown, index: number): RepoUnit {
  if (!isPlainObject(entry)) {
    throw new RepoError(`payload.unit[${index}] 必须是对象`);
  }
  const ident = entry["ident"];
  if (typeof ident !== "string" || ident.length === 0) {
    throw new RepoError(`payload.unit[${index}].ident 必须是非空字符串`);
  }
  const data = entry["data"];
  if (!isPlainObject(data)) {
    throw new RepoError(`payload.unit[${index}].data 必须是对象`);
  }
  return { ident, data };
}

function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
