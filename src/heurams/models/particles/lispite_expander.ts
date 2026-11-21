/**
 * 基于 Lispite 的内容展开器
 *
 * 把 {@link Nucleon} 内容里的 `lisp:` 模板字符串交给 Lispite 求值，递归展开
 * 数组 / 对象，再把求值结果转回纯 `JsonValue`。这是 particles 层
 * {@link ContentExpander} 端口的 Lispite 实现（端口定义见 nucleon.ts）。
 *
 * 与经典 Python `Evalizer` 的对应关系：
 *
 * - 模板环境同样是 `payload` / `nucleon` / `default` 三个绑定，其中 `nucleon`
 *   是 `payload` 的旧别名（指向同一份主数据）；
 * - 旧实现用 `eval:` 前缀，这里默认 `lisp:`，可通过 options 覆盖；
 * - 旧实现求值失败会静默降级，这里一律抛 {@link ParticleError} 并保留 cause。
 *
 * 设计要点：
 *
 * - 整个展开器复用一个 Lispite 实例以省掉重复构造，但**每次求值都调用
 *   `Lispite.runIsolated()` 新建一次性环境**（沙箱 v2）：模板是外部内容包提供的
 *   不可信输入，`define` / `set!` 只影响本次求值，不会泄漏到下一个模板；内建
 *   过程 / 常量是只读绑定，模板改写内建（如 `(set! car 1)`）会直接抛错；
 * - 每次求值都套上 {@link withBudget}（步数 / 墙钟 / 分配字节）：Lispite 的
 *   尾调用优化让死循环合法存在，没有预算刹车会直接卡死宿主；一次分配巨量内存的
 *   模板也会被 bytes 预算拦住；
 * - 求值结果只做数据转换，**不再二次展开**，与旧 Evalizer 的单遍语义一致，
 *   也避免模板结果被当成新模板再次解释。
 *
 * @module
 */

import {
  isJsonObject,
  type JsonObject,
  type JsonValue,
} from "../../core/mod.ts";
import {
  isDictionary,
  isList,
  isProcedure,
  isSymbol,
  Lispite,
  type LispiteValue,
} from "../../lispite/index.ts";
import {
  type LispiteBudgetOptions,
  type ResolvedBudget,
  validateBudget,
  withBudget,
} from "../../lispite/budget.ts";
import type { ContentExpander, ExpansionEnvironment } from "./nucleon.ts";
import { ParticleError } from "./types.ts";

/** 默认模板前缀：只有以它开头的字符串才会被当作 Lisp 模板 */
const DEFAULT_TEMPLATE_PREFIX = "lisp:";

/** 默认单次模板求值预算（步数 10 万 / 1 秒 / 分配 4 MiB 估算） */
export const DEFAULT_EXPANDER_BUDGET: Readonly<
  Required<LispiteBudgetOptions>
> = Object.freeze({ steps: 100_000, ms: 1_000, bytes: 4 * 1024 * 1024 });

/** 错误消息里模板片段的最大长度 */
const TEMPLATE_SNIPPET_LIMIT = 60;

/** 展开器构造选项 */
export interface LispiteExpanderOptions {
  /** 模板前缀，缺省 `lisp:` */
  prefix?: string;
  /** 单次模板求值的预算，缺省 {@link DEFAULT_EXPANDER_BUDGET} */
  budget?: LispiteBudgetOptions;
}

/**
 * 创建基于 Lispite 的内容展开器
 *
 * 展开器可以放心在多个 Nucleon 之间共享：每次模板求值都在一次性环境里进行
 * （内置过程 + 本次三个变量），内部只保留一个 Lispite 实例与固定的前缀 / 预算配置。
 *
 * @param options 前缀与求值预算（均可省略）
 * @returns {@link ContentExpander} 端口实现
 * @throws 预算配置非法时抛出 RangeError（创建时即暴露，而不是等求值时）
 */
export function createLispiteExpander(
  options: LispiteExpanderOptions = {},
): ContentExpander {
  const prefix = options.prefix ?? DEFAULT_TEMPLATE_PREFIX;
  const budget: ResolvedBudget = {
    steps: options.budget?.steps ?? DEFAULT_EXPANDER_BUDGET.steps,
    ms: options.budget?.ms ?? DEFAULT_EXPANDER_BUDGET.ms,
    bytes: options.budget?.bytes ?? DEFAULT_EXPANDER_BUDGET.bytes,
  };
  validateBudget(budget);

  // 复用一个解释器实例只是为了省构造；每次模板求值都走 runIsolated 新建一次性
  // 环境，模板之间互不影响
  const lispite = new Lispite();

  return (value, environment) =>
    expandValue(lispite, value, environment, prefix, budget);
}

/**
 * 递归展开一个 JsonValue
 *
 * 字符串命中前缀时求值，数组 / 对象逐项递归，其余 JSON 原始值原样返回。
 */
function expandValue(
  lispite: Lispite,
  value: JsonValue,
  environment: ExpansionEnvironment,
  prefix: string,
  budget: ResolvedBudget,
): JsonValue {
  if (typeof value === "string") {
    if (!value.startsWith(prefix)) return value;
    return evaluateTemplate(lispite, value, prefix, environment, budget);
  }
  if (Array.isArray(value)) {
    return value.map((item) =>
      expandValue(lispite, item, environment, prefix, budget)
    );
  }
  if (isJsonObject(value)) {
    // 用 fromEntries 而不是逐键赋值：避免 "__proto__" 键改写结果原型
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        expandValue(lispite, item, environment, prefix, budget),
      ]),
    );
  }
  return value;
}

/**
 * 求值单个模板字符串并转换为 JsonValue
 *
 * @throws 解析 / 求值 / 预算错误统一包成 ParticleError，原错误放在 cause
 */
function evaluateTemplate(
  lispite: Lispite,
  template: string,
  prefix: string,
  environment: ExpansionEnvironment,
  budget: ResolvedBudget,
): JsonValue {
  const source = template.slice(prefix.length);
  // 沙箱 v2：一次性环境（内置过程 + 本次 payload/nucleon/default），求值结束即丢弃，
  // 模板里的 define / set! 既不跨模板泄漏，也改不了内建过程
  const bindings = templateBindings(environment);

  let result: LispiteValue;
  try {
    result = withBudget(budget, () => lispite.runIsolated(source, bindings));
  } catch (cause) {
    throw new ParticleError(
      `Lispite 模板求值失败 (模板: ${snippet(template)}): ${messageOf(cause)}`,
      { cause },
    );
  }

  return toJsonValue(result, template);
}

/**
 * 把求值结果转回 JsonValue
 *
 * 只做数据转换，不再二次展开：结果里的 `lisp:` 字符串按普通字符串保留。
 * 过程 / 闭包等运行时对象没有 JSON 表示，抛 ParticleError。
 *
 * @param value 求值结果（JSON 数据里的 null 会原样穿过，故类型上收留 null /
 *   undefined）
 * @param template 原始模板，用于错误消息
 * @throws 结果不可序列化时抛出 ParticleError
 */
function toJsonValue(
  value: LispiteValue | null | undefined,
  template: string,
): JsonValue {
  // payload 是 JSON 数据，可能含 null；LispiteValue 的静态类型里没有 null，
  // 但运行时它会原样穿过 `(get payload "...")`，所以这里先收口
  if (value === null) return null;
  if (value === undefined) {
    throw unserializableError(template);
  }
  if (
    typeof value === "boolean" || typeof value === "number" ||
    typeof value === "string"
  ) {
    return value;
  }
  if (isSymbol(value)) {
    // 符号转名字字符串：便于模板直接返回枚举（如 `'cloze`）
    return value.name;
  }
  if (isList(value)) {
    return value.map((item) => toJsonValue(item, template));
  }
  if (isProcedure(value)) {
    throw unserializableError(template);
  }
  if (isDictionary(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        toJsonValue(item, template),
      ]),
    );
  }
  // 静态类型上不可达：兜底防御宿主注册的未知值
  throw unserializableError(template);
}

/** 求值失败时把任意 cause 渲染成可以拼进消息的一段文本 */
function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** 取模板的可读片段（压缩空白并截断），用于错误消息 */
function snippet(template: string): string {
  const collapsed = template.replace(/\s+/g, " ").trim();
  if (collapsed.length <= TEMPLATE_SNIPPET_LIMIT) return collapsed;
  return `${collapsed.slice(0, TEMPLATE_SNIPPET_LIMIT)}…`;
}

/** 构造"结果不可序列化"错误 */
function unserializableError(template: string): ParticleError {
  return new ParticleError(
    `Lispite 模板结果不可序列化为 JSON（过程 / 闭包等运行时对象没有 JSON 表示）` +
      ` (模板: ${snippet(template)})`,
  );
}

/** 构造本次模板求值的宿主绑定（一次性环境用） */
function templateBindings(
  environment: ExpansionEnvironment,
): Record<string, LispiteValue> {
  return {
    payload: asLispiteValue(environment.payload),
    nucleon: asLispiteValue(environment.nucleon),
    default: asLispiteValue(environment.default),
  };
}

/**
 * 把 JSON 对象桥接为 Lispite 值
 *
 * LispiteValue 的静态类型不含 `null`（Lisp 没有 null 字面量），而 payload /
 * default 来自 JSON、可能含 null。Lispite 运行时只是原样存取，不会对 null 求值，
 * 因此这里做一次类型桥接；结果回到宿主时再按 JSON 规则还原 null。
 */
function asLispiteValue(value: JsonObject): LispiteValue {
  return value as unknown as LispiteValue;
}
