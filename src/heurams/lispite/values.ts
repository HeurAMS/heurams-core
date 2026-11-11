/**
 * Lisp 值模型 (Value Model)
 * 此模块定义 Lispite Lisp 的值域与基本判定
 *
 * 值模型直接复用 JS 原生数据, 以便与 HeurAMS 的数据 (payload / 算法数据) 互操作:
 * - 表 (list) 使用数组表示, 空表既是 `()` 也是假值
 * - 字典 (dict) 使用普通对象表示, 键为字符串
 * - 符号使用 LispiteSymbol, 以便与字符串区分
 *
 * 假值规则 (Common Lisp 风格): 仅 `#f` 与空表 `()` 为假, 数字 0 与空字符串为真.
 * @module
 */

import { LispiteError } from "./errors.ts";
import type { Environment } from "./environment.ts";

/** 符号 */
export class LispiteSymbol {
  /** 符号名 */
  readonly name: string;

  constructor(name: string) {
    this.name = name;
  }

  toString(): string {
    return this.name;
  }
}

/** 用户定义的闭包 */
export interface Closure {
  readonly kind: "closure";
  /** 具名过程的名称, 匿名过程为 null */
  name: string | null;
  /** 必选参数名 */
  params: readonly string[];
  /** 剩余参数名 (对应 `(lambda (a . rest) ...)`), 无则为 null */
  restParam: string | null;
  /** 过程体 */
  body: readonly LispiteValue[];
  /** 定义时的词法环境 */
  env: Environment;
}

/** 内建过程的实现签名 */
export interface NativeFunction {
  (args: readonly LispiteValue[], context: InterpreterContext): LispiteValue;
}

/** 内建过程 */
export interface NativeProcedure {
  readonly kind: "native";
  /** 过程名, 用于报错与展示 */
  name: string;
  /** 最少参数个数 */
  minArgs: number;
  /** 最多参数个数 */
  maxArgs: number;
  /** 实现体 */
  implementation: NativeFunction;
}

/** 过程 */
export type Procedure = Closure | NativeProcedure;

/**
 * 为内建过程提供的能力
 *
 * 内建过程自身不持有求值器, 需要调用过程 (map / filter / apply 等) 时通过此接口.
 */
export interface InterpreterContext {
  /** 调用过程 */
  apply(procedure: LispiteValue, args: readonly LispiteValue[]): LispiteValue;
}

/** 字典 (键为字符串的对象) */
export type LispiteDictionary = { [key: string]: LispiteValue };

/** Lisp 值域 */
export type LispiteValue =
  | boolean
  | number
  | string
  | LispiteSymbol
  | LispiteValue[]
  | LispiteDictionary
  | Procedure;

/** 空表, 同时用作无值结果 */
export const NIL: LispiteValue[] = Object.freeze(
  [],
) as unknown as LispiteValue[];

/** 判断是否为符号 */
export function isSymbol(value: LispiteValue): value is LispiteSymbol {
  return value instanceof LispiteSymbol;
}

/** 判断是否为表 */
export function isList(value: LispiteValue): value is LispiteValue[] {
  return Array.isArray(value);
}

/** 判断是否为过程 */
export function isProcedure(value: LispiteValue): value is Procedure {
  if (typeof value !== "object" || value === null) return false;
  const kind = (value as { kind?: unknown }).kind;
  return kind === "closure" || kind === "native";
}

/** 判断是否为字典 */
export function isDictionary(value: LispiteValue): value is LispiteDictionary {
  return typeof value === "object" && value !== null && !Array.isArray(value) &&
    !isProcedure(value);
}

/** 判断是否为闭包 (用户定义过程) */
export function isClosure(value: LispiteValue): value is Closure {
  return isProcedure(value) && value.kind === "closure";
}

/** 判断是否为内建过程 */
export function isNativeProcedure(
  value: LispiteValue,
): value is NativeProcedure {
  return isProcedure(value) && value.kind === "native";
}

/**
 * 判断真假
 *
 * @param value 任意 Lisp 值
 * @returns false 仅当值为 `#f` 或空表
 */
export function isTruthy(value: LispiteValue): boolean {
  if (value === false) return false;
  if (isList(value) && value.length === 0) return false;
  return true;
}

/**
 * 结构化相等判定 (对应 equal?)
 *
 * @param left 左值
 * @param right 右值
 * @returns 是否相等
 */
export function isEqual(left: LispiteValue, right: LispiteValue): boolean {
  if (left === right) return true;
  if (isSymbol(left) && isSymbol(right)) return left.name === right.name;
  if (isList(left) && isList(right)) {
    return left.length === right.length &&
      left.every((item, index) => isEqual(item, right[index]));
  }
  if (isDictionary(left) && isDictionary(right)) {
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    return leftKeys.length === rightKeys.length &&
      leftKeys.every((key) =>
        Object.hasOwn(right, key) && isEqual(left[key], right[key])
      );
  }
  return false;
}

/**
 * 将值渲染为可读字符串 (write 风格, 字符串带引号)
 *
 * @param value 任意 Lisp 值
 * @returns 字符串表示
 */
export function formatValue(value: LispiteValue): string {
  return render(value, true);
}

/**
 * 将值渲染为展示字符串 (display 风格, 字符串不带引号)
 *
 * @param value 任意 Lisp 值
 * @returns 字符串表示
 */
export function displayValue(value: LispiteValue): string {
  return render(value, false);
}

function render(value: LispiteValue, quoteStrings: boolean): string {
  if (value === true) return "#t";
  if (value === false) return "#f";
  if (typeof value === "number") return String(value);
  if (typeof value === "string") {
    return quoteStrings
      ? `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`
      : value;
  }
  if (isSymbol(value)) return value.name;
  if (isList(value)) {
    return `(${value.map((item) => render(item, true)).join(" ")})`;
  }
  if (isClosure(value)) return `#<闭包${value.name ? ` ${value.name}` : ""}>`;
  if (isNativeProcedure(value)) return `#<过程 ${value.name}>`;
  const entries = Object.entries(value).map(([key, item]) =>
    `${key}: ${render(item, true)}`
  );
  return `{${entries.join(", ")}}`;
}

/**
 * 将字典键归一化为字符串键
 *
 * @param key 字符串或符号
 * @param where 出错时用于提示的过程名
 * @returns 字符串键
 */
export function keyName(key: LispiteValue, where: string): string {
  if (typeof key === "string") return key;
  if (isSymbol(key)) return key.name;
  throw new LispiteError(
    `${where} 需要字符串或符号作为键, 收到: ${formatValue(key)}`,
  );
}
