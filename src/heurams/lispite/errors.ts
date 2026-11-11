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

/** 语法错误 (读入期), 携带出错位置 */
export class LispiteSyntaxError extends LispiteError {
  /** 行号, 从 1 开始 */
  readonly line: number;
  /** 列号, 从 1 开始 */
  readonly column: number;

  constructor(message: string, line: number, column: number) {
    super(`${message} (第 ${line} 行, 第 ${column} 列)`);
    this.name = "LispiteSyntaxError";
    this.line = line;
    this.column = column;
  }
}
