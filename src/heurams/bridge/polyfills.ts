/**
 * QuickJS/精简 JS 运行时需要的 Web 标准 polyfill
 *
 * Flutter 的 QuickJS 没有 TextEncoder/TextDecoder/structuredClone；而内核的
 * json_codec、内容展开会用到它们。这里只补最小、无依赖、UTF-8 正确的版本，
 * 不改变浏览器/Deno 的原生实现。
 *
 * 必须在 bridge/main.ts 的 import 列表最前面导入，保证在 json_codec 模块
 * 初始化之前安装。
 * @module
 */

type MutableGlobal = Record<string, unknown>;

const globalObject = globalThis as unknown as MutableGlobal;

if (typeof globalObject["TextEncoder"] !== "function") {
  globalObject["TextEncoder"] = class QuickJsTextEncoder {
    readonly encoding = "utf-8";

    encode(input = ""): Uint8Array {
      const text = String(input);
      const bytes: number[] = [];
      for (let index = 0; index < text.length; index += 1) {
        const code = text.charCodeAt(index);
        if (code < 0x80) {
          bytes.push(code);
        } else if (code < 0x800) {
          bytes.push(0xC0 | (code >> 6), 0x80 | (code & 0x3F));
        } else if (code >= 0xD800 && code <= 0xDBFF) {
          const next = text.charCodeAt(index + 1);
          if (next >= 0xDC00 && next <= 0xDFFF) {
            const point = 0x10000 + ((code - 0xD800) << 10) +
              (next - 0xDC00);
            bytes.push(
              0xF0 | (point >> 18),
              0x80 | ((point >> 12) & 0x3F),
              0x80 | ((point >> 6) & 0x3F),
              0x80 | (point & 0x3F),
            );
            index += 1;
          } else {
            bytes.push(0xEF, 0xBF, 0xBD);
          }
        } else {
          bytes.push(
            0xE0 | (code >> 12),
            0x80 | ((code >> 6) & 0x3F),
            0x80 | (code & 0x3F),
          );
        }
      }
      return new Uint8Array(bytes);
    }
  };
}

if (typeof globalObject["TextDecoder"] !== "function") {
  globalObject["TextDecoder"] = class QuickJsTextDecoder {
    readonly encoding = "utf-8";
    readonly fatal: boolean;

    constructor(_label = "utf-8", options?: { fatal?: boolean }) {
      this.fatal = options?.fatal === true;
    }

    decode(input?: Uint8Array): string {
      if (input === undefined) return "";
      let output = "";
      for (let index = 0; index < input.length;) {
        const first = input[index];
        if (first < 0x80) {
          output += String.fromCharCode(first);
          index += 1;
          continue;
        }
        if (first < 0xE0) {
          if (index + 1 >= input.length || (input[index + 1] & 0xC0) !== 0x80) {
            if (this.fatal) throw new TypeError("Invalid UTF-8");
            output += "\uFFFD";
            index += 1;
            continue;
          }
          output += String.fromCharCode(
            ((first & 0x1F) << 6) | (input[index + 1] & 0x3F),
          );
          index += 2;
          continue;
        }
        if (first < 0xF0) {
          if (
            index + 2 >= input.length ||
            (input[index + 1] & 0xC0) !== 0x80 ||
            (input[index + 2] & 0xC0) !== 0x80
          ) {
            if (this.fatal) throw new TypeError("Invalid UTF-8");
            output += "\uFFFD";
            index += 1;
            continue;
          }
          output += String.fromCharCode(
            ((first & 0x0F) << 12) |
              ((input[index + 1] & 0x3F) << 6) |
              (input[index + 2] & 0x3F),
          );
          index += 3;
          continue;
        }
        if (first < 0xF8) {
          if (
            index + 3 >= input.length ||
            (input[index + 1] & 0xC0) !== 0x80 ||
            (input[index + 2] & 0xC0) !== 0x80 ||
            (input[index + 3] & 0xC0) !== 0x80
          ) {
            if (this.fatal) throw new TypeError("Invalid UTF-8");
            output += "\uFFFD";
            index += 1;
            continue;
          }
          const point = ((first & 0x07) << 18) |
            ((input[index + 1] & 0x3F) << 12) |
            ((input[index + 2] & 0x3F) << 6) |
            (input[index + 3] & 0x3F);
          const adjusted = point - 0x10000;
          output += String.fromCharCode(
            0xD800 + (adjusted >> 10),
            0xDC00 + (adjusted & 0x3FF),
          );
          index += 4;
          continue;
        }
        if (this.fatal) throw new TypeError("Invalid UTF-8");
        output += "\uFFFD";
        index += 1;
      }
      return output;
    }
  };
}

if (typeof globalObject["structuredClone"] !== "function") {
  globalObject["structuredClone"] = function quickJsStructuredClone<T>(
    value: T,
  ): T {
    if (value === null || typeof value !== "object") return value;
    if (Array.isArray(value)) {
      return value.map((item) => quickJsStructuredClone(item)) as T;
    }
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>)) {
      result[key] = quickJsStructuredClone(
        (value as Record<string, unknown>)[key],
      );
    }
    return result as T;
  };
}

// ---------------------------------------------------------------------------
// QuickJS 版本较旧时缺失的常用 ES2019–2022 方法（只补缺失，不覆盖原生）
// ---------------------------------------------------------------------------

interface StringLike {
  replaceAll?: (search: string, replacement: string) => string;
  padStart?: (targetLength: number, padString?: string) => string;
  padEnd?: (targetLength: number, padString?: string) => string;
}

const stringPrototype = String.prototype as unknown as StringLike & {
  replace(pattern: string, replacement: string): string;
  repeat(count: number): string;
};

if (typeof stringPrototype.replaceAll !== "function") {
  stringPrototype.replaceAll = function replaceAll(
    search: string,
    replacement: string,
  ): string {
    return String(this).split(search).join(replacement);
  };
}

if (typeof stringPrototype.padStart !== "function") {
  stringPrototype.padStart = function padStart(
    targetLength: number,
    padString = " ",
  ): string {
    const text = String(this);
    if (text.length >= targetLength || padString.length === 0) return text;
    const needed = targetLength - text.length;
    return padString.repeat(Math.ceil(needed / padString.length)).slice(
      0,
      needed,
    ) + text;
  };
}

if (typeof stringPrototype.padEnd !== "function") {
  stringPrototype.padEnd = function padEnd(
    targetLength: number,
    padString = " ",
  ): string {
    const text = String(this);
    if (text.length >= targetLength || padString.length === 0) return text;
    const needed = targetLength - text.length;
    return text +
      padString.repeat(Math.ceil(needed / padString.length)).slice(0, needed);
  };
}

const arrayPrototype = Array.prototype as unknown as {
  at?: (index: number) => unknown;
  flat?: (depth?: number) => unknown[];
  flatMap?: <U>(mapper: (value: unknown, index: number) => U) => U[];
  findLast?: <U>(predicate: (value: unknown) => boolean) => U | undefined;
};

if (typeof arrayPrototype.at !== "function") {
  arrayPrototype.at = function at(index: number): unknown {
    const list = this as unknown as unknown[];
    const normalized = index < 0 ? list.length + index : index;
    return list[normalized];
  };
}

if (typeof arrayPrototype.flat !== "function") {
  arrayPrototype.flat = function flat(depth = 1): unknown[] {
    const list = this as unknown as unknown[];
    const result: unknown[] = [];
    const walk = (items: unknown[], remaining: number) => {
      for (const item of items) {
        if (Array.isArray(item) && remaining > 0) {
          walk(item, remaining - 1);
        } else {
          result.push(item);
        }
      }
    };
    walk(list, depth);
    return result;
  };
}

if (typeof arrayPrototype.flatMap !== "function") {
  arrayPrototype.flatMap = function flatMap<U>(
    mapper: (value: unknown, index: number) => U,
  ): U[] {
    return (this as unknown as unknown[])
      .map((value, index) => mapper(value, index))
      .flat() as U[];
  };
}

if (typeof arrayPrototype.findLast !== "function") {
  arrayPrototype.findLast = function findLast<U>(
    predicate: (value: unknown) => boolean,
  ): U | undefined {
    const list = this as unknown as unknown[];
    for (let index = list.length - 1; index >= 0; index -= 1) {
      if (predicate(list[index])) return list[index] as U;
    }
    return undefined;
  };
}

const objectConstructor = Object as unknown as {
  fromEntries?: (entries: Iterable<readonly [PropertyKey, unknown]>) => object;
  hasOwn?: (object: object, key: PropertyKey) => boolean;
};

if (typeof objectConstructor.fromEntries !== "function") {
  objectConstructor.fromEntries = function fromEntries(
    entries: Iterable<readonly [PropertyKey, unknown]>,
  ): object {
    const result: Record<PropertyKey, unknown> = {};
    for (const [key, value] of entries) result[key] = value;
    return result;
  };
}

if (typeof objectConstructor.hasOwn !== "function") {
  objectConstructor.hasOwn = function hasOwn(
    object: object,
    key: PropertyKey,
  ): boolean {
    return Object.prototype.hasOwnProperty.call(object, key);
  };
}
