/**
 * 标准库 (Builtins)
 * 此模块把标准过程安装到全局环境
 *
 * 命名沿用 Lisp 惯例 (kebab-case, 谓词以 `?` 结尾). 表相关过程一律返回新表,
 * 字典相关过程一律返回新字典, 不修改入参.
 * @module
 */

import { chargeStep } from "./budget.ts";
import type { Environment } from "./environment.ts";
import { LispiteError } from "./errors.ts";
import { parseNumber } from "./reader.ts";
import {
  displayValue,
  formatValue,
  isDictionary,
  isEqual,
  isList,
  isProcedure,
  isSymbol,
  isTruthy,
  keyName,
  type LispiteDictionary,
  type LispiteValue,
  type NativeFunction,
  type NativeProcedure,
  NIL,
} from "./values.ts";

/** 参数个数不设上限 */
const UNBOUNDED = Number.POSITIVE_INFINITY;

/**
 * 构造内建过程
 *
 * 宿主也可以用它把 JS 函数暴露为 Lisp 过程:
 *
 * ```ts
 * environment.define("host-double", createNativeProcedure("host-double", 1, 1, (args) => {
 *   return (args[0] as number) * 2;
 * }));
 * ```
 *
 * @param name 过程名, 用于报错与展示
 * @param minArgs 最少参数个数
 * @param maxArgs 最多参数个数
 * @param implementation 实现体
 * @returns 内建过程
 */
export function createNativeProcedure(
  name: string,
  minArgs: number,
  maxArgs: number,
  implementation: NativeFunction,
): NativeProcedure {
  return { kind: "native", name, minArgs, maxArgs, implementation };
}

/** 校验数字参数 */
function numberArg(name: string, value: LispiteValue, index: number): number {
  if (typeof value !== "number") {
    throw new LispiteError(
      `${name} 的参数 #${index + 1} 应为数字, 收到: ${formatValue(value)}`,
    );
  }
  return value;
}

/** 校验字符串参数 */
function stringArg(name: string, value: LispiteValue, index: number): string {
  if (typeof value !== "string") {
    throw new LispiteError(
      `${name} 的参数 #${index + 1} 应为字符串, 收到: ${formatValue(value)}`,
    );
  }
  return value;
}

/** 校验表参数 */
function listArg(
  name: string,
  value: LispiteValue,
  index: number,
): LispiteValue[] {
  if (!isList(value)) {
    throw new LispiteError(
      `${name} 的参数 #${index + 1} 应为表, 收到: ${formatValue(value)}`,
    );
  }
  return value;
}

/** 校验字典参数 */
function dictArg(
  name: string,
  value: LispiteValue,
  index: number,
): LispiteDictionary {
  if (!isDictionary(value)) {
    throw new LispiteError(
      `${name} 的参数 #${index + 1} 应为字典, 收到: ${formatValue(value)}`,
    );
  }
  return value;
}

/**
 * 安装标准库到指定环境
 *
 * @param environment 目标环境 (一般为全局环境)
 */
export function installBuiltins(environment: Environment): void {
  const define = (procedure: NativeProcedure): void => {
    environment.define(procedure.name, procedure);
  };

  // 常量
  environment.define("true", true);
  environment.define("false", false);
  environment.define("nil", NIL);
  environment.define("pi", Math.PI);

  // 算术
  define(
    createNativeProcedure(
      "+",
      0,
      UNBOUNDED,
      (args) =>
        args.reduce<number>(
          (sum, value, index) => sum + numberArg("+", value, index),
          0,
        ),
    ),
  );
  define(
    createNativeProcedure("-", 1, UNBOUNDED, (args) => {
      const first = numberArg("-", args[0], 0);
      if (args.length === 1) return -first;
      return args.slice(1).reduce<number>(
        (accumulator, value, index) =>
          accumulator - numberArg("-", value, index + 1),
        first,
      );
    }),
  );
  define(
    createNativeProcedure(
      "*",
      0,
      UNBOUNDED,
      (args) =>
        args.reduce<number>(
          (product, value, index) => product * numberArg("*", value, index),
          1,
        ),
    ),
  );
  define(
    createNativeProcedure("/", 1, UNBOUNDED, (args) => {
      const first = numberArg("/", args[0], 0);
      if (args.length === 1) {
        if (first === 0) throw new LispiteError("/ 的除数为零");
        return 1 / first;
      }
      return args.slice(1).reduce<number>((accumulator, value, index) => {
        const divisor = numberArg("/", value, index + 1);
        if (divisor === 0) throw new LispiteError("/ 的除数为零");
        return accumulator / divisor;
      }, first);
    }),
  );
  define(
    createNativeProcedure("modulo", 2, 2, (args) => {
      const dividend = numberArg("modulo", args[0], 0);
      const divisor = numberArg("modulo", args[1], 1);
      if (divisor === 0) throw new LispiteError("modulo 的除数为零");
      return ((dividend % divisor) + divisor) % divisor;
    }),
  );
  define(
    createNativeProcedure("remainder", 2, 2, (args) => {
      const divisor = numberArg("remainder", args[1], 1);
      if (divisor === 0) throw new LispiteError("remainder 的除数为零");
      return numberArg("remainder", args[0], 0) % divisor;
    }),
  );
  define(
    createNativeProcedure(
      "abs",
      1,
      1,
      (args) => Math.abs(numberArg("abs", args[0], 0)),
    ),
  );
  define(
    createNativeProcedure(
      "min",
      1,
      UNBOUNDED,
      (args) =>
        args.reduce<number>(
          (lowest, value, index) =>
            Math.min(lowest, numberArg("min", value, index)),
          Number.POSITIVE_INFINITY,
        ),
    ),
  );
  define(
    createNativeProcedure(
      "max",
      1,
      UNBOUNDED,
      (args) =>
        args.reduce<number>(
          (highest, value, index) =>
            Math.max(highest, numberArg("max", value, index)),
          Number.NEGATIVE_INFINITY,
        ),
    ),
  );
  define(
    createNativeProcedure(
      "floor",
      1,
      1,
      (args) => Math.floor(numberArg("floor", args[0], 0)),
    ),
  );
  define(
    createNativeProcedure(
      "ceiling",
      1,
      1,
      (args) => Math.ceil(numberArg("ceiling", args[0], 0)),
    ),
  );
  define(
    createNativeProcedure(
      "round",
      1,
      1,
      (args) => Math.round(numberArg("round", args[0], 0)),
    ),
  );
  define(
    createNativeProcedure(
      "truncate",
      1,
      1,
      (args) => Math.trunc(numberArg("truncate", args[0], 0)),
    ),
  );
  define(
    createNativeProcedure(
      "expt",
      2,
      2,
      (args) => numberArg("expt", args[0], 0) ** numberArg("expt", args[1], 1),
    ),
  );
  define(
    createNativeProcedure("sqrt", 1, 1, (args) => {
      const value = numberArg("sqrt", args[0], 0);
      if (value < 0) {
        throw new LispiteError(`sqrt 需要非负参数, 收到: ${value}`);
      }
      return Math.sqrt(value);
    }),
  );

  // 比较与相等
  define(
    createNativeProcedure("=", 1, UNBOUNDED, (args) => {
      if (args.length <= 1) return true;
      const first = args[0];
      if (typeof first === "number") {
        return args.every((value, index) =>
          numberArg("=", value, index) === first
        );
      }
      if (typeof first === "string") {
        return args.every((value, index) =>
          stringArg("=", value, index) === first
        );
      }
      throw new LispiteError(
        `= 只支持数字或字符串, 收到: ${formatValue(first)}`,
      );
    }),
  );
  const comparator = (
    name: string,
    compare: (left: number, right: number) => boolean,
  ): void => {
    define(
      createNativeProcedure(name, 1, UNBOUNDED, (args) => {
        for (let index = 1; index < args.length; index += 1) {
          const left = numberArg(name, args[index - 1], index - 1);
          const right = numberArg(name, args[index], index);
          if (!compare(left, right)) return false;
        }
        return true;
      }),
    );
  };
  comparator("<", (left, right) => left < right);
  comparator(">", (left, right) => left > right);
  comparator("<=", (left, right) => left <= right);
  comparator(">=", (left, right) => left >= right);
  define(
    createNativeProcedure("equal?", 2, 2, (args) => isEqual(args[0], args[1])),
  );

  // 逻辑与类型判断
  define(createNativeProcedure("not", 1, 1, (args) => !isTruthy(args[0])));
  define(
    createNativeProcedure(
      "number?",
      1,
      1,
      (args) => typeof args[0] === "number",
    ),
  );
  define(
    createNativeProcedure(
      "string?",
      1,
      1,
      (args) => typeof args[0] === "string",
    ),
  );
  define(
    createNativeProcedure(
      "boolean?",
      1,
      1,
      (args) => typeof args[0] === "boolean",
    ),
  );
  define(createNativeProcedure("symbol?", 1, 1, (args) => isSymbol(args[0])));
  define(createNativeProcedure("list?", 1, 1, (args) => isList(args[0])));
  define(
    createNativeProcedure(
      "null?",
      1,
      1,
      (args) => isList(args[0]) && args[0].length === 0,
    ),
  );
  define(
    createNativeProcedure("procedure?", 1, 1, (args) => isProcedure(args[0])),
  );
  define(createNativeProcedure("dict?", 1, 1, (args) => isDictionary(args[0])));

  // 表
  define(createNativeProcedure("list", 0, UNBOUNDED, (args) => [...args]));
  define(
    createNativeProcedure(
      "cons",
      2,
      2,
      (args) => [args[0], ...listArg("cons", args[1], 1)],
    ),
  );
  define(
    createNativeProcedure("car", 1, 1, (args) => {
      const list = listArg("car", args[0], 0);
      if (list.length === 0) throw new LispiteError("car 不能作用于空表");
      return list[0];
    }),
  );
  define(
    createNativeProcedure("cdr", 1, 1, (args) => {
      const list = listArg("cdr", args[0], 0);
      if (list.length === 0) throw new LispiteError("cdr 不能作用于空表");
      return list.slice(1);
    }),
  );
  define(
    createNativeProcedure("cadr", 1, 1, (args) => {
      const list = listArg("cadr", args[0], 0);
      if (list.length < 2) throw new LispiteError("cadr 需要长度至少为 2 的表");
      return list[1];
    }),
  );
  define(
    createNativeProcedure("caddr", 1, 1, (args) => {
      const list = listArg("caddr", args[0], 0);
      if (list.length < 3) {
        throw new LispiteError("caddr 需要长度至少为 3 的表");
      }
      return list[2];
    }),
  );
  define(
    createNativeProcedure(
      "length",
      1,
      1,
      (args) => listArg("length", args[0], 0).length,
    ),
  );
  define(
    createNativeProcedure("append", 0, UNBOUNDED, (args) => {
      const result: LispiteValue[] = [];
      for (const [index, value] of args.entries()) {
        for (const item of listArg("append", value, index)) {
          // 按输出规模计步：避免一次 append 巨表绕过步数预算
          chargeStep();
          result.push(item);
        }
      }
      return result;
    }),
  );
  define(
    createNativeProcedure("reverse", 1, 1, (args) => {
      const list = listArg("reverse", args[0], 0);
      for (let index = 0; index < list.length; index += 1) chargeStep();
      return [...list].reverse();
    }),
  );
  define(
    createNativeProcedure("list-ref", 2, 2, (args) => {
      const list = listArg("list-ref", args[0], 0);
      const index = numberArg("list-ref", args[1], 1);
      if (!Number.isInteger(index) || index < 0 || index >= list.length) {
        throw new LispiteError(
          `list-ref 索引越界: ${index} (表长度 ${list.length})`,
        );
      }
      return list[index];
    }),
  );
  define(
    createNativeProcedure(
      "member?",
      2,
      2,
      (args) => {
        const list = listArg("member?", args[1], 1);
        for (const item of list) {
          chargeStep();
          if (isEqual(item, args[0])) return true;
        }
        return false;
      },
    ),
  );

  // 高阶过程
  define(
    createNativeProcedure("map", 2, UNBOUNDED, (args, context) => {
      const [procedure, lists, count] = collectLists("map", args);
      const result: LispiteValue[] = [];
      for (let index = 0; index < count; index += 1) {
        // 按迭代次数计步：大表 map 不能只靠过程体里的求值步数兜底
        chargeStep();
        result.push(context.apply(procedure, lists.map((list) => list[index])));
      }
      return result;
    }),
  );
  define(
    createNativeProcedure("filter", 2, 2, (args, context) => {
      const result: LispiteValue[] = [];
      for (const item of listArg("filter", args[1], 1)) {
        chargeStep();
        if (isTruthy(context.apply(args[0], [item]))) result.push(item);
      }
      return result;
    }),
  );
  define(
    createNativeProcedure("reduce", 3, 3, (args, context) => {
      let accumulator = args[1];
      for (const item of listArg("reduce", args[2], 2)) {
        chargeStep();
        accumulator = context.apply(args[0], [accumulator, item]);
      }
      return accumulator;
    }),
  );
  define(
    createNativeProcedure("for-each", 2, UNBOUNDED, (args, context) => {
      const [procedure, lists, count] = collectLists("for-each", args);
      for (let index = 0; index < count; index += 1) {
        chargeStep();
        context.apply(procedure, lists.map((list) => list[index]));
      }
      return NIL;
    }),
  );
  define(
    createNativeProcedure("apply", 2, UNBOUNDED, (args, context) => {
      const leading = args.slice(1, -1);
      const trailing = listArg("apply", args[args.length - 1], args.length - 1);
      return context.apply(args[0], [...leading, ...trailing]);
    }),
  );
  define(
    createNativeProcedure("range", 1, 3, (args) => {
      const numbers = args.map((value, index) =>
        numberArg("range", value, index)
      );
      const start = numbers.length === 1 ? 0 : numbers[0];
      const end = numbers.length === 1 ? numbers[0] : numbers[1];
      const step = numbers.length === 3 ? numbers[2] : 1;
      if (step === 0) throw new LispiteError("range 的步长不能为 0");
      const result: LispiteValue[] = [];
      if (step > 0) {
        for (let value = start; value < end; value += step) {
          // 按元素数计步：range 一次可分配任意长的表，必须能被预算拦住
          chargeStep();
          result.push(value);
        }
      } else {
        for (let value = start; value > end; value += step) {
          chargeStep();
          result.push(value);
        }
      }
      return result;
    }),
  );

  // 字符串
  define(
    createNativeProcedure(
      "string-append",
      0,
      UNBOUNDED,
      (args) =>
        args.map((value, index) => stringArg("string-append", value, index))
          .join(""),
    ),
  );
  define(
    createNativeProcedure(
      "string-length",
      1,
      1,
      (args) => stringArg("string-length", args[0], 0).length,
    ),
  );
  define(
    createNativeProcedure("substring", 2, 3, (args) => {
      const text = stringArg("substring", args[0], 0);
      const start = numberArg("substring", args[1], 1);
      const end = args.length === 3
        ? numberArg("substring", args[2], 2)
        : text.length;
      if (
        !Number.isInteger(start) || !Number.isInteger(end) || start < 0 ||
        end > text.length ||
        start > end
      ) {
        throw new LispiteError(
          `substring 索引非法: ${start} .. ${end} (字符串长度 ${text.length})`,
        );
      }
      return text.slice(start, end);
    }),
  );
  define(
    createNativeProcedure("string-split", 2, 2, (args) => {
      const text = stringArg("string-split", args[0], 0);
      const separator = stringArg("string-split", args[1], 1);
      if (separator === "") {
        // 按字符数计步（先计步再建表，避免一次性分配后才发现超预算）
        for (let index = 0; index < text.length; index += 1) chargeStep();
        return [...text];
      }
      // 先数分隔符（不分配结果表），按结果元素数计步后再 split
      let parts = 1;
      let cursor = text.indexOf(separator);
      while (cursor !== -1) {
        parts += 1;
        cursor = text.indexOf(separator, cursor + separator.length);
      }
      for (let index = 0; index < parts; index += 1) chargeStep();
      return text.split(separator);
    }),
  );
  define(
    createNativeProcedure("string-join", 2, 2, (args) => {
      const separator = stringArg("string-join", args[1], 1);
      const pieces: string[] = [];
      for (
        const [index, value] of listArg("string-join", args[0], 0).entries()
      ) {
        chargeStep();
        pieces.push(stringArg("string-join", value, index));
      }
      return pieces.join(separator);
    }),
  );
  define(
    createNativeProcedure(
      "string-upcase",
      1,
      1,
      (args) => stringArg("string-upcase", args[0], 0).toUpperCase(),
    ),
  );
  define(
    createNativeProcedure(
      "string-downcase",
      1,
      1,
      (args) => stringArg("string-downcase", args[0], 0).toLowerCase(),
    ),
  );
  define(
    createNativeProcedure("string-replace", 3, 3, (args) => {
      const text = stringArg("string-replace", args[0], 0);
      const from = stringArg("string-replace", args[1], 1);
      const to = stringArg("string-replace", args[2], 2);
      if (from === "") return text;
      // 先数匹配次数（非重叠，与 replaceAll 语义一致），按替换次数计步
      let matches = 0;
      let cursor = text.indexOf(from);
      while (cursor !== -1) {
        matches += 1;
        cursor = text.indexOf(from, cursor + from.length);
      }
      for (let index = 0; index < matches; index += 1) chargeStep();
      return text.replaceAll(from, to);
    }),
  );
  define(
    createNativeProcedure(
      "string-trim",
      1,
      1,
      (args) => stringArg("string-trim", args[0], 0).trim(),
    ),
  );
  define(
    createNativeProcedure(
      "string-contains?",
      2,
      2,
      (args) =>
        stringArg("string-contains?", args[0], 0).includes(
          stringArg("string-contains?", args[1], 1),
        ),
    ),
  );
  define(
    createNativeProcedure("string->number", 1, 1, (args) => {
      const text = stringArg("string->number", args[0], 0).trim();
      const parsed = parseNumber(text);
      return parsed === null ? false : parsed;
    }),
  );
  define(
    createNativeProcedure(
      "number->string",
      1,
      1,
      (args) => String(numberArg("number->string", args[0], 0)),
    ),
  );

  // 字典
  define(
    createNativeProcedure("dict", 0, UNBOUNDED, (args) => {
      if (args.length % 2 !== 0) {
        throw new LispiteError("dict 需要成对的键与值");
      }
      const result: LispiteDictionary = {};
      for (let index = 0; index < args.length; index += 2) {
        result[keyName(args[index], "dict")] = args[index + 1];
      }
      return result;
    }),
  );
  define(
    createNativeProcedure("get", 2, 3, (args) => {
      const dictionary = dictArg("get", args[0], 0);
      const key = keyName(args[1], "get");
      if (Object.hasOwn(dictionary, key)) return dictionary[key];
      return args.length === 3 ? args[2] : NIL;
    }),
  );
  define(
    createNativeProcedure(
      "has-key?",
      2,
      2,
      (args) =>
        Object.hasOwn(
          dictArg("has-key?", args[0], 0),
          keyName(args[1], "has-key?"),
        ),
    ),
  );
  define(
    createNativeProcedure("keys", 1, 1, (args) => {
      const keys = Object.keys(dictArg("keys", args[0], 0));
      for (let index = 0; index < keys.length; index += 1) chargeStep();
      return keys;
    }),
  );
  define(
    createNativeProcedure("values", 1, 1, (args) => {
      const values = Object.values(dictArg("values", args[0], 0));
      for (let index = 0; index < values.length; index += 1) chargeStep();
      return values;
    }),
  );
  define(
    createNativeProcedure("assoc", 3, 3, (args) => ({
      ...dictArg("assoc", args[0], 0),
      [keyName(args[1], "assoc")]: args[2],
    })),
  );

  // 杂项
  define(
    createNativeProcedure("error", 1, UNBOUNDED, (args) => {
      throw new LispiteError(
        args.map((value) => displayValue(value)).join(" "),
      );
    }),
  );
  define(
    createNativeProcedure("println", 0, UNBOUNDED, (args) => {
      console.log(args.map((value) => displayValue(value)).join(" "));
      return NIL;
    }),
  );
}

/**
 * 收集高阶过程的参数与迭代次数
 *
 * @param name 过程名, 用于报错
 * @param args 参数列表, 首个为过程, 其余为表
 * @returns 过程、表列表与最短表长度
 */
function collectLists(
  name: string,
  args: readonly LispiteValue[],
): [LispiteValue, LispiteValue[][], number] {
  const lists = args.slice(1).map((value, index) =>
    listArg(name, value, index + 1)
  );
  const count = Math.min(...lists.map((list) => list.length));
  return [args[0], lists, count];
}
