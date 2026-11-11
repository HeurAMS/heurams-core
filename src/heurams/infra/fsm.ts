/**
 * 有限状态机
 */

/** 状态钩子: this 与首个参数均为 model, 其后是 trigger 透传的参数 */
export type StateHook<M extends object = object> = (
  this: M,
  model: M,
  ...args: unknown[]
) => void;

export class Machine<M extends object = object> {
  public model: M;
  public states: Array<string>;
  public current: string | undefined;
  public triggers_enter: Map<string, CallableFunction>;
  public triggers_exit: Map<string, CallableFunction>;

  constructor(model: M, states: Array<string>, initial?: string) {
    if (states.length === 0) throw new RangeError("Machine 至少需要一个状态");

    this.model = model;
    this.states = [...new Set(states)];
    this.current = undefined;
    this.triggers_enter = new Map<string, CallableFunction>();
    this.triggers_exit = new Map<string, CallableFunction>();

    if (initial !== undefined) this.start(initial);
  }

  /** 是否已启动 (至少进入过一次状态) */
  public get started(): boolean {
    return this.current !== undefined;
  }

  /** 当前是否处于指定状态 */
  public is(state: string): boolean {
    return this.current === state;
  }

  /** 注册进入某状态时的钩子, 同一状态重复注册会覆盖 */
  public on_enter(state: string, hook: StateHook<M>): this {
    this.assert_state(state);
    this.assert_hook(hook);
    this.triggers_enter.set(state, hook);
    return this;
  }

  /** 注册离开某状态时的钩子, 同一状态重复注册会覆盖 */
  public on_exit(state: string, hook: StateHook<M>): this {
    this.assert_state(state);
    this.assert_hook(hook);
    this.triggers_exit.set(state, hook);
    return this;
  }

  /** 一次性注册某状态的进入 / 离开钩子 */
  public on(
    state: string,
    hooks: { enter?: StateHook<M>; exit?: StateHook<M> },
  ): this {
    if (hooks.enter) this.on_enter(state, hooks.enter);
    if (hooks.exit) this.on_exit(state, hooks.exit);
    return this;
  }

  /** 注销某状态的进入钩子 */
  public off_enter(state: string): this {
    this.triggers_enter.delete(state);
    return this;
  }

  /** 注销某状态的离开钩子 */
  public off_exit(state: string): this {
    this.triggers_exit.delete(state);
    return this;
  }

  /**
   * 从"未启动"进入初始状态, 缺省取 states 的第一个
   * 已启动后再调用会抛错, 切换状态请用 trigger
   */
  public start(state: string = this.states[0], ...args: unknown[]): this {
    if (this.current !== undefined) {
      throw new Error(
        `Machine 已启动 (current=${this.current}), 切换状态请用 trigger`,
      );
    }
    return this.trigger(state, ...args);
  }

  /**
   * 触发一次状态转移: 旧状态 exit 钩子 -> 更新 current -> 新状态 enter 钩子
   * 目标与当前相同时视为空转移, 不执行任何钩子; 需要重入请用 reenter
   *
   * 注意: enter 钩子抛错时 current 已切到新状态, 因为旧状态已被 exit 拆解,
   * 回退到旧状态反而会与 model 的实际状态不一致。
   */
  public trigger(next: string, ...args: unknown[]): this {
    this.assert_state(next);
    return this.transition(next, args, false);
  }

  /** 强制重入当前状态: 即使目标与当前相同, 也依次执行 exit 与 enter */
  public reenter(...args: unknown[]): this {
    if (this.current === undefined) {
      throw new Error("Machine 尚未启动, 无法重入");
    }
    return this.transition(this.current, args, true);
  }

  /** 执行当前状态的 exit 钩子并回到"未启动" */
  public reset(...args: unknown[]): this {
    const prev = this.current;
    if (prev === undefined) return this;

    const exit = this.triggers_exit.get(prev);
    if (exit) Reflect.apply(exit, this.model, [this.model, ...args]);

    this.current = undefined;
    return this;
  }

  private transition(next: string, args: unknown[], force: boolean): this {
    const prev = this.current;
    if (!force && prev === next) return this;

    // 未启动时没有旧状态, 不触发 exit
    if (prev !== undefined) {
      const exit = this.triggers_exit.get(prev);
      if (exit) Reflect.apply(exit, this.model, [this.model, ...args]);
    }

    this.current = next;

    const enter = this.triggers_enter.get(next);
    if (enter) Reflect.apply(enter, this.model, [this.model, ...args]);

    return this;
  }

  private assert_state(state: string): void {
    if (!this.states.includes(state)) {
      throw new RangeError(
        `未知状态: ${state}; 已注册状态: ${this.states.join(", ")}`,
      );
    }
  }

  private assert_hook(hook: unknown): void {
    if (typeof hook !== "function") throw new TypeError("钩子必须是函数");
  }
}
