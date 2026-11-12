/**
 * 选材（Selection）—— 会话开始前的纯策略层
 *
 * 对应经典 HeurAMS `PreparationScreen` / `launch()` 的选材逻辑：一次会话总是
 * 复习"已激活且到期"的原子，再从"未激活"的新原子里按 `scheduled_num` 取前若干个；
 * 已激活但未到期的原子默认不选。
 *
 * 这一层刻意只依赖一个可注入的小接口 {@link SelectableAtom}，不 import fs / web /
 * 具体粒子实现：`Atom`（models/particles）已经实现了 `ident` / `isActivated()` /
 * `isDue()`，可以直接传入；测试里用轻量替身即可。
 *
 * 与经典实现的差异（有意为之）：
 *
 * - 经典 `launch()` 在同一个循环里边走边追加，`due` 与 `fresh` 在结果里是交错顺序；
 *   这里先输出全部 `due`，再输出被 `scheduledNew` 截断后的 `fresh`，行为可预测、
 *   便于快照/回放对账；
 * - 经典只有一个 `scheduled_num` 上限；这里额外提供三个 include 开关，默认值与
 *   经典一致（选 due + fresh，不选 notDue）。
 *
 * 不变量：
 *
 * - **纯函数**：不修改入参、不读全局状态、不调用随机/时间，重复调用结果一致；
 * - **不去重**：结果里的原子引用与原始顺序一一对应，同一 `ident` 出现两次就保留
 *   两次（调用方保证 `ident` 唯一；这里不去猜调用方的意图）；
 * - `due` / `fresh` / `notDue` 三个分类数组**不受 include 开关影响**，开关只决定
 *   哪些分类进入 `selected`；分类数组始终按原始顺序。
 *
 * @module
 */

/** 选材只需要的最小原子接口（`Atom` 天然满足） */
export interface SelectableAtom {
  /** 唯一标识；调用方应保证传入列表内唯一，本模块不去重 */
  readonly ident: string;
  /** 是否已激活（已学过的"旧原子"） */
  isActivated(): boolean;
  /** 是否到期（仅在已激活时有意义；实现里通常已包含激活判断） */
  isDue(): boolean;
}

/** 选材选项；全部可省略，默认值即经典行为 */
export interface SelectionOptions {
  /** 新原子最多选多少个；默认 35（经典 `scheduled_num`） */
  scheduledNew?: number;
  /** 是否包含已激活且到期的原子；默认 true */
  includeDue?: boolean;
  /** 是否包含未激活的新原子；默认 true */
  includeNew?: boolean;
  /** 是否包含已激活但未到期的原子；默认 false（经典不选） */
  includeNotDue?: boolean;
}

/** 补全默认值后的选材选项（四个字段都必有） */
export type ResolvedSelectionOptions = Required<SelectionOptions>;

/** 选材结果：分类 + 最终选中列表 */
export interface SelectionResult<T extends SelectableAtom> {
  /**
   * 最终要送进会话的原子
   *
   * 顺序固定为：`due`（原始相对顺序）→ `fresh`（原始相对顺序，最多
   * `scheduledNew` 个）→ `notDue`（仅当 `includeNotDue` 为 true 时追加）。
   */
  selected: T[];
  /** 已激活且到期（原始顺序，不受 include 开关影响） */
  due: T[];
  /** 未激活（原始顺序，不受 include 开关影响） */
  fresh: T[];
  /** 已激活但未到期（原始顺序，不受 include 开关影响） */
  notDue: T[];
}

/** 选材参数错误（`scheduledNew` 非法等） */
export class SelectionError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "SelectionError";
  }
}

/** 经典 `scheduled_num` 默认值：单次会话最多 35 个新原子 */
export const DEFAULT_SCHEDULED_NEW = 35;

/**
 * 按经典规则选材
 *
 * ```ts
 * const result = selectAtoms(atoms); // 默认：全部 due + 最多 35 个 fresh
 * const result = selectAtoms(atoms, { scheduledNew: 10, includeNotDue: true });
 * ```
 *
 * 分类规则：先看 `isActivated()`（未激活一律进 `fresh`，即使其 `isDue()` 由于实现
 * 细节返回 true 也不进 `due`）；已激活再看 `isDue()` 分到 `due` / `notDue`。
 *
 * @param atoms 待选原子（只读；顺序即原始顺序）
 * @param options 选材选项；缺省即经典默认（`scheduledNew = 35`，不选 notDue）
 * @throws {SelectionError} `scheduledNew` 不是有限非负整数时
 */
export function selectAtoms<T extends SelectableAtom>(
  atoms: readonly T[],
  options?: SelectionOptions,
): SelectionResult<T> {
  const opts: SelectionOptions = options ?? {};
  const scheduledNew = resolveScheduledNew(opts.scheduledNew);
  const includeDue = opts.includeDue ?? true;
  const includeNew = opts.includeNew ?? true;
  const includeNotDue = opts.includeNotDue ?? false;

  const due: T[] = [];
  const fresh: T[] = [];
  const notDue: T[] = [];

  for (const atom of atoms) {
    if (!atom.isActivated()) {
      fresh.push(atom);
      continue;
    }
    if (atom.isDue()) {
      due.push(atom);
    } else {
      notDue.push(atom);
    }
  }

  const selected: T[] = [];
  if (includeDue) selected.push(...due);
  if (includeNew) selected.push(...fresh.slice(0, scheduledNew));
  if (includeNotDue) selected.push(...notDue);

  return { selected, due, fresh, notDue };
}

/**
 * 校验并解析 `scheduledNew`
 *
 * 只接受**有限非负整数**；`0` 合法（表示本次不选任何新原子）。`NaN` / `±Infinity` /
 * 小数 / 负数都抛 {@link SelectionError}，避免脏参数静默变成"全选"或"全不选"。
 */
function resolveScheduledNew(value: number | undefined): number {
  if (value === undefined) return DEFAULT_SCHEDULED_NEW;
  if (
    !Number.isFinite(value) || !Number.isInteger(value) || value < 0
  ) {
    throw new SelectionError(
      `scheduledNew 必须是有限非负整数，收到: ${String(value)}`,
    );
  }
  return value;
}
