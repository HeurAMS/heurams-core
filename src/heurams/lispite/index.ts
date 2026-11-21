/**
 * Lisp 解析运行时 (Lisp Interpreter Environment)
 * 此模块用于解析 Lisp DSL 语法
 *
 * 这是 HeurAMS 自用的 Lisp 方言 (类 Scheme) 解释器, 用于书写可读、可组合的
 * 数据模板与策略表达式, 以替代经典实现中风险极高的 Python `eval` 模板.
 *
 * 值模型直接复用 JS 原生数据, 便于与 HeurAMS 数据互操作:
 * - 表 = 数组, 空表既是 `()` 也是假值 (与 `#f` 同为假, 其余值为真)
 * - 字典 = 普通对象 (键为字符串), 可用 `get` / `assoc` 等访问
 * - 符号 = LispiteSymbol, 数据一律不可变 (表与字典过程返回新值)
 *
 * 特殊形式: `quote` `quasiquote` `unquote` `unquote-splicing` `if` `cond` `when`
 * `unless` `define` `set!` `lambda` `let` `let*` `begin` `and` `or`, 其中尾位置
 * 表达式享有尾调用优化, 自递归/互递归不会耗尽调用栈.
 *
 * 沙箱 (v2): 求值不可信源码 (外部内容包的 `lisp:` 模板等) 一律用
 * {@link Lispite.runIsolated} 在一次性环境里执行; 内建过程 / 常量是只读绑定,
 * `set!` 与同作用域 `define` 都不能改写它们 (局部作用域可以遮蔽). REPL / 宿主
 * 自己的 `run` / `define` 仍在持久环境里, 语义不变.
 *
 * ```ts
 * import { Lispite } from "./index.ts";
 *
 * const lispite = new Lispite({ payload: { content: "临安/春雨/初霁/" } });
 * lispite.run(`(string-replace (get payload "content") "/" "")`); // "临安春雨初霁"
 * ```
 * @module
 */

import { Environment } from "./environment.ts";
import {
  applyProcedure,
  createGlobalEnvironment,
  evaluate as evaluateExpression,
  evaluateBody as evaluateForms,
} from "./evaluator.ts";
import { parse, parseProgram } from "./reader.ts";
import { type LispiteValue, NIL } from "./values.ts";

export { Environment } from "./environment.ts";
export {
  LispiteError,
  LispiteSyntaxError,
  type LispiteSyntaxErrorCode,
} from "./errors.ts";
export { createNativeProcedure } from "./builtins.ts";
export {
  parse,
  parseNumber,
  parseProgram,
  type Token,
  tokenize,
  type TokenType,
} from "./reader.ts";
export {
  applyProcedure,
  createGlobalEnvironment,
  evaluate,
  evaluateBody,
} from "./evaluator.ts";
export {
  type Closure,
  displayValue,
  formatValue,
  type InterpreterContext,
  isClosure,
  isDictionary,
  isEqual,
  isList,
  isNativeProcedure,
  isProcedure,
  isSymbol,
  isTruthy,
  keyName,
  type LispiteDictionary,
  LispiteSymbol,
  type LispiteValue,
  type NativeFunction,
  type NativeProcedure,
  NIL,
  type Procedure,
} from "./values.ts";

/**
 * Lispite 解释器实例
 *
 * 持有全局环境, 便于在宿主中反复解释表达式 (例如为每个记忆单元准备不同的绑定).
 *
 * @example
 * ```ts
 * const lispite = new Lispite();
 * lispite.define("payload", payload);
 * lispite.run("(get payload 'tts_text)");
 * ```
 */
export class Lispite {
  /** 全局环境 (含标准库)；每次 reset() 会替换成新实例 */
  #globalEnvironment: Environment;

  /** 构造时传入的宿主绑定，reset() 时重新安装 */
  readonly #initialBindings: Record<string, LispiteValue>;

  /**
   * 构造解释器
   *
   * @param bindings 初始宿主绑定
   */
  constructor(bindings: Record<string, LispiteValue> = {}) {
    this.#initialBindings = { ...bindings };
    this.#globalEnvironment = createGlobalEnvironment(bindings);
  }

  /** 当前全局环境 (只读；reset() 后引用会变化，请勿长期缓存) */
  get globalEnvironment(): Environment {
    return this.#globalEnvironment;
  }

  /**
   * 重置全局环境
   *
   * 丢弃当前全局环境里的一切绑定（包括模板里的 `define` / `set!`），重新安装
   * 标准库与构造时的宿主绑定。用于需要"每次求值互不污染"的宿主（如内容模板
   * expander）：模板来自外部内容包，属于不可信输入，不能让它改写内置过程或
   * 给后续模板留下变量。
   */
  reset(): void {
    this.#globalEnvironment = createGlobalEnvironment(this.#initialBindings);
  }

  /**
   * 在全局环境注册宿主绑定
   *
   * @param name 变量名
   * @param value 值, 可直接传入 JS 的数组 / 对象 / 数字 / 字符串
   * @returns 绑定的值
   */
  define(name: string, value: LispiteValue): LispiteValue {
    return this.globalEnvironment.define(name, value);
  }

  /**
   * 解析源码中的单个表达式
   *
   * @param source 源码文本
   * @returns 表达式
   */
  parse(source: string): LispiteValue {
    return parse(source);
  }

  /**
   * 解析源码中的全部表达式
   *
   * @param source 源码文本
   * @returns 表达式列表
   */
  parseProgram(source: string): LispiteValue[] {
    return parseProgram(source);
  }

  /**
   * 在全局环境中求值表达式
   *
   * @param expression 已解析的表达式
   * @returns 求值结果
   */
  evaluate(expression: LispiteValue): LispiteValue {
    return evaluateExpression(expression, this.globalEnvironment);
  }

  /**
   * 依次求值若干表达式
   *
   * @param forms 表达式列表
   * @returns 最后一个表达式的值
   */
  evaluateBody(forms: readonly LispiteValue[]): LispiteValue {
    return evaluateForms(forms, this.globalEnvironment);
  }

  /**
   * 解析并依次求值源码中的全部表达式 (持久全局环境)
   *
   * 结果里的 `define` / `set!` 会留在实例的全局环境里, 后续 `run` 可见 (REPL 语义).
   *
   * @param source 源码文本
   * @returns 最后一个表达式的值, 源码为空时返回空表
   */
  run(source: string): LispiteValue {
    const forms = parseProgram(source);
    if (forms.length === 0) return NIL;
    return this.evaluateBody(forms);
  }

  /**
   * 在一次性环境里求值源码 (沙箱 v2, 用于不可信内容)
   *
   * 每次调用新建独立全局环境: 内置过程与常量 + 构造时的宿主绑定 + 本次
   * `bindings` (同名时本次覆盖构造绑定), 求值结束即丢弃. **不读写**实例的持久
   * 全局环境: 源码里的 `define` / `set!` 不会泄漏到下一次求值, 也看不到宿主在
   * 持久环境里后加的绑定; 内建过程 / 常量仍是只读绑定 (改写会抛
   * {@link LispiteError}).
   *
   * 预算由调用方用 `withBudget` 包住本次调用 (含解析与求值).
   *
   * @param source 源码文本
   * @param bindings 本次求值的宿主绑定 (如 payload / nucleon / default)
   * @returns 最后一个表达式的值, 源码为空时返回空表
   *
   * @example
   * ```ts
   * const lispite = new Lispite();
   * lispite.runIsolated('(begin (define x 1) (+ x 1))', { payload }); // 2
   * lispite.run("x"); // 抛 LispiteError: 未绑定的变量 (isolated 环境已丢弃)
   * ```
   */
  runIsolated(
    source: string,
    bindings: Record<string, LispiteValue> = {},
  ): LispiteValue {
    const environment = createGlobalEnvironment({
      ...this.#initialBindings,
      ...bindings,
    });
    const forms = parseProgram(source);
    if (forms.length === 0) return NIL;
    return evaluateForms(forms, environment);
  }

  /**
   * 调用过程 (便于宿主回调进入 Lisp)
   *
   * @param procedure 过程
   * @param args 实参
   * @returns 调用结果
   */
  apply(procedure: LispiteValue, args: readonly LispiteValue[]): LispiteValue {
    return applyProcedure(procedure, args);
  }
}

/**
 * 便捷入口: 在新建的解释器中解释源码
 *
 * @param source 源码文本
 * @param bindings 宿主绑定
 * @returns 最后一个表达式的值
 */
export function runLispite(
  source: string,
  bindings: Record<string, LispiteValue> = {},
): LispiteValue {
  return new Lispite(bindings).run(source);
}
