/**
 * 词法作用域环境 (Environment)
 * 此模块提供变量绑定表与作用域链
 *
 * 支持**只读绑定**: 内建过程与常量由 {@link installBuiltins} 以只读方式安装,
 * 之后 `set!` 命中只读绑定会抛 {@link LispiteError}, 同作用域的 `define` 也不能
 * 覆盖它 (否则等于变相改写内建). 子作用域 (let / let* / 过程参数 / 过程体内的
 * define) 仍可正常定义同名变量做**局部遮蔽**——遮蔽只影响该作用域, 不污染外层.
 * @module
 */

import { LispiteError } from "./errors.ts";
import type { LispiteValue } from "./values.ts";

export class Environment {
  /** 外层作用域, 全局环境为 null */
  readonly parent: Environment | null;

  /** 当前作用域的绑定表 */
  #bindings = new Map<string, LispiteValue>();

  /** 当前作用域里的只读绑定名 (内建过程 / 常量) */
  #readonly = new Set<string>();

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
   * 只读绑定不允许在同作用域被覆盖; 需要遮蔽内置过程时用 let / 闭包参数在子作用域
   * 里定义同名变量.
   *
   * @param name 变量名
   * @param value 值
   * @returns 绑定的值
   * @throws 覆盖只读绑定时抛出 LispiteError
   */
  define(name: string, value: LispiteValue): LispiteValue {
    if (this.#readonly.has(name)) {
      throw new LispiteError(
        `不能重新定义只读绑定: ${name} (内建过程与常量只读, 可在 let / 闭包参数里局部遮蔽)`,
      );
    }
    this.#bindings.set(name, value);
    return value;
  }

  /**
   * 在当前作用域定义只读绑定 (供 installBuiltins 安装内建过程与常量)
   *
   * @param name 变量名
   * @param value 值
   * @returns 绑定的值
   */
  defineReadonly(name: string, value: LispiteValue): LispiteValue {
    this.#bindings.set(name, value);
    this.#readonly.add(name);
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
   * @throws 未绑定时抛出 LispiteError; 命中只读绑定时抛出 LispiteError
   */
  assign(name: string, value: LispiteValue): LispiteValue {
    const scope = this.findScope(name);
    if (scope === undefined) {
      throw new LispiteError(`未绑定的变量: ${name}`);
    }
    if (scope.#readonly.has(name)) {
      throw new LispiteError(
        `不能修改只读绑定: ${name} (内建过程与常量只读, 可在 let / 闭包参数里局部遮蔽)`,
      );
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
