/**
 * 附带资料（materials）模型与引用解析
 *
 * 附带资料是随内容包分发的独立可阅读文件（目前只支持 .md / .txt），
 * 单元 payload 通过保留键 ref 引用材料里的区间；运行时只把它当纯数据，
 * 不参与谜题/算法。
 *
 * 引用写法（data.ref）：
 *
 *   // 单材料多区间
 *   "[133:35~135:39,155:22~156:99]@教材.txt"
 *   // 多材料
 *   ["[1:1~2:3]@教材.txt", "[10:1~10:5]@笔记.md"]
 *   // 对象形式（可带 meta）
 *   { "material": "教材.txt", "ranges": ["133:35~135:39"], "meta": { "label": "重点" } }
 *
 * 区间语义：
 *
 * - 行/列都是 1-based；行按 \n 切分（兼容 \r\n，行内容不含 \r）；
 * - 列按 UTF-16 code unit 计（与 JS/Dart 字符串下标一致，emoji 占 2 列）；
 * - 区间半开 [start, end)，允许跨行、多区间、多材料；
 * - @ 同时接受全角 ＠；材料名不能包含 @ ＠ , ~ [ ] / \。
 *
 * 容错策略：解析失败只产生 warnings（调用方决定跳过或报错）；
 * 内容包安装前的严格校验见 bridge 的 inspectRepo。
 *
 * @module
 */

import type { JsonObject } from "../core/mod.ts";
import { RepoError, type RepoSnapshot, type RepoUnit } from "./types.ts";

/** 资料 mime（扩展名决定：.md → text/markdown，.txt → text/plain） */
export type MaterialMime = "text/markdown" | "text/plain";

/** Markdown 资料 mime */
export const MATERIAL_MIME_MARKDOWN: MaterialMime = "text/markdown";

/** 纯文本资料 mime */
export const MATERIAL_MIME_PLAIN: MaterialMime = "text/plain";

/** 允许的资料扩展名（小写比较） */
export const MATERIAL_EXTENSIONS = [".md", ".txt"] as const;

/** 单个资料文件的大小上限（UTF-8 字节，2 MiB） */
export const MATERIAL_MAX_FILE_BYTES = 2 * 1024 * 1024;

/** 全部资料的总大小上限（UTF-8 字节，16 MiB） */
export const MATERIAL_MAX_TOTAL_BYTES = 16 * 1024 * 1024;

/** 材料名里禁止出现的字符（@ / ＠ 是引用分隔符） */
export const MATERIAL_FORBIDDEN_NAME_CHARS = [
  "@",
  "＠",
  ",",
  "~",
  "[",
  "]",
  "/",
  "\\",
] as const;

/** 材料条目：扩展名决定 mime，text 是完整文件内容 */
export type MaterialFile = {
  mime: MaterialMime;
  text: string;
  meta?: JsonObject;
};

/** 材料集合（材料名 → 材料条目；有序列出时由调用方排序） */
export type MaterialsMap = Record<string, MaterialFile>;

/** 区间端点（1-based 行/列；列按 UTF-16 code unit） */
export interface MaterialRangePoint {
  line: number;
  column: number;
}

/** 解析后的区间（含 UTF-16 偏移，半开 [startOffset, endOffset)） */
export interface MaterialRange {
  start: MaterialRangePoint;
  end: MaterialRangePoint;
  startOffset: number;
  endOffset: number;
}

/** 一条可用的材料引用（区间都已解析/校验） */
export interface MaterialRef {
  material: string;
  ranges: MaterialRange[];
  meta?: JsonObject;
}

/** 引用解析的中间态：材料名 + 原始区间字符串（还没算 offset） */
export interface MaterialRefSpec {
  material: string;
  ranges: string[];
  meta?: JsonObject;
}

/** materialIndex 里的材料条目（size = UTF-8 字节数） */
export interface MaterialIndexEntry {
  name: string;
  mime: MaterialMime;
  size: number;
  meta?: JsonObject;
}

/** materialIndex 里一个单元的有效引用 */
export interface MaterialIndexUnit {
  ident: string;
  refs: MaterialRef[];
}

/** materialIndex 的完整返回结构 */
export interface MaterialIndex {
  materials: MaterialIndexEntry[];
  units: MaterialIndexUnit[];
  warnings: string[];
}

/** 引用解析结果：可用 refs + 被跳过的原因 */
export interface ResolvedMaterialRefs {
  refs: MaterialRef[];
  warnings: string[];
}

const encoder = new TextEncoder();

/** 引用字符串：[区间,...]@材料名（＠ 也接受） */
const MATERIAL_REF_PATTERN = /^\[([^\]]*)\][@＠](.+)$/;

/** 单个区间：行:列~行:列 */
const MATERIAL_RANGE_PATTERN = /^(\d+):(\d+)~(\d+):(\d+)$/;

/** 按扩展名给出 mime；不支持的扩展名返回 null（大小写不敏感） */
export function materialMimeByName(name: string): MaterialMime | null {
  const lower = name.toLowerCase();
  if (lower.endsWith(".md")) return MATERIAL_MIME_MARKDOWN;
  if (lower.endsWith(".txt")) return MATERIAL_MIME_PLAIN;
  return null;
}

/** 材料名是否合法（非空、扩展名支持、不含引用语法字符、无首尾空白） */
export function isValidMaterialName(name: unknown): name is string {
  if (typeof name !== "string" || name.length === 0) return false;
  if (name.trim() !== name) return false;
  if (name === "." || name === "..") return false;
  // 控制字符既不能当文件名，也会破坏 ref 语法
  for (let index = 0; index < name.length; index += 1) {
    const code = name.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return false;
  }
  for (const char of MATERIAL_FORBIDDEN_NAME_CHARS) {
    if (name.includes(char)) return false;
  }
  if (materialMimeByName(name) === null) return false;
  const extension = name.toLowerCase().endsWith(".md") ? ".md" : ".txt";
  // ".md" / ".txt" 这种只有扩展名的隐藏文件不接受
  return name.length > extension.length;
}

/** 文本的 UTF-8 字节数（材料大小限制与 materialIndex.size 都用它） */
export function materialTextByteSize(text: string): number {
  return encoder.encode(text).byteLength;
}

/** 解析单条材料条目（校验 mime/text/meta 与单文件大小） */
export function parseMaterialFile(value: unknown): MaterialFile {
  if (!isPlainObject(value)) {
    throw new RepoError("材料条目必须是对象");
  }
  let mime: MaterialMime;
  if (value["mime"] === MATERIAL_MIME_MARKDOWN) {
    mime = MATERIAL_MIME_MARKDOWN;
  } else if (value["mime"] === MATERIAL_MIME_PLAIN) {
    mime = MATERIAL_MIME_PLAIN;
  } else {
    throw new RepoError(
      "不支持的材料 mime: " + String(value["mime"]) +
        "（仅支持 " + MATERIAL_MIME_MARKDOWN + " / " +
        MATERIAL_MIME_PLAIN + "）",
    );
  }
  const text = value["text"];
  if (typeof text !== "string") {
    throw new RepoError("材料 text 必须是字符串");
  }
  const size = materialTextByteSize(text);
  if (size > MATERIAL_MAX_FILE_BYTES) {
    throw new RepoError(
      "材料大小超过上限: " + size + " 字节 > " +
        MATERIAL_MAX_FILE_BYTES + " 字节",
    );
  }
  const meta = value["meta"];
  if (meta === undefined) {
    return { mime, text };
  }
  if (!isPlainObject(meta)) {
    throw new RepoError("材料 meta 必须是对象");
  }
  return { mime, text, meta: meta as JsonObject };
}

/**
 * 校验并规范化 materials 映射
 *
 * 校验：材料名合法、mime 与扩展名一致、单文件 ≤2 MiB、总大小 ≤16 MiB。
 * 返回新对象（条目保留原 meta 引用），不修改入参。
 */
export function validateMaterialsMap(value: unknown): MaterialsMap {
  if (!isPlainObject(value)) {
    throw new RepoError("materials 必须是对象（材料名 → 材料条目）");
  }
  const materials: MaterialsMap = {};
  let totalBytes = 0;
  for (const [name, raw] of Object.entries(value)) {
    if (!isValidMaterialName(name)) {
      throw new RepoError(
        "非法的材料名: " + JSON.stringify(name) +
          "（仅支持 .md/.txt，且不能包含 @ ＠ , ~ [ ] / \\）",
      );
    }
    const file = parseMaterialFile(raw);
    const expectedMime = materialMimeByName(name);
    if (expectedMime === null || file.mime !== expectedMime) {
      throw new RepoError(
        "材料 " + name + " 的 mime (" + file.mime + ") 与扩展名不符（应为 " +
          expectedMime + "）",
      );
    }
    totalBytes += materialTextByteSize(file.text);
    if (totalBytes > MATERIAL_MAX_TOTAL_BYTES) {
      throw new RepoError(
        "材料总大小超过上限: " + totalBytes + " 字节 > " +
          MATERIAL_MAX_TOTAL_BYTES + " 字节",
      );
    }
    materials[name] = file;
  }
  return materials;
}

// ============================================================================
// 行/列 ↔ UTF-16 偏移
// ============================================================================

/** 按 \n 切行（兼容 \r\n；行内容不含 \r） */
export function materialLines(text: string): string[] {
  return text.split(/\r?\n/);
}

/** 每行第一个字符的 UTF-16 偏移（1-based 行号 → 下标 line - 1） */
export function materialLineStarts(text: string): number[] {
  const starts = [0];
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 0x0a) starts.push(index + 1);
  }
  return starts;
}

/** 1-based 端点 → UTF-16 偏移（越界抛 RepoError） */
export function materialOffsetOfPoint(
  text: string,
  point: MaterialRangePoint,
): number {
  const { line, column } = point;
  if (!Number.isInteger(line) || !Number.isInteger(column)) {
    throw new RepoError("区间行列必须是整数");
  }
  if (line < 1 || column < 1) {
    throw new RepoError("区间行列必须从 1 开始: " + line + ":" + column);
  }
  const lines = materialLines(text);
  const lineStarts = materialLineStarts(text);
  if (line > lines.length) {
    throw new RepoError("区间行号越界: " + line + " > " + lines.length);
  }
  if (column > lines[line - 1].length + 1) {
    throw new RepoError(
      "区间列号越界: " + line + ":" + column + " 超出该行长度 " +
        lines[line - 1].length,
    );
  }
  return lineStarts[line - 1] + column - 1;
}

/** UTF-16 偏移 → 1-based 端点（offset 允许 0..text.length） */
export function materialPointAtOffset(
  text: string,
  offset: number,
): MaterialRangePoint {
  if (!Number.isInteger(offset) || offset < 0 || offset > text.length) {
    throw new RepoError(
      "偏移越界: " + offset + "（文本长度 " + text.length + "）",
    );
  }
  const lineStarts = materialLineStarts(text);
  let line = 1;
  for (let index = 0; index < lineStarts.length; index += 1) {
    if (lineStarts[index] > offset) break;
    line = index + 1;
  }
  return { line, column: offset - lineStarts[line - 1] + 1 };
}

// ============================================================================
// 引用解析
// ============================================================================

/**
 * 解析 data.ref 的任意允许形状
 *
 * 支持字符串（单材料）、数组（多材料 / 混合对象）、对象（带可选 meta）。
 * 结构非法时抛 RepoError；区间内容不在这一步校验（留给
 * resolveMaterialRefs，这样单个坏区间不会连累同一条 ref 的其它区间）。
 */
export function parseMaterialRefValue(raw: unknown): MaterialRefSpec[] {
  if (typeof raw === "string") {
    return [parseMaterialRefString(raw)];
  }
  if (Array.isArray(raw)) {
    if (raw.length === 0) {
      throw new RepoError("ref 不能是空数组");
    }
    return raw.map((item, index) => {
      if (typeof item === "string") return parseMaterialRefString(item);
      if (isPlainObject(item)) return parseMaterialRefObject(item);
      throw new RepoError("ref[" + index + "] 必须是字符串或对象");
    });
  }
  if (isPlainObject(raw)) {
    return [parseMaterialRefObject(raw)];
  }
  throw new RepoError("ref 必须是字符串、数组或对象");
}

/** 解析 "[区间,...]@材料名" */
function parseMaterialRefString(raw: string): MaterialRefSpec {
  const text = raw.trim();
  const match = MATERIAL_REF_PATTERN.exec(text);
  if (match === null) {
    throw new RepoError(
      'ref 格式非法（应形如 "[1:1~2:3]@教材.txt"）: ' + raw,
    );
  }
  const material = match[2].trim();
  if (!isValidMaterialName(material)) {
    throw new RepoError("ref 里的材料名非法: " + match[2]);
  }
  const rawRanges = match[1].trim();
  if (rawRanges.length === 0) {
    throw new RepoError("ref 缺少区间: " + raw);
  }
  const ranges = rawRanges.split(",").map((range) => range.trim());
  if (ranges.some((range) => range.length === 0)) {
    throw new RepoError("ref 含空区间: " + raw);
  }
  return { material, ranges };
}

/** 解析 { material, ranges, meta? } 对象形式 */
function parseMaterialRefObject(
  value: Record<string, unknown>,
): MaterialRefSpec {
  const materialRaw = value["material"];
  if (typeof materialRaw !== "string") {
    throw new RepoError("ref.material 必须是字符串");
  }
  const material = materialRaw.trim();
  if (!isValidMaterialName(material)) {
    throw new RepoError("ref.material 非法: " + materialRaw);
  }

  const rangesRaw = value["ranges"];
  let ranges: string[];
  if (typeof rangesRaw === "string") {
    ranges = [rangesRaw];
  } else if (Array.isArray(rangesRaw)) {
    if (rangesRaw.length === 0) {
      throw new RepoError("ref.ranges 不能是空数组（材料 " + material + "）");
    }
    ranges = rangesRaw.map((range, index) => {
      if (typeof range !== "string") {
        throw new RepoError("ref.ranges[" + index + "] 必须是字符串");
      }
      return range;
    });
  } else {
    throw new RepoError("ref.ranges 必须是字符串或字符串数组");
  }

  const normalizedRanges = ranges.map((range) => range.trim());
  if (normalizedRanges.some((range) => range.length === 0)) {
    throw new RepoError("ref.ranges 含空区间（材料 " + material + "）");
  }

  const spec: MaterialRefSpec = { material, ranges: normalizedRanges };
  const meta = value["meta"];
  if (meta !== undefined) {
    if (!isPlainObject(meta)) {
      throw new RepoError("ref.meta 必须是对象");
    }
    spec.meta = meta as JsonObject;
  }
  return spec;
}

/**
 * 解析单条区间字符串（校验行列与越界，算出 UTF-16 偏移）
 *
 * 失败条件：格式非法、行列 < 1、越界、空区间或结束早于开始。
 */
export function parseMaterialRange(
  rangeText: string,
  materialText: string,
): MaterialRange {
  return parseMaterialRangeWithLines(
    rangeText,
    materialText,
    materialLines(materialText),
    materialLineStarts(materialText),
  );
}

function parseMaterialRangeWithLines(
  rangeText: string,
  _materialText: string,
  lines: readonly string[],
  lineStarts: readonly number[],
): MaterialRange {
  const match = MATERIAL_RANGE_PATTERN.exec(rangeText.trim());
  if (match === null) {
    throw new RepoError('区间格式非法（应形如 "1:1~2:3"）: ' + rangeText);
  }
  const startLine = Number(match[1]);
  const startColumn = Number(match[2]);
  const endLine = Number(match[3]);
  const endColumn = Number(match[4]);
  if (startLine < 1 || startColumn < 1 || endLine < 1 || endColumn < 1) {
    throw new RepoError("区间行列必须从 1 开始: " + rangeText);
  }
  if (startLine > lines.length) {
    throw new RepoError(
      "区间起始行越界: " + rangeText + "（材料共 " + lines.length + " 行）",
    );
  }
  if (endLine > lines.length) {
    throw new RepoError(
      "区间结束行越界: " + rangeText + "（材料共 " + lines.length + " 行）",
    );
  }
  if (startColumn > lines[startLine - 1].length + 1) {
    throw new RepoError(
      "区间起始列越界: " + rangeText + "（第 " + startLine + " 行长度 " +
        lines[startLine - 1].length + "）",
    );
  }
  if (endColumn > lines[endLine - 1].length + 1) {
    throw new RepoError(
      "区间结束列越界: " + rangeText + "（第 " + endLine + " 行长度 " +
        lines[endLine - 1].length + "）",
    );
  }
  const startOffset = lineStarts[startLine - 1] + startColumn - 1;
  const endOffset = lineStarts[endLine - 1] + endColumn - 1;
  if (endOffset < startOffset) {
    throw new RepoError("区间结束早于开始: " + rangeText);
  }
  if (endOffset === startOffset) {
    throw new RepoError("区间为空: " + rangeText);
  }
  return {
    start: { line: startLine, column: startColumn },
    end: { line: endLine, column: endColumn },
    startOffset,
    endOffset,
  };
}

/**
 * 把解析出的 spec 解析成可用的 refs（材料存在 + 区间可解析/不越界）
 *
 * 坏掉的材料/区间写进 warnings 并跳过；一条 ref 的所有区间都坏时整条跳过。
 */
export function resolveMaterialRefs(
  specs: readonly MaterialRefSpec[],
  materials: Readonly<MaterialsMap>,
): ResolvedMaterialRefs {
  const refs: MaterialRef[] = [];
  const warnings: string[] = [];
  for (const spec of specs) {
    const file = materials[spec.material];
    if (file === undefined) {
      warnings.push("材料不存在: " + spec.material);
      continue;
    }
    const lines = materialLines(file.text);
    const lineStarts = materialLineStarts(file.text);
    const ranges: MaterialRange[] = [];
    for (const rawRange of spec.ranges) {
      try {
        ranges.push(
          parseMaterialRangeWithLines(rawRange, file.text, lines, lineStarts),
        );
      } catch (error) {
        warnings.push(
          "材料 " + spec.material + " 的区间无法解析: " +
            errorMessage(error),
        );
      }
    }
    if (ranges.length === 0) continue;
    const ref: MaterialRef = { material: spec.material, ranges };
    if (spec.meta !== undefined) ref.meta = spec.meta;
    refs.push(ref);
  }
  return { refs, warnings };
}

/**
 * 容错版引用解析：形状非法也只返回 warning（运行时 state/materialIndex 用）
 */
export function resolveMaterialRefValue(
  raw: unknown,
  materials: Readonly<MaterialsMap>,
): ResolvedMaterialRefs {
  let specs: MaterialRefSpec[];
  try {
    specs = parseMaterialRefValue(raw);
  } catch (error) {
    return { refs: [], warnings: ["ref 无法解析: " + errorMessage(error)] };
  }
  return resolveMaterialRefs(specs, materials);
}

/**
 * 组装 materialIndex（材料列表 + 有有效 refs 的单元 + warnings）
 *
 * 单元顺序 = payload 顺序；材料按名字排序；损坏的 ref 跳过并写 warning。
 */
export function materialIndexFromSnapshot(repo: RepoSnapshot): MaterialIndex {
  const materials = repo.materials ?? {};
  const entries: MaterialIndexEntry[] = Object.keys(materials).sort().map(
    (name) => {
      const file = materials[name];
      const entry: MaterialIndexEntry = {
        name,
        mime: file.mime,
        size: materialTextByteSize(file.text),
      };
      if (file.meta !== undefined) entry.meta = file.meta;
      return entry;
    },
  );

  const units: MaterialIndexUnit[] = [];
  const warnings: string[] = [];
  for (const unit of repo.payload) {
    const raw = refValueOfUnit(unit);
    if (raw === undefined) continue;
    const resolved = resolveMaterialRefValue(raw, materials);
    for (const warning of resolved.warnings) {
      warnings.push("unit " + unit.ident + ": " + warning);
    }
    if (resolved.refs.length > 0) {
      units.push({ ident: unit.ident, refs: resolved.refs });
    }
  }
  return { materials: entries, units, warnings };
}

/** 取单元 payload 里的 ref（没有时 undefined） */
export function refValueOfUnit(unit: RepoUnit): unknown {
  return unit.data["ref"];
}

// ============================================================================
// 内部工具
// ============================================================================

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
