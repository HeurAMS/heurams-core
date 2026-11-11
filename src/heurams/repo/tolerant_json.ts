/**
 * Python 风格宽容 JSON 解析
 *
 * 在标准 JSON 之外，额外接受 Python `json.dump` 默认会写出的三个**裸**字面量：
 * `Infinity`、`-Infinity`、`NaN`，分别解析成 JS 的 `Infinity` / `-Infinity` /
 * `NaN`。旧版 HeurAMS 的 algodata.json 就是这种形状（`"interval": Infinity`，
 * 实测 376 处），整份文件直接丢给 `JSON.parse` 会报错，因此需要这一层宽容。
 *
 * 实现是逐字符的递归下降解析器，而不是"全局替换 + `JSON.parse`"，这样：
 *
 * - 扫描天然区分**字符串内**和**字符串外**：字符串里的 `"Infinity"` / `"NaN"`
 *   原样保留，不会被替换；
 * - 正确处理转义（`\"` `\\` `\/` `\b` `\f` `\n` `\r` `\t` `\uXXXX`）和逐码元
 *   扫描，带引号、反斜杠、Unicode、emoji 的字符串不会让扫描器"跑出字符串"；
 * - 出错位置精确到行列，统一抛 {@link TolerantJsonError}，绝不静默吞掉非法输入；
 * - 其余语法保持标准 JSON 的严格性：不接受注释、单引号、尾随逗号、前导零、
 *   未加引号的键等。Python 的 `json.dump` 也不会写出这些，无需宽容。
 *
 * 返回值只含 JSON 原生类型（{@link JsonValue}），`NaN` / `±Infinity` 就是 JS 的
 * 对应 number 值；交给 `json_codec` 编码时会重新标注，能安全往返。
 *
 * ```ts
 * parseTolerantJson('{"interval": Infinity, "note": "Infinity"}');
 * // => { interval: Infinity, note: "Infinity" }
 * ```
 *
 * @module
 */

import type { JsonObject, JsonValue } from "../core/json.ts";

/** 字符串外的裸正无穷字面量 */
const TEXT_POSITIVE_INFINITY = "Infinity";
/** 字符串外的裸负无穷字面量 */
const TEXT_NEGATIVE_INFINITY = "-Infinity";
/** 字符串外的裸 NaN 字面量 */
const TEXT_NAN = "NaN";

/** 构造 {@link TolerantJsonError} 所需的定位信息 */
interface ErrorLocation {
  /** 出错字符下标（0 基，按 UTF-16 码元计） */
  position: number;
  /** 出错行号（1 基） */
  line: number;
  /** 出错列号（1 基，按 UTF-16 码元计） */
  column: number;
  /** 底层错误；本解析器不依赖 `JSON.parse`，一般用不到（可选） */
  cause?: unknown;
}

/**
 * 宽容 JSON 解析失败
 *
 * 消息里带失败原因和大致位置（行/列/字符下标），位置字段另外挂在实例上，
 * 便于调用方做诊断或日志归类。任何非法输入都会抛它，不会被吞掉。
 */
export class TolerantJsonError extends Error {
  /** 出错字符下标（0 基，按 UTF-16 码元计） */
  readonly position: number;
  /** 出错行号（1 基） */
  readonly line: number;
  /** 出错列号（1 基，按 UTF-16 码元计） */
  readonly column: number;

  constructor(message: string, location: ErrorLocation) {
    super(message, { cause: location.cause });
    this.name = "TolerantJsonError";
    this.position = location.position;
    this.line = location.line;
    this.column = location.column;
  }
}

/**
 * 解析 Python 风格的宽容 JSON
 *
 * 标准 JSON 全部支持；字符串**外**的裸 `Infinity` / `-Infinity` / `NaN`
 * 解析成对应 number（`NaN` 用 `Number.isNaN` 判断），字符串内的同名文本原样保留。
 *
 * @param text JSON 文本
 * @returns 只含 JSON 原生类型的值
 * @throws {TolerantJsonError} 空输入/纯空白、语法非法、字符串或容器未闭合等
 */
export function parseTolerantJson(text: string): JsonValue {
  return new TolerantJsonParser(text).parse();
}

// ============================================================================
// 递归下降解析器
// ============================================================================

/** 递归下降的宽容 JSON 解析器；每次解析创建一个实例，状态只有文本和扫描位置 */
class TolerantJsonParser {
  /** 待解析的原始文本 */
  readonly #text: string;
  /** 当前扫描位置（0 基字符下标） */
  #pos = 0;

  constructor(text: string) {
    this.#text = text;
  }

  /** 解析整个文本：恰好一个 JSON 值，值之后只允许空白 */
  parse(): JsonValue {
    this.#skipWhitespace();
    if (this.#pos >= this.#text.length) {
      this.#fail("输入为空或只有空白，无法解析");
    }
    const value = this.#parseValue();
    this.#skipWhitespace();
    if (this.#pos < this.#text.length) {
      this.#fail("JSON 值之后还有多余内容");
    }
    return value;
  }

  /** 解析一个值：对象、数组、字符串、数字、字面量或三种宽容特殊数字 */
  #parseValue(): JsonValue {
    const ch = this.#peek();
    switch (ch) {
      case undefined:
        return this.#fail("JSON 值意外结束");
      case "{":
        return this.#parseObject();
      case "[":
        return this.#parseArray();
      case '"':
        return this.#parseString();
      case "t":
        this.#expectWord("true");
        return true;
      case "f":
        this.#expectWord("false");
        return false;
      case "n":
        this.#expectWord("null");
        return null;
      case "I":
        this.#expectWord(TEXT_POSITIVE_INFINITY);
        return Number.POSITIVE_INFINITY;
      case "N":
        this.#expectWord(TEXT_NAN);
        return Number.NaN;
      case "-":
        return this.#parseNegative();
      default:
        // switch 已排除 undefined，这里 ch 一定是 string
        if (ch >= "0" && ch <= "9") return this.#parseNumber();
        return this.#fail(`无法识别的值起始字符 ${JSON.stringify(ch)}`);
    }
  }

  /** 解析以 '-' 开头的值：`-Infinity` 或普通负数（其余交给数字文法报错） */
  #parseNegative(): number {
    if (this.#text.startsWith(TEXT_NEGATIVE_INFINITY, this.#pos)) {
      this.#pos += TEXT_NEGATIVE_INFINITY.length;
      this.#assertValueBoundary(TEXT_NEGATIVE_INFINITY);
      return Number.NEGATIVE_INFINITY;
    }
    return this.#parseNumber();
  }

  /** 按 JSON 数字文法扫描一个数字；前导零、孤立小数点、缺指数等都报错 */
  #parseNumber(): number {
    const start = this.#pos;
    if (this.#peek() === "-") this.#pos++;

    const first = this.#peek();
    if (first === "0") {
      this.#pos++;
      if (isDigit(this.#peek())) this.#fail("数字不允许前导零");
    } else if (isDigit(first)) {
      while (isDigit(this.#peek())) this.#pos++;
    } else {
      this.#fail("负号之后必须有数字");
    }

    if (this.#peek() === ".") {
      this.#pos++;
      if (!isDigit(this.#peek())) this.#fail("小数点之后必须有数字");
      while (isDigit(this.#peek())) this.#pos++;
    }

    const exponent = this.#peek();
    if (exponent === "e" || exponent === "E") {
      this.#pos++;
      const sign = this.#peek();
      if (sign === "+" || sign === "-") this.#pos++;
      if (!isDigit(this.#peek())) this.#fail("指数部分必须有数字");
      while (isDigit(this.#peek())) this.#pos++;
    }

    const raw = this.#text.slice(start, this.#pos);
    this.#assertValueBoundary(`数字 ${raw}`);
    // 1e400 这类溢出得到 Infinity，和 JSON.parse 行为一致，不算错误
    return Number(raw);
  }

  /** 解析一个字符串字面量；返回反转义后的内容（逐 UTF-16 码元扫描） */
  #parseString(): string {
    // 调用方已确认当前字符是 '"'
    this.#pos++;
    const text = this.#text;
    let result = "";
    let chunkStart = this.#pos;

    while (true) {
      if (this.#pos >= text.length) {
        this.#fail("字符串没有闭合（缺少结尾的双引号）");
      }
      const ch = text.charAt(this.#pos);
      if (ch === '"') {
        result += text.slice(chunkStart, this.#pos);
        this.#pos++;
        return result;
      }
      if (ch === "\\") {
        result += text.slice(chunkStart, this.#pos);
        this.#pos++;
        result += this.#parseEscape();
        chunkStart = this.#pos;
        continue;
      }
      const code = text.charCodeAt(this.#pos);
      if (code < 0x20) {
        this.#fail(
          `字符串中出现未转义的控制字符 U+${
            code.toString(16).toUpperCase().padStart(4, "0")
          }`,
        );
      }
      this.#pos++;
    }
  }

  /** 解析反斜杠之后的转义序列（调用时反斜杠已被跳过） */
  #parseEscape(): string {
    const ch = this.#peek();
    if (ch === undefined) this.#fail("字符串以悬空的反斜杠结尾");
    switch (ch) {
      case '"':
        this.#pos++;
        return '"';
      case "\\":
        this.#pos++;
        return "\\";
      case "/":
        this.#pos++;
        return "/";
      case "b":
        this.#pos++;
        return "\b";
      case "f":
        this.#pos++;
        return "\f";
      case "n":
        this.#pos++;
        return "\n";
      case "r":
        this.#pos++;
        return "\r";
      case "t":
        this.#pos++;
        return "\t";
      case "u": {
        // 严格 4 位十六进制；不配对代理项照常保留（与 JSON.parse 一致）
        const hex = this.#text.slice(this.#pos + 1, this.#pos + 5);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
          this.#fail("\\u 转义之后必须紧跟 4 位十六进制数字");
        }
        this.#pos += 5;
        return String.fromCharCode(parseInt(hex, 16));
      }
      default:
        return this.#fail(`非法的转义序列 \\${ch}`);
    }
  }

  /** 解析对象；键必须是双引号字符串，以 `__proto__` 为键时安全写入 */
  #parseObject(): JsonObject {
    this.#pos++; // 跳过 '{'
    const result: JsonObject = {};
    this.#skipWhitespace();
    if (this.#peek() === "}") {
      this.#pos++;
      return result;
    }

    while (true) {
      // 这里一定位于成员键的起点
      const beforeKey = this.#peek();
      if (beforeKey === "}") this.#fail("对象中不允许尾随逗号");
      if (beforeKey !== '"') this.#fail("对象的键必须是双引号字符串");

      const key = this.#parseString();
      this.#skipWhitespace();
      if (this.#peek() !== ":") this.#fail("对象的键之后缺少冒号 ':'");
      this.#pos++;
      this.#skipWhitespace();

      const value = this.#parseValue();
      setEntry(result, key, value);

      this.#skipWhitespace();
      const next = this.#peek();
      if (next === ",") {
        this.#pos++;
        this.#skipWhitespace();
        continue;
      }
      if (next === "}") {
        this.#pos++;
        return result;
      }
      if (next === undefined) this.#fail("对象没有闭合（缺少 '}'）");
      this.#fail(
        `对象成员之间缺少逗号，或对象未闭合（遇到字符 ${
          JSON.stringify(next)
        }）`,
      );
    }
  }

  /** 解析数组；元素之间必须有逗号，允许空数组 */
  #parseArray(): JsonValue[] {
    this.#pos++; // 跳过 '['
    const items: JsonValue[] = [];
    this.#skipWhitespace();
    if (this.#peek() === "]") {
      this.#pos++;
      return items;
    }

    while (true) {
      // 这里一定位于元素起点；先遇到 ']' 说明上一个逗号后没有元素
      if (this.#peek() === "]") this.#fail("数组中不允许尾随逗号");
      items.push(this.#parseValue());

      this.#skipWhitespace();
      const next = this.#peek();
      if (next === ",") {
        this.#pos++;
        this.#skipWhitespace();
        continue;
      }
      if (next === "]") {
        this.#pos++;
        return items;
      }
      if (next === undefined) this.#fail("数组没有闭合（缺少 ']'）");
      this.#fail(
        `数组元素之间缺少逗号，或数组未闭合（遇到字符 ${
          JSON.stringify(next)
        }）`,
      );
    }
  }

  /**
   * 匹配一个固定字面量（true / false / null / Infinity / NaN）
   *
   * 匹配完还要检查词边界，避免 `Infinityx`、`truex` 被悄悄当成合法值。
   */
  #expectWord(word: string): void {
    if (!this.#text.startsWith(word, this.#pos)) {
      this.#fail(`无法识别的字面量（期望 ${word}）`);
    }
    this.#pos += word.length;
    this.#assertValueBoundary(word);
  }

  /** 词边界检查：字面量/数字之后必须是空白、','、']'、'}' 或文本末尾 */
  #assertValueBoundary(what: string): void {
    const next = this.#peek();
    if (next === undefined || isValueBoundary(next)) return;
    this.#fail(`${what} 之后出现非法字符 ${JSON.stringify(next)}`);
  }

  /** 跳过 JSON 允许的四种空白字符（空格、制表、换行、回车） */
  #skipWhitespace(): void {
    while (this.#pos < this.#text.length) {
      const ch = this.#text[this.#pos];
      if (ch !== " " && ch !== "\t" && ch !== "\n" && ch !== "\r") break;
      this.#pos++;
    }
  }

  /** 当前字符；已到文本末尾返回 undefined */
  #peek(): string | undefined {
    return this.#pos < this.#text.length ? this.#text[this.#pos] : undefined;
  }

  /** 以当前扫描位置抛 {@link TolerantJsonError} */
  #fail(reason: string): never {
    throw createError(reason, this.#text, this.#pos);
  }
}

// ============================================================================
// 工具
// ============================================================================

/** 把失败原因和文本位置包装成 TolerantJsonError（消息里带行列和字符下标） */
function createError(
  reason: string,
  text: string,
  position: number,
): TolerantJsonError {
  const line = countLinesBefore(text, position);
  // position 0 时 lastIndexOf 返回 -1，列号正好是 1
  const column = position - text.lastIndexOf("\n", position - 1);
  return new TolerantJsonError(
    `JSON 解析失败：${reason}（第 ${line} 行第 ${column} 列，字符位置 ${position}）`,
    { position, line, column },
  );
}

/** 统计 position 之前出现过多少个换行符，得到 1 基行号 */
function countLinesBefore(text: string, position: number): number {
  let line = 1;
  for (let i = 0; i < position; i++) {
    if (text[i] === "\n") line++;
  }
  return line;
}

/** 是否是 0-9 的单个字符 */
function isDigit(ch: string | undefined): boolean {
  return ch !== undefined && ch >= "0" && ch <= "9";
}

/** JSON 值之后允许紧跟的字符（空白、','、']'、'}'；文本末尾由调用方处理） */
function isValueBoundary(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" ||
    ch === "," || ch === "]" || ch === "}";
}

/**
 * 写入一个对象成员
 *
 * 只有 `__proto__` 需要走 defineProperty：普通赋值会改写对象原型，
 * 而 JSON 里的 `"__proto__"` 只是一个普通数据键，不能让它污染原型链。
 */
function setEntry(target: JsonObject, key: string, value: JsonValue): void {
  if (key === "__proto__") {
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  } else {
    target[key] = value;
  }
}
