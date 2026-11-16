/**
 * 作者工具 CLI 的仓库源加载与 lint 引擎
 *
 * 与 `DenoRepoStore.load()`（严格解析、一次失败就抛错）不同，这里把能发现的
 * 问题都收集成 **diagnostics**，让 `repo lint` 一次列出所有错误/警告，
 * 并尽量带文件名/行号（payload.toml 的 `[[unit]]` / `ident` 行号靠扫描源码
 * 文本得到；TOML 解析错误的行列由 `@std/toml` 的消息给出）。
 *
 * 规则分两档：
 *
 * - error：仓库不可用（TOML 不可解析、ident 缺失/重复、payload 结构错误、
 *   materials 名/大小非法、ref 语法/材料缺失/区间越界、contentHash 无法生成）；
 * - warning：可以加载但大概率是笔误（manifest 缺 version/title、payload 为空、
 *   单元 data 为空表、未被引用的材料、materials 下被忽略的文件）。
 *
 * `--strict` 把 warning 也当失败（退出码 1）。
 *
 * @module
 */

import type { JsonObject } from "../core/mod.ts";
import type { PuzzleSource } from "../puzzles/ir.ts";
import { snapshotFromV2Texts } from "./from_v2.ts";
import { findLegacyTemplate } from "./legacy_guard.ts";
import {
  isValidMaterialName,
  MATERIAL_MAX_FILE_BYTES,
  MATERIAL_MAX_TOTAL_BYTES,
  materialMimeByName,
  type MaterialsMap,
  parseMaterialRefValue,
  refValueOfUnit,
  resolveMaterialRefs,
} from "./materials.ts";
import { V2_FILE_NAMES } from "./paths.ts";
import { decodeAlgodataFile } from "./snapshot.ts";
import { parseTomlObject } from "./toml_util.ts";
import { REPO_FORMAT_VERSION, RepoError, type RepoSnapshot } from "./types.ts";

/** 诊断级别 */
export type DiagnosticSeverity = "error" | "warning";

/** 一条诊断（尽量带文件/行号；行号 1-based） */
export interface Diagnostic {
  severity: DiagnosticSeverity;
  /** 稳定的机器可读码，例如 PAYLOAD_DUPLICATE_IDENT */
  code: string;
  message: string;
  /** 相对仓库根的文件名，例如 payload.toml / materials/教材.txt */
  file?: string;
  line?: number;
  column?: number;
}

/** lint 统计 */
export interface LintStats {
  /** payload 里 [[unit]] 的条数（含结构非法的条目） */
  units: number;
  /** materials 文件数（已读入的 .md/.txt） */
  materials: number;
  /** 可解析的 ref 条目数（一个 material + 若干 range 记 1 条，与 bridge 一致） */
  refs: number;
  /** puzzles/*.lisp 数量 */
  puzzles: number;
  /** materials 总字节数（UTF-8） */
  materialBytes: number;
}

/** lint 结果 */
export interface LintReport {
  directory: string;
  /** 是否通过（errors 为 0；--strict 时 warnings 也必须为 0） */
  ok: boolean;
  errors: number;
  warnings: number;
  diagnostics: Diagnostic[];
  /** 能生成快照时才有：仓库内容指纹 */
  contentHash?: string;
  stats: LintStats;
}

/** lint 选项 */
export interface LintOptions {
  /** 把 warning 当 error（影响 ok 与退出码，不改 diagnostics 的 severity） */
  strict?: boolean;
}

/** 读入的一份材料 */
export interface SourceMaterial {
  name: string;
  text: string;
  /** UTF-8 字节数 */
  bytes: number;
}

/**
 * 读入的 repo v2 源
 *
 * 只做文件读取与 UTF-8 解码，不判断内容对不对；读不到的文件/文件级问题
 * 放进 `diagnostics`，让 lint 统一输出。
 */
export interface LoadedRepoSource {
  directory: string;
  manifest?: string;
  typedef?: string;
  schedule?: string;
  payload?: string;
  /** algodata.json 字节（可选；损坏时由 lint 报 ALGODATA_INVALID） */
  algodataBytes?: Uint8Array;
  materials: SourceMaterial[];
  /** materials/ 下被忽略的条目名（扩展名不支持 / 不是普通文件） */
  ignoredMaterials: string[];
  puzzles: PuzzleSource[];
  /** 文件级诊断（缺文件、读取失败、materials 被忽略等） */
  diagnostics: Diagnostic[];
}

const MATERIALS_PREFIX = V2_FILE_NAMES.materials + "/";

/** 追加一条诊断（severity 在前，lint 内部用） */
type AddDiagnostic = (
  severity: DiagnosticSeverity,
  code: string,
  message: string,
  file?: string,
  line?: number,
  column?: number,
) => void;

/** 已绑定 severity 的诊断回调（各校验函数用） */
type Report = (
  code: string,
  message: string,
  file?: string,
  line?: number,
  column?: number,
) => void;

/**
 * 读取一个 repo v2 源目录
 *
 * @throws {RepoError} 目录不存在/不是目录/无法枚举时
 */
export async function loadRepoSource(
  directory: string,
): Promise<LoadedRepoSource> {
  const diagnostics: Diagnostic[] = [];
  const stat = await statOrNull(directory);
  if (stat === null) {
    throw new RepoError("目录不存在: " + directory);
  }
  if (!stat.isDirectory) {
    throw new RepoError("不是目录: " + directory);
  }

  const source: LoadedRepoSource = {
    directory,
    materials: [],
    ignoredMaterials: [],
    puzzles: [],
    diagnostics,
  };

  const [manifest, typedef, schedule, payload] = await Promise.all([
    readOptionalText(directory, V2_FILE_NAMES.manifest, diagnostics),
    readOptionalText(directory, V2_FILE_NAMES.typedef, diagnostics),
    readOptionalText(directory, V2_FILE_NAMES.schedule, diagnostics),
    readOptionalText(directory, V2_FILE_NAMES.payload, diagnostics),
  ]);
  if (manifest !== null) source.manifest = manifest;
  if (typedef !== null) source.typedef = typedef;
  if (schedule !== null) source.schedule = schedule;
  if (payload !== null) source.payload = payload;

  const algodataBytes = await readOptionalBytes(
    directory,
    V2_FILE_NAMES.algodata,
    diagnostics,
  );
  if (algodataBytes !== null) source.algodataBytes = algodataBytes;

  await loadMaterials(source, diagnostics);
  await loadPuzzles(source, diagnostics);

  return source;
}

/**
 * 严格校验快照里所有 payload 的 ref（材料存在、区间不越界/非空）
 *
 * 与运行时相反：这里任何坏引用都抛 {@link RepoError}，不做降级。
 *
 * @returns 可解析的 ref 条目数（一个 material + 若干 range 记 1 条）
 */
export function validateSnapshotMaterialRefs(repo: RepoSnapshot): number {
  const materials = repo.materials ?? {};
  let refCount = 0;
  for (const unit of repo.payload) {
    const raw = refValueOfUnit(unit);
    if (raw === undefined) continue;
    let specs;
    try {
      specs = parseMaterialRefValue(raw);
    } catch (error) {
      throw new RepoError(
        "payload." + unit.ident + ".ref 非法: " + errorMessage(error),
        { cause: error },
      );
    }
    const resolved = resolveMaterialRefs(specs, materials);
    if (resolved.warnings.length > 0) {
      throw new RepoError(
        "payload." + unit.ident + ".ref 无法解析: " + resolved.warnings[0],
      );
    }
    refCount += resolved.refs.length;
  }
  return refCount;
}

/**
 * 对读入的源做全量 lint
 *
 * 纯函数（不再碰 fs）；读文件阶段的问题已经在 `source.diagnostics` 里。
 */
export function lintRepoSource(
  source: LoadedRepoSource,
  options: LintOptions = {},
): LintReport {
  const diagnostics: Diagnostic[] = [...source.diagnostics];
  const addDiagnostic: AddDiagnostic = (
    severity,
    code,
    message,
    file,
    line,
    column,
  ) => {
    const diagnostic: Diagnostic = { severity, code, message };
    if (file !== undefined) diagnostic.file = file;
    if (line !== undefined) diagnostic.line = line;
    if (column !== undefined) diagnostic.column = column;
    diagnostics.push(diagnostic);
  };
  const error: Report = (code, message, file, line, column) =>
    addDiagnostic("error", code, message, file, line, column);
  const warning: Report = (code, message, file, line, column) =>
    addDiagnostic("warning", code, message, file, line, column);

  const parsed = {
    manifest: parseText(source.manifest, V2_FILE_NAMES.manifest, error),
    typedef: parseText(source.typedef, V2_FILE_NAMES.typedef, error),
    schedule: parseText(source.schedule, V2_FILE_NAMES.schedule, error),
    payload: parseText(source.payload, V2_FILE_NAMES.payload, error),
  };

  lintManifest(parsed.manifest, error, warning);
  for (
    const [file, value] of [
      [V2_FILE_NAMES.typedef, parsed.typedef],
      [V2_FILE_NAMES.schedule, parsed.schedule],
    ] as const
  ) {
    if (value === undefined) continue;
    const path = findLegacyTemplate(value, file.replace(/\.toml$/, ""));
    if (path !== null) {
      error(
        "LEGACY_TEMPLATE",
        file + " 含遗留 eval: 模板 (" + path + ")；v2 只支持 lisp:，请先迁移",
        file,
      );
    }
  }

  const payloadUnits = collectPayloadUnits(
    source.payload,
    parsed.payload,
    error,
  );
  const usableMaterials = lintMaterials(source, warning, error);
  const usedMaterials = new Set<string>();
  let refCount = 0;
  for (const unit of payloadUnits.units) {
    if (Object.keys(unit.data).length === 0) {
      warning(
        "PAYLOAD_EMPTY_DATA",
        "单元 " + unit.ident + " 的 data 是空表",
        V2_FILE_NAMES.payload,
        unit.line,
      );
    }
    const legacy = findLegacyTemplate(unit.data, "data");
    if (legacy !== null) {
      error(
        "LEGACY_TEMPLATE",
        "payload." + unit.ident + " 含遗留 eval: 模板 (" + legacy +
          ")；v2 只支持 lisp:",
        V2_FILE_NAMES.payload,
        unit.line,
      );
    }
    refCount += lintUnitRef(unit, usableMaterials, usedMaterials, error);
  }
  if (payloadUnits.rawCount === 0 && parsed.payload !== undefined) {
    warning(
      "PAYLOAD_EMPTY",
      "payload 没有任何 [[unit]]，内容包会是空的",
      V2_FILE_NAMES.payload,
    );
  }
  if (payloadUnits.rawCount > 0) {
    for (const material of source.materials) {
      if (
        isValidMaterialName(material.name) &&
        !usedMaterials.has(material.name)
      ) {
        warning(
          "MATERIAL_UNUSED",
          "材料没有被任何单元 ref 引用: " + material.name,
          MATERIALS_PREFIX + material.name,
        );
      }
    }
  }

  if (source.algodataBytes !== undefined) {
    try {
      decodeAlgodataFile(source.algodataBytes);
    } catch (cause) {
      error(
        "ALGODATA_INVALID",
        "algodata.json 无法解析: " + errorMessage(cause),
        V2_FILE_NAMES.algodata,
      );
    }
  }

  let contentHash: string | undefined;
  if (
    source.manifest !== undefined && source.typedef !== undefined &&
    source.schedule !== undefined && source.payload !== undefined
  ) {
    try {
      const snapshot = snapshotFromV2Texts({
        manifest: source.manifest,
        typedef: source.typedef,
        schedule: source.schedule,
        payload: source.payload,
        algodata: source.algodataBytes ?? null,
        materials: materialsTextMap(usableMaterials),
        puzzles: source.puzzles,
      });
      contentHash = snapshot.contentHash;
    } catch (cause) {
      // 前面已经把具体问题拆成结构化诊断；这里只兜底快照/指纹生成失败，
      // 避免重复报同一个错。
      if (!diagnostics.some((item) => item.severity === "error")) {
        error(
          "REPO_INVALID",
          "无法生成仓库快照/contentHash: " + errorMessage(cause),
        );
      }
    }
  }

  const errors = diagnostics.filter((item) => item.severity === "error").length;
  const warnings =
    diagnostics.filter((item) => item.severity === "warning").length;
  const strict = options.strict === true;
  const result: LintReport = {
    directory: source.directory,
    ok: errors === 0 && (!strict || warnings === 0),
    errors,
    warnings,
    diagnostics,
    stats: {
      units: payloadUnits.rawCount,
      materials: source.materials.length,
      refs: refCount,
      puzzles: source.puzzles.length,
      materialBytes: source.materials.reduce(
        (sum, material) => sum + material.bytes,
        0,
      ),
    },
  };
  if (contentHash !== undefined) result.contentHash = contentHash;
  return result;
}

// ============================================================================
// 各部分的校验
// ============================================================================

function lintManifest(
  manifest: JsonObject | undefined,
  error: Report,
  warning: Report,
): void {
  if (manifest === undefined) return;
  const file = V2_FILE_NAMES.manifest;
  if (manifest["format_version"] !== REPO_FORMAT_VERSION) {
    error(
      "MANIFEST_FORMAT_VERSION",
      "manifest.format_version 必须是 " + REPO_FORMAT_VERSION + "，收到: " +
        String(manifest["format_version"]),
      file,
    );
  }
  const packageName = manifest["package"];
  if (typeof packageName !== "string" || packageName.trim().length === 0) {
    error(
      "MANIFEST_PACKAGE_MISSING",
      "manifest.package 缺失或为空（打包/分发必需）",
      file,
    );
  }
  if (
    typeof manifest["version"] !== "string" ||
    manifest["version"].trim() === ""
  ) {
    warning(
      "MANIFEST_VERSION_MISSING",
      "manifest.version 缺失，打包时会回退到默认版本",
      file,
    );
  }
  if (
    typeof manifest["title"] !== "string" || manifest["title"].trim() === ""
  ) {
    warning(
      "MANIFEST_TITLE_MISSING",
      "manifest.title 缺失，inspect/预览里只能显示 package 名",
      file,
    );
  }
}

/** payload 里的一个单元（已做结构校验） */
interface LocatedUnit {
  ident: string;
  data: JsonObject;
  /** ident 所在行（找不到时回退到 [[unit]] 行） */
  line?: number;
}

interface CollectedUnits {
  units: LocatedUnit[];
  /** payload 里 [[unit]] 的原始条数（含结构非法的条目） */
  rawCount: number;
}

function collectPayloadUnits(
  payloadText: string | undefined,
  parsed: JsonObject | undefined,
  error: Report,
): CollectedUnits {
  if (parsed === undefined) return { units: [], rawCount: 0 };
  const rawUnits = parsed["unit"];
  const file = V2_FILE_NAMES.payload;
  if (rawUnits === undefined) {
    error(
      "PAYLOAD_SHAPE",
      "payload.toml 缺少 unit 数组（应为 [[unit]] 表数组）",
      file,
    );
    return { units: [], rawCount: 0 };
  }
  if (!Array.isArray(rawUnits)) {
    error(
      "PAYLOAD_SHAPE",
      "payload.toml 的 unit 必须是数组（[[unit]]）",
      file,
    );
    return { units: [], rawCount: 0 };
  }
  const locations = payloadText === undefined
    ? []
    : locatePayloadUnits(payloadText);
  const identities = new Map<string, number>();
  const units: LocatedUnit[] = [];

  rawUnits.forEach((entry, index) => {
    const location = locations[index];
    const blockLine = location?.line;
    const identLine = location?.identLine ?? blockLine;
    if (!isPlainObject(entry)) {
      error(
        "PAYLOAD_UNIT",
        "payload 第 " + (index + 1) + " 个单元必须是表（[[unit]]）",
        file,
        blockLine,
      );
      return;
    }
    const ident = entry["ident"];
    if (typeof ident !== "string" || ident.length === 0) {
      error(
        "PAYLOAD_IDENT",
        "payload 第 " + (index + 1) + " 个单元缺少非空 ident",
        file,
        blockLine,
      );
      return;
    }
    if (identities.has(ident)) {
      error(
        "PAYLOAD_DUPLICATE_IDENT",
        "重复的 ident: " + ident + "（首次出现于第 " +
          identities.get(ident) + " 行）",
        file,
        identLine,
      );
      return;
    }
    identities.set(ident, identLine ?? blockLine ?? 0);
    const data = entry["data"];
    if (!isPlainObject(data)) {
      error(
        "PAYLOAD_DATA",
        "单元 " + ident + " 缺少 [unit.data] 表",
        file,
        identLine,
      );
      return;
    }
    units.push({ ident, data, line: identLine });
  });
  return { units, rawCount: rawUnits.length };
}

function lintMaterials(
  source: LoadedRepoSource,
  warning: Report,
  error: Report,
): MaterialsMap {
  const usable: MaterialsMap = {};
  let totalBytes = 0;
  for (const name of source.ignoredMaterials) {
    warning(
      "MATERIAL_IGNORED",
      "materials/ 下只认 .md / .txt，已忽略: " + name,
      MATERIALS_PREFIX + name,
    );
  }
  for (const material of source.materials) {
    const file = MATERIALS_PREFIX + material.name;
    const mime = materialMimeByName(material.name);
    let valid = true;
    if (!isValidMaterialName(material.name)) {
      error(
        "MATERIAL_NAME",
        "非法的材料文件名: " + JSON.stringify(material.name) +
          "（仅 .md/.txt，且不能包含 @ ＠ , ~ [ ] / \\，不能有首尾空白）",
        file,
      );
      valid = false;
    }
    if (material.bytes > MATERIAL_MAX_FILE_BYTES) {
      error(
        "MATERIAL_SIZE",
        "材料超过单文件上限: " + material.bytes + " B > " +
          MATERIAL_MAX_FILE_BYTES + " B",
        file,
      );
      valid = false;
    }
    totalBytes += material.bytes;
    if (valid && mime !== null) {
      usable[material.name] = { mime, text: material.text };
    }
  }
  if (totalBytes > MATERIAL_MAX_TOTAL_BYTES) {
    error(
      "MATERIAL_TOTAL_SIZE",
      "materials 总大小超过上限: " + totalBytes + " B > " +
        MATERIAL_MAX_TOTAL_BYTES + " B",
      V2_FILE_NAMES.materials,
    );
  }
  return usable;
}

function lintUnitRef(
  unit: LocatedUnit,
  materials: Readonly<MaterialsMap>,
  usedMaterials: Set<string>,
  error: Report,
): number {
  const raw = unit.data["ref"];
  if (raw === undefined) return 0;
  let specs;
  try {
    specs = parseMaterialRefValue(raw);
  } catch (cause) {
    error(
      "REF_INVALID",
      "单元 " + unit.ident + " 的 ref 非法: " + errorMessage(cause),
      V2_FILE_NAMES.payload,
      unit.line,
    );
    return 0;
  }
  for (const spec of specs) usedMaterials.add(spec.material);
  const resolved = resolveMaterialRefs(specs, materials);
  for (const item of resolved.warnings) {
    const missing = item.startsWith("材料不存在");
    error(
      missing ? "REF_MATERIAL_MISSING" : "REF_INVALID",
      "单元 " + unit.ident + " 的 ref 无法解析: " + item,
      V2_FILE_NAMES.payload,
      unit.line,
    );
  }
  return resolved.refs.length;
}

// ============================================================================
// TOML / 行号工具
// ============================================================================

function parseText(
  text: string | undefined,
  file: string,
  error: Report,
): JsonObject | undefined {
  if (text === undefined) return undefined;
  try {
    return parseTomlObject(text, file);
  } catch (cause) {
    // parseTomlObject 会把 @std/toml 的原始错误挂在 cause 上（含行列），
    // 诊断里要带上它，作者才知道去哪一行改。
    const message = errorMessage(cause);
    const detail = cause instanceof Error && cause.cause !== undefined
      ? errorMessage(cause.cause)
      : "";
    const fullMessage = detail.length === 0
      ? message
      : message + "（" + detail + "）";
    const position = tomlErrorPosition(fullMessage);
    error(
      "TOML_PARSE",
      fullMessage,
      file,
      position?.line,
      position?.column,
    );
    return undefined;
  }
}

/** 从 @std/toml 的错误消息里取行列（没有就返回 undefined） */
export function tomlErrorPosition(
  message: string,
): { line: number; column: number } | undefined {
  const match = /line (\d+), column (\d+)/.exec(message);
  if (match === null) return undefined;
  return { line: Number(match[1]), column: Number(match[2]) };
}

/** payload.toml 里每个 [[unit]] 块的位置与 ident 行 */
export interface PayloadUnitLocation {
  /** [[unit]] 行（1-based） */
  line: number;
  /** ident = "..." 行（1-based；块里没有时 undefined） */
  identLine?: number;
  ident?: string;
}

/** 扫描 payload.toml，定位每个 [[unit]] 块与其 ident 行 */
export function locatePayloadUnits(
  payloadText: string,
): PayloadUnitLocation[] {
  const lines = payloadText.split(/\r?\n/);
  const locations: PayloadUnitLocation[] = [];
  let current: PayloadUnitLocation | undefined;
  let inDataTable = false;
  for (let index = 0; index < lines.length; index += 1) {
    const trimmed = lines[index].trim();
    if (trimmed.startsWith("[[unit]]")) {
      current = { line: index + 1 };
      locations.push(current);
      inDataTable = false;
      continue;
    }
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      inDataTable = true;
      continue;
    }
    if (current === undefined || inDataTable) continue;
    if (current.identLine !== undefined) continue;
    const match = /^ident\s*=\s*(.+)$/.exec(trimmed);
    if (match === null) continue;
    const ident = parseTomlStringLiteral(match[1]);
    if (ident === undefined) continue;
    current.identLine = index + 1;
    current.ident = ident;
  }
  return locations;
}

/** 解析单行 TOML 字符串字面量（basic/literal），失败返回 undefined */
function parseTomlStringLiteral(raw: string): string | undefined {
  const text = raw.trim();
  if (text.length < 2) return undefined;
  if (text.startsWith('"') && text.endsWith('"')) {
    try {
      return JSON.parse(text) as string;
    } catch {
      return text.slice(1, -1);
    }
  }
  if (text.startsWith("'") && text.endsWith("'")) {
    return text.slice(1, -1);
  }
  return undefined;
}

// ============================================================================
// 文件读取工具
// ============================================================================

async function readOptionalText(
  directory: string,
  name: string,
  diagnostics: Diagnostic[],
): Promise<string | null> {
  try {
    return await Deno.readTextFile(joinPath(directory, name));
  } catch (cause) {
    if (cause instanceof Deno.errors.NotFound) {
      diagnostics.push({
        severity: "error",
        code: "MISSING_FILE",
        message: "缺少必需文件: " + name,
        file: name,
      });
      return null;
    }
    diagnostics.push({
      severity: "error",
      code: "FILE_READ",
      message: "读取失败: " + name + "（" + errorMessage(cause) + "）",
      file: name,
    });
    return null;
  }
}

async function readOptionalBytes(
  directory: string,
  name: string,
  diagnostics: Diagnostic[],
): Promise<Uint8Array | null> {
  try {
    return await Deno.readFile(joinPath(directory, name));
  } catch (cause) {
    if (cause instanceof Deno.errors.NotFound) return null;
    diagnostics.push({
      severity: "error",
      code: "FILE_READ",
      message: "读取失败: " + name + "（" + errorMessage(cause) + "）",
      file: name,
    });
    return null;
  }
}

async function loadMaterials(
  source: LoadedRepoSource,
  diagnostics: Diagnostic[],
): Promise<void> {
  const directory = joinPath(source.directory, V2_FILE_NAMES.materials);
  const entries = await readDirectoryOrNull(directory);
  if (entries === null) return;
  for (const entry of entries) {
    if (!entry.isFile || materialMimeByName(entry.name) === null) {
      source.ignoredMaterials.push(entry.name);
      continue;
    }
    const relative = MATERIALS_PREFIX + entry.name;
    try {
      const bytes = await Deno.readFile(joinPath(directory, entry.name));
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        diagnostics.push({
          severity: "error",
          code: "MATERIAL_READ",
          message: "材料不是合法的 UTF-8 文本: " + entry.name,
          file: relative,
        });
        continue;
      }
      source.materials.push({
        name: entry.name,
        text,
        bytes: bytes.byteLength,
      });
    } catch (cause) {
      diagnostics.push({
        severity: "error",
        code: "MATERIAL_READ",
        message: "读取材料失败: " + entry.name + "（" +
          errorMessage(cause) + "）",
        file: relative,
      });
    }
  }
}

async function loadPuzzles(
  source: LoadedRepoSource,
  diagnostics: Diagnostic[],
): Promise<void> {
  const directory = joinPath(source.directory, V2_FILE_NAMES.puzzles);
  const entries = await readDirectoryOrNull(directory);
  if (entries === null) return;
  for (const entry of entries) {
    if (!entry.isFile) continue;
    if (!entry.name.endsWith(V2_FILE_NAMES.puzzleExtension)) continue;
    const name = entry.name.slice(0, -V2_FILE_NAMES.puzzleExtension.length);
    const relative = V2_FILE_NAMES.puzzles + "/" + entry.name;
    if (name.length === 0) {
      diagnostics.push({
        severity: "error",
        code: "PUZZLE_NAME",
        message: "非法的 puzzle 文件名: " + entry.name,
        file: relative,
      });
      continue;
    }
    try {
      source.puzzles.push({
        name,
        source: await Deno.readTextFile(joinPath(directory, entry.name)),
      });
    } catch (cause) {
      diagnostics.push({
        severity: "error",
        code: "PUZZLE_READ",
        message: "读取 puzzle 失败: " + entry.name + "（" +
          errorMessage(cause) + "）",
        file: relative,
      });
    }
  }
  source.puzzles.sort((left, right) => left.name.localeCompare(right.name));
}

async function statOrNull(path: string): Promise<Deno.FileInfo | null> {
  try {
    return await Deno.stat(path);
  } catch (cause) {
    if (cause instanceof Deno.errors.NotFound) return null;
    throw new RepoError(
      "无法访问目录: " + path + "（" + errorMessage(cause) + "）",
      { cause },
    );
  }
}

async function readDirectoryOrNull(
  path: string,
): Promise<Deno.DirEntry[] | null> {
  try {
    const entries: Deno.DirEntry[] = [];
    for await (const entry of Deno.readDir(path)) entries.push(entry);
    entries.sort((left, right) => left.name.localeCompare(right.name));
    return entries;
  } catch (cause) {
    if (cause instanceof Deno.errors.NotFound) return null;
    throw new RepoError(
      "无法读取目录: " + path + "（" + errorMessage(cause) + "）",
      { cause },
    );
  }
}

// ============================================================================
// 小工具
// ============================================================================

function materialsTextMap(
  materials: Readonly<MaterialsMap>,
): Record<string, string> | undefined {
  const names = Object.keys(materials).sort();
  if (names.length === 0) return undefined;
  const map: Record<string, string> = {};
  for (const name of names) map[name] = materials[name].text;
  return map;
}

function joinPath(directory: string, name: string): string {
  return directory.endsWith("/") ? directory + name : directory + "/" + name;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
