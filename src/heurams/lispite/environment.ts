/**
 * 词法作用域环境 (Environment)
 * 此模块提供变量绑定表与作用域链
 * @module
 */

import { LispiteError } from "./errors.ts";
import type { LispiteValue } from "./values.ts";

export class Environment {
  /** 外层作用域, 全局环境为 null */
  readonly parent: Environment | null;

  /** 当前作用域的绑定表 */
  #bindings = new Map<string, LispiteValue>();

  constructor(parent: Environment | null = null) {
    this.parent = parent;
  }

  /** 创建子作用域 */
  child(): Environment {
    return new Environment(this);
  }

  /**
   * 在当前作用域绑定变量 (对应 define)
   *
   * @param name 变量名
   * @param value 值
   * @returns 绑定的值
   */
  define(name: string, value: LispiteValue): LispiteValue {
    this.#bindings.set(name, value);
    return value;
  }

  /**
   * 判断变量是否已绑定 (含外层作用域)
   *
   * @param name 变量名
   * @returns 是否已绑定
   */
  has(name: string): boolean {
    if (this.#bindings.has(name)) return true;
    return this.parent?.has(name) ?? false;
  }

  /**
   * 查找变量的值
   *
   * @param name 变量名
   * @returns 变量的值
   * @throws 未绑定时抛出 LispiteError
   */
  lookup(name: string): LispiteValue {
    const value = this.tryLookup(name);
    if (value === undefined) {
      throw new LispiteError(`未绑定的变量: ${name}`);
    }
    return value;
  }

  /** 查找变量的值, 未绑定时返回 undefined */
  tryLookup(name: string): LispiteValue | undefined {
    const scope = this.findScope(name);
    return scope === undefined ? undefined : scope.#bindings.get(name);
  }

  /**
   * 修改已绑定变量的值 (对应 set!)
   *
   * @param name 变量名
   * @param value 新值
   * @returns 新值
   * @throws 未绑定时抛出 LispiteError
   */
  assign(name: string, value: LispiteValue): LispiteValue {
    const scope = this.findScope(name);
    if (scope === undefined) {
      throw new LispiteError(`未绑定的变量: ${name}`);
    }
    scope.#bindings.set(name, value);
    return value;
  }

  /**
   * 列出可见的变量名 (含外层作用域)
   *
   * @returns 变量名列表
   */
  names(): string[] {
    const collected = new Set<string>();
    for (const name of this.#bindings.keys()) collected.add(name);
    for (const name of this.parent?.names() ?? []) collected.add(name);
    return [...collected];
  }

  private findScope(name: string): Environment | undefined {
    if (this.#bindings.has(name)) return this;
    return this.parent?.findScope(name);
  }
}
