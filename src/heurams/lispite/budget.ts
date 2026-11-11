/**
 * Lispite 执行预算
 *
 * Lispite 带尾调用优化: `(define (loop) (loop))` 这种写法不会爆栈, 而是永远跑下去.
 * 对宿主调用和交互式 REPL 来说, 一个不会停下来的求值等于卡死, 所以这里提供一个
 * 可选的"刹车": 求值主循环每走一步就计一次, 超过步数或墙钟时间就抛
 * {@link LispiteBudgetError}, 由调用方决定如何展示与恢复.
 *
 * 预算是模块级、同步生效的: {@link withBudget} 在求值期间挂上当前预算, 求值结束
 * (无论正常返回还是抛错) 后恢复上一层. Lispite 求值本身是同步的, 不存在并发求值,
 * 因此不需要 async local storage 之类的机制.
 * @module
 */

/** 单次求值的预算配置 */
export interface LispiteBudgetOptions {
  /** 步数上限, 缺省取 {@link DEFAULT_BUDGET} */
  steps?: number;
  /** 墙钟时间上限 (毫秒), 缺省取 {@link DEFAULT_BUDGET} */
  ms?: number;
}

/** 默认预算: 步数 100 万, 墙钟 10 秒 */
export const DEFAULT_BUDGET: Readonly<Required<LispiteBudgetOptions>> = Object
  .freeze({
    steps: 1_000_000,
    ms: 10_000,
  });

/** 已解析的预算配置 (两个字段都必有) */
export type ResolvedBudget = Readonly<Required<LispiteBudgetOptions>>;

/** 超出执行预算时抛出的错误 */
export class LispiteBudgetError extends Error {
  /** 超限的种类: 步数或墙钟时间 */
  readonly kind: "steps" | "time";

  constructor(kind: "steps" | "time", message: string) {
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
  readonly deadline: number;
  usedSteps: number;
}

let active: BudgetFrame | null = null;

/**
 * 校验预算配置
 *
 * @param budget 步数与时间 (毫秒)
 * @throws 字段不是正整数时抛出 RangeError
 */
export function validateBudget(budget: ResolvedBudget): void {
  if (!Number.isSafeInteger(budget.steps) || budget.steps <= 0) {
    throw new RangeError(`预算步数必须是正整数, 收到: ${budget.steps}`);
  }
  if (!Number.isSafeInteger(budget.ms) || budget.ms <= 0) {
    throw new RangeError(`预算时间必须是正整数毫秒, 收到: ${budget.ms}`);
  }
}

/**
 * 在给定预算内同步执行一段求值
 *
 * 未给出的字段取 {@link DEFAULT_BUDGET}; 嵌套调用时内层预算覆盖外层, 结束后恢复.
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
  validateBudget({ steps, ms });

  const previous = active;
  active = { steps, ms, deadline: Date.now() + ms, usedSteps: 0 };
  try {
    return body();
  } finally {
    active = previous;
  }
}

/**
 * 记一步求值; 没有激活的预算时为空操作
 *
 * 由求值主循环 (evaluator.ts) 在每一步调用, 超出预算时抛出
 * {@link LispiteBudgetError}.
 */
export function chargeStep(): void {
  const frame = active;
  if (frame === null) return;

  frame.usedSteps += 1;
  if (frame.usedSteps > frame.steps) {
    throw new LispiteBudgetError(
      "steps",
      `执行步数超出预算 (上限 ${frame.steps} 步)`,
    );
  }
  if (frame.usedSteps % TIME_CHECK_INTERVAL === 0) {
    if (Date.now() > frame.deadline) {
      throw new LispiteBudgetError(
        "time",
        `执行时间超出预算 (上限 ${frame.ms} ms)`,
      );
    }
  }
}
