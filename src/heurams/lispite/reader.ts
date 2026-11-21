/**
 * Lisp 读取器 (Reader)
 * 此模块负责把源码文本读作 Lisp 值: 词法分析 + S 表达式解析
 *
 * 支持:
 * - 数字 (整数/小数/科学计数法), 字符串 (含 \n \t \r \" \\ 转义), 符号
 * - 布尔字面量 `#t` / `#f`
 * - 引用语法糖: `'x` → `(quote x)`, `` `x `` → `(quasiquote x)`,
 *   `,x` → `(unquote x)`, `,@x` → `(unquote-splicing x)`
 * - 注释: `;` 至行尾
 * @module
 */

import { LispiteSyntaxError } from "./errors.ts";
import { LispiteSymbol, type LispiteValue } from "./values.ts";

/** 词法单元 */
export type TokenType =
  | "open"
  | "close"
  | "quote"
  | "quasiquote"
  | "unquote"
  | "unquote-splicing"
  | "string"
  | "atom";

/** 词法单元 */
export interface Token {
  type: TokenType;
  /** 单元原文 (字符串字面量存放已解码内容) */
  text: string;
  /** 行号, 从 1 开始 */
  line: number;
  /** 列号, 从 1 开始 */
  column: number;
}

/** 数字字面量 */
const NUMBER_PATTERN = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;

/** 分隔符: 出现在原子之外时终止原子 */
const DELIMITERS = new Set([
  "(",
  ")",
  "'",
  "`",
  ",",
  '"',
  ";",
  " ",
  "\t",
  "\n",
  "\r",
]);

/**
 * 解析数字字面量
 *
 * @param text 待解析文本
 * @returns 数字, 不是数字时返回 null
 */
export function parseNumber(text: string): number | null {
  if (!NUMBER_PATTERN.test(text)) return null;
  return Number(text);
}

/**
 * 词法分析
 *
 * @param source 源码文本
 * @returns 词法单元列表
 * @throws 字符串未闭合等情形抛出 LispiteSyntaxError
 */
export function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  let line = 1;
  let column = 1;

  /** 前进一个字符并维护行列号 */
  const advance = (): string => {
    const char = source[index++];
    if (char === "\n") {
      line += 1;
      column = 1;
    } else {
      column += 1;
    }
    return char;
  };

  while (index < source.length) {
    const char = source[index];

    if (char === "\n" || char === " " || char === "\t" || char === "\r") {
      advance();
      continue;
    }

    if (char === ";") {
      while (index < source.length && source[index] !== "\n") advance();
      continue;
    }

    const startLine = line;
    const startColumn = column;

    if (char === "(" || char === ")") {
      advance();
      tokens.push({
        type: char === "(" ? "open" : "close",
        text: char,
        line: startLine,
        column: startColumn,
      });
      continue;
    }

    if (char === "'" || char === "`") {
      advance();
      tokens.push({
        type: char === "'" ? "quote" : "quasiquote",
        text: char,
        line: startLine,
        column: startColumn,
      });
      continue;
    }

    if (char === ",") {
      advance();
      const splicing = source[index] === "@";
      if (splicing) advance();
      tokens.push({
        type: splicing ? "unquote-splicing" : "unquote",
        text: splicing ? ",@" : ",",
        line: startLine,
        column: startColumn,
      });
      continue;
    }

    if (char === '"') {
      advance();
      let text = "";
      let terminated = false;
      while (index < source.length) {
        const current = advance();
        if (current === '"') {
          terminated = true;
          break;
        }
        if (current === "\\") {
          const escaped = advance();
          switch (escaped) {
            case "n":
              text += "\n";
              break;
            case "t":
              text += "\t";
              break;
            case "r":
              text += "\r";
              break;
            case "\\":
              text += "\\";
              break;
            case '"':
              text += '"';
              break;
            default:
              throw new LispiteSyntaxError(
                `无法识别的转义字符: \\${escaped}`,
                line,
                column,
                "invalid-escape",
              );
          }
          continue;
        }
        text += current;
      }
      if (!terminated) {
        throw new LispiteSyntaxError(
          "字符串缺少闭合引号",
          startLine,
          startColumn,
          "unterminated-string",
        );
      }
      tokens.push({
        type: "string",
        text,
        line: startLine,
        column: startColumn,
      });
      continue;
    }

    // 原子: 符号或数字
    let text = "";
    while (index < source.length && !DELIMITERS.has(source[index])) {
      text += advance();
    }
    tokens.push({ type: "atom", text, line: startLine, column: startColumn });
  }

  return tokens;
}

/** 把原子词法单元转换为 Lisp 值 */
function atomValue(token: Token): LispiteValue {
  if (token.text === "#t") return true;
  if (token.text === "#f") return false;
  const parsed = parseNumber(token.text);
  if (parsed !== null) return parsed;
  return new LispiteSymbol(token.text);
}

/**
 * 解析源码中的全部表达式
 *
 * @param source 源码文本
 * @returns 表达式列表
 * @throws 括号不匹配等情形抛出 LispiteSyntaxError
 */
export function parseProgram(source: string): LispiteValue[] {
  const tokens = tokenize(source);
  let index = 0;

  const readForm = (): LispiteValue => {
    const token = tokens[index++];
    switch (token.type) {
      case "open": {
        const items: LispiteValue[] = [];
        while (true) {
          if (index >= tokens.length) {
            throw new LispiteSyntaxError(
              "缺少右括号",
              token.line,
              token.column,
              "unexpected-eof",
            );
          }
          if (tokens[index].type === "close") {
            index += 1;
            return items;
          }
          items.push(readForm());
        }
      }
      case "close":
        throw new LispiteSyntaxError(
          "多余的右括号",
          token.line,
          token.column,
          "unexpected-close",
        );
      case "quote":
        return [new LispiteSymbol("quote"), readForm()];
      case "quasiquote":
        return [new LispiteSymbol("quasiquote"), readForm()];
      case "unquote":
        return [new LispiteSymbol("unquote"), readForm()];
      case "unquote-splicing":
        return [new LispiteSymbol("unquote-splicing"), readForm()];
      case "string":
        return token.text;
      default:
        return atomValue(token);
    }
  };

  const forms: LispiteValue[] = [];
  while (index < tokens.length) {
    forms.push(readForm());
  }
  return forms;
}

/**
 * 解析源码中的单个表达式
 *
 * @param source 源码文本
 * @returns 表达式
 * @throws 表达式个数不为 1 时抛出 LispiteSyntaxError
 */
export function parse(source: string): LispiteValue {
  const forms = parseProgram(source);
  if (forms.length === 0) {
    throw new LispiteSyntaxError(
      "源码为空, 没有可解析的表达式",
      1,
      1,
      "empty-source",
    );
  }
  if (forms.length > 1) {
    throw new LispiteSyntaxError(
      `期望单个表达式, 收到 ${forms.length} 个`,
      1,
      1,
      "multiple-expressions",
    );
  }
  return forms[0];
}
