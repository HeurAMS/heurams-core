/**
 * selectAtoms 属性测试（固定 seed 的确定性随机）
 *
 * 随机生成 atoms（激活 / 到期 / 随机 due 日期 / 随机 algodata 状态）与选材选项，
 * 验证 `machine/selection.ts` 文档里的不变量：
 *
 * - `due` /` fresh` / `notDue` 三个分类严格按 `isActivated()` / `isDue()` 划分，
 *   保持原始相对顺序，且不受 include 开关影响；
 * - `selected` 恰好是三个分类按开关拼接、`fresh` 被 `scheduledNew` 截断；
 * - 输入 ident 唯一时 `selected` 无重复 ident；
 * - 纯函数：不改入参、重复调用结果一致、返回值是新数组；
 * - 非法 `scheduledNew` 一律抛 `SelectionError`，不会静默变成全选 / 全不选。
 *
 * @module
 */

import {
  assert,
  assertEquals,
  assertNotStrictEquals,
  assertStrictEquals,
  assertThrows,
} from "@std/assert";

import type { JsonObject } from "../core/mod.ts";
import {
  DEFAULT_SCHEDULED_NEW,
  type SelectableAtom,
  selectAtoms,
  SelectionError,
  type SelectionOptions,
} from "./selection.ts";
import {
  assertJsonEquivalent,
  chance,
  createRng,
  int,
  pick,
  randomArray,
  randomJsonObject,
  type Rng,
} from "../testing/random.ts";

/** 固定 seed */
const SEED = 0x5e1e_c7a2;

/** 选材替身：ident 唯一，附带选材层不该读取的元数据 */
interface TestAtom extends SelectableAtom {
  readonly activated: boolean;
  readonly due: boolean;
  /** 与选材无关的随机 due 日期（真实 Atom 会从算法层算出） */
  readonly dueDate: number;
  /** 与选材无关的随机算法状态 */
  readonly algodata: JsonObject;
}

/** 生成一个 atoms（ident 唯一；未激活原子也可能 isDue() 为 true，专门制造怪输入） */
function makeAtom(rng: Rng, index: number): TestAtom {
  const activated = chance(rng);
  return {
    ident: `unit-${index}`,
    activated,
    // 未激活时 isDue() 无意义，允许随机 true 来验证分类优先级
    due: chance(rng),
    dueDate: int(rng, -10_000, 10_000),
    algodata: randomJsonObject(rng, { maxDepth: 2, maxContainerLength: 3 }),
    isActivated(): boolean {
      return this.activated;
    },
    isDue(): boolean {
      // 刻意不缓存：每次调用返回同一字段
      return this.due;
    },
  };
}

/** 生成随机 atoms 列表 */
function makeAtoms(rng: Rng): TestAtom[] {
  const count = int(rng, 0, 24);
  return randomArray(
    rng,
    count,
    (localRng, index) => makeAtom(localRng, index),
  );
}

/** 生成随机选项；undefined 字段走默认值 */
function makeOptions(rng: Rng): SelectionOptions {
  const options: SelectionOptions = {};
  if (chance(rng, 0.8)) options.scheduledNew = int(rng, 0, 40);
  if (chance(rng, 0.6)) options.includeDue = chance(rng);
  if (chance(rng, 0.6)) options.includeNew = chance(rng);
  if (chance(rng, 0.6)) options.includeNotDue = chance(rng);
  return options;
}

/** 解析后的开关（与实现同默认值） */
function resolved(options: SelectionOptions) {
  return {
    scheduledNew: options.scheduledNew ?? DEFAULT_SCHEDULED_NEW,
    includeDue: options.includeDue ?? true,
    includeNew: options.includeNew ?? true,
    includeNotDue: options.includeNotDue ?? false,
  };
}

Deno.test("选材属性: 分类、selected 组成与 include 开关严格一致", () => {
  const rng = createRng(SEED);
  for (let example = 0; example < 400; example += 1) {
    const atoms = makeAtoms(rng);
    const options = makeOptions(rng);
    const label = `seed=0x${SEED.toString(16)} 第 ${example} 例 atoms=${
      atoms.map((atom) => atom.ident).join(",")
    } options=${JSON.stringify(options)}`;

    const result = selectAtoms(atoms, options);
    const opts = resolved(options);

    // 1. 三个分类严格按 isActivated / isDue 划分，顺序 = 原始相对顺序
    const expectedDue = atoms.filter((atom) => atom.activated && atom.due);
    const expectedFresh = atoms.filter((atom) => !atom.activated);
    const expectedNotDue = atoms.filter((atom) => atom.activated && !atom.due);
    assertEquals(
      result.due.map((atom) => atom.ident),
      expectedDue.map((a) => a.ident),
      label,
    );
    assertEquals(
      result.fresh.map((atom) => atom.ident),
      expectedFresh.map((a) => a.ident),
      label,
    );
    assertEquals(
      result.notDue.map((atom) => atom.ident),
      expectedNotDue.map((a) => a.ident),
      label,
    );

    // 2. 分类数组的引用来自入参（不复制、不替换）
    result.due.forEach((atom, index) =>
      assertStrictEquals(atom, expectedDue[index], label)
    );
    result.fresh.forEach((atom, index) =>
      assertStrictEquals(atom, expectedFresh[index], label)
    );

    // 3. selected = due / fresh(截断) / notDue 按开关拼接
    const expectedSelected = [
      ...(opts.includeDue ? expectedDue : []),
      ...(opts.includeNew ? expectedFresh.slice(0, opts.scheduledNew) : []),
      ...(opts.includeNotDue ? expectedNotDue : []),
    ];
    assertEquals(
      result.selected.map((atom) => atom.ident),
      expectedSelected.map((a) => a.ident),
      label,
    );

    // 4. 输入 ident 唯一 → selected 里无重复 ident
    const selectedIdents = result.selected.map((atom) => atom.ident);
    assertEquals(
      new Set(selectedIdents).size,
      selectedIdents.length,
      `${label} selected 出现重复 ident`,
    );

    // 5. 三个分类恰好是输入的一个划分（按原始顺序拼回）
    const classified = new Set([
      ...result.due,
      ...result.fresh,
      ...result.notDue,
    ]);
    assertEquals(
      classified.size,
      atoms.length,
      `${label} 分类没有覆盖全部 atoms`,
    );
    for (const atom of atoms) {
      assert(
        classified.has(atom),
        `${label} atoms 里的 ${atom.ident} 没有分类`,
      );
    }
  }
});

Deno.test("选材属性: 纯函数（同输入同输出、不改入参、返回新数组）", () => {
  const rng = createRng(SEED + 1);
  for (let example = 0; example < 300; example += 1) {
    const atoms = makeAtoms(rng);
    const options = makeOptions(rng);
    const label = `seed=0x${SEED.toString(16)} 第 ${example} 例`;

    // 记录入参快照
    const idsBefore = atoms.map((atom) => atom.ident);
    const flagsBefore = atoms.map((atom) =>
      [atom.activated, atom.due] as const
    );
    const algodataBefore = structuredClone(atoms.map((atom) => atom.algodata));

    const first = selectAtoms(atoms, options);
    const second = selectAtoms(atoms, options);

    // 重复调用：分类与选中顺序完全一致，且返回新数组不共享容器
    assertEquals(
      first.selected.map((a) => a.ident),
      second.selected.map((a) => a.ident),
      label,
    );
    assertEquals(
      first.due.map((a) => a.ident),
      second.due.map((a) => a.ident),
      label,
    );
    assertEquals(
      first.fresh.map((a) => a.ident),
      second.fresh.map((a) => a.ident),
      label,
    );
    assertEquals(
      first.notDue.map((a) => a.ident),
      second.notDue.map((a) => a.ident),
      label,
    );
    assertNotStrictEquals(first.selected, second.selected);
    assertNotStrictEquals(first.due, second.due);
    assertNotStrictEquals(first.fresh, second.fresh);
    assertNotStrictEquals(first.notDue, second.notDue);
    if (first.selected.length > 0) {
      assertStrictEquals(first.selected[0], second.selected[0]);
    }

    // 入参没有被修改
    assertEquals(atoms.map((atom) => atom.ident), idsBefore, label);
    atoms.forEach((atom, index) => {
      assertEquals([atom.activated, atom.due], [...flagsBefore[index]], label);
    });
    assertJsonEquivalent(
      atoms.map((atom) => atom.algodata),
      algodataBefore,
      `${label} 的 algodata 被修改`,
    );
  }
});

Deno.test("选材属性: scheduledNew 截断上限生效", () => {
  const rng = createRng(SEED + 2);
  for (let example = 0; example < 300; example += 1) {
    const count = int(rng, 0, 20);
    const atoms: TestAtom[] = randomArray(
      rng,
      count,
      (localRng, index) => ({ ...makeAtom(localRng, index), activated: false }),
    );
    const scheduledNew = int(rng, 0, 10);
    const label = `seed=0x${
      SEED.toString(16)
    } 第 ${example} 例 count=${count} scheduledNew=${scheduledNew}`;

    const result = selectAtoms(atoms, { scheduledNew });
    assertEquals(result.fresh.length, count, label);
    assertEquals(result.selected.length, Math.min(scheduledNew, count), label);
    assertEquals(
      result.selected.map((atom) => atom.ident),
      atoms.slice(0, scheduledNew).map((atom) => atom.ident),
      label,
    );

    // 关闭 includeNew 后一个新原子都不选
    const noNew = selectAtoms(atoms, { scheduledNew, includeNew: false });
    assertEquals(noNew.selected.length, 0, label);
    assertEquals(noNew.fresh.length, count, label);
  }
});

Deno.test("选材属性: 非法 scheduledNew 一律抛 SelectionError", () => {
  const rng = createRng(SEED + 3);
  const invalidValues = [
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    -1,
    -0.5,
    0.5,
    1.5,
    Math.PI,
  ];
  for (let example = 0; example < 200; example += 1) {
    const value = chance(rng, 0.5)
      ? pick(rng, invalidValues)
      : -1 - int(rng, 1, 1000) / 1000;
    const label = `seed=0x${
      SEED.toString(16)
    } 第 ${example} 例 scheduledNew=${value}`;
    const error = assertThrows(
      () => selectAtoms([], { scheduledNew: value }),
      SelectionError,
      "scheduledNew",
    );
    assert(
      error.message.includes("scheduledNew"),
      `${label} 错误信息缺少字段名: ${error.message}`,
    );
  }
});
