/**
 * classic Python `eval:` → Lispite `lisp:` 模板迁移器
 *
 * 经典实现 (HeurAMS-Classic) 用 Python `eval` 求值 `eval:` 前缀的模板, 这相当于
 * 任意代码执行, 风险很高; heurams-core 的 repo v2 改用 Lispite 解释器, 模板前缀
 * 为 `lisp:`. 本模块负责把旧数据 (typedef / schedule / payload 等) 里的 `eval:`
 * 模板逐条翻译成 `lisp:` 模板, 供一次性仓库转换使用.
 *
 * 支持的 Python 表达式子集 (覆盖 cngk-t 仓库的全部模板):
 *
 * - `payload['k']` / `nucleon['k']` / `default['a']['b']...` 形式的字典下标链,
 *   翻译为 `(get payload "k")` / `(get (get default "a") "b")` 等;
 * - 下标链后的 `.replace('old', 'new')`, 翻译为
 *   `(string-replace EXPR "old" "new")`;
 * - 下标链后的 `.values()`, 翻译为 `(values EXPR)`; 外面再套 `list(...)` 时结果
 *   相同 (`list(EXPR.values())` 与 `EXPR.values()` 都翻译成 `(values EXPR)`);
 * - 外面套 `list(...)` 的恒等包装 (仅作容器转换, 不改变翻译结果).
 *
 * 其余 Python 语法 (算术、比较、f-string、`.get()`、列表推导、裸环境名等) 一律
 * 抛 {@link UnsupportedTemplateError}, 绝不静默保留 `eval:` 模板 —— 迁移阶段暴露
 * 比等到运行时再炸更安全.
 *
 * 字符串字面量: 键名与 `.replace` 实参支持 Python 的单 / 双引号写法与常见转义
 * (`\\` `\'` `\"` `\n` `\t` `\r` `\a` `\b` `\f` `\v` `\ooo` `\xhh` `\uXXXX`
 * `\UXXXXXXXX` 与反斜杠续行), 输出时统一转成 Lispite 的双引号字面量.
 *
 * @module
 */

import { isJsonObject, type JsonValue } from "../core/mod.ts";

/** 旧模板前缀 (经典 Python 表达式) */
const CLASSIC_PREFIX = "eval:";

/** 新模板前缀 (Lispite 表达式) */
const LISPITE_PREFIX = "lisp:";

/** 允许作为表达式起点的环境变量名 */
const TEMPLATE_ROOTS: ReadonlySet<string> = new Set([
  "payload",
  "nucleon",
  "default",
]);

/** 错误消息里模板片段的最大长度 */
const TEMPLATE_SNIPPET_LIMIT = 80;

/** 不支持的 classic 模板错误 */
export class UnsupportedTemplateError extends Error {
  /** 原始模板字符串 (含 `eval:` 前缀) */
  readonly template: string;

  /**
   * 构造错误
   *
   * @param template 原始模板字符串, 迁移失败时由调用方展示给用户
   * @param reason 不支持的具体原因 (中文, 便于人工处理)
   */
  constructor(template: string, reason: string) {
    super(`不支持的 classic 模板 (${snippetOf(template)}): ${reason}`);
    this.name = "UnsupportedTemplateError";
    this.template = template;
  }
}

/**
 * 迁移单个模板字符串
 *
 * 不以 `eval:` 开头的字符串原样返回 (注意: 只认前缀, 中间出现的 `eval:` 不算
 * 模板); `eval:` 之后必须是支持子集里的表达式, 否则抛错而不是静默保留.
 *
 * @param template 可能含 classic 模板的字符串
 * @returns 迁移后的 `lisp:` 模板, 或原字符串
 * @throws UnsupportedTemplateError 表达式为空或不在支持子集内
 */
export function migrateTemplate(template: string): string {
  if (!template.startsWith(CLASSIC_PREFIX)) return template;

  const source = template.slice(CLASSIC_PREFIX.length).trim();
  if (source.length === 0) {
    throw new UnsupportedTemplateError(template, "eval: 之后没有表达式");
  }

  const expression = new TemplateParser(source, template).parse();
  return `${LISPITE_PREFIX}${expression}`;
}

/**
 * 迁移一个 JSON 数据里的全部模板
 *
 * 深度递归数组与对象, 只迁移**值**; 对象键原样保留 (键不是模板). 输入不会被修改.
 *
 * @param value 任意 JSON 数据
 * @returns 迁移后的新数据
 * @throws UnsupportedTemplateError 任意嵌套位置出现不支持的模板
 */
export function migrateTemplates(value: JsonValue): JsonValue {
  if (typeof value === "string") return migrateTemplate(value);
  if (Array.isArray(value)) return value.map((item) => migrateTemplates(item));
  if (isJsonObject(value)) {
    // 用 fromEntries 而不是逐键赋值: 防止 "__proto__" 键改写结果对象原型
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, migrateTemplates(item)]),
    );
  }
  return value;
}

// ============================================================================
// 词法分析
// ============================================================================

/** Python 标识符起始字符 */
const IDENTIFIER_START = /[A-Za-z_]/;

/** Python 标识符后续字符 */
const IDENTIFIER_PART = /[A-Za-z0-9_]/;

/** 迁移器认识的标点 (下标 / 调用 / 属性访问) */
const PUNCTUATION: ReadonlySet<string> = new Set([
  "[",
  "]",
  "(",
  ")",
  ".",
  ",",
]);

/** 十六进制数字 (用于 \xhh / \uXXXX / \UXXXXXXXX) */
const HEX_DIGITS = /^[0-9A-Fa-f]+$/;

/** 八进制数字 (用于 \ooo) */
const OCTAL_DIGIT = /[0-7]/;

/** 词法记号类型 */
type TokenType = "identifier" | "string" | "punctuation" | "eof";

/** 词法记号 */
interface Token {
  readonly type: TokenType;
  /** 标识符名 / 标点原文 / 已经解码的字符串内容 */
  readonly value: string;
}

/** 解析结果: 解码后的字符串与下一个待读下标 */
interface ParsedString {
  readonly value: string;
  readonly nextIndex: number;
}

/**
 * 把表达式源文本切成词法记号
 *
 * 空白不参与语法; 除环境变量名 / 字符串 / 标点之外的字符直接判为不支持.
 */
function tokenize(source: string, template: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;

  while (index < source.length) {
    const char = source[index];

    if (char === " " || char === "\t" || char === "\n" || char === "\r") {
      index += 1;
      continue;
    }

    if (IDENTIFIER_START.test(char)) {
      const start = index;
      while (index < source.length && IDENTIFIER_PART.test(source[index])) {
        index += 1;
      }
      tokens.push({ type: "identifier", value: source.slice(start, index) });
      continue;
    }

    if (char === "'" || char === '"') {
      const parsed = parsePythonStringLiteral(source, index, template);
      tokens.push({ type: "string", value: parsed.value });
      index = parsed.nextIndex;
      continue;
    }

    if (PUNCTUATION.has(char)) {
      tokens.push({ type: "punctuation", value: char });
      index += 1;
      continue;
    }

    throw new UnsupportedTemplateError(
      template,
      `表达式里出现不支持的字符: ${JSON.stringify(char)}`,
    );
  }

  tokens.push({ type: "eof", value: "" });
  return tokens;
}

/** 解析 Python 字符串字面量 (调用时 source[startIndex] 是引号) */
function parsePythonStringLiteral(
  source: string,
  startIndex: number,
  template: string,
): ParsedString {
  const quote = source[startIndex];
  let value = "";
  let index = startIndex + 1;

  while (index < source.length) {
    const char = source[index];
    if (char === quote) {
      return { value, nextIndex: index + 1 };
    }
    if (char === "\\") {
      const escaped = parsePythonEscape(source, index + 1, template);
      value += escaped.value;
      index = escaped.nextIndex;
      continue;
    }
    value += char;
    index += 1;
  }

  throw new UnsupportedTemplateError(
    template,
    "Python 字符串字面量缺少闭合引号",
  );
}

/**
 * 解析一个 Python 转义序列
 *
 * 调用时 source[startIndex] 是反斜杠之后的字符. 不认识的转义直接抛错, 避免把
 * 旧模板静默翻译成别的东西.
 */
function parsePythonEscape(
  source: string,
  startIndex: number,
  template: string,
): ParsedString {
  if (startIndex >= source.length) {
    throw new UnsupportedTemplateError(
      template,
      "Python 字符串以未完成的转义序列结尾",
    );
  }

  const char = source[startIndex];
  switch (char) {
    case "\\":
      return { value: "\\", nextIndex: startIndex + 1 };
    case "'":
      return { value: "'", nextIndex: startIndex + 1 };
    case '"':
      return { value: '"', nextIndex: startIndex + 1 };
    case "n":
      return { value: "\n", nextIndex: startIndex + 1 };
    case "t":
      return { value: "\t", nextIndex: startIndex + 1 };
    case "r":
      return { value: "\r", nextIndex: startIndex + 1 };
    case "a":
      return { value: "\u0007", nextIndex: startIndex + 1 };
    case "b":
      return { value: "\b", nextIndex: startIndex + 1 };
    case "f":
      return { value: "\f", nextIndex: startIndex + 1 };
    case "v":
      return { value: "\v", nextIndex: startIndex + 1 };
    case "\n":
      // Python 字符串内的续行: 反斜杠 + 换行一起消失
      return { value: "", nextIndex: startIndex + 1 };
    case "x":
      return readHexEscape(source, startIndex + 1, 2, template, "\\x");
    case "u":
      return readHexEscape(source, startIndex + 1, 4, template, "\\u");
    case "U":
      return readHexEscape(source, startIndex + 1, 8, template, "\\U");
    default:
      if (OCTAL_DIGIT.test(char)) {
        return readOctalEscape(source, startIndex);
      }
      throw new UnsupportedTemplateError(
        template,
        `不支持的 Python 字符串转义序列: \\${char}`,
      );
  }
}

/** 读取定长十六进制转义, 例如 \x41 / \u4e2d / \U0001f600 */
function readHexEscape(
  source: string,
  startIndex: number,
  length: number,
  template: string,
  label: string,
): ParsedString {
  const digits = source.slice(startIndex, startIndex + length);
  if (digits.length !== length || !HEX_DIGITS.test(digits)) {
    throw new UnsupportedTemplateError(
      template,
      `Python 字符串转义 ${label} 需要 ${length} 位十六进制数字`,
    );
  }
  const codePoint = Number.parseInt(digits, 16);
  if (codePoint > 0x10FFFF) {
    throw new UnsupportedTemplateError(
      template,
      `Python 字符串转义 ${label}${digits} 超出 Unicode 范围`,
    );
  }
  return {
    value: String.fromCodePoint(codePoint),
    nextIndex: startIndex + length,
  };
}

/** 读取 Python 八进制转义 (1~3 位八进制数字) */
function readOctalEscape(
  source: string,
  startIndex: number,
): ParsedString {
  let end = startIndex;
  while (
    end < source.length && end - startIndex < 3 &&
    OCTAL_DIGIT.test(source[end])
  ) {
    end += 1;
  }
  const digits = source.slice(startIndex, end);
  return {
    value: String.fromCodePoint(Number.parseInt(digits, 8)),
    nextIndex: end,
  };
}

// ============================================================================
// 语法解析 (递归下降) 与翻译
// ============================================================================

/**
 * 递归下降解析器: 把支持子集翻译成 Lispite 源码
 *
 * 文法 (源表达式不含 `eval:` 前缀):
 *
 * ```
 * expression := listCall | chain
 * listCall   := 'list' '(' expression ')'          ; 恒等包装
 * chain      := root index+ suffix?
 * root       := 'payload' | 'nucleon' | 'default'
 * index      := '[' string ']'
 * suffix     := '.replace' '(' string ',' string ')'
 *             | '.values' '(' ')'
 * ```
 */
class TemplateParser {
  readonly #tokens: readonly Token[];
  readonly #template: string;
  #position = 0;

  /**
   * @param source 去掉 `eval:` 前缀并 trim 后的表达式源文本
   * @param template 原始模板 (含前缀), 用于报错
   */
  constructor(source: string, template: string) {
    this.#tokens = tokenize(source, template);
    this.#template = template;
  }

  /** 解析整个表达式, 要求恰好消费完 */
  parse(): string {
    if (this.#peek().type === "eof") {
      return this.#fail("eval: 之后没有表达式");
    }

    const expression = this.#parseExpression(true);
    const rest = this.#peek();
    if (rest.type !== "eof") {
      return this.#fail(`表达式之后出现多余内容: ${describeToken(rest)}`);
    }
    return expression;
  }

  /** 解析一个表达式; allowList 控制是否允许 `list(...)` 包装 */
  #parseExpression(allowList: boolean): string {
    const token = this.#peek();

    if (token.type === "identifier" && token.value === "list") {
      if (!allowList) {
        return this.#fail("不支持 list(...) 的嵌套包装");
      }
      return this.#parseListCall();
    }

    if (token.type === "identifier" && TEMPLATE_ROOTS.has(token.value)) {
      return this.#parseChain();
    }

    return this.#fail(`不支持的表达式起点: ${describeToken(token)}`);
  }

  /** 解析 `list(EXPR)` 恒等包装 */
  #parseListCall(): string {
    this.#advance(); // list
    this.#expectPunctuation("(");
    const inner = this.#parseExpression(false);
    this.#expectPunctuation(")");
    return inner;
  }

  /** 解析环境变量下标链, 以及可选的 `.replace` / `.values` 后缀 */
  #parseChain(): string {
    let expression = this.#advance().value;
    let indexCount = 0;

    while (this.#isPunctuation("[")) {
      this.#advance();
      const key = this.#expectString();
      this.#expectPunctuation("]");
      expression = `(get ${expression} ${toLispiteStringLiteral(key)})`;
      indexCount += 1;
    }

    if (indexCount === 0) {
      return this.#fail(
        "环境变量后必须至少有一个 ['key'] 下标, 裸环境名不在支持子集内",
      );
    }

    if (!this.#isPunctuation(".")) return expression;

    this.#advance();
    const method = this.#peek();
    if (method.type !== "identifier") {
      return this.#fail(`属性访问后应为方法名, 收到 ${describeToken(method)}`);
    }

    switch (method.value) {
      case "replace":
        return this.#parseReplace(expression);
      case "values":
        return this.#parseValues(expression);
      default:
        return this.#fail(`不支持的字符串/字典方法: .${method.value}()`);
    }
  }

  /** 解析 `.replace('old', 'new')` 后缀, 翻译成 string-replace */
  #parseReplace(expression: string): string {
    this.#advance(); // replace
    this.#expectPunctuation("(");
    const search = this.#expectString();
    this.#expectPunctuation(",");
    const replacement = this.#expectString();
    this.#expectPunctuation(")");
    return `(string-replace ${expression} ${toLispiteStringLiteral(search)} ${
      toLispiteStringLiteral(replacement)
    })`;
  }

  /** 解析 `.values()` 后缀, 翻译成 values */
  #parseValues(expression: string): string {
    this.#advance(); // values
    this.#expectPunctuation("(");
    this.#expectPunctuation(")");
    return `(values ${expression})`;
  }

  /** 当前记号是否为指定标点 */
  #isPunctuation(value: string): boolean {
    const token = this.#peek();
    return token.type === "punctuation" && token.value === value;
  }

  /** 断言并消费指定标点 */
  #expectPunctuation(value: string): void {
    const token = this.#peek();
    if (token.type !== "punctuation" || token.value !== value) {
      this.#fail(`此处应为 "${value}", 收到 ${describeToken(token)}`);
    }
    this.#advance();
  }

  /** 断言并消费字符串字面量, 返回解码后的内容 */
  #expectString(): string {
    const token = this.#peek();
    if (token.type !== "string") {
      return this.#fail(
        `此处应为字符串字面量, 收到 ${describeToken(token)}`,
      );
    }
    this.#advance();
    return token.value;
  }

  /** 查看当前记号 */
  #peek(): Token {
    return this.#tokens[this.#position];
  }

  /** 消费并返回当前记号 (eof 处不前进, 防止越界) */
  #advance(): Token {
    const token = this.#tokens[this.#position];
    if (token.type !== "eof") this.#position += 1;
    return token;
  }

  /** 抛出 UnsupportedTemplateError; 返回类型 never 便于控制流收窄 */
  #fail(reason: string): never {
    throw new UnsupportedTemplateError(this.#template, reason);
  }
}

/** 把记号描述成可以拼进错误消息的一段文本 */
function describeToken(token: Token): string {
  switch (token.type) {
    case "eof":
      return "表达式结束";
    case "identifier":
      return `标识符 ${token.value}`;
    case "string":
      return `字符串 ${JSON.stringify(token.value)}`;
    case "punctuation":
      return `符号 ${token.value}`;
  }
}

/** 把字符串转义成 Lispite 的双引号字面量 */
function toLispiteStringLiteral(text: string): string {
  let escaped = "";
  for (const char of text) {
    switch (char) {
      case "\\":
        escaped += "\\\\";
        break;
      case '"':
        escaped += '\\"';
        break;
      case "\n":
        escaped += "\\n";
        break;
      case "\t":
        escaped += "\\t";
        break;
      case "\r":
        escaped += "\\r";
        break;
      default:
        escaped += char;
    }
  }
  return `"${escaped}"`;
}

/** 取模板的可读片段: 压缩空白并截断, 用于错误消息 */
function snippetOf(template: string): string {
  const collapsed = template.replace(/\s+/g, " ").trim();
  if (collapsed.length <= TEMPLATE_SNIPPET_LIMIT) return collapsed;
  return `${collapsed.slice(0, TEMPLATE_SNIPPET_LIMIT)}…`;
}
