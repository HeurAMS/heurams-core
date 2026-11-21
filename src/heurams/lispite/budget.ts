/**
 * Lispite 执行预算
 *
 * Lispite 带尾调用优化: `(define (loop) (loop))` 这种写法不会爆栈, 而是永远跑下去.
 * 对宿主调用和交互式 REPL 来说, 一个不会停下来的求值等于卡死, 所以这里提供一道
 * "刹车": 求值主循环 (以及会一次分配大量内存的内建过程) 按步数 / 墙钟时间 / 分配
 * 字节数三种上限计费, 超限抛 {@link LispiteBudgetError}, 由调用方决定如何展示与恢复.
 *
 * 预算是模块级、同步生效的**栈式**结构: {@link withBudget} 在求值期间压入预算帧,
 * 求值结束 (无论正常返回还是抛错) 后弹出. 嵌套求值时 (例如宿主原语里再次调用
 * {@link withBudget} 求值) 每一步、每一字节都会同时计入并检查所有外层预算帧, 因此
 * "宿主 → Lisp → 宿主回调 → Lisp" 这种重入无法绕过外层预算. Lispite 求值本身是
 * 同步的, 不存在并发求值, 因此不需要 async local storage 之类的机制.
 *
 * 分配字节数是**估算值**, 不是精确堆内存计量: 表按每个元素 8 字节 (一个指针)、
 * 字符串按 UTF-16 code unit 每个 2 字节计. 它用于拦住 "一次调用分配几百 MB" 的
 * 内建过程 (大 range / 拼接 / 替换 / 大小写转换等), 不适合做精确内存分析.
 * @module
 */

/** 单次求值的预算配置 */
export interface LispiteBudgetOptions {
  /** 步数上限, 缺省取 {@link DEFAULT_BUDGET} */
  steps?: number;
  /** 墙钟时间上限 (毫秒), 缺省取 {@link DEFAULT_BUDGET} */
  ms?: number;
  /** 分配字节数 (估算) 上限, 缺省取 {@link DEFAULT_BUDGET} */
  bytes?: number;
}

/**
 * 默认预算: 100 万步 / 10 秒 / 64 MiB 分配估算
 *
 * 取值保守但不苛刻: 正常内容模板与谜题远小于此, 而 TCO 死循环、一次性分配几百
 * MB 的表达式会立刻被拦住. 宿主 (REPL / bridge) 可以按需覆盖.
 */
export const DEFAULT_BUDGET: Readonly<Required<LispiteBudgetOptions>> = Object
  .freeze({
    steps: 1_000_000,
    ms: 10_000,
    bytes: 64 * 1024 * 1024,
  });

/** 已解析的预算配置 (三个字段都必有) */
export type ResolvedBudget = Readonly<Required<LispiteBudgetOptions>>;

/** 超限的种类: 步数 / 墙钟时间 / 分配字节数 */
export type LispiteBudgetKind = "steps" | "time" | "bytes";

/** 超出执行预算时抛出的错误 */
export class LispiteBudgetError extends Error {
  /** 超限的种类: 步数 / 墙钟时间 / 分配字节数 */
  readonly kind: LispiteBudgetKind;

  constructor(kind: LispiteBudgetKind, message: string) {
    super(message);
    this.name = "LispiteBudgetError";
    this.kind = kind;
  }
}

/** 每隔多少步检查一次墙钟时间 (逐步骤读 Date.now 太浪费) */
const TIME_CHECK_INTERVAL = 1024;

interface BudgetFrame {
  readonly steps: number;
  readonly ms: number;
  readonly bytes: number;
  readonly deadline: number;
  usedSteps: number;
  usedBytes: number;
}

/** 当前 active 的预算帧栈 (栈顶为最近一次 withBudget) */
const frames: BudgetFrame[] = [];

/**
 * 校验预算配置
 *
 * @param budget 步数 / 墙钟毫秒 / 分配字节数
 * @throws 任一字段不是正整数时抛出 RangeError
 */
export function validateBudget(budget: ResolvedBudget): void {
  if (!Number.isSafeInteger(budget.steps) || budget.steps <= 0) {
    throw new RangeError(`预算步数必须是正整数, 收到: ${budget.steps}`);
  }
  if (!Number.isSafeInteger(budget.ms) || budget.ms <= 0) {
    throw new RangeError(`预算时间必须是正整数毫秒, 收到: ${budget.ms}`);
  }
  if (!Number.isSafeInteger(budget.bytes) || budget.bytes <= 0) {
    throw new RangeError(`预算分配字节数必须是正整数, 收到: ${budget.bytes}`);
  }
}

/**
 * 在给定预算内同步执行一段求值
 *
 * 未给出的字段取 {@link DEFAULT_BUDGET}; 嵌套调用时把新预算帧压栈, 结束后弹出,
 * 求值期间内层和外层预算同时生效 (每步 / 每字节都计入所有帧).
 *
 * @param options 预算配置
 * @param body 求值函数
 * @returns body 的返回值
 * @throws body 抛出的任何错误, 包括 {@link LispiteBudgetError}
 */
export function withBudget<T>(
  options: LispiteBudgetOptions,
  body: () => T,
): T {
  const steps = options.steps ?? DEFAULT_BUDGET.steps;
  const ms = options.ms ?? DEFAULT_BUDGET.ms;
  const bytes = options.bytes ?? DEFAULT_BUDGET.bytes;
  validateBudget({ steps, ms, bytes });

  const frame: BudgetFrame = {
    steps,
    ms,
    bytes,
    deadline: Date.now() + ms,
    usedSteps: 0,
    usedBytes: 0,
  };
  frames.push(frame);
  try {
    return body();
  } finally {
    // 正常路径栈顶就是本帧; 若 body 内有未清理的帧, 仍按引用移除这一帧
    const index = frames.lastIndexOf(frame);
    if (index >= 0) frames.splice(index, 1);
  }
}

/**
 * 记一步求值; 没有激活的预算时为空操作
 *
 * 由求值主循环 (evaluator.ts) 与循环型内建过程调用. 每 N 步检查一次墙钟时间,
 * 超出任一预算帧的步数或时间上限时抛 {@link LispiteBudgetError}.
 */
export function chargeStep(): void {
  if (frames.length === 0) return;

  let now: number | null = null;
  for (const frame of frames) {
    frame.usedSteps += 1;
    if (frame.usedSteps > frame.steps) {
      throw new LispiteBudgetError(
        "steps",
        `执行步数超出预算 (上限 ${frame.steps} 步)`,
      );
    }
    if (frame.usedSteps % TIME_CHECK_INTERVAL === 0) {
      now ??= Date.now();
      if (now > frame.deadline) {
        throw new LispiteBudgetError(
          "time",
          `执行时间超出预算 (上限 ${frame.ms} ms)`,
        );
      }
    }
  }
}

/**
 * 记一次分配 (估算字节数); 没有激活的预算时为空操作
 *
 * 由可能一次分配大量内存的内建过程 (string-append / string-split / range /
 * map / append / reverse / keys ...) 在**分配前**按估算值调用, 超出任一预算帧
 * 的字节上限时抛 {@link LispiteBudgetError}(kind "bytes").
 *
 * @param bytes 估算的分配字节数; 非正数视为无操作
 */
export function chargeBytes(bytes: number): void {
  if (frames.length === 0 || !(bytes > 0)) return;

  for (const frame of frames) {
    frame.usedBytes += bytes;
    if (frame.usedBytes > frame.bytes) {
      throw new LispiteBudgetError(
        "bytes",
        `执行分配超出预算 (上限 ${frame.bytes} 字节, 已估算 ${frame.usedBytes} 字节)`,
      );
    }
  }
}
