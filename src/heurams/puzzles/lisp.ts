/**
 * Lisp 谜题 DSL 编译器（物化器）
 *
 * 这是 core 侧的「谜题源码 → Puzzle IR v1 draft」编译器：谜题用 Lispite
 * （类 Scheme 方言）写在 `repo/puzzles/<name>.lisp` 里，**只在宿主侧**解释
 * 一次，产出的 {@link PuzzleDraft} 与数据依赖交给 UI；UI 永远不执行 Lisp。
 *
 * ## 源文件形状
 *
 * 源文件必须恰好包含**一个顶层表达式**，约定写法是：
 *
 * ```lisp
 * (puzzle VIEW GRADING [DATA])
 * ```
 *
 * - `VIEW`：由下文的视图原语组合出的视图树；
 * - `GRADING`：`(auto-grade ...)` 或 `(self-grade)` 的判分规格；
 * - `DATA`：可选的 JSON 对象，原样放进 `PuzzleDraft.data`（前端展示解析用）。
 *
 * 也允许先准备局部变量再返回结果（仍然是一个表达式），例如：
 *
 * ```lisp
 * (let ((content (get payload "content")))
 *   (puzzle (text content) (self-grade)))
 * ```
 *
 * 宿主额外绑定（宿主指 core 的 dispatcher，不是 UI）：
 *
 * | 名字 | 值 |
 * | --- | --- |
 * | `payload` | 已展开的 atom 内容（JSON 对象），读取时记录依赖 |
 * | `nucleon` | `payload` 的旧别名，记录到 `payload.*` 名下 |
 * | `default` | 默认值表（JSON 对象），读取时记录依赖 |
 * | `atom` | atom 元信息（如 `ident`），读取时记录依赖 |
 * | `seed` | 随机种子字符串（未提供时为空串） |
 * | `random` | `(random)`：调用一次消耗一次注入的确定性随机，返回 `[0, 1)` |
 * | `random-int` | `(random-int N)` / `(random-int LOW HIGH)`：整数随机 |
 * | `shuffle` | `(shuffle LIST)`：用注入随机做 Fisher–Yates 洗牌，返回新表 |
 * | `pick` | `(pick LIST)`：用注入随机取一个元素 |
 *
 * ## 视图原语（返回 IR 视图节点）
 *
 * | 原语 | 签名 | 说明 |
 * | --- | --- | --- |
 * | `text` | `(text TEXT [ROLE])` | ROLE ∈ primary / secondary / annotation / translation / hint / explanation / muted |
 * | `heading` | `(heading TEXT [LEVEL])` | LEVEL ∈ 1 / 2 / 3 |
 * | `column` | `(column CHILD...)` | 竖排容器 |
 * | `row` | `(row CHILD...)` | 横排容器 |
 * | `grid` | `(grid COLUMNS CHILD...)` | 网格容器，COLUMNS 为正整数 |
 * | `divider` | `(divider)` | 分割线 |
 * | `progress` | `(progress CURRENT TOTAL [LABEL])` | 进度条 |
 * | `cloze` | `(cloze TOKEN...)` | TOKEN 为字符串（自动转文本 token）或 `(blank ...)` |
 * | `blank` | `(blank ID [WIDTH] [PLACEHOLDER])` | 填空 token，只能出现在 `cloze` 里 |
 * | `input` | `(input SLOT [LABEL] [MULTILINE])` | 文本输入框 |
 * | `choices` | `(choices SLOT OPTION... [LABEL])` | 选择题，OPTION 必须是 `(option ...)` |
 * | `option` | `(option ID LABEL [DISABLED])` | 选项，只能出现在 `choices` 里 |
 * | `self-rate` | `(self-rate [RATE...])` | 自评；无参时用 {@link DEFAULT_SELF_RATE_OPTIONS} |
 * | `rate` | `(rate RATING LABEL [TONE] [SHORTCUT])` | 自评选项，只能出现在 `self-rate` 里 |
 * | `reveal` | `(reveal LABEL CHILD... [OPEN])` | 可折叠区域；OPEN ∈ manual / auto / after-submit |
 * | `actions` | `(actions CHILD...)` | 操作区 |
 * | `button` | `(button ACTION LABEL [TONE])` | ACTION ∈ submit / reset；TONE ∈ primary / neutral |
 * | `annotation` | `(annotation ITEM...)` | 注释列表，ITEM 可为字符串 / 符号 / 数字或它们的列表 |
 * | `tags` | `(tags ITEM...)` | 标签列表，ITEM 规则同 `annotation` |
 *
 * 每个原语都接受**可选的尾部配置字典**（最后一个参数是 dict 时视为配置），
 * 例如 `(cloze "临安" (blank "b1") (dict "label" "默写"))`、
 * `(choices "slot" (option "a" "甲") (dict "multiple" #t))`。未知配置项会报错。
 * 支持配置的原语：`column`(gap) / `row`(gap, wrap) / `cloze`(label, size) /
 * `input`(placeholder, max-length) / `choices`(label, multiple) /
 * `self-rate`(label) / `reveal`(open) / `annotation`(label) / `tags`(label) /
 * `auto-grade`(normalize)。
 *
 * ## 判分原语
 *
 * - `(auto-grade EXPECTED [CORRECT] [WRONG])`：自动判分；
 *   EXPECTED 是 `(dict "slot" "答案" ...)`（值可为字符串或字符串列表），
 *   CORRECT/WRONG 是 0–5 整数（默认 4 / 2），normalize 默认 `["trim"]`
 *   （可用尾部 `(dict "normalize" (list "trim" "lowercase"))` 覆盖）；
 * - `(self-grade)`：自评判分。
 *
 * ## 数据依赖（needs）
 *
 * `payload` / `default` / `atom` 用递归 Proxy 包装：读 `get` 或访问属性时记录
 * 实际读取的路径与原始值；`keys` / 遍历整表时记录父路径。路径形如
 * `payload.content`、`default.cloze.min_denominator`、`payload.lines[0]`。
 * 同一路径只记录一次（首次读取），返回值一律是去掉 Proxy 的普通 JSON。
 *
 * ## 安全与确定性
 *
 * - 每次物化新建 {@link Lispite} 实例，源文件里的 `define` / `set!` 不会跨物化泄漏；
 * - 整个求值包在 {@link withBudget} 里（默认 {@link DEFAULT_LISP_PUZZLE_BUDGET}），
 *   尾递归死循环会被步数预算刹住；
 * - 任何解析 / 求值 / 类型 / IR 校验错误都包成 {@link PuzzleError}，消息带谜题名与源片段；
 * - 结果按 IR v1 严格校验（结构、原语名、grading 形状），同 source/context/seed/random
 *   必然得到相同 draft 与 needs。
 *
 * @module
 */

import { isJsonObject, type JsonObject, type JsonValue } from "../core/mod.ts";
import {
  type LispiteBudgetOptions,
  type ResolvedBudget,
  validateBudget,
  withBudget,
} from "../lispite/budget.ts";
import {
  createNativeProcedure,
  isDictionary,
  isList,
  isProcedure,
  isSymbol,
  Lispite,
  type LispiteDictionary,
  type LispiteValue,
  type NativeProcedure,
  NIL,
} from "../lispite/index.ts";
import type { Rating } from "../models/particles/types.ts";
import {
  type ActionsViewNode,
  type AnnotationViewNode,
  assertPuzzleInstance,
  type AutoPuzzleGrading,
  type ButtonViewNode,
  type ChoiceOption,
  type ChoicesViewNode,
  type ClozeToken,
  type ClozeViewNode,
  type ColumnViewNode,
  DEFAULT_SELF_RATE_OPTIONS,
  type DividerViewNode,
  type GridViewNode,
  type HeadingViewNode,
  type InputViewNode,
  type NormalizeRule,
  type ProgressViewNode,
  PUZZLE_IR_VERSION,
  PUZZLE_MATERIALIZER_VERSION,
  puzzleCapabilities,
  type PuzzleDraft,
  PuzzleError,
  type PuzzleGrading,
  type PuzzleInstance,
  type PuzzleNeed,
  type PuzzleSource,
  type RevealViewNode,
  type RowViewNode,
  type SelfRateOption,
  type SelfRateViewNode,
  type TagsViewNode,
  type TextViewNode,
  type ViewNode,
  type ViewRole,
} from "./ir.ts";

/** 默认单次物化预算（步数 20 万 / 2 秒 / 分配 8 MiB 估算；谜题定义通常远小于此） */
export const DEFAULT_LISP_PUZZLE_BUDGET: Readonly<
  Required<LispiteBudgetOptions>
> = Object.freeze({ steps: 200_000, ms: 2_000, bytes: 8 * 1024 * 1024 });

/** 物化上下文：宿主注入的数据、随机源与预算 */
export interface LispPuzzleContext {
  /** 已展开的 atom 内容；同时绑定为 payload / nucleon */
  readonly payload: JsonObject;
  /** 默认值表，绑定为 default */
  readonly defaults?: JsonObject;
  /** 元信息（ident 等），绑定为 atom */
  readonly atom?: JsonObject;
  /** 固定 seed 注入的确定性随机，返回 [0, 1) */
  readonly random: () => number;
  /** 随机种子（只用于绑定 seed 与日志），可选 */
  readonly seed?: string;
  /** 求值预算，缺省取 {@link DEFAULT_LISP_PUZZLE_BUDGET} */
  readonly budget?: LispiteBudgetOptions;
}

/** 物化结果：谜题名（一般 = 文件名）+ IR draft + 数据依赖 */
export interface LispPuzzleResult {
  /** 谜题名（PuzzleSource.name） */
  readonly kind: string;
  /** 未补 id/seed/needs/capabilities 的 IR draft */
  readonly draft: PuzzleDraft;
  /** 物化时实际读取的数据路径与值 */
  readonly needs: PuzzleNeed[];
}

/**
 * 物化一份 Lisp 谜题源码
 *
 * @param source 谜题名与源码
 * @param context 宿主数据、随机源与预算
 * @returns 谜题名、IR draft 与数据依赖
 * @throws 解析 / 求值 / 类型 / 预算 / IR 校验失败时抛 {@link PuzzleError}
 */
export function materializeLispPuzzle(
  source: PuzzleSource,
  context: LispPuzzleContext,
): LispPuzzleResult {
  try {
    assertSource(source);
    assertContext(context);
    const budget = resolveBudget(context.budget);
    return withBudget(budget, () => compilePuzzle(source, context));
  } catch (cause) {
    throw wrapMaterializeError(source, cause);
  }
}

// ============================================================================
// 编译主流程
// ============================================================================

/** 编译一份已通过入参校验的谜题源码 */
function compilePuzzle(
  source: PuzzleSource,
  context: LispPuzzleContext,
): LispPuzzleResult {
  const recorder = new NeedRecorder();
  // 每次物化都新建解释器：源文件里的 define / set! 不会跨物化泄漏
  const lispite = createInterpreter(context, recorder);

  const forms = lispite.parseProgram(source.source);
  if (forms.length === 0) {
    throw new PuzzleError("源文件中没有可求值的表达式");
  }
  if (forms.length > 1) {
    throw new PuzzleError(
      `源文件只能包含一个顶层表达式，收到 ${forms.length} 个`,
    );
  }

  const compilation = requireCompilation(lispite.evaluate(forms[0]));
  const draft = buildDraft(compilation);
  const needs = recorder.toNeeds();
  assertDraft(source, context, draft, needs);
  return { kind: source.name, draft, needs };
}

/** 把内部编译结果转成纯 JSON 的 IR draft */
function buildDraft(compilation: LispPuzzleCompilation): PuzzleDraft {
  const view = toJsonValue(compilation.view, "view");
  if (!isJsonObject(view) || typeof view["type"] !== "string") {
    throw new PuzzleError("view 必须转换为带 type 的视图节点对象");
  }
  const grading = toJsonValue(compilation.grading, "grading");
  if (!isJsonObject(grading)) {
    throw new PuzzleError("grading 必须转换为判分规格对象");
  }
  const draft: PuzzleDraft = {
    view: view as unknown as ViewNode,
    grading: grading as unknown as PuzzleGrading,
  };
  if (compilation.data !== undefined) draft.data = compilation.data;
  return draft;
}

/** 用 ir.ts 的权威校验兜底：构造一个临时 PuzzleInstance 再 assert */
function assertDraft(
  source: PuzzleSource,
  context: LispPuzzleContext,
  draft: PuzzleDraft,
  needs: PuzzleNeed[],
): void {
  const seed = typeof context.seed === "string" && context.seed.length > 0
    ? context.seed
    : "lisp-puzzle";
  const instance: PuzzleInstance = {
    irVersion: PUZZLE_IR_VERSION,
    materializerVersion: PUZZLE_MATERIALIZER_VERSION,
    id: `draft:${source.name}`,
    kind: source.name,
    seed,
    needs,
    data: draft.data ?? {},
    view: draft.view,
    grading: draft.grading,
    capabilities: puzzleCapabilities(draft.view),
  };
  assertPuzzleInstance(instance);
}

/** 构造解释器并安装宿主绑定与 DSL 原语 */
function createInterpreter(
  context: LispPuzzleContext,
  recorder: NeedRecorder,
): Lispite {
  const lispite = new Lispite();
  const payload = wrapJson(context.payload, "payload", recorder);
  lispite.define("payload", payload);
  // nucleon 是 payload 的旧别名：共享同一份代理，needs 记录到 payload.* 名下
  lispite.define("nucleon", payload);
  lispite.define(
    "default",
    wrapJson(context.defaults ?? {}, "default", recorder),
  );
  lispite.define("atom", wrapJson(context.atom ?? {}, "atom", recorder));
  lispite.define("seed", context.seed ?? "");
  lispite.define(
    "random",
    createNativeProcedure("random", 0, 0, () => nextRandom(context.random)),
  );
  lispite.define(
    "random-int",
    createNativeProcedure(
      "random-int",
      1,
      2,
      (args) => randomInteger(context.random, args),
    ),
  );
  lispite.define(
    "shuffle",
    createNativeProcedure(
      "shuffle",
      1,
      1,
      (args) => shuffleList(context.random, args[0]),
    ),
  );
  lispite.define(
    "pick",
    createNativeProcedure(
      "pick",
      1,
      1,
      (args) => pickItem(context.random, args[0]),
    ),
  );
  for (const procedure of createPuzzleProcedures()) {
    lispite.define(procedure.name, procedure);
  }
  return lispite;
}

/** 取一次注入的随机数，并校验宿主随机源行为 */
function nextRandom(random: () => number): number {
  const value = random();
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new PuzzleError(
      `random 必须返回有限数字, 收到: ${String(value)}`,
    );
  }
  if (value < 0 || value >= 1) {
    throw new PuzzleError(
      `random 返回值必须落在 [0, 1) 区间, 收到: ${value}`,
    );
  }
  return value;
}

/** `(random-int N)` / `(random-int LOW HIGH)` */
function randomInteger(
  random: () => number,
  args: readonly LispiteValue[],
): number {
  if (args.length === 1) {
    const span = requireInteger("random-int 的参数 #1", args[0], { min: 1 });
    return Math.floor(nextRandom(random) * span);
  }
  const low = requireInteger("random-int 的参数 #1", args[0]);
  const high = requireInteger("random-int 的参数 #2", args[1]);
  if (high <= low) {
    throw new PuzzleError(
      `random-int 的上界必须大于下界, 收到 ${low} .. ${high}`,
    );
  }
  return low + Math.floor(nextRandom(random) * (high - low));
}

/** `(shuffle LIST)`：Fisher–Yates 洗牌，返回新表 */
function shuffleList(
  random: () => number,
  value: LispiteValue,
): LispiteValue {
  const items = requireList("shuffle 的参数 #1", value).slice();
  for (let index = items.length - 1; index > 0; index -= 1) {
    const swapIndex = Math.floor(nextRandom(random) * (index + 1));
    const temporary = items[index];
    items[index] = items[swapIndex];
    items[swapIndex] = temporary;
  }
  return items;
}

/** `(pick LIST)`：随机取一个元素 */
function pickItem(random: () => number, value: LispiteValue): LispiteValue {
  const items = requireList("pick 的参数 #1", value);
  if (items.length === 0) {
    throw new PuzzleError("pick 不能作用于空表");
  }
  return items[Math.floor(nextRandom(random) * items.length)];
}

// ============================================================================
// 数据依赖：递归 Proxy
// ============================================================================

/** 有序、去重的 needs 记录器 */
class NeedRecorder {
  readonly #values = new Map<string, JsonValue>();

  /** 记录一次读取；同一路径保留首次读到的值 */
  record(path: string, value: JsonValue): void {
    if (this.#values.has(path)) return;
    this.#values.set(path, value);
  }

  /** 转成 needs 列表（值做 JSON 快照，保证不会漏出 Proxy / 宿主可变引用） */
  toNeeds(): PuzzleNeed[] {
    return Array.from(
      this.#values,
      ([path, value]) => ({ path, value: snapshotJson(value) }),
    );
  }
}

/** Proxy → 原始 JSON 容器（转换回纯 JSON 时用） */
const rawContainers = new WeakMap<object, JsonValue[] | JsonObject>();

/** Proxy → 数据路径（错误消息里用） */
const dataPaths = new WeakMap<object, string>();

/** 合法标识符式字典键（其余键用 `["..."]` 形式） */
const SIMPLE_PATH_KEY = /^[A-Za-z_$][A-Za-z0-9_$-]*$/;

/**
 * 把 JSON 值包装成 Lispite 值
 *
 * 对象/数组递归代理；原始值原样返回；JSON null 原样穿过（与
 * lispite_expander 的运行时约定一致）。
 */
function wrapJson(
  value: JsonValue,
  path: string,
  recorder: NeedRecorder,
): LispiteValue {
  if (value === null) return null as unknown as LispiteValue;
  if (
    typeof value === "boolean" || typeof value === "number" ||
    typeof value === "string"
  ) {
    return value;
  }
  if (Array.isArray(value) || isJsonObject(value)) {
    return wrapContainer(value, path, recorder);
  }
  throw new PuzzleError(`数据路径 ${path} 含非 JSON 值`);
}

/** 递归代理一个 JSON 容器，读属性时记录依赖 */
function wrapContainer(
  raw: JsonValue[] | JsonObject,
  path: string,
  recorder: NeedRecorder,
): LispiteValue {
  const proxy = new Proxy(raw, {
    get(target, key: string | symbol, receiver: unknown): unknown {
      // 符号键（如数组迭代器）不记录、不包装
      if (typeof key === "symbol") return Reflect.get(target, key, receiver);

      if (Array.isArray(target)) {
        if (key === "length") return target.length;
        if (Object.hasOwn(target, key)) {
          const index = Number(key);
          if (!Number.isInteger(index) || index < 0) return NIL;
          const child: JsonValue | undefined = target[index];
          if (child === undefined) return NIL;
          const childPath = `${path}[${index}]`;
          recorder.record(childPath, child);
          return wrapJson(child, childPath, recorder);
        }
        // 数组方法（map / forEach / 迭代器等）透传，索引读取仍会被上面的分支记录
        const inherited = (target as unknown as Record<string, LispiteValue>)[
          key
        ];
        return inherited === undefined ? NIL : inherited;
      }

      if (Object.hasOwn(target, key)) {
        const child: JsonValue | undefined = (target as JsonObject)[key];
        if (child === undefined) return NIL;
        const childPath = childPathOf(path, key);
        recorder.record(childPath, child);
        return wrapJson(child, childPath, recorder);
      }
      // 字典缺失键：交给 Lisp 的 ()（假值），不记录依赖
      return NIL;
    },
    ownKeys(target): ArrayLike<string | symbol> {
      // keys / 遍历整表：记录父路径
      recorder.record(path, target);
      return Reflect.ownKeys(target);
    },
  });
  rawContainers.set(proxy, raw);
  dataPaths.set(proxy, path);
  return proxy as unknown as LispiteValue;
}

/** 拼依赖路径：`parent.key` 或 `parent["weird.key"]` */
function childPathOf(parent: string, key: string): string {
  if (SIMPLE_PATH_KEY.test(key)) return `${parent}.${key}`;
  return `${parent}[${JSON.stringify(key)}]`;
}

/** 深拷贝一份 JSON 值，避免 needs / draft 与宿主数据共享可变引用 */
function snapshotJson(value: JsonValue): JsonValue {
  if (
    value === null || typeof value === "boolean" || typeof value === "number" ||
    typeof value === "string"
  ) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => snapshotJson(item));
  }
  if (isJsonObject(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, snapshotJson(item)]),
    );
  }
  throw new PuzzleError("数据含无法快照的非 JSON 值");
}

// ============================================================================
// 值转换：Lispite 值 → 纯 JSON
// ============================================================================

/**
 * 把 Lispite 求值结果转换为纯 JSON 值
 *
 * 规则：list → 数组、dict → 对象、symbol → 字符串、JSON null 原样保留；
 * 过程 / 闭包 / DSL 内部标记 / undefined 一律抛 {@link PuzzleError}；
 * 数据代理直接还原成原始 JSON（父路径在读取时已记录）。
 */
function toJsonValue(
  value: LispiteValue | null | undefined,
  where: string,
): JsonValue {
  if (value === null) return null;
  if (value === undefined) {
    throw new PuzzleError(`${where} 不能是 undefined`);
  }
  if (
    typeof value === "boolean" || typeof value === "number" ||
    typeof value === "string"
  ) {
    return value;
  }
  if (isSymbol(value)) return value.name;
  if (typeof value === "object" && value !== null) {
    const raw = rawContainers.get(value);
    if (raw !== undefined) return snapshotJson(raw);
    const marker = markerName(value);
    if (marker !== null) {
      throw new PuzzleError(
        `${where} 含 ${marker} 标记${markerHint(marker)}，不能转换为 JSON`,
      );
    }
  }
  if (isList(value)) {
    return value.map((item, index) => toJsonValue(item, `${where}[${index}]`));
  }
  if (isProcedure(value)) {
    throw new PuzzleError(`${where} 不能包含过程/闭包`);
  }
  if (isDictionary(value)) {
    return Object.fromEntries(
      Object.entries(value).map((
        [key, item],
      ) => [key, toJsonValue(item, `${where}.${key}`)]),
    );
  }
  throw new PuzzleError(`${where} 含无法转换为 JSON 的值`);
}

/** 把 Lispite 值转换为 JSON 对象 */
function toJsonObject(value: LispiteValue, where: string): JsonObject {
  const json = toJsonValue(value, where);
  if (!isJsonObject(json)) {
    throw new PuzzleError(
      `${where} 必须是 JSON 对象，收到: ${describeJsonValue(json)}`,
    );
  }
  return json;
}

/** 描述一个 JSON 值（错误消息用） */
function describeJsonValue(value: JsonValue): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return `数组（${value.length} 项）`;
  if (typeof value === "object") return "对象";
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return JSON.stringify(value);
}

// ============================================================================
// DSL 内部标记
// ============================================================================

/** `(blank ...)` 的结果：只能放进 cloze 的 token 标记 */
interface BlankToken {
  id: string;
  width?: number;
  placeholder?: string;
}

/** `(option ...)` 的结果：只能放进 choices 的选项标记 */
interface ChoiceOptionToken {
  id: string;
  label: string;
  disabled?: boolean;
}

/** `(rate ...)` 的结果：只能放进 self-rate 的选项标记 */
interface SelfRateToken {
  rating: Rating;
  label: string;
  tone?: SelfRateTone;
  shortcut?: string;
}

/** `(puzzle ...)` 的结果：顶层编译产物 */
interface LispPuzzleCompilation {
  readonly view: ViewNode;
  readonly grading: PuzzleGrading;
  readonly data?: JsonObject;
}

const blankTokens = new WeakSet<object>();
const optionTokens = new WeakSet<object>();
const rateTokens = new WeakSet<object>();
const viewNodes = new WeakSet<object>();
const gradingNodes = new WeakSet<object>();
const compilationTokens = new WeakSet<object>();

/** 若对象是 DSL 内部标记，返回标记种类 */
function markerName(value: object): string | null {
  if (blankTokens.has(value)) return "blank";
  if (optionTokens.has(value)) return "option";
  if (rateTokens.has(value)) return "rate";
  if (compilationTokens.has(value)) return "puzzle";
  return null;
}

/** 是否 DSL 内部标记对象 */
function isMarkerObject(value: unknown): boolean {
  return typeof value === "object" && value !== null &&
    markerName(value) !== null;
}

/** 标记误用时的提示 */
function markerHint(marker: string): string {
  switch (marker) {
    case "blank":
      return "（blank 只能作为 cloze 的 token）";
    case "option":
      return "（option 只能作为 choices 的选项）";
    case "rate":
      return "（rate 只能作为 self-rate 的选项）";
    case "puzzle":
      return "（puzzle 只能作为源文件的顶层表达式）";
    default:
      return "";
  }
}

/** 把内部对象桥接为 Lispite 值（运行时只按对象持有，不会解构） */
function asLispiteValue(value: object): LispiteValue {
  return value as unknown as LispiteValue;
}

/** 登记视图节点并返回 Lispite 值 */
function registerViewNode(node: ViewNode): LispiteValue {
  viewNodes.add(node);
  return asLispiteValue(node);
}

/** 登记判分规格并返回 Lispite 值 */
function registerGrading(grading: PuzzleGrading): LispiteValue {
  gradingNodes.add(grading);
  return asLispiteValue(grading);
}

// ============================================================================
// DSL 原语安装
// ============================================================================

/** 不带参数上界的原语 */
const UNBOUNDED = Number.POSITIVE_INFINITY;

const VIEW_ROLES: readonly ViewRole[] = [
  "primary",
  "secondary",
  "annotation",
  "translation",
  "hint",
  "explanation",
  "muted",
];
const GAP_SIZES: readonly GapSize[] = ["sm", "md", "lg"];
const CLOZE_SIZES: readonly ClozeSize[] = ["sm", "md", "lg"];
const SELF_RATE_TONES: readonly SelfRateTone[] = [
  "success",
  "warning",
  "danger",
  "neutral",
];
const BUTTON_TONES: readonly ButtonTone[] = ["primary", "neutral"];
const REVEAL_OPEN_MODES: readonly RevealOpen[] = [
  "manual",
  "auto",
  "after-submit",
];
const NORMALIZE_RULES: readonly NormalizeRule[] = [
  "trim",
  "collapse-whitespace",
  "lowercase",
];

/** 容器间距 */
type GapSize = "sm" | "md" | "lg";
/** cloze 字号 */
type ClozeSize = "sm" | "md" | "lg";
/** 自评选项色调 */
type SelfRateTone = NonNullable<SelfRateOption["tone"]>;
/** 按钮色调 */
type ButtonTone = NonNullable<ButtonViewNode["tone"]>;
/** reveal 展开模式 */
type RevealOpen = NonNullable<RevealViewNode["open"]>;

/** 一个原语的注册信息 */
interface PrimitiveSpec {
  readonly name: string;
  readonly minArgs: number;
  readonly maxArgs: number;
  readonly body: (args: readonly LispiteValue[]) => LispiteValue;
}

/** 构造全部 DSL 原语（每次物化新建，避免闭包状态跨调用） */
function createPuzzleProcedures(): NativeProcedure[] {
  const specs: readonly PrimitiveSpec[] = [
    { name: "text", minArgs: 1, maxArgs: 3, body: textPrimitive },
    { name: "heading", minArgs: 1, maxArgs: 3, body: headingPrimitive },
    { name: "column", minArgs: 0, maxArgs: UNBOUNDED, body: columnPrimitive },
    { name: "row", minArgs: 0, maxArgs: UNBOUNDED, body: rowPrimitive },
    { name: "grid", minArgs: 1, maxArgs: UNBOUNDED, body: gridPrimitive },
    { name: "divider", minArgs: 0, maxArgs: 0, body: dividerPrimitive },
    { name: "progress", minArgs: 2, maxArgs: 4, body: progressPrimitive },
    { name: "cloze", minArgs: 0, maxArgs: UNBOUNDED, body: clozePrimitive },
    { name: "blank", minArgs: 1, maxArgs: 4, body: blankPrimitive },
    { name: "input", minArgs: 1, maxArgs: 4, body: inputPrimitive },
    { name: "choices", minArgs: 1, maxArgs: UNBOUNDED, body: choicesPrimitive },
    { name: "option", minArgs: 2, maxArgs: 4, body: optionPrimitive },
    {
      name: "self-rate",
      minArgs: 0,
      maxArgs: UNBOUNDED,
      body: selfRatePrimitive,
    },
    { name: "rate", minArgs: 2, maxArgs: 5, body: ratePrimitive },
    { name: "reveal", minArgs: 1, maxArgs: UNBOUNDED, body: revealPrimitive },
    { name: "actions", minArgs: 0, maxArgs: UNBOUNDED, body: actionsPrimitive },
    { name: "button", minArgs: 2, maxArgs: 4, body: buttonPrimitive },
    {
      name: "annotation",
      minArgs: 0,
      maxArgs: UNBOUNDED,
      body: annotationPrimitive,
    },
    { name: "tags", minArgs: 0, maxArgs: UNBOUNDED, body: tagsPrimitive },
    { name: "auto-grade", minArgs: 1, maxArgs: 4, body: autoGradePrimitive },
    { name: "self-grade", minArgs: 0, maxArgs: 0, body: selfGradePrimitive },
    { name: "puzzle", minArgs: 2, maxArgs: 3, body: puzzlePrimitive },
  ];
  return specs.map((spec) =>
    createNativeProcedure(
      spec.name,
      spec.minArgs,
      spec.maxArgs,
      (args) => spec.body(args),
    )
  );
}

// ------------------------------ 视图原语 ------------------------------

/** `(text TEXT [ROLE])` */
function textPrimitive(args: readonly LispiteValue[]): LispiteValue {
  const { positionals, config } = splitConfig(args, 1);
  assertConfigKeys(config, [], "text");
  const node: TextViewNode = {
    type: "text",
    text: requireText("text 的参数 #1", positionals[0]),
  };
  if (positionals.length >= 2) {
    node.role = requireEnum("text 的参数 #2", positionals[1], VIEW_ROLES);
  }
  return registerViewNode(node);
}

/** `(heading TEXT [LEVEL])` */
function headingPrimitive(args: readonly LispiteValue[]): LispiteValue {
  const { positionals, config } = splitConfig(args, 1);
  assertConfigKeys(config, [], "heading");
  const node: HeadingViewNode = {
    type: "heading",
    text: requireText("heading 的参数 #1", positionals[0]),
  };
  if (positionals.length >= 2) {
    node.level = requireInteger("heading 的参数 #2", positionals[1], {
      min: 1,
      max: 3,
    }) as 1 | 2 | 3;
  }
  return registerViewNode(node);
}

/** `(column CHILD...)` */
function columnPrimitive(args: readonly LispiteValue[]): LispiteValue {
  const { positionals, config } = splitConfig(args, 0);
  assertConfigKeys(config, ["gap"], "column");
  const node: ColumnViewNode = {
    type: "column",
    children: requireViewChildren("column", positionals),
  };
  const gap = configEnum(config, "gap", "column", GAP_SIZES);
  if (gap !== undefined) node.gap = gap;
  return registerViewNode(node);
}

/** `(row CHILD...)` */
function rowPrimitive(args: readonly LispiteValue[]): LispiteValue {
  const { positionals, config } = splitConfig(args, 0);
  assertConfigKeys(config, ["gap", "wrap"], "row");
  const node: RowViewNode = {
    type: "row",
    children: requireViewChildren("row", positionals),
  };
  const gap = configEnum(config, "gap", "row", GAP_SIZES);
  if (gap !== undefined) node.gap = gap;
  const wrap = configBoolean(config, "wrap", "row");
  if (wrap !== undefined) node.wrap = wrap;
  return registerViewNode(node);
}

/** `(grid COLUMNS CHILD...)` */
function gridPrimitive(args: readonly LispiteValue[]): LispiteValue {
  const { positionals, config } = splitConfig(args, 1);
  assertConfigKeys(config, [], "grid");
  const columns = requireInteger("grid 的参数 #1", positionals[0], { min: 1 });
  const node: GridViewNode = {
    type: "grid",
    columns,
    children: requireViewChildren("grid", positionals.slice(1), 1),
  };
  return registerViewNode(node);
}

/** `(divider)` */
function dividerPrimitive(): LispiteValue {
  const node: DividerViewNode = { type: "divider" };
  return registerViewNode(node);
}

/** `(progress CURRENT TOTAL [LABEL])` */
function progressPrimitive(args: readonly LispiteValue[]): LispiteValue {
  const { positionals, config } = splitConfig(args, 2);
  assertConfigKeys(config, [], "progress");
  const node: ProgressViewNode = {
    type: "progress",
    current: requireFiniteNumber("progress 的参数 #1", positionals[0]),
    total: requireFiniteNumber("progress 的参数 #2", positionals[1]),
  };
  if (positionals.length >= 3) {
    node.label = requireText("progress 的参数 #3", positionals[2]);
  }
  return registerViewNode(node);
}

/** `(cloze TOKEN...)` */
function clozePrimitive(args: readonly LispiteValue[]): LispiteValue {
  const { positionals, config } = splitConfig(args, 0);
  assertConfigKeys(config, ["label", "size"], "cloze");
  const node: ClozeViewNode = {
    type: "cloze",
    tokens: positionals.map((value, index) =>
      clozeToken("cloze", value, index)
    ),
  };
  const label = configText(config, "label", "cloze");
  if (label !== undefined) node.label = label;
  const size = configEnum(config, "size", "cloze", CLOZE_SIZES);
  if (size !== undefined) node.size = size;
  return registerViewNode(node);
}

/** `(blank ID [WIDTH] [PLACEHOLDER])` */
function blankPrimitive(args: readonly LispiteValue[]): LispiteValue {
  const { positionals, config } = splitConfig(args, 1);
  assertConfigKeys(config, [], "blank");
  const token: BlankToken = {
    id: requireString("blank 的参数 #1", positionals[0]),
  };
  if (positionals.length >= 2) {
    token.width = requireInteger("blank 的参数 #2", positionals[1], { min: 1 });
  }
  if (positionals.length >= 3) {
    token.placeholder = requireText("blank 的参数 #3", positionals[2]);
  }
  blankTokens.add(token);
  return asLispiteValue(token);
}

/** `(input SLOT [LABEL] [MULTILINE])` */
function inputPrimitive(args: readonly LispiteValue[]): LispiteValue {
  const { positionals, config } = splitConfig(args, 1);
  assertConfigKeys(config, ["placeholder", "max-length"], "input");
  const node: InputViewNode = {
    type: "input",
    slot: requireString("input 的参数 #1", positionals[0]),
  };
  if (positionals.length >= 2) {
    node.label = requireText("input 的参数 #2", positionals[1]);
  }
  if (positionals.length >= 3) {
    node.multiline = requireBoolean("input 的参数 #3", positionals[2]);
  }
  const placeholder = configText(config, "placeholder", "input");
  if (placeholder !== undefined) node.placeholder = placeholder;
  const maxLength = configInteger(config, "max-length", "input", { min: 1 });
  if (maxLength !== undefined) node.maxLength = maxLength;
  return registerViewNode(node);
}

/** `(choices SLOT OPTION... [LABEL])` */
function choicesPrimitive(args: readonly LispiteValue[]): LispiteValue {
  const { positionals, config } = splitConfig(args, 1);
  assertConfigKeys(config, ["label", "multiple"], "choices");
  const slot = requireString("choices 的参数 #1", positionals[0]);
  let rest = positionals.slice(1);
  let label: string | undefined;
  // 选项必须是 (option ...) 标记，因此末尾的裸字符串/符号只能是 label
  const last = rest[rest.length - 1];
  if (
    last !== undefined &&
    (typeof last === "string" || isSymbol(last))
  ) {
    label = requireText("choices 的 label", last);
    rest = rest.slice(0, -1);
  }
  if (rest.length === 0) {
    throw new PuzzleError("choices 至少需要一个 (option ...) 参数");
  }
  const node: ChoicesViewNode = {
    type: "choices",
    slot,
    options: rest.map((value, index) =>
      requireChoiceOption("choices", value, index + 1)
    ),
  };
  const configLabel = configText(config, "label", "choices");
  if (configLabel !== undefined) label = configLabel;
  if (label !== undefined) node.label = label;
  const multiple = configBoolean(config, "multiple", "choices");
  if (multiple !== undefined) node.multiple = multiple;
  return registerViewNode(node);
}

/** `(option ID LABEL [DISABLED])` */
function optionPrimitive(args: readonly LispiteValue[]): LispiteValue {
  const { positionals, config } = splitConfig(args, 2);
  assertConfigKeys(config, [], "option");
  const token: ChoiceOptionToken = {
    id: requireString("option 的参数 #1", positionals[0]),
    label: requireText("option 的参数 #2", positionals[1]),
  };
  if (positionals.length >= 3) {
    token.disabled = requireBoolean("option 的参数 #3", positionals[2]);
  }
  optionTokens.add(token);
  return asLispiteValue(token);
}

/** `(self-rate [RATE...])`：无参时用默认 0–5 自评选项 */
function selfRatePrimitive(args: readonly LispiteValue[]): LispiteValue {
  const { positionals, config } = splitConfig(args, 0);
  assertConfigKeys(config, ["label"], "self-rate");
  const options: SelfRateOption[] = positionals.length === 0
    ? DEFAULT_SELF_RATE_OPTIONS.map((option) => ({ ...option }))
    : positionals.map((value, index) =>
      requireRateOption("self-rate", value, index)
    );
  const node: SelfRateViewNode = { type: "self-rate", options };
  const label = configText(config, "label", "self-rate");
  if (label !== undefined) node.label = label;
  return registerViewNode(node);
}

/** `(rate RATING LABEL [TONE] [SHORTCUT])` */
function ratePrimitive(args: readonly LispiteValue[]): LispiteValue {
  const { positionals, config } = splitConfig(args, 2);
  assertConfigKeys(config, [], "rate");
  const token: SelfRateToken = {
    rating: requireRating("rate 的参数 #1", positionals[0]),
    label: requireText("rate 的参数 #2", positionals[1]),
  };
  if (positionals.length >= 3) {
    token.tone = requireEnum(
      "rate 的参数 #3",
      positionals[2],
      SELF_RATE_TONES,
    );
  }
  if (positionals.length >= 4) {
    token.shortcut = requireText("rate 的参数 #4", positionals[3]);
  }
  rateTokens.add(token);
  return asLispiteValue(token);
}

/** `(reveal LABEL CHILD... [OPEN])` */
function revealPrimitive(args: readonly LispiteValue[]): LispiteValue {
  const { positionals, config } = splitConfig(args, 1);
  assertConfigKeys(config, ["open"], "reveal");
  const label = requireText("reveal 的参数 #1", positionals[0]);
  let rest = positionals.slice(1);
  let open: RevealOpen | undefined;
  const last = rest[rest.length - 1];
  if (last !== undefined && isOpenArgument(last)) {
    open = requireOpen("reveal 的 open", last);
    rest = rest.slice(0, -1);
  }
  const configOpen = configOpenMode(config);
  if (configOpen !== undefined) open = configOpen;
  const node: RevealViewNode = {
    type: "reveal",
    label,
    children: requireViewChildren("reveal", rest),
  };
  if (open !== undefined) node.open = open;
  return registerViewNode(node);
}

/** `(actions CHILD...)` */
function actionsPrimitive(args: readonly LispiteValue[]): LispiteValue {
  const { positionals, config } = splitConfig(args, 0);
  assertConfigKeys(config, [], "actions");
  const node: ActionsViewNode = {
    type: "actions",
    children: requireViewChildren("actions", positionals),
  };
  return registerViewNode(node);
}

/** `(button ACTION LABEL [TONE])` */
function buttonPrimitive(args: readonly LispiteValue[]): LispiteValue {
  const { positionals, config } = splitConfig(args, 2);
  assertConfigKeys(config, [], "button");
  const action = requireString("button 的参数 #1", positionals[0]);
  if (action !== "submit" && action !== "reset") {
    throw new PuzzleError(
      `button 的参数 #1 必须是 submit 或 reset, 收到: ${
        JSON.stringify(action)
      }`,
    );
  }
  const node: ButtonViewNode = {
    type: "button",
    action,
    label: requireText("button 的参数 #2", positionals[1]),
  };
  if (positionals.length >= 3) {
    node.tone = requireEnum("button 的参数 #3", positionals[2], BUTTON_TONES);
  }
  return registerViewNode(node);
}

/** `(annotation ITEM...)` */
function annotationPrimitive(args: readonly LispiteValue[]): LispiteValue {
  const { positionals, config } = splitConfig(args, 0);
  assertConfigKeys(config, ["label"], "annotation");
  const items: string[] = [];
  positionals.forEach((value, index) =>
    collectTextItems("annotation", value, index, items)
  );
  const node: AnnotationViewNode = { type: "annotation", items };
  const label = configText(config, "label", "annotation");
  if (label !== undefined) node.label = label;
  return registerViewNode(node);
}

/** `(tags ITEM...)` */
function tagsPrimitive(args: readonly LispiteValue[]): LispiteValue {
  const { positionals, config } = splitConfig(args, 0);
  assertConfigKeys(config, ["label"], "tags");
  const items: string[] = [];
  positionals.forEach((value, index) =>
    collectTextItems("tags", value, index, items)
  );
  const node: TagsViewNode = { type: "tags", items };
  const label = configText(config, "label", "tags");
  if (label !== undefined) node.label = label;
  return registerViewNode(node);
}

// ------------------------------ 判分原语 ------------------------------

/** `(auto-grade EXPECTED [CORRECT] [WRONG])` */
function autoGradePrimitive(args: readonly LispiteValue[]): LispiteValue {
  const { positionals, config } = splitConfig(args, 1);
  assertConfigKeys(config, ["normalize"], "auto-grade");
  const expected = requireExpectedRecord(positionals[0]);
  const correct = positionals.length >= 2
    ? requireRating("auto-grade 的参数 #2", positionals[1])
    : 4;
  const wrong = positionals.length >= 3
    ? requireRating("auto-grade 的参数 #3", positionals[2])
    : 2;
  const grading: AutoPuzzleGrading = {
    mode: "auto",
    expected,
    normalize: requireNormalizeRules(config),
    rating: { correct, wrong },
  };
  return registerGrading(grading);
}

/** `(self-grade)` */
function selfGradePrimitive(): LispiteValue {
  return registerGrading({ mode: "self" });
}

/** `(puzzle VIEW GRADING [DATA])` */
function puzzlePrimitive(args: readonly LispiteValue[]): LispiteValue {
  const view = requireViewRoot("puzzle 的参数 #1", args[0]);
  const grading = requireGradingRoot("puzzle 的参数 #2", args[1]);
  const data = args.length === 3
    ? toJsonObject(args[2], "puzzle 的参数 #3 (DATA)")
    : undefined;
  const compilation: LispPuzzleCompilation = {
    view,
    grading,
    ...(data !== undefined ? { data } : {}),
  };
  compilationTokens.add(compilation);
  return asLispiteValue(compilation);
}

// ============================================================================
// 原语参数辅助
// ============================================================================

/** 拆分「位置参数 + 尾部配置字典」；`minPositionals` 之前的参数永远不会当配置 */
function splitConfig(
  args: readonly LispiteValue[],
  minPositionals: number,
): { positionals: LispiteValue[]; config: LispiteDictionary | undefined } {
  if (args.length > minPositionals) {
    const last = args[args.length - 1];
    if (isPlainDictionary(last)) {
      return { positionals: args.slice(0, -1), config: last };
    }
  }
  return { positionals: args.slice(), config: undefined };
}

/** 是否是普通字典（排除符号 / DSL 标记 / 视图节点） */
function isPlainDictionary(value: LispiteValue): value is LispiteDictionary {
  // Lispite 的 isDictionary 不排除符号对象，这里先挡掉
  if (isSymbol(value)) return false;
  if (!isDictionary(value)) return false;
  if (isMarkerObject(value)) return false;
  return !viewNodes.has(value);
}

/** 校验配置字典里没有未知键 */
function assertConfigKeys(
  config: LispiteDictionary | undefined,
  allowed: readonly string[],
  where: string,
): void {
  if (config === undefined) return;
  const unknown = Object.keys(config).filter((key) => !allowed.includes(key));
  if (unknown.length === 0) return;
  const hint = allowed.length > 0
    ? `，可用配置项: ${allowed.join(" / ")}`
    : "，该原语没有配置项";
  throw new PuzzleError(
    `${where} 收到未知配置项 ${
      unknown.map((key) => JSON.stringify(key)).join(", ")
    }${hint}`,
  );
}

/** 读取配置项；不存在返回 undefined（存在但为 () 时按错误值处理） */
function readConfig(
  config: LispiteDictionary | undefined,
  key: string,
): LispiteValue | undefined {
  if (config === undefined || !Object.hasOwn(config, key)) return undefined;
  return config[key];
}

/** 配置项 → 文本 */
function configText(
  config: LispiteDictionary | undefined,
  key: string,
  where: string,
): string | undefined {
  const value = readConfig(config, key);
  if (value === undefined) return undefined;
  return requireText(`${where} 的配置项 "${key}"`, value);
}

/** 配置项 → 布尔 */
function configBoolean(
  config: LispiteDictionary | undefined,
  key: string,
  where: string,
): boolean | undefined {
  const value = readConfig(config, key);
  if (value === undefined) return undefined;
  return requireBoolean(`${where} 的配置项 "${key}"`, value);
}

/** 配置项 → 整数 */
function configInteger(
  config: LispiteDictionary | undefined,
  key: string,
  where: string,
  range: IntegerRange = {},
): number | undefined {
  const value = readConfig(config, key);
  if (value === undefined) return undefined;
  return requireInteger(`${where} 的配置项 "${key}"`, value, range);
}

/** 配置项 → 枚举字符串 */
function configEnum<T extends string>(
  config: LispiteDictionary | undefined,
  key: string,
  where: string,
  allowed: readonly T[],
): T | undefined {
  const value = readConfig(config, key);
  if (value === undefined) return undefined;
  return requireEnum(`${where} 的配置项 "${key}"`, value, allowed);
}

/** 配置项 → reveal 的 open */
function configOpenMode(
  config: LispiteDictionary | undefined,
): RevealOpen | undefined {
  const value = readConfig(config, "open");
  if (value === undefined) return undefined;
  return requireOpen('reveal 的配置项 "open"', value);
}

/** 是否 reveal 的 open 候选值（布尔或合法模式名） */
function isOpenArgument(value: LispiteValue): boolean {
  if (typeof value === "boolean") return true;
  const text = typeof value === "string"
    ? value
    : isSymbol(value)
    ? value.name
    : null;
  if (text === null) return false;
  return (REVEAL_OPEN_MODES as readonly string[]).includes(text);
}

/** 解析 reveal 的 open（#t → auto，#f → manual） */
function requireOpen(where: string, value: LispiteValue): RevealOpen {
  if (typeof value === "boolean") return value ? "auto" : "manual";
  return requireEnum(where, value, REVEAL_OPEN_MODES);
}

/** 视图子节点参数 → ViewNode 列表 */
function requireViewChildren(
  where: string,
  values: readonly LispiteValue[],
  offset = 0,
): ViewNode[] {
  return values.map((value, index) =>
    requireViewChild(where, value, index + offset)
  );
}

/** 单个视图子节点参数 → ViewNode */
function requireViewChild(
  where: string,
  value: LispiteValue,
  index: number,
): ViewNode {
  const label = `${where} 的参数 #${index + 1}`;
  if (typeof value === "object" && value !== null && viewNodes.has(value)) {
    return value as unknown as ViewNode;
  }
  const marker = typeof value === "object" && value !== null
    ? markerName(value)
    : null;
  if (marker !== null) {
    throw new PuzzleError(
      `${label} 不能是 ${marker} 标记${markerHint(marker)}`,
    );
  }
  throw new PuzzleError(
    `${label} 必须是视图原语（text / column / ...）构造的节点, 收到: ${
      describeValue(value)
    }`,
  );
}

/** 顶层视图参数 → 根 ViewNode */
function requireViewRoot(where: string, value: LispiteValue): ViewNode {
  if (typeof value === "object" && value !== null && viewNodes.has(value)) {
    return value as unknown as ViewNode;
  }
  const marker = typeof value === "object" && value !== null
    ? markerName(value)
    : null;
  if (marker !== null) {
    throw new PuzzleError(
      `${where} 不能是 ${marker} 标记${markerHint(marker)}`,
    );
  }
  throw new PuzzleError(
    `${where} 必须是视图原语构造的视图节点, 收到: ${describeValue(value)}`,
  );
}

/** 顶层判分参数 → PuzzleGrading */
function requireGradingRoot(
  where: string,
  value: LispiteValue,
): PuzzleGrading {
  if (typeof value === "object" && value !== null && gradingNodes.has(value)) {
    return value as unknown as PuzzleGrading;
  }
  throw new PuzzleError(
    `${where} 必须是 (auto-grade ...) 或 (self-grade) 的结果, 收到: ${
      describeValue(value)
    }`,
  );
}

/** 顶层表达式结果 → 编译产物 */
function requireCompilation(value: LispiteValue): LispPuzzleCompilation {
  if (typeof value === "object" && value !== null) {
    if (compilationTokens.has(value)) {
      return value as unknown as LispPuzzleCompilation;
    }
    const marker = markerName(value);
    if (marker !== null) {
      throw new PuzzleError(
        `顶层表达式必须求值为 (puzzle VIEW GRADING [DATA]) 的结果, ` +
          `收到 ${marker} 标记${markerHint(marker)}`,
      );
    }
  }
  throw new PuzzleError(
    `顶层表达式必须求值为 (puzzle VIEW GRADING [DATA]) 的结果, 收到: ${
      describeValue(value)
    }`,
  );
}

/** cloze token 参数 → IR 的 ClozeToken */
function clozeToken(
  where: string,
  value: LispiteValue,
  index: number,
): ClozeToken {
  if (typeof value === "string") return { type: "text", text: value };
  if (isSymbol(value)) return { type: "text", text: value.name };
  if (typeof value === "object" && value !== null && blankTokens.has(value)) {
    const blank = value as unknown as BlankToken;
    const token: ClozeToken = { type: "blank", id: blank.id };
    if (blank.width !== undefined) token.width = blank.width;
    if (blank.placeholder !== undefined) token.placeholder = blank.placeholder;
    return token;
  }
  throw new PuzzleError(
    `${where} 的参数 #${index + 1} 必须是字符串或 (blank ...) 标记, 收到: ${
      describeValue(value)
    }`,
  );
}

/** option 标记 → IR 的 ChoiceOption */
function requireChoiceOption(
  where: string,
  value: LispiteValue,
  index: number,
): ChoiceOption {
  const label = `${where} 的参数 #${index + 1}`;
  if (typeof value !== "object" || value === null || !optionTokens.has(value)) {
    throw new PuzzleError(
      `${label} 必须是 (option ...) 的结果, 收到: ${describeValue(value)}`,
    );
  }
  const token = value as unknown as ChoiceOptionToken;
  const option: ChoiceOption = { id: token.id, label: token.label };
  if (token.disabled !== undefined) option.disabled = token.disabled;
  return option;
}

/** rate 标记 → IR 的 SelfRateOption */
function requireRateOption(
  where: string,
  value: LispiteValue,
  index: number,
): SelfRateOption {
  const label = `${where} 的参数 #${index + 1}`;
  if (typeof value !== "object" || value === null || !rateTokens.has(value)) {
    throw new PuzzleError(
      `${label} 必须是 (rate ...) 的结果, 收到: ${describeValue(value)}`,
    );
  }
  const token = value as unknown as SelfRateToken;
  const option: SelfRateOption = { rating: token.rating, label: token.label };
  if (token.tone !== undefined) option.tone = token.tone;
  if (token.shortcut !== undefined) option.shortcut = token.shortcut;
  return option;
}

/** 列表类原语（annotation / tags）的单项展开 */
function collectTextItems(
  where: string,
  value: LispiteValue,
  index: number,
  out: string[],
): void {
  if (typeof value === "string") {
    out.push(value);
    return;
  }
  if (isSymbol(value)) {
    out.push(value.name);
    return;
  }
  if (typeof value === "number") {
    out.push(String(value));
    return;
  }
  if (isList(value)) {
    value.forEach((item, nestedIndex) =>
      collectTextItems(`${where} 的参数 #${index + 1}`, item, nestedIndex, out)
    );
    return;
  }
  throw new PuzzleError(
    `${where} 的参数 #${index + 1} 必须是字符串 / 符号 / 数字或它们的列表, ` +
      `收到: ${describeValue(value)}`,
  );
}

/** 校验 auto-grade 的 expected 字典 */
function requireExpectedRecord(
  value: LispiteValue,
): Record<string, string | string[]> {
  if (!isPlainDictionary(value)) {
    throw new PuzzleError(
      `auto-grade 的第一个参数必须是 (dict "slot" "答案" ...) 字典, 收到: ${
        describeValue(value)
      }`,
    );
  }
  const marker = markerName(value);
  if (marker !== null) {
    throw new PuzzleError(
      `auto-grade 的第一个参数不能是 ${marker} 标记${markerHint(marker)}, ` +
        `必须是 (dict "slot" "答案" ...) 字典`,
    );
  }
  const entries: Array<[string, string | string[]]> = Object.entries(value).map(
    ([slot, answer]) => [slot, expectedAnswer(slot, answer)],
  );
  if (entries.length === 0) {
    throw new PuzzleError("auto-grade 的 expected 字典至少要有一个 slot");
  }
  return Object.fromEntries(entries);
}

/** expected 单个 slot 的答案 */
function expectedAnswer(
  slot: string,
  answer: LispiteValue,
): string | string[] {
  const where = `auto-grade 的 expected["${slot}"]`;
  if (isList(answer)) {
    return answer.map((item, index) =>
      expectedScalar(`${where}[${index}]`, item)
    );
  }
  return expectedScalar(where, answer);
}

/** expected 答案的标量形式（数字 / 符号宽松转字符串） */
function expectedScalar(where: string, value: LispiteValue): string {
  if (typeof value === "string") return value;
  if (typeof value === "number") return String(value);
  if (isSymbol(value)) return value.name;
  throw new PuzzleError(
    `${where} 必须是字符串, 收到: ${describeValue(value)}`,
  );
}

/** 解析 normalize 配置，缺省 ["trim"] */
function requireNormalizeRules(
  config: LispiteDictionary | undefined,
): NormalizeRule[] {
  const raw = readConfig(config, "normalize");
  if (raw === undefined) return ["trim"];
  if (!isList(raw)) {
    throw new PuzzleError(
      `auto-grade 的配置项 "normalize" 必须是规则列表, 收到: ${
        describeValue(raw)
      }`,
    );
  }
  return raw.map((value, index) =>
    requireEnum(
      `auto-grade 的配置项 "normalize" 第 ${index + 1} 项`,
      value,
      NORMALIZE_RULES,
    )
  );
}

// ============================================================================
// 通用参数校验
// ============================================================================

/** 整数取值范围 */
interface IntegerRange {
  readonly min?: number;
  readonly max?: number;
}

/** 参数 → 文本（字符串 / 符号 / 数字宽松转换） */
function requireText(where: string, value: LispiteValue): string {
  if (typeof value === "string") return value;
  if (isSymbol(value)) return value.name;
  if (typeof value === "number") return String(value);
  throw new PuzzleError(
    `${where} 应为字符串, 收到: ${describeValue(value)}`,
  );
}

/** 参数 → 字符串（字符串 / 符号） */
function requireString(where: string, value: LispiteValue): string {
  if (typeof value === "string") return value;
  if (isSymbol(value)) return value.name;
  throw new PuzzleError(
    `${where} 应为字符串或符号, 收到: ${describeValue(value)}`,
  );
}

/** 参数 → 表 */
function requireList(where: string, value: LispiteValue): LispiteValue[] {
  if (!isList(value)) {
    throw new PuzzleError(`${where} 应为表, 收到: ${describeValue(value)}`);
  }
  return value;
}

/** 参数 → 有限数字 */
function requireFiniteNumber(where: string, value: LispiteValue): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new PuzzleError(
      `${where} 应为有限数字, 收到: ${describeValue(value)}`,
    );
  }
  return value;
}

/** 参数 → 整数 */
function requireInteger(
  where: string,
  value: LispiteValue,
  range: IntegerRange = {},
): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new PuzzleError(`${where} 应为整数, 收到: ${describeValue(value)}`);
  }
  if (range.min !== undefined && value < range.min) {
    throw new PuzzleError(`${where} 不能小于 ${range.min}, 收到: ${value}`);
  }
  if (range.max !== undefined && value > range.max) {
    throw new PuzzleError(`${where} 不能大于 ${range.max}, 收到: ${value}`);
  }
  return value;
}

/** 参数 → 布尔 */
function requireBoolean(where: string, value: LispiteValue): boolean {
  if (typeof value !== "boolean") {
    throw new PuzzleError(
      `${where} 应为布尔值 (#t / #f), 收到: ${describeValue(value)}`,
    );
  }
  return value;
}

/** 参数 → 0–5 的 rating */
function requireRating(where: string, value: LispiteValue): Rating {
  return requireInteger(where, value, { min: 0, max: 5 }) as Rating;
}

/** 参数 → 枚举值之一 */
function requireEnum<T extends string>(
  where: string,
  value: LispiteValue,
  allowed: readonly T[],
): T {
  const text = requireText(where, value);
  const found = allowed.find((item) => item === text);
  if (found === undefined) {
    throw new PuzzleError(
      `${where} 必须是 ${allowed.join(" / ")} 之一, 收到: ${
        JSON.stringify(text)
      }`,
    );
  }
  return found;
}

/** 描述任意 Lispite 值（错误消息用，不触发 Proxy 遍历） */
function describeValue(value: LispiteValue | null | undefined): string {
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  if (typeof value === "boolean" || typeof value === "number") {
    return String(value);
  }
  if (typeof value === "string") return JSON.stringify(value);
  if (isSymbol(value)) return `'${value.name}`;
  const object = value as unknown as object;
  const marker = markerName(object);
  if (marker !== null) return `#<${marker} 标记>`;
  if (viewNodes.has(object)) {
    const type = (object as { readonly type?: unknown }).type;
    return `#<视图节点 ${typeof type === "string" ? type : "?"}>`;
  }
  const path = dataPaths.get(object);
  if (path !== undefined) return `#<数据表 ${path}>`;
  if (isProcedure(value)) return "#<过程>";
  if (isList(value)) return `#<表 ${value.length} 项>`;
  return "#<字典>";
}

// ============================================================================
// 入参校验与错误包装
// ============================================================================

/** 校验谜题源 */
function assertSource(source: PuzzleSource): void {
  if (!isPlainObject(source)) {
    throw new PuzzleError("PuzzleSource 必须是对象");
  }
  if (typeof source.name !== "string" || source.name.trim().length === 0) {
    throw new PuzzleError("PuzzleSource.name 必须是非空字符串");
  }
  if (typeof source.source !== "string") {
    throw new PuzzleError(
      `谜题 "${source.name}" 的 PuzzleSource.source 必须是字符串`,
    );
  }
}

/** 校验物化上下文 */
function assertContext(context: LispPuzzleContext): void {
  if (!isPlainObject(context)) {
    throw new PuzzleError("LispPuzzleContext 必须是对象");
  }
  if (!isPlainObject(context.payload)) {
    throw new PuzzleError("LispPuzzleContext.payload 必须是 JSON 对象");
  }
  if (context.defaults !== undefined && !isPlainObject(context.defaults)) {
    throw new PuzzleError("LispPuzzleContext.defaults 必须是 JSON 对象");
  }
  if (context.atom !== undefined && !isPlainObject(context.atom)) {
    throw new PuzzleError("LispPuzzleContext.atom 必须是 JSON 对象");
  }
  if (typeof context.random !== "function") {
    throw new PuzzleError("LispPuzzleContext.random 必须是函数");
  }
  if (context.seed !== undefined && typeof context.seed !== "string") {
    throw new PuzzleError("LispPuzzleContext.seed 必须是字符串");
  }
}

/** 解析并校验预算配置 */
function resolveBudget(
  options: LispiteBudgetOptions | undefined,
): ResolvedBudget {
  const budget: ResolvedBudget = {
    steps: options?.steps ?? DEFAULT_LISP_PUZZLE_BUDGET.steps,
    ms: options?.ms ?? DEFAULT_LISP_PUZZLE_BUDGET.ms,
    bytes: options?.bytes ?? DEFAULT_LISP_PUZZLE_BUDGET.bytes,
  };
  try {
    validateBudget(budget);
  } catch (cause) {
    throw new PuzzleError(`物化预算配置非法: ${messageOf(cause)}`, { cause });
  }
  return budget;
}

/** 把任意物化错误包成带谜题名与源片段的 PuzzleError */
function wrapMaterializeError(
  source: PuzzleSource,
  cause: unknown,
): PuzzleError {
  const name = safeSourceName(source);
  const prefix = `谜题 "${name}" 物化失败: `;
  if (cause instanceof PuzzleError && cause.message.startsWith(prefix)) {
    return cause;
  }
  const snippet = snippetOf(safeSourceText(source));
  const location = snippet.length === 0
    ? "（源码为空）"
    : `（源码片段: ${snippet}）`;
  return new PuzzleError(
    `${prefix}${messageOf(cause)}${location}`,
    { cause },
  );
}

/** 错误消息里源片段的最大长度 */
const ERROR_SNIPPET_LIMIT = 80;

/** 取源码的可读片段（压缩空白并截断） */
function snippetOf(source: string): string {
  const collapsed = source.replace(/\s+/g, " ").trim();
  if (collapsed.length <= ERROR_SNIPPET_LIMIT) return collapsed;
  return `${collapsed.slice(0, ERROR_SNIPPET_LIMIT)}…`;
}

/** 安全读取谜题名（错误包装阶段 source 可能不合法） */
function safeSourceName(source: PuzzleSource): string {
  const value: unknown = source;
  if (
    isPlainObject(value) && typeof value.name === "string" &&
    value.name.length > 0
  ) {
    return value.name;
  }
  return "(未命名谜题)";
}

/** 安全读取源码文本 */
function safeSourceText(source: PuzzleSource): string {
  const value: unknown = source;
  if (isPlainObject(value) && typeof value.source === "string") {
    return value.source;
  }
  return "";
}

/** 把任意 cause 渲染成可拼进消息的一段文本 */
function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** 任意值是否是普通对象 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
