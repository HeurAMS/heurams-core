/**
 * 选材（selection）测试
 *
 * 覆盖：空列表、due/fresh/notDue 分类、未激活优先、经典默认 35、limit/0、
 * 三个 include 开关、selected 顺序、重复 ident 保留、非法 scheduledNew、
 * 纯函数（不改入参 / 重复调用一致 / 返回值是新数组）。
 * @module
 */

import {
  assert,
  assertEquals,
  assertNotStrictEquals,
  assertStrictEquals,
  assertThrows,
} from "@std/assert";

import {
  DEFAULT_SCHEDULED_NEW,
  type SelectableAtom,
  selectAtoms,
  SelectionError,
} from "./selection.ts";

// ============================================================================
// 测试替身
// ============================================================================

/** 可变的选材替身：状态公开，方便按用例摆好分类 */
class FakeAtom implements SelectableAtom {
  readonly ident: string;
  activated: boolean;
  due: boolean;

  constructor(ident: string, activated: boolean, due: boolean) {
    this.ident = ident;
    this.activated = activated;
    this.due = due;
  }

  isActivated(): boolean {
    return this.activated;
  }

  isDue(): boolean {
    return this.due;
  }
}

/** 已激活且到期 */
function due(ident: string): FakeAtom {
  return new FakeAtom(ident, true, true);
}

/** 已激活但未到期 */
function notDue(ident: string): FakeAtom {
  return new FakeAtom(ident, true, false);
}

/** 未激活的新原子 */
function fresh(ident: string): FakeAtom {
  return new FakeAtom(ident, false, false);
}

// ============================================================================
// 分类与默认行为
// ============================================================================

Deno.test("选材: 空列表返回四个空数组", () => {
  const result = selectAtoms([]);
  assertEquals(result.selected, []);
  assertEquals(result.due, []);
  assertEquals(result.fresh, []);
  assertEquals(result.notDue, []);
});

Deno.test("选材: 空列表显式传全部开关也返回空数组", () => {
  const result = selectAtoms([], {
    scheduledNew: 3,
    includeDue: false,
    includeNew: false,
    includeNotDue: true,
  });
  assertEquals(result.selected.length, 0);
  assertEquals(
    result.due.length + result.fresh.length + result.notDue.length,
    0,
  );
});

Deno.test("选材: 按 isActivated/isDue 分成 due/fresh/notDue", () => {
  const r = due("due");
  const n = notDue("not-due");
  const f = fresh("fresh");
  const result = selectAtoms([r, n, f]);

  assertEquals(result.due, [r]);
  assertEquals(result.notDue, [n]);
  assertEquals(result.fresh, [f]);
  // 默认选 due + fresh，不选 notDue
  assertEquals(result.selected.map((atom) => atom.ident), ["due", "fresh"]);
});

Deno.test("选材: 未激活的原子即使 isDue() 为 true 也归入 fresh", () => {
  const weird = new FakeAtom("weird", false, true);
  const result = selectAtoms([weird]);

  assertEquals(result.fresh, [weird]);
  assertEquals(result.due, []);
  assertEquals(result.selected, [weird]);
});

Deno.test("选材: 默认新原子上限是经典 scheduled_num = 35", () => {
  assertEquals(DEFAULT_SCHEDULED_NEW, 35);

  const atoms = Array.from({ length: 40 }, (_, index) => fresh(`f${index}`));
  const result = selectAtoms(atoms);

  assertEquals(result.fresh.length, 40);
  assertEquals(result.selected.length, 35);
  assertEquals(result.selected[0].ident, "f0");
  assertEquals(result.selected[34].ident, "f34");
});

// ============================================================================
// scheduledNew 上限与开关
// ============================================================================

Deno.test("选材: scheduledNew 只截断 fresh，due 全选", () => {
  const atoms = [fresh("f0"), due("d0"), fresh("f1"), fresh("f2"), due("d1")];
  const result = selectAtoms(atoms, { scheduledNew: 2 });

  assertEquals(result.selected.map((atom) => atom.ident), [
    "d0",
    "d1",
    "f0",
    "f1",
  ]);
  assertEquals(result.fresh.length, 3); // 分类数组不被截断
});

Deno.test("选材: scheduledNew=0 表示不选新原子", () => {
  const result = selectAtoms([due("d"), fresh("f")], { scheduledNew: 0 });

  assertEquals(result.selected.map((atom) => atom.ident), ["d"]);
  assertEquals(result.fresh.length, 1);
});

Deno.test("选材: includeDue=false 时只选 fresh", () => {
  const result = selectAtoms([due("d"), notDue("n"), fresh("f")], {
    includeDue: false,
  });

  assertEquals(result.selected.map((atom) => atom.ident), ["f"]);
  // 分类仍完整保留
  assertEquals(result.due.map((atom) => atom.ident), ["d"]);
});

Deno.test("选材: includeNew=false 时只选 due", () => {
  const result = selectAtoms([due("d"), fresh("f0"), fresh("f1")], {
    includeNew: false,
  });

  assertEquals(result.selected.map((atom) => atom.ident), ["d"]);
  assertEquals(result.fresh.map((atom) => atom.ident), ["f0", "f1"]);
});

Deno.test("选材: includeNotDue=true 时未到期原子追加在末尾", () => {
  const atoms = [notDue("n0"), due("d0"), fresh("f0"), notDue("n1")];
  const result = selectAtoms(atoms, { includeNotDue: true });

  // 顺序：due → fresh → notDue
  assertEquals(result.selected.map((atom) => atom.ident), [
    "d0",
    "f0",
    "n0",
    "n1",
  ]);
});

Deno.test("选材: 三个 include 全关时 selected 为空但分类数组仍有值", () => {
  const result = selectAtoms([due("d"), fresh("f"), notDue("n")], {
    includeDue: false,
    includeNew: false,
    includeNotDue: false,
  });

  assertEquals(result.selected, []);
  assertEquals(result.due.map((atom) => atom.ident), ["d"]);
  assertEquals(result.fresh.map((atom) => atom.ident), ["f"]);
  assertEquals(result.notDue.map((atom) => atom.ident), ["n"]);
});

// ============================================================================
// 顺序与重复
// ============================================================================

Deno.test("选材: 分类组内保持原始顺序，且不比 ident 排序", () => {
  const atoms = [
    fresh("z"),
    due("b"),
    notDue("y"),
    due("a"),
    fresh("x"),
  ];
  const result = selectAtoms(atoms, { includeNotDue: true });

  assertEquals(result.selected.map((atom) => atom.ident), [
    "b",
    "a",
    "z",
    "x",
    "y",
  ]);
});

Deno.test("选材: 重复 ident 不去重，保留出现次数与顺序", () => {
  const first = due("same");
  const second = fresh("same");
  const result = selectAtoms([first, second]);

  assertEquals(result.selected.length, 2);
  assertStrictEquals(result.selected[0], first);
  assertStrictEquals(result.selected[1], second);
});

// ============================================================================
// 参数校验
// ============================================================================

Deno.test("选材: scheduledNew 非有限非负整数时抛 SelectionError", () => {
  const invalid = [
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
  ];
  for (const scheduledNew of invalid) {
    const error = assertThrows(
      () => selectAtoms([fresh("f")], { scheduledNew }),
      SelectionError,
      undefined,
      `scheduledNew=${scheduledNew} 应抛错`,
    );
    assert(error.message.includes("scheduledNew"));
    assert(error.message.includes("有限非负整数"));
  }
});

Deno.test("选材: 非法 scheduledNew 报错信息带 name=SelectionError", () => {
  const error = assertThrows(
    () => selectAtoms([], { scheduledNew: -0.5 }),
    SelectionError,
  );
  assertEquals(error.name, "SelectionError");
  assert(error instanceof Error);
});

// ============================================================================
// 纯函数
// ============================================================================

Deno.test("选材: 纯函数——不改入参，重复调用结果一致", () => {
  const atoms = [due("d"), fresh("f0"), notDue("n"), fresh("f1")];
  const originalAtoms = [...atoms];
  const options = { scheduledNew: 1, includeNotDue: true };
  const originalOptions = { ...options };

  const first = selectAtoms(atoms, options);
  const second = selectAtoms(atoms, options);

  assertEquals(atoms, originalAtoms);
  assertEquals(options, originalOptions);
  assertEquals(
    first.selected.map((atom) => atom.ident),
    second.selected.map((atom) => atom.ident),
  );
  assertStrictEquals(first.selected[0], second.selected[0]);
});

Deno.test("选材: 每次调用都返回新数组与新的分类容器", () => {
  const atom = due("d");
  const first = selectAtoms([atom]);
  const second = selectAtoms([atom]);

  assertNotStrictEquals(first.due, second.due);
  assertNotStrictEquals(first.selected, second.selected);
  assertNotStrictEquals(first.fresh, second.fresh);
  // 但元素仍是同一批原子引用
  assertStrictEquals(first.due[0], atom);
});
