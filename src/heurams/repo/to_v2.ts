/**
 * RepoSnapshot → v2 源文件文本 + 编译产物字节（纯函数）
 *
 * v2 源格式：
 *
 * - `manifest.toml`：`format_version = 2` + 清单字段；
 * - `typedef.toml` / `schedule.toml`：与经典含义一致，模板已迁成 `lisp:`；
 * - `payload.toml`：`[[unit]]` 数组，每条 `ident` + `[unit.data]`，顺序即文件顺序；
 * - `materials/`：附带资料（`<材料名>.md` / `.txt`，纯文本，mime 由扩展名决定）；
 * - `algodata.json`：core/json_codec 编码的 `{format_version, algodata: Entry[]}`；
 * - `repo.snapshot.json`：整个 RepoSnapshot 的 codec 字节（跨端/OPFS/RPC 用）。
 *
 * @module
 */

import type { JsonObject, JsonValue } from "../core/mod.ts";
import { encodeAlgodataFile, encodeRepoSnapshot } from "./snapshot.ts";
import { stringifyTomlObject } from "./toml_util.ts";
import { REPO_FORMAT_VERSION, RepoError, type RepoSnapshot } from "./types.ts";

/** v2 源文件 + 编译产物 */
export interface V2RepoFiles {
  manifest: string;
  typedef: string;
  schedule: string;
  payload: string;
  /** algodata.json 字节 */
  algodata: Uint8Array;
  /** repo.snapshot.json 字节（整个快照） */
  snapshot: Uint8Array;
  /** puzzles/<name>.lisp 文件内容（name → source） */
  puzzles: Record<string, string>;
  /** materials/<name> 文件内容（name → 文本；没有材料时为空对象） */
  materials: Record<string, string>;
}

/** 给源文件加统一头部注释，说明格式与编辑注意事项 */
const FILE_HEADERS: Record<string, string> = {
  manifest: `# HeurAMS repo v2 manifest
# 由 classic 仓库转换或手工维护；不要删除 format_version。
`,
  typedef: `# HeurAMS repo v2 typedef
# 模板统一使用 lisp: 前缀（Lispite）。
`,
  schedule: `# HeurAMS repo v2 schedule
`,
  payload: `# HeurAMS repo v2 payload
# 每条内容一个 [[unit]]；顺序 = 本文件顺序；数据写在对应的 [unit.data] 下。
`,
};

/** 把快照写回 v2 源文件文本与编译产物 */
export function v2FilesFromSnapshot(snapshot: RepoSnapshot): V2RepoFiles {
  const manifest: JsonObject = {
    ...snapshot.manifest,
    format_version: REPO_FORMAT_VERSION,
  };
  if (!isJsonObject(manifest)) {
    throw new RepoError("manifest 必须是对象");
  }

  const payload = {
    unit: snapshot.payload.map((unit) => ({
      ident: unit.ident,
      data: unit.data,
    })),
  };

  return {
    manifest: FILE_HEADERS.manifest + stringifyTomlObject(manifest),
    typedef: FILE_HEADERS.typedef + stringifyTomlObject(snapshot.typedef),
    schedule: FILE_HEADERS.schedule + stringifyTomlObject(snapshot.schedule),
    payload: FILE_HEADERS.payload + stringifyTomlObject(payload as JsonObject),
    algodata: encodeAlgodataFile(snapshot.algodata),
    snapshot: encodeRepoSnapshot(snapshot),
    puzzles: Object.fromEntries(
      snapshot.puzzles.map((puzzle) => [puzzle.name, puzzle.source]),
    ),
    materials: materialTextsFromSnapshot(snapshot),
  };
}

/** 取快照里的材料集合（没有 materials 时返回空对象） */
export function materialTextsFromSnapshot(
  snapshot: RepoSnapshot,
): Record<string, string> {
  const materials = snapshot.materials ?? {};
  return Object.fromEntries(
    Object.keys(materials).sort().map((name) => [name, materials[name].text]),
  );
}

function isJsonObject(value: JsonValue): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
