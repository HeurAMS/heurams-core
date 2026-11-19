/**
 * 谜题 IR v1
 *
 * 这是 core 与 UI 前端之间唯一的契约：
 *
 * - Lisp / legacy 定义在宿主侧被**物化**（materialize）成 {@link PuzzleInstance}；
 * - UI 只解析 IR：画 `view`、收集用户输入（`PuzzleInteraction`）、展示判分结果；
 * - UI 不执行 Lisp、不读取 payload/algodata、不决定 rating 策略；
 * - IR 是纯 `JsonValue`，可进快照/缓存/跨端传输。
 *
 * 设计边界：
 *
 * - `view` 是一棵**抽象组件树**（column/text/cloze/choices/...），不是 HTML/CSS；
 *   新题型只要组合已有原语，无需更新前端；新增原语才需要 IR 版本升级 + 前端支持。
 * - `grading` 是声明式判分规格；core 提供 `gradePuzzle()` 作为权威判分，
 *   前端也可以按同一份规格做即时反馈（规格足够简单，不包含 Lisp）。
 * - `needs` 记录物化时实际读取的数据路径与值，供缓存/诊断/隐私审查使用。
 *
 * @module
 */

import type { JsonObject, JsonValue } from "../core/mod.ts";
import type { Rating } from "../models/particles/types.ts";

/** IR 版本；任何不兼容的字段/语义变化都必须 bump */
export const PUZZLE_IR_VERSION = 1 as const;

/**
 * 题面物化器版本（整数；物化语义变化时 +1）
 *
 * 与 `irVersion` 分工不同：
 *
 * - `irVersion` 约束**视图/判分契约的形状**（前端要支持的原语/字段）；
 * - `materializerVersion` 约束**同一份形状的语义**（挖空策略、bank 生成规则等）。
 *
 * 历史：
 *
 * - 1（隐式，无字段）：旧物化器。单空 cloze 也生成 bank；前端没有统一的
 *   bank 占用语义，各方自行处理。
 * - 2：单空 cloze 不再生成 bank（回退文本输入，避免"唯一候选=泄题"）；
 *   bank 只在多空时生成，等于各空答案词的**多重集合**（重复答案保留多份）；
 *   前端占用按"值的使用次数"判定（见 `bank.ts`）。该版本号与 KiriMemo 旧本地
 *   常量 `kCorePuzzleBankVersion=2` 的语义对齐，宿主不再自造版本号。
 *
 * 冻结题面（`MachineSnapshot.position.puzzle` / 宿主存档）带旧版本时必须
 * **重建**而不是继续渲染：`assertPuzzleInstance()` 拒绝非当前版本；
 * `LearningMachine.fromSnapshot()` 会按 `(seed, 题 id)` 确定性重建。
 */
export const PUZZLE_MATERIALIZER_VERSION = 2 as const;

/** repo/puzzles/*.lisp 里的一份谜题源 */
export type PuzzleSource = {
  /** 谜题名（通常是文件名去掉 .lisp） */
  name: string;
  source: string;
};

/** 一个已解析的数据依赖 */
export type PuzzleNeed = {
  /** 数据路径，如 `payload.content` / `default.cloze.min_denominator` */
  path: string;
  /** 物化时读取到的值 */
  value: JsonValue;
};

/** 文本语义角色（前端负责映射成具体排版） */
export type ViewRole =
  | "primary"
  | "secondary"
  | "annotation"
  | "translation"
  | "hint"
  | "explanation"
  | "muted";

/** 文本节点 */
export type TextViewNode = {
  type: "text";
  text: string;
  role?: ViewRole;
};

/** 标题节点 */
export type HeadingViewNode = {
  type: "heading";
  text: string;
  level?: 1 | 2 | 3;
};

/** 竖排容器 */
export type ColumnViewNode = {
  type: "column";
  children: ViewNode[];
  gap?: "sm" | "md" | "lg";
};

/** 横排容器 */
export type RowViewNode = {
  type: "row";
  children: ViewNode[];
  gap?: "sm" | "md" | "lg";
  wrap?: boolean;
};

/** 网格容器 */
export type GridViewNode = {
  type: "grid";
  columns: number;
  children: ViewNode[];
};

/** 分割线 */
export type DividerViewNode = { type: "divider" };

/** 进度条（可选；也可由前端自己画全局进度） */
export type ProgressViewNode = {
  type: "progress";
  current: number;
  total: number;
  label?: string;
};

/**
 * 词库点选所需的最少空位数
 *
 * 单空题若给 bank，唯一候选就是答案（点即答对），因此物化器只在多空时生成
 * bank，前端也只对 `bank.length >= CLOZE_BANK_MIN_BLANKS` 的 cloze 渲染点选。
 */
export const CLOZE_BANK_MIN_BLANKS = 2 as const;

/** 填空 token */
export type ClozeToken =
  | { type: "text"; text: string }
  | {
    type: "blank";
    /** 前端提交时使用的 slot id */
    id: string;
    /** 可选视觉宽度（字符数） */
    width?: number;
    placeholder?: string;
  };

/** 填空题 */
export type ClozeViewNode = {
  type: "cloze";
  tokens: ClozeToken[];
  label?: string;
  size?: "sm" | "md" | "lg";
  /**
   * 选词填空的词库（可选）。**产品语义（materializerVersion >= 2）**：
   *
   * - 只有**多空** cloze（空位 >= {@link CLOZE_BANK_MIN_BLANKS}）才允许带 bank；
   *   单空 cloze 的 bank 会退化成"唯一候选=答案"，物化器**不生成** bank，
   *   前端必须回退为文本输入；
   * - bank 是**各空答案词的多重集合**：每个空位恰好对应一个词，重复答案会出现
   *   多次（例如两个空都填 "hablo" → bank 里有 2 个 "hablo"），**不含干扰词**；
   * - 词序由题目 seed 确定性打乱；bank 有重复词是正常语义，不是数据错误；
   * - 前端做"选词填空"占用判断时**按值的使用次数**而不是下标（见
   *   `bank.ts`：已用次数 < 词库中该值的次数才可选）；不渲染 bank 的前端
   *   统一回退文本输入。
   *
   * 旧 IR（materializerVersion < 2）可能带单空 bank；按契约应重建题面。
   */
  bank?: string[];
};

/** 选项 */
export type ChoiceOption = {
  /** 选项 id（判分期望里也用这个 id） */
  id: string;
  label: string;
  disabled?: boolean;
};

/** 选择题（单选/多选） */
export type ChoicesViewNode = {
  type: "choices";
  /** 用户选择会写进 interaction.values[slot] */
  slot: string;
  options: ChoiceOption[];
  label?: string;
  multiple?: boolean;
};

/** 文本输入 */
export type InputViewNode = {
  type: "input";
  /** 用户输入会写进 interaction.values[slot] */
  slot: string;
  label?: string;
  placeholder?: string;
  multiline?: boolean;
  maxLength?: number;
};

/** 自我评分选项 */
export type SelfRateOption = {
  rating: Rating;
  label: string;
  tone?: "success" | "warning" | "danger" | "neutral";
  /** 可选键盘快捷键，如 "5" */
  shortcut?: string;
};

/** 自我评分（recognition 等） */
export type SelfRateViewNode = {
  type: "self-rate";
  options: SelfRateOption[];
  label?: string;
};

/** 可折叠区域（提示/答案/解释） */
export type RevealViewNode = {
  type: "reveal";
  label: string;
  children: ViewNode[];
  /** auto 在判分后自动展开；manual 由用户点击 */
  open?: "manual" | "auto" | "after-submit";
};

/** 操作区 */
export type ActionsViewNode = {
  type: "actions";
  children: ViewNode[];
};

/** 按钮 */
export type ButtonViewNode = {
  type: "button";
  action: "submit" | "reset";
  label: string;
  tone?: "primary" | "neutral";
};

/** 注释/笔记列表 */
export type AnnotationViewNode = {
  type: "annotation";
  items: string[];
  label?: string;
};

/** 标签列表（如 recognition 的 top_dim） */
export type TagsViewNode = {
  type: "tags";
  items: string[];
  label?: string;
};

/** 通用视图节点 */
export type ViewNode =
  | TextViewNode
  | HeadingViewNode
  | ColumnViewNode
  | RowViewNode
  | GridViewNode
  | DividerViewNode
  | ProgressViewNode
  | ClozeViewNode
  | ChoicesViewNode
  | InputViewNode
  | SelfRateViewNode
  | RevealViewNode
  | ActionsViewNode
  | ButtonViewNode
  | AnnotationViewNode
  | TagsViewNode;

/** 视图节点类型（= 前端需要支持的原语名） */
export type ViewNodeType = ViewNode["type"];

/** 自动判分的归一化规则（按顺序应用） */
export type NormalizeRule = "trim" | "collapse-whitespace" | "lowercase";

/** 自动判分：expected 的每个 slot 都必须匹配 */
export type AutoPuzzleGrading = {
  mode: "auto";
  /** slot → 正确答案（字符串数组表示集合匹配，顺序无关） */
  expected: Record<string, string | string[]>;
  normalize?: NormalizeRule[];
  rating: {
    /** 全对时的 rating（经典填空/选择为 4） */
    correct: Rating;
    /** 有错时的 rating（经典填空/选择为 2） */
    wrong: Rating;
  };
};

/** 自评：rating 直接来自用户选择 */
export type SelfPuzzleGrading = {
  mode: "self";
};

/** 判分规格 */
export type PuzzleGrading = AutoPuzzleGrading | SelfPuzzleGrading;

/** 用户交互结果（前端返回给 core） */
export type PuzzleInteraction =
  | {
    mode: "auto";
    /** slot → 用户输入/选择（选项用 option id） */
    values: Record<string, string | string[]>;
  }
  | {
    mode: "self";
    rating: Rating;
  };

/** 判分结果 */
export type PuzzleOutcome = {
  /** auto: 是否全对；self: null */
  correct: boolean | null;
  /** 最终 rating（core 的唯一权威） */
  rating: Rating;
  /** auto: 每个 slot 是否正确 */
  details?: Record<string, boolean>;
};

/** 谜题实例（UI 消费的唯一形态） */
export type PuzzleInstance = {
  irVersion: typeof PUZZLE_IR_VERSION;
  /**
   * 题面物化器版本（语义版本；见 {@link PUZZLE_MATERIALIZER_VERSION}）
   *
   * 宿主/存档恢复时用它判断冻结题面是否还能继续渲染：不是当前版本就重建。
   * 缺失（旧存档）按 1 处理——必须重建。
   */
  materializerVersion: typeof PUZZLE_MATERIALIZER_VERSION;
  /** 稳定 id：atom ident + 阶段/序号，便于日志与快照 */
  id: string;
  /** 谜题名/来源（legacy 用 __origin__，Lisp 用文件名） */
  kind: string;
  /** 随机种子（可复现） */
  seed: string;
  needs: PuzzleNeed[];
  data: JsonObject;
  view: ViewNode;
  grading: PuzzleGrading;
  /** 视图用到的原语集合（= ViewNodeType 去重排序） */
  capabilities: ViewNodeType[];
};

/** 宿主侧物化产物（还没补 id/seed/needs/capabilities） */
export type PuzzleDraft = {
  view: ViewNode;
  grading: PuzzleGrading;
  data?: JsonObject;
};

/** 谜题层错误 */
export class PuzzleError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "PuzzleError";
  }
}

/** recognition 的默认自评选项（经典 0–5 文案） */
export const DEFAULT_SELF_RATE_OPTIONS: SelfRateOption[] = [
  { rating: 5, label: "完美回想", tone: "success", shortcut: "5" },
  { rating: 4, label: "犹豫后正确", tone: "success", shortcut: "4" },
  { rating: 3, label: "困难地正确", tone: "warning", shortcut: "3" },
  { rating: 2, label: "错误但熟悉", tone: "warning", shortcut: "2" },
  { rating: 1, label: "错误且不熟", tone: "danger", shortcut: "1" },
  { rating: 0, label: "完全空白", tone: "danger", shortcut: "0" },
];

// ============================================================================
// 校验
// ============================================================================

/** 校验任意值是否为合法 PuzzleInstance（解码/恢复边界使用） */
export function assertPuzzleInstance(
  value: unknown,
): asserts value is PuzzleInstance {
  if (!isPlainObject(value)) throw new PuzzleError("PuzzleInstance 必须是对象");
  if (value["irVersion"] !== PUZZLE_IR_VERSION) {
    throw new PuzzleError(
      `不支持的谜题 IR 版本: ${String(value["irVersion"])}（期望 ${
        String(PUZZLE_IR_VERSION)
      }）`,
    );
  }
  const materializerVersion = value["materializerVersion"];
  if (
    materializerVersion !== undefined &&
    materializerVersion !== PUZZLE_MATERIALIZER_VERSION
  ) {
    throw new PuzzleError(
      `谜题题面物化版本过旧: ${String(materializerVersion)}（当前 ${
        String(PUZZLE_MATERIALIZER_VERSION)
      }）；冻结题面需要按 (seed, 题 id) 重建`,
    );
  }
  if (materializerVersion === undefined) {
    throw new PuzzleError(
      `PuzzleInstance.materializerVersion 缺失（旧题面，当前 ${
        String(PUZZLE_MATERIALIZER_VERSION)
      }）：调用方应先按 (seed, 题 id) 重建，再校验`,
    );
  }
  for (const key of ["id", "kind", "seed"] as const) {
    if (typeof value[key] !== "string" || value[key].length === 0) {
      throw new PuzzleError(`PuzzleInstance.${key} 必须是非空字符串`);
    }
  }

  const needs = value["needs"];
  if (!Array.isArray(needs)) {
    throw new PuzzleError("PuzzleInstance.needs 必须是数组");
  }
  for (const [index, need] of needs.entries()) {
    if (!isPlainObject(need) || typeof need["path"] !== "string") {
      throw new PuzzleError(`needs[${index}] 必须有字符串 path`);
    }
    // value 由 JSON 解码而来；这里只做存在性检查
    if (!("value" in need)) {
      throw new PuzzleError(`needs[${index}] 缺少 value`);
    }
  }

  if (!isPlainObject(value["data"])) {
    throw new PuzzleError("PuzzleInstance.data 必须是对象");
  }
  assertViewNode(value["view"], "view");
  assertGrading(value["grading"]);

  const capabilities = value["capabilities"];
  if (!Array.isArray(capabilities) || !capabilities.every(isViewNodeType)) {
    throw new PuzzleError("PuzzleInstance.capabilities 必须是原语名数组");
  }
  const expected = puzzleCapabilities(value["view"] as ViewNode);
  if (
    capabilities.length !== expected.length ||
    capabilities.some((name, index) => name !== expected[index])
  ) {
    throw new PuzzleError(
      `capabilities 与 view 不一致: ${capabilities.join(",")} vs ${
        expected.join(",")
      }`,
    );
  }
}

/** 计算一棵视图树用到的原语（去重并按固定顺序） */
export function puzzleCapabilities(view: ViewNode): ViewNodeType[] {
  const found = new Set<ViewNodeType>();
  collectCapabilities(view, found);
  return VIEW_NODE_TYPES.filter((type) => found.has(type));
}

function collectCapabilities(
  node: ViewNode,
  found: Set<ViewNodeType>,
): void {
  found.add(node.type);
  switch (node.type) {
    case "column":
    case "row":
    case "grid":
    case "actions":
    case "reveal":
      for (const child of node.children) collectCapabilities(child, found);
      break;
    default:
      break;
  }
}

const VIEW_NODE_TYPES: readonly ViewNodeType[] = [
  "annotation",
  "actions",
  "button",
  "choices",
  "cloze",
  "column",
  "divider",
  "grid",
  "heading",
  "input",
  "progress",
  "reveal",
  "row",
  "self-rate",
  "tags",
  "text",
];

/** text.role 的合法取值（与 {@link ViewRole} 保持一致） */
const VIEW_ROLES: readonly ViewRole[] = [
  "primary",
  "secondary",
  "annotation",
  "translation",
  "hint",
  "explanation",
  "muted",
];

/** 布局间距 / 填空尺寸的合法取值 */
const GAP_SIZES = ["sm", "md", "lg"] as const;

/** reveal 展开策略的合法取值 */
const REVEAL_OPEN_MODES = ["manual", "auto", "after-submit"] as const;

/** button.tone 的合法取值 */
const BUTTON_TONES = ["primary", "neutral"] as const;

/** self-rate option.tone 的合法取值 */
const SELF_RATE_TONES = ["success", "warning", "danger", "neutral"] as const;

function assertViewNode(value: unknown, path: string): void {
  if (!isPlainObject(value) || typeof value["type"] !== "string") {
    throw new PuzzleError(`${path} 必须是带 type 的视图节点`);
  }
  const type = value["type"];
  switch (type) {
    case "text":
      requireString(value, "text", path);
      optionalEnum(value, "role", path, VIEW_ROLES);
      break;
    case "heading":
      requireString(value, "text", path);
      if (value["level"] !== undefined) {
        const level = value["level"];
        if (level !== 1 && level !== 2 && level !== 3) {
          throw new PuzzleError(`${path}.level 必须是 1/2/3`);
        }
      }
      break;
    case "column":
    case "actions":
      requireChildren(value, path);
      if (type === "column") optionalEnum(value, "gap", path, GAP_SIZES);
      break;
    case "row":
      requireChildren(value, path);
      optionalEnum(value, "gap", path, GAP_SIZES);
      optionalBoolean(value, "wrap", path);
      break;
    case "grid":
      if (
        !Number.isInteger(value["columns"]) || (value["columns"] as number) < 1
      ) {
        throw new PuzzleError(`${path}.columns 必须是正整数`);
      }
      requireChildren(value, path);
      break;
    case "reveal":
      requireString(value, "label", path);
      requireChildren(value, path);
      optionalEnum(value, "open", path, REVEAL_OPEN_MODES);
      break;
    case "cloze": {
      const tokens = value["tokens"];
      if (!Array.isArray(tokens)) {
        throw new PuzzleError(`${path}.tokens 必须是数组`);
      }
      let blankCount = 0;
      for (const [index, token] of tokens.entries()) {
        if (!isPlainObject(token)) {
          throw new PuzzleError(`${path}.tokens[${index}] 非法`);
        }
        if (token["type"] === "text") {
          requireString(token, "text", `${path}.tokens[${index}]`);
        } else if (token["type"] === "blank") {
          const tokenPath = `${path}.tokens[${index}]`;
          requireString(token, "id", tokenPath);
          optionalString(token, "placeholder", tokenPath);
          if (token["width"] !== undefined) {
            const width = token["width"];
            if (!Number.isInteger(width) || (width as number) < 1) {
              throw new PuzzleError(`${tokenPath}.width 必须是正整数`);
            }
          }
          blankCount += 1;
        } else throw new PuzzleError(`${path}.tokens[${index}].type 非法`);
      }
      optionalString(value, "label", path);
      optionalEnum(value, "size", path, GAP_SIZES);
      if (value["bank"] !== undefined) {
        const rawBank = value["bank"];
        if (!Array.isArray(rawBank)) {
          throw new PuzzleError(`${path}.bank 必须是字符串数组`);
        }
        if (blankCount < CLOZE_BANK_MIN_BLANKS) {
          throw new PuzzleError(
            `${path}.bank 只允许出现在多空（>=${CLOZE_BANK_MIN_BLANKS} 个 blank）的 cloze 上；` +
              `单空题必须回退文本输入（收到 ${blankCount} 个 blank）`,
          );
        }
        if (rawBank.length !== blankCount) {
          throw new PuzzleError(
            `${path}.bank 必须每个空位恰好一个答案词（重复答案按次数保留）：` +
              `bank=${rawBank.length} / blank=${blankCount}`,
          );
        }
        for (const [index, word] of rawBank.entries()) {
          if (typeof word !== "string" || word.length === 0) {
            throw new PuzzleError(`${path}.bank[${index}] 必须是非空字符串`);
          }
        }
      }
      break;
    }
    case "choices": {
      requireString(value, "slot", path);
      optionalString(value, "label", path);
      optionalBoolean(value, "multiple", path);
      const options = value["options"];
      if (!Array.isArray(options) || options.length === 0) {
        throw new PuzzleError(`${path}.options 必须是非空数组`);
      }
      for (const [index, option] of options.entries()) {
        if (!isPlainObject(option)) {
          throw new PuzzleError(`${path}.options[${index}] 非法`);
        }
        const optionPath = `${path}.options[${index}]`;
        requireString(option, "id", optionPath);
        requireString(option, "label", optionPath);
        optionalBoolean(option, "disabled", optionPath);
      }
      break;
    }
    case "input":
      requireString(value, "slot", path);
      optionalString(value, "label", path);
      optionalString(value, "placeholder", path);
      optionalBoolean(value, "multiline", path);
      if (value["maxLength"] !== undefined) {
        const maxLength = value["maxLength"];
        if (!Number.isInteger(maxLength) || (maxLength as number) < 1) {
          throw new PuzzleError(`${path}.maxLength 必须是正整数`);
        }
      }
      break;
    case "self-rate": {
      const options = value["options"];
      if (!Array.isArray(options) || options.length === 0) {
        throw new PuzzleError(`${path}.options 必须是非空数组`);
      }
      for (const [index, option] of options.entries()) {
        if (!isPlainObject(option) || !isRating(option["rating"])) {
          throw new PuzzleError(
            `${path}.options[${index}].rating 必须是 0–5 整数`,
          );
        }
        requireString(option, "label", `${path}.options[${index}]`);
        optionalEnum(
          option,
          "tone",
          `${path}.options[${index}]`,
          SELF_RATE_TONES,
        );
        optionalString(option, "shortcut", `${path}.options[${index}]`);
      }
      optionalString(value, "label", path);
      break;
    }
    case "button":
      if (value["action"] !== "submit" && value["action"] !== "reset") {
        throw new PuzzleError(`${path}.action 必须是 submit/reset`);
      }
      requireString(value, "label", path);
      optionalEnum(value, "tone", path, BUTTON_TONES);
      break;
    case "annotation":
    case "tags": {
      const items = value["items"];
      if (
        !Array.isArray(items) ||
        !items.every((item) => typeof item === "string")
      ) {
        throw new PuzzleError(`${path}.items 必须是字符串数组`);
      }
      optionalString(value, "label", path);
      break;
    }
    case "divider":
      break;
    case "progress":
      if (
        !Number.isFinite(value["current"]) || !Number.isFinite(value["total"])
      ) {
        throw new PuzzleError(`${path}.progress 的 current/total 必须是数字`);
      }
      optionalString(value, "label", path);
      break;
    default:
      throw new PuzzleError(`${path}.type 未知: ${type}`);
  }
}

function assertGrading(value: unknown): void {
  if (!isPlainObject(value)) throw new PuzzleError("grading 必须是对象");
  const mode = value["mode"];
  if (mode === "self") return;
  if (mode !== "auto") throw new PuzzleError("grading.mode 必须是 auto/self");

  const expected = value["expected"];
  if (!isPlainObject(expected)) {
    throw new PuzzleError("grading.expected 必须是对象");
  }
  for (const [slot, answer] of Object.entries(expected)) {
    const valid = typeof answer === "string" ||
      (Array.isArray(answer) &&
        answer.every((item) => typeof item === "string"));
    if (!valid) {
      throw new PuzzleError(
        `grading.expected.${slot} 必须是字符串或字符串数组`,
      );
    }
  }
  const rating = value["rating"];
  if (
    !isPlainObject(rating) || !isRating(rating["correct"]) ||
    !isRating(rating["wrong"])
  ) {
    throw new PuzzleError("grading.rating 的 correct/wrong 必须是 0–5 整数");
  }
  const normalize = value["normalize"];
  if (normalize !== undefined) {
    const validRules = ["trim", "collapse-whitespace", "lowercase"];
    if (
      !Array.isArray(normalize) ||
      !normalize.every((rule) => validRules.includes(rule as string))
    ) {
      throw new PuzzleError("grading.normalize 含未知规则");
    }
  }
}

function requireString(
  object: Record<string, unknown>,
  key: string,
  path: string,
): void {
  if (typeof object[key] !== "string") {
    throw new PuzzleError(`${path}.${key} 必须是字符串`);
  }
}

/** 可选字段：若存在则必须是给定枚举之一，否则抛错（带字段路径） */
function optionalEnum<T extends string>(
  object: Record<string, unknown>,
  key: string,
  path: string,
  allowed: readonly T[],
): void {
  const value = object[key];
  if (value === undefined) return;
  if (
    typeof value !== "string" || !(allowed as readonly string[]).includes(value)
  ) {
    throw new PuzzleError(
      `${path}.${key} 必须是 ${allowed.join("/")} 之一，收到: ${
        JSON.stringify(value)
      }`,
    );
  }
}

/** 可选字段：若存在则必须是布尔值 */
function optionalBoolean(
  object: Record<string, unknown>,
  key: string,
  path: string,
): void {
  const value = object[key];
  if (value === undefined) return;
  if (typeof value !== "boolean") {
    throw new PuzzleError(`${path}.${key} 必须是布尔值`);
  }
}

/** 可选字段：若存在则必须是字符串 */
function optionalString(
  object: Record<string, unknown>,
  key: string,
  path: string,
): void {
  const value = object[key];
  if (value === undefined) return;
  if (typeof value !== "string") {
    throw new PuzzleError(`${path}.${key} 必须是字符串`);
  }
}

function requireChildren(object: Record<string, unknown>, path: string): void {
  const children = object["children"];
  if (!Array.isArray(children)) {
    throw new PuzzleError(`${path}.children 必须是数组`);
  }
  for (const [index, child] of children.entries()) {
    assertViewNode(child, `${path}.children[${index}]`);
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isViewNodeType(value: unknown): value is ViewNodeType {
  return typeof value === "string" &&
    (VIEW_NODE_TYPES as readonly string[]).includes(value);
}

function isRating(value: unknown): value is Rating {
  return typeof value === "number" && Number.isInteger(value) &&
    value >= 0 && value <= 5;
}
