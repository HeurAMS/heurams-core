/**
 * Deno 文件系统适配器 + classic → v2 转换器
 *
 * 这里是整个 repo 层唯一碰 `Deno.*` 文件 API 的地方：内核只依赖
 * {@link RepoSnapshot} / {@link RepoStore}，换到浏览器 OPFS / RPC 时替换本文件即可。
 * @module
 */

import type { PuzzleSource } from "../puzzles/ir.ts";
import { decodeRepoSnapshot, encodeAlgodataFile } from "./snapshot.ts";
import {
  type ClassicRepoTexts,
  snapshotFromClassicTexts,
} from "./from_classic.ts";
import { snapshotFromV2Texts, type V2RepoTexts } from "./from_v2.ts";
import { v2FilesFromSnapshot, type V2RepoFiles } from "./to_v2.ts";
import { CLASSIC_FILE_NAMES, V2_FILE_NAMES } from "./paths.ts";
import { isValidMaterialName, MATERIAL_EXTENSIONS } from "./materials.ts";
import {
  type AlgodataEntry,
  RepoError,
  type RepoSnapshot,
  type RepoStore,
} from "./types.ts";

export { CLASSIC_FILE_NAMES, V2_FILE_NAMES };

/** Deno 上的 RepoStore 实现：读 v2 目录、原子回写 algodata */
export class DenoRepoStore implements RepoStore {
  readonly directory: string;

  constructor(directory: string) {
    this.directory = directory;
  }

  async load(): Promise<RepoSnapshot> {
    return snapshotFromV2Texts(await readV2RepoTexts(this.directory));
  }

  async saveAlgodata(entries: readonly AlgodataEntry[]): Promise<void> {
    const bytes = encodeAlgodataFile(entries);
    await writeFileAtomic(
      pathJoin(this.directory, V2_FILE_NAMES.algodata),
      bytes,
    );
  }
}

/** 读取经典仓库文本（保持纯转换函数的输入形状） */
export async function readClassicRepoTexts(
  directory: string,
): Promise<ClassicRepoTexts> {
  const [manifest, typedef, schedule, payload, algodata] = await Promise.all([
    readTextRequired(directory, CLASSIC_FILE_NAMES.manifest),
    readTextRequired(directory, CLASSIC_FILE_NAMES.typedef),
    readTextRequired(directory, CLASSIC_FILE_NAMES.schedule),
    readTextRequired(directory, CLASSIC_FILE_NAMES.payload),
    readOptionalText(directory, CLASSIC_FILE_NAMES.algodata),
  ]);
  return { manifest, typedef, schedule, payload, algodata };
}

/** 读取 v2 仓库文本（algodata 可选） */
export async function readV2RepoTexts(directory: string): Promise<V2RepoTexts> {
  const [manifest, typedef, schedule, payload, algodata] = await Promise.all([
    readTextRequired(directory, V2_FILE_NAMES.manifest),
    readTextRequired(directory, V2_FILE_NAMES.typedef),
    readTextRequired(directory, V2_FILE_NAMES.schedule),
    readTextRequired(directory, V2_FILE_NAMES.payload),
    readOptionalBytes(directory, V2_FILE_NAMES.algodata),
  ]);
  return {
    manifest,
    typedef,
    schedule,
    payload,
    algodata,
    puzzles: await readPuzzleSources(directory),
    materials: await readMaterialTexts(directory),
  };
}

/**
 * 读取 materials/*.md、*.txt（没有该目录时返回空对象；按文件名排序保证确定性）
 *
 * 其它扩展名的文件会被忽略（附带资料目前只支持 .md / .txt）。
 */
async function readMaterialTexts(
  directory: string,
): Promise<Record<string, string>> {
  const materialDirectory = pathJoin(directory, V2_FILE_NAMES.materials);
  let entries: Deno.DirEntry[];
  try {
    entries = [];
    for await (const entry of Deno.readDir(materialDirectory)) {
      entries.push(entry);
    }
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return {};
    throw new RepoError("读取 materials 目录失败: " + materialDirectory, {
      cause: error,
    });
  }

  const files = entries
    .filter((entry) =>
      entry.isFile &&
      MATERIAL_EXTENSIONS.some((extension) =>
        entry.name.toLowerCase().endsWith(extension)
      )
    )
    .map((entry) => entry.name)
    .sort();

  const materials: Record<string, string> = {};
  for (const file of files) {
    if (!isValidMaterialName(file)) {
      throw new RepoError("非法的材料文件名: " + file);
    }
    materials[file] = await Deno.readTextFile(
      pathJoin(materialDirectory, file),
    );
  }
  return materials;
}

/** 读取 puzzles/*.lisp（没有该目录时返回空数组；按文件名排序保证确定性） */
async function readPuzzleSources(
  directory: string,
): Promise<PuzzleSource[]> {
  const puzzleDirectory = pathJoin(directory, V2_FILE_NAMES.puzzles);
  let entries: Deno.DirEntry[];
  try {
    entries = [];
    for await (const entry of Deno.readDir(puzzleDirectory)) {
      entries.push(entry);
    }
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return [];
    throw new RepoError(`读取 puzzle 目录失败: ${puzzleDirectory}`, {
      cause: error,
    });
  }

  const files = entries
    .filter((entry) =>
      entry.isFile && entry.name.endsWith(V2_FILE_NAMES.puzzleExtension)
    )
    .map((entry) => entry.name)
    .sort();

  return await Promise.all(
    files.map(async (file) => {
      const name = file.slice(0, -V2_FILE_NAMES.puzzleExtension.length);
      if (name.length === 0) {
        throw new RepoError(`非法的 puzzle 文件名: ${file}`);
      }
      return {
        name,
        source: await Deno.readTextFile(pathJoin(puzzleDirectory, file)),
      };
    }),
  );
}

/** 经典仓库目录 → RepoSnapshot（只读兼容入口） */
export async function loadClassicRepoFromDir(
  directory: string,
): Promise<RepoSnapshot> {
  return snapshotFromClassicTexts(await readClassicRepoTexts(directory));
}

/** 从编译产物 `repo.snapshot.json` 读取快照 */
export async function loadSnapshotFile(path: string): Promise<RepoSnapshot> {
  return decodeRepoSnapshot(await Deno.readFile(path));
}

/** 转换结果统计 */
export interface ConvertClassicResult {
  units: number;
  algodataEntries: number;
  legacyTemplates: number;
  contentHash: string;
  files: string[];
  bytes: Record<string, number>;
}

/** 写 v2 源目录的选项 */
export interface WriteV2RepoOptions {
  /** 是否写 `repo.snapshot.json` 编译产物（默认 true） */
  writeSnapshotArtifact?: boolean;
}

/**
 * 把 v2 源文件（含 `puzzles/`、`materials/`）写进目录
 *
 * 写文件是逐个原子的（同目录 tmp → rename），避免半截文件；目录不存在时自动创建。
 * 返回实际写出的相对文件路径列表（用于转换报告/测试）。
 */
export async function writeV2RepoDir(
  destination: string,
  files: V2RepoFiles,
  options: WriteV2RepoOptions = {},
): Promise<string[]> {
  await Deno.mkdir(destination, { recursive: true });

  const written: string[] = [];
  const writeText = async (name: string, content: string): Promise<void> => {
    await writeFileAtomic(pathJoin(destination, name), content);
    written.push(name);
  };
  await writeText(V2_FILE_NAMES.manifest, files.manifest);
  await writeText(V2_FILE_NAMES.typedef, files.typedef);
  await writeText(V2_FILE_NAMES.schedule, files.schedule);
  await writeText(V2_FILE_NAMES.payload, files.payload);
  await writeFileAtomic(
    pathJoin(destination, V2_FILE_NAMES.algodata),
    files.algodata,
  );
  written.push(V2_FILE_NAMES.algodata);
  if (options.writeSnapshotArtifact !== false) {
    await writeFileAtomic(
      pathJoin(destination, V2_FILE_NAMES.snapshot),
      files.snapshot,
    );
    written.push(V2_FILE_NAMES.snapshot);
  }

  const materialNames = Object.keys(files.materials).sort();
  if (materialNames.length > 0) {
    const materialDirectory = pathJoin(destination, V2_FILE_NAMES.materials);
    await Deno.mkdir(materialDirectory, { recursive: true });
    for (const name of materialNames) {
      if (!isValidMaterialName(name)) {
        throw new RepoError("非法的材料名（不能当文件名）: " + name);
      }
      const relative = V2_FILE_NAMES.materials + "/" + name;
      await writeFileAtomic(
        pathJoin(destination, relative),
        files.materials[name],
      );
      written.push(relative);
    }
  }

  const puzzleNames = Object.keys(files.puzzles).sort();
  if (puzzleNames.length > 0) {
    const puzzleDirectory = pathJoin(destination, V2_FILE_NAMES.puzzles);
    await Deno.mkdir(puzzleDirectory, { recursive: true });
    for (const name of puzzleNames) {
      if (name.includes("/") || name.includes("\\") || name.includes("..")) {
        throw new RepoError(`非法的 puzzle 名（不能当文件名）: ${name}`);
      }
      const relative =
        `${V2_FILE_NAMES.puzzles}/${name}${V2_FILE_NAMES.puzzleExtension}`;
      await writeFileAtomic(
        pathJoin(destination, relative),
        files.puzzles[name],
      );
      written.push(relative);
    }
  }

  return written;
}

/** 转换选项 */
export interface ConvertClassicOptions {
  /** 目标目录已存在时是否覆盖 */
  force?: boolean;
  /** 是否写 `repo.snapshot.json` 编译产物（默认 true） */
  writeSnapshotArtifact?: boolean;
}

/**
 * 把经典仓库目录转换成 v2 目录
 *
 * 写文件是逐个原子的（同目录 tmp → rename），避免半截文件；目标目录默认不允许已存在。
 */
export async function convertClassicRepoDir(
  source: string,
  destination: string,
  options: ConvertClassicOptions = {},
): Promise<ConvertClassicResult> {
  const texts = await readClassicRepoTexts(source);
  const snapshot = snapshotFromClassicTexts(texts);
  const files = v2FilesFromSnapshot(snapshot);

  if (!options.force && await exists(destination)) {
    throw new RepoError(`目标目录已存在: ${destination}（用 --force 覆盖）`);
  }
  const written = await writeV2RepoDir(destination, files, {
    writeSnapshotArtifact: options.writeSnapshotArtifact,
  });

  return {
    units: snapshot.payload.length,
    algodataEntries: snapshot.algodata.length,
    legacyTemplates: countLegacyTemplates(texts),
    contentHash: snapshot.contentHash,
    files: written,
    bytes: {
      manifest: files.manifest.length,
      typedef: files.typedef.length,
      schedule: files.schedule.length,
      payload: files.payload.length,
      algodata: files.algodata.byteLength,
      snapshot: files.snapshot.byteLength,
      puzzles: Object.values(files.puzzles).reduce(
        (sum, source) => sum + source.length,
        0,
      ),
      materials: Object.values(files.materials).reduce(
        (sum, text) => sum + text.length,
        0,
      ),
    },
  };
}

/** 经典文本里遗留 eval: 的出现次数（仅用于转换报告） */
function countLegacyTemplates(texts: ClassicRepoTexts): number {
  const sources = [texts.typedef, texts.schedule, texts.payload];
  return sources.reduce(
    (count, text) => count + (text.match(/eval:/g)?.length ?? 0),
    0,
  );
}

// ============================================================================
// 文件工具
// ============================================================================

function pathJoin(directory: string, name: string): string {
  return directory.endsWith("/")
    ? `${directory}${name}`
    : `${directory}/${name}`;
}

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw new RepoError(`无法检查目标目录: ${path}`, { cause: error });
  }
}

async function readTextRequired(
  directory: string,
  name: string,
): Promise<string> {
  try {
    return await Deno.readTextFile(pathJoin(directory, name));
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      throw new RepoError(`缺少仓库文件: ${pathJoin(directory, name)}`);
    }
    throw new RepoError(`读取仓库文件失败: ${pathJoin(directory, name)}`, {
      cause: error,
    });
  }
}

async function readOptionalText(
  directory: string,
  name: string,
): Promise<string | null> {
  try {
    return await Deno.readTextFile(pathJoin(directory, name));
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return null;
    throw new RepoError(`读取仓库文件失败: ${pathJoin(directory, name)}`, {
      cause: error,
    });
  }
}

async function readOptionalBytes(
  directory: string,
  name: string,
): Promise<Uint8Array | null> {
  try {
    return await Deno.readFile(pathJoin(directory, name));
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return null;
    throw new RepoError(`读取仓库文件失败: ${pathJoin(directory, name)}`, {
      cause: error,
    });
  }
}

/** 同目录临时文件 + rename，避免写到一半留下坏文件 */
async function writeFileAtomic(
  path: string,
  data: string | Uint8Array,
): Promise<void> {
  const temp = `${path}.tmp-${crypto.randomUUID()}`;
  try {
    if (typeof data === "string") {
      await Deno.writeTextFile(temp, data);
    } else {
      await Deno.writeFile(temp, data);
    }
    await Deno.rename(temp, path);
  } catch (error) {
    try {
      await Deno.remove(temp);
    } catch {
      // 清理失败不影响主错误
    }
    throw new RepoError(`写入文件失败: ${path}`, { cause: error });
  }
}
