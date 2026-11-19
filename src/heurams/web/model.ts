/**
 * Web 渲染器的纯逻辑层（无 DOM / 无网络 / 无 Deno API）
 *
 * 把与界面无关、值得单测的规则集中在这里：
 *
 * - 遍历 IR 视图提取可交互控件（顺序 = 视图遍历顺序 = DOM 焦点顺序）；
 * - 从控件草稿构造提交给服务端的 `PuzzleInteraction`；
 * - 构造判分反馈模型（文案、色调、每个 slot 的用户答案/正确答案）；
 * - 解析服务端 JSON（`WebPuzzleState` / `WebInteractionResponse`）并做边界校验。
 *
 * 浏览器 bundle 与 Deno 测试共用本文件；本文件只依赖 IR 类型与协议类型。
 * @module
 */

import type { Rating } from "../models/particles/types.ts";
import { clozeBankLayout } from "../puzzles/bank.ts";
import {
  assertPuzzleInstance,
  type ChoiceOption,
  type PuzzleInstance,
  type PuzzleInteraction,
  type PuzzleOutcome,
  type RevealViewNode,
  type SelfRateOption,
  type ViewNode,
} from "../puzzles/ir.ts";
import type {
  WebInteractionResponse,
  WebProgress,
  WebPuzzleState,
} from "./protocol.ts";

/** 页面阶段：作答中 / 已提交并展示反馈 */
export type WebPuzzlePhase = "input" | "feedback";

// ============================================================================
// 视图遍历：提取可交互控件
// ============================================================================

/** 单行/多行文本输入（`input` 节点） */
export interface InputWidgetSpec {
  readonly kind: "input";
  readonly slot: string;
  readonly label?: string;
  readonly placeholder?: string;
  readonly multiline: boolean;
  readonly maxLength?: number;
}

/** 填空题的一个空位（`cloze` 里的 `blank` token） */
export interface BlankWidgetSpec {
  readonly kind: "blank";
  readonly slot: string;
  /** 中文友好的显示名，如「第 1 空」 */
  readonly label: string;
  readonly placeholder?: string;
  readonly width?: number;
  /**
   * 该空位是否属于多空词库点选（cloze.bank）
   *
   * 与 KiriMemo 的 `PuzzleBlankWidget.hasBank` 对齐：带词库时空位是点选，
   * 不带词库（含单空 fallback）时是文本输入。
   */
  readonly hasBank: boolean;
}

/** 选择题（单选/多选） */
export interface ChoicesWidgetSpec {
  readonly kind: "choices";
  readonly slot: string;
  readonly label?: string;
  readonly options: readonly ChoiceOption[];
  readonly multiple: boolean;
}

/** 自我评分（0–5） */
export interface SelfRateWidgetSpec {
  readonly kind: "self-rate";
  readonly options: readonly SelfRateOption[];
  readonly label?: string;
}

/** 一个可交互控件；数组顺序 = 视图遍历顺序 */
export type WidgetSpec =
  | InputWidgetSpec
  | BlankWidgetSpec
  | ChoicesWidgetSpec
  | SelfRateWidgetSpec;

/** 遍历选项 */
export interface CollectWidgetsOptions {
  /** 当前阶段；`after-submit` 的 reveal 只在反馈阶段视为展开 */
  readonly phase?: WebPuzzlePhase;
  /** 全局覆盖 reveal 的展开状态（undefined = 按节点 open 语义） */
  readonly revealOverride?: boolean;
}

/** reveal 当前是否展开（override > after-submit > auto > manual） */
export function resolveRevealOpen(
  node: RevealViewNode,
  options: CollectWidgetsOptions = {},
): boolean {
  if (options.revealOverride !== undefined) return options.revealOverride;
  switch (node.open) {
    case "auto":
      return true;
    case "after-submit":
      return (options.phase ?? "input") === "feedback";
    default:
      return false;
  }
}

/**
 * 按视图遍历顺序提取所有可交互控件。
 *
 * 未知节点与纯展示节点（text/heading/divider/progress/button/annotation/tags）
 * 不产生控件；被折叠的 reveal 默认不进入（可用 `revealOverride` 覆盖）。
 */
export function collectWidgets(
  view: ViewNode,
  options: CollectWidgetsOptions = {},
): WidgetSpec[] {
  const widgets: WidgetSpec[] = [];
  collectWidgetsInto(view, options, widgets);
  return widgets;
}

function collectWidgetsInto(
  node: ViewNode,
  options: CollectWidgetsOptions,
  out: WidgetSpec[],
): void {
  switch (node.type) {
    case "column":
    case "row":
    case "grid":
    case "actions":
      for (const child of node.children) {
        collectWidgetsInto(child, options, out);
      }
      return;
    case "reveal":
      if (resolveRevealOpen(node, options)) {
        for (const child of node.children) {
          collectWidgetsInto(child, options, out);
        }
      }
      return;
    case "cloze": {
      // 只有多空且带 bank 才是点选；单空题物化器不生成 bank，这里也用
      // clozeBankLayout 兜底，旧 IR 的单空 bank 同样回退文本输入。
      const hasBank = clozeBankLayout(node) !== null;
      let blankIndex = 0;
      for (const token of node.tokens) {
        if (token.type !== "blank") continue;
        blankIndex += 1;
        out.push({
          kind: "blank",
          slot: token.id,
          label: describeBlank(node.label, blankIndex),
          placeholder: token.placeholder,
          width: token.width,
          hasBank,
        });
      }
      return;
    }
    case "choices":
      out.push({
        kind: "choices",
        slot: node.slot,
        label: node.label,
        options: node.options,
        multiple: node.multiple === true,
      });
      return;
    case "input":
      out.push({
        kind: "input",
        slot: node.slot,
        label: node.label,
        placeholder: node.placeholder,
        multiline: node.multiline === true,
        maxLength: node.maxLength,
      });
      return;
    case "self-rate":
      out.push({
        kind: "self-rate",
        options: node.options,
        label: node.label,
      });
      return;
    default:
      // 纯展示节点与运行期未知节点：不是可交互控件
      return;
  }
}

/** 填空题空位的中文显示名；带 cloze 标题时拼上标题 */
export function describeBlank(
  clozeLabel: string | undefined,
  blankIndex: number,
): string {
  const suffix = `第 ${blankIndex} 空`;
  return clozeLabel !== undefined && clozeLabel !== ""
    ? `${clozeLabel} ${suffix}`
    : suffix;
}

// ============================================================================
// 交互构造
// ============================================================================

/**
 * 渲染层从 DOM 收集到的原始草稿。
 *
 * 与 IR/DOM 解耦：渲染器负责把 DOM 值填进来，本层负责按 IR 规则组装交互。
 */
export interface InteractionDraft {
  /** input / cloze blank：slot → 用户文本 */
  readonly text?: Readonly<Record<string, string>>;
  /** choices：slot → 已选 option id（单选取第一个） */
  readonly choices?: Readonly<Record<string, readonly string[]>>;
  /** self-rate：用户点击的 rating；未选为 null/undefined */
  readonly rating?: Rating | null;
}

/** `buildInteraction` 结果：成功带 interaction，失败带给用户看的提示 */
export type InteractionBuildResult =
  | { readonly ok: true; readonly interaction: PuzzleInteraction }
  | { readonly ok: false; readonly error: string };

/**
 * 按 IR 的 grading 规则构造待提交交互。
 *
 * - 自评题（grading.mode = self）返回 `{mode:"self", rating}`；视图中存在
 *   self-rate 控件但用户未选择时返回错误；视图中没有自评控件时倒底 rating 0
 *   （与 TUI 参考实现一致，保证缺控件也不崩溃）。
 * - 自动判分题返回 `{mode:"auto", values}`；文本/填空默认空字符串，单选为
 *   option id 字符串，多选为 option id 数组（顺序 = 选项展示顺序）。
 *
 * 遍历使用 `revealOverride: true`：闭合并折叠的 reveal 里若有控件，用户展开后
 * 仍能作答；未作答的 slot 以空值参与提交，让服务端权威判分。
 */
export function buildInteraction(
  instance: PuzzleInstance,
  draft: InteractionDraft,
): InteractionBuildResult {
  if (instance.grading.mode === "self") {
    const rating = draft.rating ?? null;
    if (rating !== null) {
      return { ok: true, interaction: { mode: "self", rating } };
    }
    const hasSelfRate = collectWidgets(instance.view, {
      revealOverride: true,
    }).some((widget) => widget.kind === "self-rate");
    if (!hasSelfRate) {
      // 视图没有自评控件：不阻塞提交，倒底最低 rating（服务端仍是权威）
      return { ok: true, interaction: { mode: "self", rating: 0 } };
    }
    return { ok: false, error: "请先点击一个记忆程度（0–5），再提交。" };
  }

  const values: Record<string, string | string[]> = {};
  for (
    const widget of collectWidgets(instance.view, { revealOverride: true })
  ) {
    switch (widget.kind) {
      case "input":
      case "blank":
        values[widget.slot] = draft.text?.[widget.slot] ?? "";
        break;
      case "choices": {
        const selected = draft.choices?.[widget.slot] ?? [];
        if (widget.multiple) {
          values[widget.slot] = [...selected];
        } else {
          values[widget.slot] = selected[0] ?? "";
        }
        break;
      }
      case "self-rate":
        // 自动判分题不使用自评控件
        break;
    }
  }
  return { ok: true, interaction: { mode: "auto", values } };
}

/**
 * 视图里是否自带 submit 按钮（含折叠 reveal 内的按钮）。
 *
 * 自评题若没有 submit 按钮（如 legacy recognition），渲染器按 IR 契约让
 * 「点击自评选项」直接提交，避免用户无从提交。
 */
export function hasSubmitButton(view: ViewNode): boolean {
  const visit = (node: ViewNode): boolean => {
    switch (node.type) {
      case "column":
      case "row":
      case "grid":
      case "actions":
      case "reveal":
        return node.children.some(visit);
      case "button":
        return node.action === "submit";
      default:
        return false;
    }
  };
  return visit(view);
}

/**
 * 视图里是否有**多空词库** cloze（单空/无 bank 不算）
 *
 * 页面提示与宿主自动提交策略用：带词库的 cloze 应该让用户点词，而不是按
 * "输入框内 Enter 即提交"的路径。
 */
export function hasClozeBank(view: ViewNode): boolean {
  const visit = (node: ViewNode): boolean => {
    switch (node.type) {
      case "cloze":
        return clozeBankLayout(node) !== null;
      case "column":
      case "row":
      case "grid":
      case "actions":
      case "reveal":
        return node.children.some(visit);
      default:
        return false;
    }
  };
  return visit(view);
}

// ============================================================================
// 判分反馈
// ============================================================================

/** 反馈里单个 slot 的一行 */
export interface FeedbackSlotLine {
  readonly slot: string;
  /** 中文友好的显示名（如「第 1 空」） */
  readonly label: string;
  readonly correct: boolean;
  /** 用户提交的答案（已格式化） */
  readonly actual: string;
  /** 正确答案（已格式化；多值用 / 分隔） */
  readonly expected: string;
}

/** 与 DOM 无关的反馈模型 */
export interface FeedbackModel {
  /** 标题文案，如「回答正确」「回答有误」「已记录自评」 */
  readonly title: string;
  /** 语义色调，渲染层映射成具体样式 */
  readonly tone: "success" | "danger" | "neutral";
  readonly correct: boolean | null;
  readonly rating: Rating;
  readonly slots: readonly FeedbackSlotLine[];
}

/**
 * 构造判分反馈模型。
 *
 * 自动判分题按 `grading.expected` 的键顺序逐 slot 展示（与 TUI 一致）；
 * 自评题只展示 rating。服务端返回的 `details` 是每个 slot 是否正确的权威来源。
 */
export function buildFeedback(
  instance: PuzzleInstance,
  interaction: PuzzleInteraction,
  outcome: PuzzleOutcome,
): FeedbackModel {
  if (instance.grading.mode === "self") {
    return {
      title: "已记录自评",
      tone: "neutral",
      correct: null,
      rating: outcome.rating,
      slots: [],
    };
  }

  const widgets = widgetsBySlot(instance.view);
  const slots: FeedbackSlotLine[] = [];
  for (const [slot, expected] of Object.entries(instance.grading.expected)) {
    const widget = widgets.get(slot);
    slots.push({
      slot,
      label: widgetLabel(widget) ?? slot,
      correct: outcome.details?.[slot] === true,
      actual: interaction.mode === "auto"
        ? formatSlotAnswer(widget, interaction.values[slot])
        : "（未作答）",
      expected: formatSlotAnswer(widget, expected),
    });
  }

  const correct = outcome.correct === true;
  return {
    title: correct ? "回答正确" : "回答有误",
    tone: correct ? "success" : "danger",
    correct: outcome.correct,
    rating: outcome.rating,
    slots,
  };
}

/** 有 slot 的可交互控件（排除 self-rate） */
export type SlottableWidgetSpec =
  | InputWidgetSpec
  | BlankWidgetSpec
  | ChoicesWidgetSpec;

/** slot → 控件（反馈展示用）；同一 slot 重复出现时以首次为准 */
export function widgetsBySlot(
  view: ViewNode,
): ReadonlyMap<string, SlottableWidgetSpec> {
  const widgets = new Map<string, SlottableWidgetSpec>();
  for (const widget of collectWidgets(view, { revealOverride: true })) {
    if (widget.kind === "self-rate") continue;
    if (!widgets.has(widget.slot)) widgets.set(widget.slot, widget);
  }
  return widgets;
}

/** slot → 展示名；来自视图里的 label / cloze 标题，缺失时回退 slot id */
export function widgetLabels(view: ViewNode): ReadonlyMap<string, string> {
  const labels = new Map<string, string>();
  for (const [slot, widget] of widgetsBySlot(view)) {
    labels.set(slot, widgetLabel(widget) ?? slot);
  }
  return labels;
}

function widgetLabel(
  widget: SlottableWidgetSpec | undefined,
): string | undefined {
  if (widget === undefined) return undefined;
  if (widget.kind === "blank") return widget.label;
  return widget.label ?? widget.slot;
}

/** 用户答案/正确答案的统一展示格式 */
export function formatAnswerValue(
  value: string | readonly string[] | undefined,
): string {
  if (typeof value === "string") return value === "" ? "（空）" : value;
  if (value === undefined) return "（未作答）";
  return value.length === 0 ? "（未选择）" : value.join(" / ");
}

/**
 * 按控件类型格式化答案。
 *
 * 选择题答案是 option id，直接展示 id 对用户不友好：这里映射成
 * 「选项 B（opt-b）」，既显示文案又保留判分 id（便于排查）。
 */
export function formatSlotAnswer(
  widget: SlottableWidgetSpec | undefined,
  value: string | readonly string[] | undefined,
): string {
  if (widget?.kind === "choices") return formatChoiceAnswer(widget, value);
  return formatAnswerValue(value);
}

/** 选择题答案格式化（option id → 选项文案 + id） */
export function formatChoiceAnswer(
  widget: ChoicesWidgetSpec,
  value: string | readonly string[] | undefined,
): string {
  if (value === undefined) return "（未作答）";
  const values = typeof value === "string"
    ? (value === "" ? [] : [value])
    : value;
  if (values.length === 0) return "（未选择）";
  const optionLabels = new Map(
    widget.options.map((option) => [option.id, option.label]),
  );
  return values.map((id) => {
    const label = optionLabels.get(id);
    return label === undefined || label === id ? id : `${label}（${id}）`;
  }).join(" / ");
}

// ============================================================================
// 顶部进度 / 完成页文案
// ============================================================================

/** 顶部进度文案（服务端约定 puzzleIndex 是 0-based 当前题下标） */
export function buildProgressText(progress: WebProgress): string {
  const total = Math.max(0, Math.floor(progress.puzzleCount));
  if (total <= 0) return "准备中";
  const index = Math.max(0, Math.floor(progress.puzzleIndex));
  return `第 ${Math.min(index + 1, total)} / ${total} 题`;
}

/** 完成页文案 */
export function buildFinishedMessage(progress: WebProgress): string {
  const total = Math.max(0, Math.floor(progress.puzzleCount));
  if (total <= 0) return "本轮没有需要复习的谜题，记忆状态已保存。";
  const atom = progress.atom;
  if (atom !== null && atom !== "") {
    return `已完成 ${atom} 的 ${total} 道谜题，记忆状态已保存。`;
  }
  return `已完成本轮 ${total} 道谜题，记忆状态已保存。`;
}

// ============================================================================
// 服务端 JSON 解析与边界校验
// ============================================================================

/**
 * 解析并校验 `GET /api/state` / `POST /api/reset` 的响应。
 *
 * 服务端类型契约在 `protocol.ts`；这里做运行期校验，避免坏数据炸渲染器。
 */
export function parseWebPuzzleState(value: unknown): WebPuzzleState {
  const record = expectRecord(value, "state");
  const title = expectString(record["title"], "state.title");
  const finished = record["finished"];
  if (typeof finished !== "boolean") {
    throw new Error("state.finished 必须是布尔值");
  }
  const progress = parseProgress(record["progress"]);

  const rawInstance = record["instance"];
  if (rawInstance === null || rawInstance === undefined) {
    if (!finished) {
      throw new Error("state.instance 为空但状态尚未完成");
    }
    return { instance: null, title, finished, progress };
  }
  try {
    assertPuzzleInstance(rawInstance);
  } catch (error) {
    throw new Error(`谜题 IR 校验失败：${describeError(error)}`);
  }
  if (finished) {
    throw new Error("state.finished 为 true 时不应再携带谜题实例");
  }
  return { instance: rawInstance, title, finished, progress };
}

/**
 * 解析并校验 `POST /api/interaction` 的响应。
 *
 * outcome 的 rating/details 与 state 都会校验；任何不符合契约的响应都会抛错，
 * 由 app 展示成可重试的错误提示。
 */
export function parseInteractionResponse(
  value: unknown,
): WebInteractionResponse {
  const record = expectRecord(value, "response");
  return {
    outcome: parseOutcome(record["outcome"]),
    state: parseWebPuzzleState(record["state"]),
  };
}

function parseProgress(value: unknown): WebProgress {
  const record = expectRecord(value, "state.progress");
  const atomValue = record["atom"];
  if (atomValue !== null && typeof atomValue !== "string") {
    throw new Error("state.progress.atom 必须是字符串或 null");
  }
  const phase = expectString(record["phase"], "state.progress.phase");
  return {
    atom: atomValue,
    phase,
    puzzleIndex: expectFiniteNumber(
      record["puzzleIndex"],
      "state.progress.puzzleIndex",
    ),
    puzzleCount: expectFiniteNumber(
      record["puzzleCount"],
      "state.progress.puzzleCount",
    ),
  };
}

function parseOutcome(value: unknown): PuzzleOutcome {
  const record = expectRecord(value, "response.outcome");
  const correctValue = record["correct"];
  if (correctValue !== null && typeof correctValue !== "boolean") {
    throw new Error("response.outcome.correct 必须是布尔值或 null");
  }
  const ratingValue = record["rating"];
  if (!isRating(ratingValue)) {
    throw new Error("response.outcome.rating 必须是 0–5 的整数");
  }

  const rawDetails = record["details"];
  let details: Record<string, boolean> | undefined;
  if (rawDetails !== undefined) {
    const detailsRecord = expectRecord(rawDetails, "response.outcome.details");
    details = {};
    for (const [slot, flag] of Object.entries(detailsRecord)) {
      if (typeof flag !== "boolean") {
        throw new Error(`response.outcome.details.${slot} 必须是布尔值`);
      }
      details[slot] = flag;
    }
  }

  return { correct: correctValue, rating: ratingValue, details };
}

/** 把任意未知错误转成可展示的中文文案 */
export function describeError(error: unknown): string {
  if (error instanceof Error && error.message !== "") return error.message;
  if (typeof error === "string" && error !== "") return error;
  return "未知错误";
}

function expectRecord(
  value: unknown,
  name: string,
): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${name} 必须是对象`);
  }
  return value as Record<string, unknown>;
}

function expectString(value: unknown, name: string): string {
  if (typeof value !== "string") throw new Error(`${name} 必须是字符串`);
  return value;
}

function expectFiniteNumber(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${name} 必须是有限数字`);
  }
  return value;
}

function isRating(value: unknown): value is Rating {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 &&
    value <= 5;
}
