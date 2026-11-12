/**
 * 统一学习配置（config）测试
 *
 * 覆盖：默认值/冻结、create 覆盖与派生、parse 严格校验（未知字段 / 类型 / 范围 /
 * version / selection / puzzleDefaults）、深拷贝、merge 深合并、resolveSelectionOptions
 * 同步、JSON 序列化往返。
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
} from "../machine/selection.ts";
import {
  ConfigError,
  createLearningConfig,
  DEFAULT_LEARNING_CONFIG,
  DEFAULT_SELECTION_OPTIONS,
  LEARNING_CONFIG_VERSION,
  type LearningConfig,
  type LearningConfigOverrides,
  mergeLearningConfig,
  parseLearningConfig,
  resolveSelectionOptions,
} from "./mod.ts";

// ============================================================================
// 测试帮助
// ============================================================================

/** 把无法静态构造的非法值伪装成覆盖项，专门测运行时校验 */
function invalidOverrides(
  value: Record<string, unknown>,
): LearningConfigOverrides {
  return value as unknown as LearningConfigOverrides;
}

// ============================================================================
// 默认值
// ============================================================================

Deno.test("配置: 默认学习配置的字段与经典默认一致", () => {
  assertEquals(LEARNING_CONFIG_VERSION, 1);
  assertEquals(DEFAULT_SCHEDULED_NEW, 35);

  assertEquals(DEFAULT_LEARNING_CONFIG.version, 1);
  assertEquals(DEFAULT_LEARNING_CONFIG.algorithm, "SM-2");
  assertEquals(DEFAULT_LEARNING_CONFIG.scheduledNew, 35);
  assertEquals(DEFAULT_LEARNING_CONFIG.selection, {
    scheduledNew: 35,
    includeDue: true,
    includeNew: true,
    includeNotDue: false,
  });
  assertEquals(DEFAULT_LEARNING_CONFIG.puzzleDefaults, {});
});

Deno.test("配置: 默认常量全部冻结（防止被意外改写）", () => {
  assert(Object.isFrozen(DEFAULT_LEARNING_CONFIG));
  assert(Object.isFrozen(DEFAULT_SELECTION_OPTIONS));
  assert(Object.isFrozen(DEFAULT_LEARNING_CONFIG.selection));
  assert(Object.isFrozen(DEFAULT_LEARNING_CONFIG.puzzleDefaults));
});

Deno.test("配置: resolveSelectionOptions 从默认配置派生完整选材选项", () => {
  const first = resolveSelectionOptions(DEFAULT_LEARNING_CONFIG);
  const second = resolveSelectionOptions(DEFAULT_LEARNING_CONFIG);

  assertEquals(first, {
    scheduledNew: 35,
    includeDue: true,
    includeNew: true,
    includeNotDue: false,
  });
  assertNotStrictEquals(first, second); // 每次返回新对象
});

// ============================================================================
// createLearningConfig
// ============================================================================

Deno.test("配置: createLearningConfig() 等于默认值，但嵌套对象是深拷贝", () => {
  const config = createLearningConfig();

  assertEquals(config, DEFAULT_LEARNING_CONFIG);
  assertNotStrictEquals(config, DEFAULT_LEARNING_CONFIG);
  assertNotStrictEquals(config.selection, DEFAULT_LEARNING_CONFIG.selection);
  assertNotStrictEquals(
    config.puzzleDefaults,
    DEFAULT_LEARNING_CONFIG.puzzleDefaults,
  );

  // 修改返回值不影响默认常量
  config.puzzleDefaults["added"] = 1;
  config.selection.includeDue = false;
  assertEquals(DEFAULT_LEARNING_CONFIG.puzzleDefaults, {});
  assertEquals(DEFAULT_LEARNING_CONFIG.selection.includeDue, true);
});

Deno.test("配置: createLearningConfig 覆盖算法/上限/默认值", () => {
  const config = createLearningConfig({
    algorithm: "NSP-0",
    scheduledNew: 12,
    puzzleDefaults: { theme: "dark" },
  });

  assertEquals(config.algorithm, "NSP-0");
  assertEquals(config.scheduledNew, 12);
  // selection.scheduledNew 由顶层同步派生
  assertEquals(config.selection.scheduledNew, 12);
  assertEquals(config.puzzleDefaults, { theme: "dark" });
  assertEquals(config.version, 1);
});

Deno.test("配置: createLearningConfig 逐字段合并 selection 开关", () => {
  const config = createLearningConfig({
    selection: { includeDue: false, includeNotDue: true },
  });

  assertEquals(config.selection.includeDue, false);
  assertEquals(config.selection.includeNotDue, true);
  assertEquals(config.selection.includeNew, true); // 缺省回落默认
  assertEquals(config.selection.scheduledNew, 35); // 派生自顶层
});

Deno.test("配置: createLearningConfig 非法覆盖立刻抛 ConfigError", () => {
  const negative = assertThrows(
    () => createLearningConfig({ scheduledNew: -1 }),
    ConfigError,
  );
  assertEquals(negative.path, "scheduledNew");
  assert(negative.message.startsWith("scheduledNew: "));

  assertEquals(
    assertThrows(
      () => createLearningConfig({ algorithm: "   " }),
      ConfigError,
    ).path,
    "algorithm",
  );

  assertEquals(
    assertThrows(
      () => createLearningConfig({ version: 2 as unknown as 1 }),
      ConfigError,
    ).path,
    "version",
  );

  assertEquals(
    assertThrows(
      () => createLearningConfig(invalidOverrides({ typo: true })),
      ConfigError,
    ).path,
    "typo",
  );

  // 根对象不是 JSON 对象
  assertEquals(
    assertThrows(
      () => createLearningConfig(null as unknown as LearningConfigOverrides),
      ConfigError,
    ).path,
    "",
  );
});

// ============================================================================
// parseLearningConfig：成功路径
// ============================================================================

Deno.test("配置: parseLearningConfig({}) 得到默认值且不与常量共享引用", () => {
  const config = parseLearningConfig({});

  assertEquals(config, DEFAULT_LEARNING_CONFIG);
  assertNotStrictEquals(config, DEFAULT_LEARNING_CONFIG);
  assertNotStrictEquals(
    config.puzzleDefaults,
    DEFAULT_LEARNING_CONFIG.puzzleDefaults,
  );
});

Deno.test("配置: parseLearningConfig 解析部分外部配置，缺省字段回落默认", () => {
  const config = parseLearningConfig({
    algorithm: "SM-15M",
    scheduledNew: 10,
    selection: { includeDue: false },
    puzzleDefaults: { ui: { locale: "zh", retries: 2 } },
  });

  assertEquals(config.version, 1);
  assertEquals(config.algorithm, "SM-15M");
  assertEquals(config.scheduledNew, 10);
  assertEquals(config.selection, {
    scheduledNew: 10,
    includeDue: false,
    includeNew: true,
    includeNotDue: false,
  });
  assertEquals(config.puzzleDefaults, {
    ui: { locale: "zh", retries: 2 },
  });
});

Deno.test("配置: 显式 undefined 字段视同缺省（方便传 Partial）", () => {
  const config = parseLearningConfig({
    algorithm: undefined,
    scheduledNew: undefined,
    selection: { includeDue: undefined },
    puzzleDefaults: undefined,
  });
  assertEquals(config, DEFAULT_LEARNING_CONFIG);
});

Deno.test("配置: selection.scheduledNew 是派生字段，以顶层为准", () => {
  const config = parseLearningConfig({
    scheduledNew: 7,
    selection: { scheduledNew: 99, includeNotDue: true },
  });

  assertEquals(config.scheduledNew, 7);
  assertEquals(config.selection.scheduledNew, 7);
  assertEquals(config.selection.includeNotDue, true);
});

Deno.test("配置: puzzleDefaults 深拷贝，输入/输出互不影响", () => {
  const input = {
    puzzleDefaults: { list: [{ name: "a" }], nested: { ok: true } },
  };
  const config = parseLearningConfig(input);

  // 改输入不影响结果
  input.puzzleDefaults.list[0].name = "changed";
  assertEquals(config.puzzleDefaults, {
    list: [{ name: "a" }],
    nested: { ok: true },
  });

  // 改结果不影响输入
  (config.puzzleDefaults["nested"] as Record<string, unknown>)["ok"] = false;
  assertEquals(
    (input.puzzleDefaults.nested as { ok: boolean }).ok,
    true,
  );
});

Deno.test("配置: JSON 序列化往返保持结构", () => {
  const config = parseLearningConfig({
    algorithm: "FSRS",
    scheduledNew: 3,
    selection: { includeNew: false, includeNotDue: true },
    puzzleDefaults: {
      list: [1, "two", null, true],
      nested: { deep: { value: 0.5 } },
    },
  });

  const roundtripped = parseLearningConfig(JSON.parse(JSON.stringify(config)));
  assertEquals(roundtripped, config);

  // 默认配置同样可往返
  assertEquals(
    parseLearningConfig(JSON.parse(JSON.stringify(DEFAULT_LEARNING_CONFIG))),
    DEFAULT_LEARNING_CONFIG,
  );
});

// ============================================================================
// parseLearningConfig：错误路径
// ============================================================================

Deno.test("配置: parseLearningConfig 拒绝非 JSON 对象输入", () => {
  for (const value of [null, 42, "config", true, [1, 2, 3], undefined]) {
    const error = assertThrows(
      () => parseLearningConfig(value),
      ConfigError,
      undefined,
      `输入 ${String(value)} 应该报错`,
    );
    assertEquals(error.path, "");
    assert(error.message.includes("学习配置必须是 JSON 对象"));
  }
});

Deno.test("配置: parseLearningConfig 拒绝未知顶层字段", () => {
  const error = assertThrows(
    () => parseLearningConfig({ algorithm: "SM-2", unknownField: 1 }),
    ConfigError,
  );
  assertEquals(error.path, "unknownField");
  assert(error.message.includes("未知的学习配置字段"));
});

Deno.test("配置: parseLearningConfig 校验 version 必须为 1", () => {
  for (const version of [2, 0, "1", null, true, 1.5]) {
    const error = assertThrows(
      () => parseLearningConfig({ version }),
      ConfigError,
      undefined,
      `version=${String(version)} 应该报错`,
    );
    assertEquals(error.path, "version");
    assert(error.message.includes("version"));
  }
});

Deno.test("配置: parseLearningConfig 校验 algorithm 非空", () => {
  for (const algorithm of ["", "   ", 42, null, true, []]) {
    const error = assertThrows(
      () => parseLearningConfig({ algorithm }),
      ConfigError,
      undefined,
      `algorithm=${String(algorithm)} 应该报错`,
    );
    assertEquals(error.path, "algorithm");
  }
});

Deno.test("配置: parseLearningConfig 校验 scheduledNew 为有限非负整数", () => {
  const invalid = [
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    "35",
    null,
  ];
  for (const scheduledNew of invalid) {
    const error = assertThrows(
      () => parseLearningConfig({ scheduledNew }),
      ConfigError,
      undefined,
      `scheduledNew=${String(scheduledNew)} 应该报错`,
    );
    assertEquals(error.path, "scheduledNew");
    assert(error.message.includes("有限非负整数"));
  }
});

Deno.test("配置: parseLearningConfig 校验 selection 结构", () => {
  for (const selection of ["x", null, [], 42]) {
    const error = assertThrows(
      () => parseLearningConfig({ selection }),
      ConfigError,
      undefined,
      `selection=${String(selection)} 应该报错`,
    );
    assertEquals(error.path, "selection");
  }

  assertEquals(
    assertThrows(
      () => parseLearningConfig({ selection: { foo: true } }),
      ConfigError,
    ).path,
    "selection.foo",
  );

  assertEquals(
    assertThrows(
      () => parseLearningConfig({ selection: { includeDue: "yes" } }),
      ConfigError,
    ).path,
    "selection.includeDue",
  );

  assertEquals(
    assertThrows(
      () => parseLearningConfig({ selection: { scheduledNew: -3 } }),
      ConfigError,
    ).path,
    "selection.scheduledNew",
  );
});

Deno.test("配置: parseLearningConfig 校验 puzzleDefaults 必须是合法 JSON", () => {
  for (const puzzleDefaults of [null, [1, 2], "text", 42]) {
    const error = assertThrows(
      () => parseLearningConfig({ puzzleDefaults }),
      ConfigError,
      undefined,
      `puzzleDefaults=${String(puzzleDefaults)} 应该报错`,
    );
    assertEquals(error.path, "puzzleDefaults");
  }

  const badNumber = assertThrows(
    () => parseLearningConfig({ puzzleDefaults: { score: Number.NaN } }),
    ConfigError,
  );
  assertEquals(badNumber.path, "puzzleDefaults.score");

  const badFunction = assertThrows(
    () =>
      parseLearningConfig({
        puzzleDefaults: { fn: () => 1 },
      }),
    ConfigError,
  );
  assertEquals(badFunction.path, "puzzleDefaults.fn");

  const badNested = assertThrows(
    () =>
      parseLearningConfig({
        puzzleDefaults: { list: [1, Number.POSITIVE_INFINITY] },
      }),
    ConfigError,
  );
  assertEquals(badNested.path, "puzzleDefaults.list[1]");
});

// ============================================================================
// mergeLearningConfig
// ============================================================================

Deno.test("配置: mergeLearningConfig 深合并 puzzleDefaults（覆盖优先）", () => {
  const base = parseLearningConfig({
    puzzleDefaults: {
      theme: "light",
      layout: { columns: 2, gap: 4 },
      list: [1, 2, 3],
    },
  });

  const merged = mergeLearningConfig(base, {
    puzzleDefaults: {
      layout: { gap: 8, border: true },
      list: [9],
      extra: null,
    },
  });

  assertEquals(merged.puzzleDefaults, {
    theme: "light",
    layout: { columns: 2, gap: 8, border: true },
    list: [9],
    extra: null,
  });
  // base 不被修改
  assertEquals(base.puzzleDefaults, {
    theme: "light",
    layout: { columns: 2, gap: 4 },
    list: [1, 2, 3],
  });
  assertNotStrictEquals(merged.puzzleDefaults, base.puzzleDefaults);
});

Deno.test("配置: mergeLearningConfig 覆盖顶层字段并同步 selection", () => {
  const base = createLearningConfig();
  const merged = mergeLearningConfig(base, {
    algorithm: "FSRS",
    scheduledNew: 7,
  });

  assertEquals(merged.algorithm, "FSRS");
  assertEquals(merged.scheduledNew, 7);
  assertEquals(merged.selection.scheduledNew, 7);
  assertEquals(base.algorithm, "SM-2"); // base 不变
  assertEquals(base.selection.scheduledNew, 35);
});

Deno.test("配置: mergeLearningConfig 逐字段合并 selection 开关", () => {
  const base = createLearningConfig();
  const merged = mergeLearningConfig(base, {
    selection: { includeNotDue: true },
  });

  assertEquals(merged.selection, {
    scheduledNew: 35,
    includeDue: true,
    includeNew: true,
    includeNotDue: true,
  });
  assertEquals(base.selection.includeNotDue, false);
});

Deno.test("配置: mergeLearningConfig 空覆盖返回深拷贝", () => {
  const base = parseLearningConfig({ puzzleDefaults: { a: { b: 1 } } });
  const merged = mergeLearningConfig(base, {});

  assertEquals(merged, base);
  assertNotStrictEquals(merged, base);
  assertNotStrictEquals(merged.selection, base.selection);
  assertNotStrictEquals(merged.puzzleDefaults, base.puzzleDefaults);
  assertNotStrictEquals(
    merged.puzzleDefaults["a"],
    base.puzzleDefaults["a"],
  );
});

Deno.test("配置: mergeLearningConfig 非法覆盖抛 ConfigError", () => {
  const base = createLearningConfig();

  assertEquals(
    assertThrows(
      () => mergeLearningConfig(base, invalidOverrides({ typo: 1 })),
      ConfigError,
    ).path,
    "typo",
  );

  assertEquals(
    assertThrows(
      () => mergeLearningConfig(base, { scheduledNew: -2 }),
      ConfigError,
    ).path,
    "scheduledNew",
  );

  assertEquals(
    assertThrows(
      () =>
        mergeLearningConfig(
          base,
          invalidOverrides({ puzzleDefaults: [1, 2] }),
        ),
      ConfigError,
    ).path,
    "puzzleDefaults",
  );
});

Deno.test("配置: mergeLearningConfig 接受派生字段陈旧的基础配置", () => {
  // 手工构造：顶层 9，selection 里仍是默认 35（派生字段未同步）
  const handcrafted: LearningConfig = {
    ...DEFAULT_LEARNING_CONFIG,
    scheduledNew: 9,
  };

  const merged = mergeLearningConfig(handcrafted, { algorithm: "NSP-0" });
  assertEquals(merged.scheduledNew, 9);
  assertEquals(merged.selection.scheduledNew, 9);
  assertEquals(merged.algorithm, "NSP-0");
});

// ============================================================================
// resolveSelectionOptions
// ============================================================================

Deno.test("配置: resolveSelectionOptions 以顶层 scheduledNew 为准且不改配置", () => {
  const config: LearningConfig = {
    ...DEFAULT_LEARNING_CONFIG,
    scheduledNew: 9,
  };

  const resolved = resolveSelectionOptions(config);
  assertEquals(resolved.scheduledNew, 9);
  assertEquals(resolved.includeDue, true);
  assertEquals(resolved.includeNew, true);
  assertEquals(resolved.includeNotDue, false);
  assertEquals(config.scheduledNew, 9); // 未修改
  assertStrictEquals(config.selection, DEFAULT_LEARNING_CONFIG.selection);
});

Deno.test("配置: merge 后响应式覆盖缺失开关", () => {
  const base = parseLearningConfig({ selection: { includeDue: false } });
  const merged = mergeLearningConfig(base, { scheduledNew: 4 });

  assertEquals(merged.scheduledNew, 4);
  assertEquals(merged.selection, {
    scheduledNew: 4,
    includeDue: false,
    includeNew: true,
    includeNotDue: false,
  });
  assertEquals(
    resolveSelectionOptions(merged),
    {
      scheduledNew: 4,
      includeDue: false,
      includeNew: true,
      includeNotDue: false,
    },
  );
});

Deno.test("配置: resolveSelectionOptions 可直接喂给 selectAtoms（端到端）", () => {
  const config = parseLearningConfig({
    scheduledNew: 2,
    selection: { includeNotDue: true },
  });
  const atoms: SelectableAtom[] = [
    { ident: "due", isActivated: () => true, isDue: () => true },
    { ident: "f0", isActivated: () => false, isDue: () => false },
    { ident: "nd", isActivated: () => true, isDue: () => false },
    { ident: "f1", isActivated: () => false, isDue: () => false },
    { ident: "f2", isActivated: () => false, isDue: () => false },
  ];

  const result = selectAtoms(atoms, resolveSelectionOptions(config));

  // due → 前 2 个 fresh → notDue
  assertEquals(result.selected.map((atom) => atom.ident), [
    "due",
    "f0",
    "f1",
    "nd",
  ]);
});
