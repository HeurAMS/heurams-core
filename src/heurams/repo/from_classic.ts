/**
 * 经典仓库 → RepoSnapshot（纯函数）
 *
 * 输入是经典五件套的文本（manifest/typedef/schedule/payload 为 TOML，
 * algodata 为 Python 风格 JSON），输出 v2 的 {@link RepoSnapshot}。
 *
 * 这个转换器做了三件关键的事：
 *
 * 1. **保序**：payload 经典格式是"以 ident 为键的表"，JS 对象会重排整数样键；
 *    所以直接扫描 TOML 顶层表头得到源文件顺序，再把解析结果按该顺序重排。
 * 2. **模板迁移**：typedef/schedule/payload 里的 `eval:` 统一迁成 `lisp:`，
 *    转换后立刻检查是否还有遗留（不允许静默保留）。
 * 3. **宽容 algodata**：经典 algodata 是 Python `json.dump` 产物（含裸 Infinity/NaN），
 *    用 tolerant parser 读入，保持数值语义。
 *
 * @module
 */

import { isJsonObject, type JsonObject } from "../core/mod.ts";
import { assertNoLegacyTemplates } from "./legacy_guard.ts";
import { migrateTemplates } from "./migrate_templates.ts";
import { sealRepoSnapshot } from "./snapshot.ts";
import { parseTolerantJson } from "./tolerant_json.ts";
import { parseTomlObject } from "./toml_util.ts";
import {
  type AlgodataEntry,
  REPO_FORMAT_VERSION,
  RepoError,
  type RepoSnapshot,
  type RepoUnit,
} from "./types.ts";

/** 经典仓库的文本输入（文件名 → 内容；algodata 可选） */
export interface ClassicRepoTexts {
  manifest: string;
  typedef: string;
  schedule: string;
  payload: string;
  /** 经典 algodata.json；可为空（没有用户状态时） */
  algodata?: string | null;
}

/**
 * 把经典仓库文本转成 v2 快照
 *
 * @throws RepoError TOML/algodata 格式错误、payload 结构非法
 * @throws UnsupportedTemplateError 模板迁移器不支持的 Python 表达式
 */
export function snapshotFromClassicTexts(
  texts: ClassicRepoTexts,
): RepoSnapshot {
  const manifest: JsonObject = {
    ...parseTomlObject(texts.manifest, "manifest.toml"),
    format_version: REPO_FORMAT_VERSION,
  };
  const typedef = migrateObject(
    parseTomlObject(texts.typedef, "typedef.toml"),
    "typedef.toml",
  );
  const schedule = migrateObject(
    parseTomlObject(texts.schedule, "schedule.toml"),
    "schedule.toml",
  );

  const payloadParsed = parseTomlObject(texts.payload, "payload.toml");
  const orderedIdents = mergeOrder(
    scanTopLevelTableKeys(texts.payload),
    Object.keys(payloadParsed),
  );
  const payload: RepoUnit[] = orderedIdents.map((ident) => {
    const raw = payloadParsed[ident];
    if (!isJsonObject(raw)) {
      throw new RepoError(`payload.${ident} 必须是 TOML 表`);
    }
    const data = migrateObject(raw, `payload.${ident}`);
    return { ident, data };
  });

  const algodata = texts.algodata === undefined ||
      texts.algodata === null ||
      texts.algodata.trim() === ""
    ? []
    : algodataFromText(texts.algodata);

  assertNoLegacyTemplates(typedef, "typedef");
  assertNoLegacyTemplates(schedule, "schedule");
  for (const unit of payload) {
    assertNoLegacyTemplates(unit.data, `payload.${unit.ident}`);
  }
  for (const [ident, data] of algodata) {
    assertNoLegacyTemplates(data, `algodata.${ident}`);
  }
  return sealRepoSnapshot({
    formatVersion: REPO_FORMAT_VERSION,
    manifest,
    typedef,
    schedule,
    payload,
    puzzles: [], // 经典仓库没有 Lisp 谜题文件；typedef 仍走 legacy __origin__ 适配
    algodata,
  });
}

/** 对一段 TOML 对象做深度模板迁移，保证结果仍是对象 */
function migrateObject(value: JsonObject, where: string): JsonObject {
  const migrated = migrateTemplates(value);
  if (!isJsonObject(migrated)) {
    throw new RepoError(`${where} 模板迁移后不再是对象`);
  }
  return migrated;
}

/** 经典 algodata 文本 → 有序条目 */
function algodataFromText(text: string): AlgodataEntry[] {
  const value = parseTolerantJson(text);
  if (!isJsonObject(value)) {
    throw new RepoError("algodata.json 的顶层必须是对象");
  }
  return Object.entries(value).map(([ident, data]) => {
    if (!isJsonObject(data)) {
      throw new RepoError(`algodata.${ident} 必须是对象`);
    }
    return [ident, data] as AlgodataEntry;
  });
}

/**
 * 扫描 TOML 文本里出现的顶层表头顺序（只认 `[table]`，忽略 `[[array]]` 与注释）
 *
 * 经典 payload 的"ident 表头"就是顶层表；嵌套表（`[ident.xxx]`）只取第一段。
 */
export function scanTopLevelTableKeys(text: string): string[] {
  const keys: string[] = [];
  const seen = new Set<string>();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    if (!line.startsWith("[") || line.startsWith("[[")) continue;
    const end = findHeaderEnd(line);
    if (end < 0) continue;
    const segments = splitTableHeader(line.slice(1, end));
    if (segments.length === 0) continue;
    const top = segments[0];
    if (!seen.has(top)) {
      seen.add(top);
      keys.push(top);
    }
  }
  return keys;
}

/** 找到表头 `]` 的位置（考虑引号内的 `]`） */
function findHeaderEnd(line: string): number {
  let quote: '"' | "'" | null = null;
  for (let index = 1; index < line.length; index += 1) {
    const char = line[index];
    if (quote === null) {
      if (char === '"' || char === "'") quote = char;
      else if (char === "]") return index;
    } else if (quote === '"') {
      if (char === "\\") index += 1;
      else if (char === '"') quote = null;
    } else if (char === "'") {
      quote = null;
    }
  }
  return -1;
}

/** 按点号拆表头，支持带引号的键 */
function splitTableHeader(header: string): string[] {
  const segments: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;

  for (let index = 0; index < header.length; index += 1) {
    const char = header[index];
    if (quote === null) {
      if (char === ".") {
        segments.push(unquoteKey(current.trim()));
        current = "";
      } else {
        if (char === '"' || char === "'") quote = char;
        current += char;
      }
    } else {
      current += char;
      if (quote === '"') {
        if (char === "\\") {
          index += 1;
          if (index < header.length) current += header[index];
        } else if (char === '"') {
          quote = null;
        }
      } else if (char === "'") {
        quote = null;
      }
    }
  }
  if (current.trim() !== "") segments.push(unquoteKey(current.trim()));
  return segments.filter((segment) => segment.length > 0);
}

/** 去掉键的 TOML 引号并解转义 */
function unquoteKey(key: string): string {
  if (key.length >= 2 && key.startsWith('"') && key.endsWith('"')) {
    return unescapeBasicString(key.slice(1, -1));
  }
  if (key.length >= 2 && key.startsWith("'") && key.endsWith("'")) {
    return key.slice(1, -1);
  }
  return key;
}

/** TOML basic string 的常用转义（键里很少出现，但保持正确） */
function unescapeBasicString(text: string): string {
  let output = "";
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char !== "\\") {
      output += char;
      continue;
    }
    index += 1;
    const escaped = text[index] ?? "";
    switch (escaped) {
      case '"':
        output += '"';
        break;
      case "\\":
        output += "\\";
        break;
      case "b":
        output += "\b";
        break;
      case "t":
        output += "\t";
        break;
      case "n":
        output += "\n";
        break;
      case "f":
        output += "\f";
        break;
      case "r":
        output += "\r";
        break;
      case "u": {
        const hex = text.slice(index + 1, index + 5);
        output += String.fromCodePoint(Number.parseInt(hex, 16));
        index += 4;
        break;
      }
      case "U": {
        const hex = text.slice(index + 1, index + 9);
        output += String.fromCodePoint(Number.parseInt(hex, 16));
        index += 8;
        break;
      }
      default:
        output += escaped;
    }
  }
  return output;
}

/** 合并"源文件顺序"和"解析后的键集合" */
function mergeOrder(scanned: string[], parsed: string[]): string[] {
  const parsedSet = new Set(parsed);
  const order: string[] = [];
  const seen = new Set<string>();
  for (const ident of [...scanned, ...parsed]) {
    if (!parsedSet.has(ident) || seen.has(ident)) continue;
    seen.add(ident);
    order.push(ident);
  }
  return order;
}
