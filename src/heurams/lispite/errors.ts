/**
 * Lisp 错误类型
 * @module
 */

/** 求值期错误 */
export class LispiteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LispiteError";
  }
}

/**
 * 读入期语法错误的结构化错误码
 *
 * REPL 等调用方应依据 code 判断 "是否需要续行" / "是否空输入", 不要解析
 * 人类可读的 message 文本 (文案会变, 前缀还可能巧合相同).
 */
export type LispiteSyntaxErrorCode =
  /** 表达式未闭合 (缺少右括号): 可以继续读下一行 */
  | "unexpected-eof"
  /** 字符串未闭合 (缺少闭合引号): 可以继续读下一行 */
  | "unterminated-string"
  /** 多余的右括号: 不可续行 */
  | "unexpected-close"
  /** 源码为空 / 只有空白与注释: 没有可求值的表达式 */
  | "empty-source"
  /** 期望单个表达式却收到多个 */
  | "multiple-expressions"
  /** 字符串里出现无法识别的转义字符 */
  | "invalid-escape";

/** 语法错误 (读入期), 携带出错位置与结构化错误码 */
export class LispiteSyntaxError extends LispiteError {
  /** 行号, 从 1 开始 */
  readonly line: number;
  /** 列号, 从 1 开始 */
  readonly column: number;
  /** 结构化错误码 (判断续行 / 空输入的依据) */
  readonly code: LispiteSyntaxErrorCode;

  constructor(
    message: string,
    line: number,
    column: number,
    code: LispiteSyntaxErrorCode,
  ) {
    super(`${message} (第 ${line} 行, 第 ${column} 列)`);
    this.name = "LispiteSyntaxError";
    this.line = line;
    this.column = column;
    this.code = code;
  }
}
