/**
 * Puzzle IR 属性测试（固定 seed 的确定性随机）
 *
 * 随机生成**合法** IR 形状（16 种视图原语、可选枚举字段、auto/self 判分、随机
 * data/needs），验证 `puzzles/ir.ts` 的校验边界与参考前端：
 *
 * - `assertPuzzleInstance` 接受合法实例；JSON codec 往返后仍然接受且语义相等；
 * - `capabilities` 始终等于从 view 重新计算的原语集合；
 * - TUI 参考渲染器 `renderPuzzleFrame` 对任意合法实例 + 随机渲染状态不抛错，
 *   并且同一状态重复渲染结果一致（纯函数）；
 * - 随机注入非法节点字段 / 顶层字段 / grading 后，校验器必须抛 `PuzzleError`，
 *   不能静默接受（这是 UI 前端的信任边界）。
 *
 * 生成器见 `../testing/random.ts`；失败信息带 seed + 输入截断。
 *
 * @module
 */

import { assert, assertEquals, assertThrows } from "@std/assert";

import { jsonCodec, type JsonValue } from "../core/mod.ts";
import type { Rating } from "../models/particles/types.ts";
import {
  type ActionsViewNode,
  assertPuzzleInstance,
  type ChoiceOption,
  type ColumnViewNode,
  type GridViewNode,
  PUZZLE_IR_VERSION,
  PUZZLE_MATERIALIZER_VERSION,
  puzzleCapabilities,
  PuzzleError,
  type PuzzleGrading,
  type PuzzleInstance,
  type PuzzleInteraction,
  type PuzzleOutcome,
  type RevealViewNode,
  type RowViewNode,
  type SelfRateOption,
  type ViewNode,
} from "./ir.ts";
import {
  type ChoicesRenderState,
  collectViewComponents,
  renderPuzzleFrame,
  stripAnsi,
} from "./tui/render.ts";
import {
  assertJsonEquivalent,
  chance,
  createRng,
  describeJson,
  int,
  pick,
  randomArray,
  randomJsonObject,
  randomJsonValue,
  randomString,
  type Rng,
  shuffle,
} from "../testing/random.ts";

/** 固定 seed（各用例用偏移区分） */
const SEED = 0x1ab1_e5ee;

/** text.role 的合法取值（与 ir.ts 的 VIEW_ROLES 保持一致） */
const VIEW_ROLES = [
  "primary",
  "secondary",
  "annotation",
  "translation",
  "hint",
  "explanation",
  "muted",
] as const;

/** 布局间距 / 填空尺寸 */
const GAP_SIZES = ["sm", "md", "lg"] as const;

/** reveal 展开策略 */
const REVEAL_OPEN_MODES = ["manual", "auto", "after-submit"] as const;

/** Button tone */
const BUTTON_TONES = ["primary", "neutral"] as const;

/** self-rate option tone */
const SELF_RATE_TONES = ["success", "warning", "danger", "neutral"] as const;

/** 归一化规则 */
const NORMALIZE_RULES = ["trim", "collapse-whitespace", "lowercase"] as const;

/** 随机评分（0–5 整数） */
function randomRating(rng: Rng): Rating {
  return int(rng, 0, 5) as Rating;
}

/** 随机字符串数组 */
function randomStrings(
  rng: Rng,
  minLength: number,
  maxLength: number,
): string[] {
  const count = int(rng, minLength, maxLength);
  return randomArray(
    rng,
    count,
    (localRng) => randomString(localRng, { maxLength: 8 }),
  );
}

/** 随机选项对象（choices.options） */
function randomChoiceOption(rng: Rng): ChoiceOption {
  return {
    id: `option-${randomString(rng, { maxLength: 6 })}`,
    label: randomString(rng, { maxLength: 10 }),
    ...(chance(rng, 0.3) ? { disabled: chance(rng) } : {}),
  };
}

/** 随机自评选项 */
function randomSelfRateOption(rng: Rng): SelfRateOption {
  return {
    rating: randomRating(rng),
    label: randomString(rng, { maxLength: 10 }),
    ...(chance(rng, 0.4) ? { tone: pick(rng, SELF_RATE_TONES) } : {}),
    ...(chance(rng, 0.3) ? { shortcut: String(randomRating(rng)) } : {}),
  };
}

/** 生成子节点：深度越接近上限，容器越少（保证终止且渲染代价可控） */
function randomChildren(
  rng: Rng,
  depth: number,
  minLength = 0,
  maxLength = 3,
): ViewNode[] {
  const count = int(rng, minLength, maxLength);
  return randomArray(
    rng,
    count,
    (localRng) => randomViewNode(localRng, depth + 1),
  );
}

/** 随机生成一棵合法视图树 */
function randomViewNode(rng: Rng, depth: number): ViewNode {
  const leafTypes = [
    "text",
    "heading",
    "divider",
    "progress",
    "cloze",
    "choices",
    "input",
    "self-rate",
    "button",
    "annotation",
    "tags",
  ] as const;
  const nestedTypes = ["column", "row", "grid", "actions", "reveal"] as const;
  // 深度 2 之后只用叶子原语，控制树规模；容器节点允许空 children
  const type = depth < 2 && chance(rng, 0.5)
    ? pick(rng, nestedTypes)
    : pick(rng, leafTypes);

  switch (type) {
    case "text":
      return {
        type: "text",
        text: randomString(rng, { maxLength: 12 }),
        ...(chance(rng, 0.5) ? { role: pick(rng, VIEW_ROLES) } : {}),
      };
    case "heading":
      return {
        type: "heading",
        text: randomString(rng, { maxLength: 12 }),
        ...(chance(rng, 0.5) ? { level: int(rng, 1, 3) as 1 | 2 | 3 } : {}),
      };
    case "column":
      return {
        type: "column",
        children: randomChildren(rng, depth),
        ...(chance(rng, 0.5) ? { gap: pick(rng, GAP_SIZES) } : {}),
      };
    case "row":
      return {
        type: "row",
        children: randomChildren(rng, depth),
        ...(chance(rng, 0.5) ? { gap: pick(rng, GAP_SIZES) } : {}),
        ...(chance(rng, 0.4) ? { wrap: chance(rng) } : {}),
      };
    case "grid":
      return {
        type: "grid",
        columns: int(rng, 1, 6),
        children: randomChildren(rng, depth),
      };
    case "divider":
      return { type: "divider" };
    case "progress":
      return {
        type: "progress",
        current: int(rng, -20, 20) / 2,
        total: int(rng, -20, 20) / 2,
        ...(chance(rng, 0.4)
          ? { label: randomString(rng, { maxLength: 8 }) }
          : {}),
      };
    case "cloze": {
      const tokenCount = int(rng, 0, 4);
      const tokens = randomArray(rng, tokenCount, (localRng) => {
        if (chance(localRng, 0.6)) {
          return {
            type: "text" as const,
            text: randomString(localRng, { maxLength: 8 }),
          };
        }
        return {
          type: "blank" as const,
          id: randomString(localRng, { maxLength: 6 }),
          ...(chance(localRng, 0.4) ? { width: int(localRng, 1, 10) } : {}),
          ...(chance(localRng, 0.3)
            ? { placeholder: randomString(localRng, { maxLength: 6 }) }
            : {}),
        };
      });
      const blankCount = tokens.filter((token) => token.type === "blank")
        .length;
      // bank 只允许多空且每个空位恰好一个词（重复答案按次数保留）；
      // 单空题带 bank 是泄题，校验器会拒绝，所以生成器不造。
      const withBank = blankCount >= 2 && chance(rng, 0.5);
      return {
        type: "cloze",
        tokens,
        ...(chance(rng, 0.4)
          ? { label: randomString(rng, { maxLength: 8 }) }
          : {}),
        ...(chance(rng, 0.4) ? { size: pick(rng, GAP_SIZES) } : {}),
        ...(withBank
          ? {
            bank: randomArray(
              rng,
              blankCount,
              (localRng) =>
                randomString(localRng, { minLength: 1, maxLength: 6 }),
            ),
          }
          : {}),
      };
    }
    case "choices":
      return {
        type: "choices",
        slot: randomString(rng, { maxLength: 6 }),
        options: randomArray(rng, int(rng, 1, 3), randomChoiceOption),
        ...(chance(rng, 0.4)
          ? { label: randomString(rng, { maxLength: 8 }) }
          : {}),
        ...(chance(rng, 0.4) ? { multiple: chance(rng) } : {}),
      };
    case "input":
      return {
        type: "input",
        slot: randomString(rng, { maxLength: 6 }),
        ...(chance(rng, 0.4)
          ? { label: randomString(rng, { maxLength: 8 }) }
          : {}),
        ...(chance(rng, 0.3)
          ? { placeholder: randomString(rng, { maxLength: 8 }) }
          : {}),
        ...(chance(rng, 0.3) ? { multiline: chance(rng) } : {}),
        ...(chance(rng, 0.3) ? { maxLength: int(rng, 1, 100) } : {}),
      };
    case "self-rate":
      return {
        type: "self-rate",
        options: randomArray(rng, int(rng, 1, 4), randomSelfRateOption),
        ...(chance(rng, 0.4)
          ? { label: randomString(rng, { maxLength: 8 }) }
          : {}),
      };
    case "reveal":
      return {
        type: "reveal",
        label: randomString(rng, { maxLength: 8 }),
        children: randomChildren(rng, depth),
        ...(chance(rng, 0.5) ? { open: pick(rng, REVEAL_OPEN_MODES) } : {}),
      };
    case "actions":
      return {
        type: "actions",
        children: randomChildren(rng, depth),
      };
    case "button":
      return {
        type: "button",
        action: chance(rng) ? "submit" : "reset",
        label: randomString(rng, { maxLength: 8 }),
        ...(chance(rng, 0.4) ? { tone: pick(rng, BUTTON_TONES) } : {}),
      };
    case "annotation":
    case "tags":
      return {
        type,
        items: randomStrings(rng, 0, 4),
        ...(chance(rng, 0.4)
          ? { label: randomString(rng, { maxLength: 8 }) }
          : {}),
      };
  }
}

/** 随机生成合法 grading（auto / self 各半） */
function randomGrading(rng: Rng): PuzzleGrading {
  if (chance(rng, 0.5)) return { mode: "self" };
  const slots = int(rng, 0, 3);
  const expected: Record<string, string | string[]> = {};
  for (let index = 0; index < slots; index += 1) {
    expected[`slot-${index}`] = chance(rng, 0.5)
      ? randomString(rng, { maxLength: 8 })
      : randomStrings(rng, 0, 3);
  }
  const normalize = chance(rng, 0.5)
    ? shuffle(rng, NORMALIZE_RULES).slice(
      0,
      int(rng, 1, NORMALIZE_RULES.length),
    )
    : undefined;
  return {
    mode: "auto",
    expected,
    rating: {
      correct: randomRating(rng),
      wrong: randomRating(rng),
    },
    ...(normalize !== undefined ? { normalize } : {}),
  };
}

/** 随机生成合法 PuzzleInstance */
function randomPuzzleInstance(rng: Rng): PuzzleInstance {
  const view = randomViewNode(rng, 0);
  return {
    irVersion: PUZZLE_IR_VERSION,
    materializerVersion: PUZZLE_MATERIALIZER_VERSION,
    id: `id-${randomString(rng, { maxLength: 8 })}`,
    kind: `kind-${randomString(rng, { maxLength: 8 })}`,
    seed: `seed-${randomString(rng, { maxLength: 8 })}`,
    needs: randomArray(rng, int(rng, 0, 3), (localRng) => ({
      path: randomString(localRng, { maxLength: 12 }),
      value: randomJsonValue(localRng, { maxDepth: 2 }),
    })),
    data: randomJsonObject(rng, { maxDepth: 2 }),
    view,
    grading: randomGrading(rng),
    capabilities: puzzleCapabilities(view),
  };
}

/** 带 children 的容器节点（遍历 / 变异用） */
type ContainerNode =
  | ColumnViewNode
  | RowViewNode
  | GridViewNode
  | ActionsViewNode
  | RevealViewNode;

/** 是否是带 children 的容器节点 */
function isContainerNode(node: ViewNode): node is ContainerNode {
  return node.type === "column" || node.type === "row" ||
    node.type === "grid" || node.type === "actions" ||
    node.type === "reveal";
}

/** 收集视图树里的全部节点（先序） */
function collectNodes(node: ViewNode, out: ViewNode[]): void {
  out.push(node);
  if (!isContainerNode(node)) return;
  for (const child of node.children) collectNodes(child, out);
}

/** 注入到一个随机节点上的"确定非法"变体 */
function invalidNodeVariant(rng: Rng, node: ViewNode): unknown {
  const generic: unknown[] = [
    { type: "sparkline", text: "x" },
    { type: "text " },
    {},
  ];
  switch (node.type) {
    case "text":
      return pick(rng, [
        ...generic,
        { type: "text" },
        { type: "text", text: 42 },
        { type: "text", text: "x", role: "fancy" },
      ]);
    case "heading":
      return pick(rng, [
        ...generic,
        { type: "heading" },
        { type: "heading", text: "x", level: 9 },
        { type: "heading", text: "x", level: 0 },
        { type: "heading", text: "x", level: "1" },
      ]);
    case "column":
      return pick(rng, [
        ...generic,
        { type: "column" },
        { type: "column", children: 42 },
        { type: "column", children: [], gap: "xl" },
      ]);
    case "row":
      return pick(rng, [
        ...generic,
        { type: "row" },
        { type: "row", children: [], gap: "tiny" },
        { type: "row", children: [], wrap: "yes" },
      ]);
    case "grid":
      return pick(rng, [
        ...generic,
        { type: "grid", columns: 0, children: [] },
        { type: "grid", columns: 1.5, children: [] },
        { type: "grid", columns: 2 },
      ]);
    case "divider":
      // divider 没有必填字段，只能靠未知类型 / 非法 type 拒绝
      return pick(rng, [
        ...generic,
        { type: "divider!" },
        { type: "Divider" },
      ]);
    case "progress":
      return pick(rng, [
        ...generic,
        { type: "progress", current: "1", total: 2 },
        { type: "progress", current: 1, total: Number.NaN },
        { type: "progress", current: 1 },
        { type: "progress", current: 1, total: 2, label: 3 },
      ]);
    case "cloze":
      return pick(rng, [
        ...generic,
        { type: "cloze", tokens: "x" },
        { type: "cloze", tokens: [{ type: "nope" }] },
        { type: "cloze", tokens: [{ type: "text", text: 1 }] },
        { type: "cloze", tokens: [{ type: "blank", id: "b", width: 0 }] },
        { type: "cloze", tokens: [], size: "xl" },
        { type: "cloze", tokens: [], label: 3 },
        { type: "cloze", tokens: [], bank: [1] },
      ]);
    case "choices":
      return pick(rng, [
        ...generic,
        { type: "choices", slot: "s", options: [] },
        { type: "choices", options: [{ id: "a", label: "x" }] },
        { type: "choices", slot: 1, options: [{ id: "a", label: "x" }] },
        { type: "choices", slot: "s", options: [{ id: "a" }] },
        {
          type: "choices",
          slot: "s",
          multiple: "yes",
          options: [{ id: "a", label: "x" }],
        },
        {
          type: "choices",
          slot: "s",
          options: [{ id: "a", label: "x", disabled: "no" }],
        },
      ]);
    case "input":
      return pick(rng, [
        ...generic,
        { type: "input" },
        { type: "input", slot: 1 },
        { type: "input", slot: "s", multiline: "y" },
        { type: "input", slot: "s", maxLength: 0 },
        { type: "input", slot: "s", placeholder: 3 },
      ]);
    case "self-rate":
      return pick(rng, [
        ...generic,
        { type: "self-rate", options: [] },
        { type: "self-rate" },
        { type: "self-rate", options: [{ rating: 6, label: "x" }] },
        { type: "self-rate", options: [{ rating: 5 }] },
        {
          type: "self-rate",
          options: [{ rating: 5, label: "x", tone: "loud" }],
        },
        {
          type: "self-rate",
          options: [{ rating: 5, label: "x", shortcut: 5 }],
        },
      ]);
    case "reveal":
      return pick(rng, [
        ...generic,
        { type: "reveal", label: "x" },
        { type: "reveal", children: [] },
        { type: "reveal", label: "x", children: 42 },
        { type: "reveal", label: "x", children: [], open: "always" },
      ]);
    case "actions":
      return pick(rng, [
        ...generic,
        { type: "actions" },
        { type: "actions", children: "x" },
      ]);
    case "button":
      return pick(rng, [
        ...generic,
        { type: "button", action: "go", label: "x" },
        { type: "button", action: "submit" },
        { type: "button", action: "submit", label: "x", tone: "loud" },
      ]);
    case "annotation":
      return pick(rng, [
        ...generic,
        { type: "annotation" },
        { type: "annotation", items: [1] },
        { type: "annotation", items: [], label: 1 },
      ]);
    case "tags":
      return pick(rng, [
        ...generic,
        { type: "tags" },
        { type: "tags", items: "x" },
        { type: "tags", items: [], label: 1 },
      ]);
  }
}

/** 把第 target 个节点（先序）替换成非法变体，其他节点原样保留 */
function mutateNodeAt(
  node: ViewNode,
  target: number,
  cursor: { value: number },
  rng: Rng,
): unknown {
  const index = cursor.value;
  cursor.value += 1;
  if (index === target) return invalidNodeVariant(rng, node);
  if (!isContainerNode(node)) return node;
  const children = node.children.map((child) =>
    mutateNodeAt(child, target, cursor, rng) as ViewNode
  );
  return { ...node, children } as ViewNode;
}

/** 随机挑一个节点注入非法字段 */
function mutateRandomNode(rng: Rng, view: ViewNode): unknown {
  const nodes: ViewNode[] = [];
  collectNodes(view, nodes);
  const target = int(rng, 0, nodes.length - 1);
  return mutateNodeAt(view, target, { value: 0 }, rng);
}

/** 随机渲染状态（含 feedback 阶段的 outcome / interaction） */
function randomRenderState(rng: Rng, instance: PuzzleInstance) {
  const components = collectViewComponents(instance.view);
  const phase = pick(rng, ["input", "feedback", "aborted"] as const);
  const values = new Map<string, string>();
  const choices = new Map<string, ChoicesRenderState>();
  const ratings = new Map<number, number>();
  for (const component of components) {
    if (component.kind === "input" || component.kind === "blank") {
      if (chance(rng, 0.7)) {
        values.set(component.slot, randomString(rng, { maxLength: 10 }));
      }
    } else if (component.kind === "choices") {
      const selected = new Set<string>();
      for (const option of component.options) {
        if (chance(rng, 0.3)) selected.add(option.id);
      }
      choices.set(component.slot, {
        active: int(rng, -2, component.options.length + 2),
        selected,
      });
    } else {
      ratings.set(int(rng, -2, components.length + 2), int(rng, -1, 6));
    }
  }

  let outcome: PuzzleOutcome | undefined;
  let interaction: PuzzleInteraction | undefined;
  if (phase !== "input") {
    const rating = randomRating(rng);
    if (instance.grading.mode === "self") {
      outcome = { correct: null, rating };
      interaction = { mode: "self", rating };
    } else {
      const actual: Record<string, string | string[]> = {};
      const details: Record<string, boolean> = {};
      for (
        const [slot, expected] of Object.entries(instance.grading.expected)
      ) {
        actual[slot] = Array.isArray(expected)
          ? [randomString(rng, { maxLength: 8 })]
          : randomString(rng, { maxLength: 8 });
        details[slot] = chance(rng);
      }
      outcome = { correct: chance(rng), rating, details };
      interaction = { mode: "auto", values: actual };
    }
  }

  return {
    ...(chance(rng, 0.5)
      ? { title: randomString(rng, { maxLength: 12 }) }
      : {}),
    width: int(rng, -5, 140),
    color: chance(rng),
    phase,
    focusIndex: int(rng, -3, components.length + 2),
    values,
    choices,
    ratings,
    ...(chance(rng, 0.5) ? { revealOverride: chance(rng) } : {}),
    ...(chance(rng, 0.3)
      ? { warning: randomString(rng, { maxLength: 12 }) }
      : {}),
    ...(outcome !== undefined ? { outcome } : {}),
    ...(interaction !== undefined ? { interaction } : {}),
  };
}

Deno.test("IR 属性: 随机合法实例通过校验，JSON 编解码后仍合法且语义相等", () => {
  const rng = createRng(SEED);
  // 覆盖度自检：300 例里必须真的出现全部 16 种视图原语
  const covered = new Set<string>();
  for (let example = 0; example < 300; example += 1) {
    const instance = randomPuzzleInstance(rng);
    const label = `seed=0x${SEED.toString(16)} 第 ${example} 例 view=${
      describeJson(instance.view as unknown as JsonValue).slice(0, 200)
    }`;

    // 1. 随机合法形状必须被接受（不能误伤）
    assertPuzzleInstance(instance);
    // 2. capabilities 必须由 view 重新计算得到
    assertEquals(
      instance.capabilities,
      puzzleCapabilities(instance.view),
      `${label} capabilities`,
    );

    // 3. IR 是纯 JsonValue：走 codec 往返后仍合法且语义相等
    const decoded = jsonCodec.decode(
      jsonCodec.encode(instance as unknown as JsonValue),
    ) as unknown as PuzzleInstance;
    assertPuzzleInstance(decoded);
    assertJsonEquivalent(
      decoded as unknown as JsonValue,
      instance as unknown as JsonValue,
      `${label} JSON 往返不一致`,
    );
    for (const capability of instance.capabilities) covered.add(capability);
  }
  assertEquals(
    covered.size,
    16,
    `随机生成器只覆盖了 ${covered.size} 种视图原语`,
  );
});

Deno.test("IR 属性: TUI 渲染随机合法实例与随机状态不抛错且确定性", () => {
  const rng = createRng(SEED + 1);
  for (let example = 0; example < 250; example += 1) {
    const instance = randomPuzzleInstance(rng);
    const state = randomRenderState(rng, instance);
    const label = `seed=0x${
      SEED.toString(16)
    } 第 ${example} 例 phase=${state.phase} width=${state.width}`;

    // 组件提取与渲染都不能抛错
    const components = collectViewComponents(instance.view, {
      phase: state.phase,
      revealOverride: state.revealOverride,
    });
    for (const component of components) {
      assert(typeof component.kind === "string", `${label} 组件 kind 非法`);
    }
    const frame = renderPuzzleFrame(instance, state);
    assert(typeof frame === "string", `${label} 渲染结果必须是字符串`);
    // 纯函数：同一实例 + 同一状态重复渲染结果一致
    assertEquals(
      renderPuzzleFrame(instance, state),
      frame,
      `${label} 渲染不确定`,
    );
    // 去 ANSI 后可读文本正常（允许空行，不允许 undefined 之类的占位）
    const visible = stripAnsi(frame);
    assert(typeof visible === "string");
    assert(!visible.includes("undefined"), `${label} 输出出现 undefined`);
  }
});

Deno.test("IR 属性: 随机注入非法节点字段必须被拒绝", () => {
  const rng = createRng(SEED + 2);
  for (let example = 0; example < 300; example += 1) {
    const instance = randomPuzzleInstance(rng);
    const mutatedView = mutateRandomNode(rng, instance.view);
    const candidate = { ...instance, view: mutatedView };
    const label = `seed=0x${SEED.toString(16)} 第 ${example} 例 非法节点=${
      describeJson(mutatedView as JsonValue).slice(0, 200)
    }`;
    assertThrows(
      () => assertPuzzleInstance(candidate),
      PuzzleError,
      undefined,
      `${label} 非法视图没有被拒绝`,
    );
  }
});

Deno.test("IR 属性: 随机注入非法顶层字段 / grading 必须被拒绝", () => {
  const rng = createRng(SEED + 3);
  for (let example = 0; example < 250; example += 1) {
    const instance = randomPuzzleInstance(rng);
    const invalidMutations: Array<() => unknown> = [
      () => ({ ...instance, irVersion: 2 }),
      () => ({ ...instance, irVersion: "1" }),
      () => {
        const missingMaterializer: Record<string, unknown> = { ...instance };
        delete missingMaterializer["materializerVersion"];
        return missingMaterializer;
      },
      () => ({ ...instance, materializerVersion: 1 }),
      () => ({ ...instance, materializerVersion: "2" }),
      () => ({ ...instance, id: "" }),
      () => ({ ...instance, id: 42 }),
      () => ({ ...instance, kind: null }),
      () => ({ ...instance, seed: "" }),
      () => ({ ...instance, needs: "x" }),
      () => ({ ...instance, needs: [{ path: "a" }] }),
      () => ({ ...instance, needs: [{ value: 1 }] }),
      () => ({ ...instance, data: [] }),
      () => ({ ...instance, data: null }),
      () => ({ ...instance, data: "x" }),
      () => ({ ...instance, view: "not-a-node" }),
      () => ({ ...instance, view: {} }),
      () => ({ ...instance, capabilities: [] }),
      () => ({
        ...instance,
        capabilities: [...instance.capabilities, "divider"],
      }),
      () => ({ ...instance, grading: { mode: "bogus" } }),
      () => ({ ...instance, grading: { mode: "auto" } }),
      () => ({
        ...instance,
        grading: {
          mode: "auto",
          expected: {},
          rating: { correct: 6, wrong: 0 },
        },
      }),
      () => ({
        ...instance,
        grading: {
          mode: "auto",
          expected: { slot: 1 },
          rating: { correct: 4, wrong: 2 },
        },
      }),
      () => ({
        ...instance,
        grading: {
          mode: "auto",
          expected: {},
          rating: { correct: 4, wrong: 2 },
          normalize: ["bogus"],
        },
      }),
    ];
    const candidate = pick(rng, invalidMutations)();
    const label = `seed=0x${SEED.toString(16)} 第 ${example} 例 候选=${
      describeJson(candidate as JsonValue).slice(0, 200)
    }`;
    assertThrows(
      () => assertPuzzleInstance(candidate),
      PuzzleError,
      undefined,
      `${label} 非法实例没有被拒绝`,
    );
  }
});
