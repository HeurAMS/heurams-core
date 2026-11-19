/**
 * Puzzle IR → 终端行渲染器
 *
 * 只解析 `view`（IR v1 的抽象组件树），不执行 Lisp、不读 `data`/`needs`。
 * 职责：
 *
 * - 遍历视图提取**可交互组件**（input / cloze blank / choices / self-rate），
 *   顺序 = 视图遍历顺序（Tab 焦点顺序）；
 * - 把任意视图节点渲染成带语义样式的逻辑行；
 * - 按终端显示宽度折行（中文/emoji 按 `stringWidth` 的 2 列计算）；
 * - `interactive` 终端才输出 ANSI（清屏由控制器负责），非交互输出纯文本。
 *
 * 未知节点类型降级为「警告 + 可提取文本」，绝不让整页崩溃。
 * @module
 */

import { charWidth, stringWidth } from "../../lispite/line_editor.ts";
import {
  bankWordChoices,
  bankWordRemaining,
  type ClozeBankLayout,
  clozeBankLayout,
} from "../bank.ts";
import type {
  AnnotationViewNode,
  ButtonViewNode,
  ChoiceOption,
  ChoicesViewNode,
  ClozeViewNode,
  ColumnViewNode,
  DividerViewNode,
  GridViewNode,
  HeadingViewNode,
  InputViewNode,
  ProgressViewNode,
  PuzzleInstance,
  PuzzleInteraction,
  PuzzleOutcome,
  RevealViewNode,
  RowViewNode,
  SelfRateOption,
  SelfRateViewNode,
  TagsViewNode,
  TextViewNode,
  ViewNode,
  ViewRole,
} from "../ir.ts";

// ============================================================================
// 交互组件
// ============================================================================

/** 交互阶段（影响 feedback/reveal 的默认展开） */
export type TuiPhase = "input" | "feedback" | "aborted";

/** 单行文本输入（`input` 节点） */
export interface TextInputComponent {
  readonly kind: "input";
  readonly slot: string;
  readonly label?: string;
  readonly placeholder?: string;
  readonly maxLength?: number;
}

/** 填空输入位（`cloze` 里的每个 `blank`） */
export interface ClozeBlankComponent {
  readonly kind: "blank";
  readonly slot: string;
  readonly placeholder?: string;
  readonly width?: number;
}

/**
 * 选词填空（多空 cloze 的 bank）
 *
 * 一个焦点组件代表整个词库：数字键选词 → 自动填入第一个空位；
 * Backspace 撤回最后面已填的空位。单空/无 bank 的 cloze 不会产生本组件，
 * 仍然逐空位给出文本输入（`kind: "blank"`）。
 */
export interface ClozeBankComponent {
  readonly kind: "cloze-bank";
  readonly layout: ClozeBankLayout;
  readonly label?: string;
}

/** 选择题（单选/多选） */
export interface ChoicesComponent {
  readonly kind: "choices";
  readonly slot: string;
  readonly options: readonly ChoiceOption[];
  readonly multiple: boolean;
  readonly label?: string;
}

/** 自我评分（0–5） */
export interface SelfRateComponent {
  readonly kind: "self-rate";
  readonly options: readonly SelfRateOption[];
  readonly label?: string;
}

/** 一个可交互组件（焦点顺序 = 数组顺序） */
export type ViewComponent =
  | TextInputComponent
  | ClozeBlankComponent
  | ClozeBankComponent
  | ChoicesComponent
  | SelfRateComponent;

/** 提取交互组件时的上下文 */
export interface ComponentCollectOptions {
  /** 当前阶段（`after-submit` 的 reveal 在输入阶段是折叠的） */
  readonly phase?: TuiPhase;
  /** h 键的全局覆盖：undefined = 按节点 open 语义 */
  readonly revealOverride?: boolean;
}

/**
 * 按视图遍历顺序提取可交互组件
 *
 * 只进入展开的 `reveal`；未知节点忽略（渲染层会降级展示）。
 */
export function collectViewComponents(
  view: ViewNode,
  options: ComponentCollectOptions = {},
): ViewComponent[] {
  const components: ViewComponent[] = [];
  collectComponents(view, options, components);
  return components;
}

function collectComponents(
  node: ViewNode,
  options: ComponentCollectOptions,
  out: ViewComponent[],
): void {
  switch (node.type) {
    case "column":
    case "row":
    case "grid":
    case "actions":
      for (const child of node.children) collectComponents(child, options, out);
      return;
    case "reveal":
      if (resolveRevealOpen(node, options)) {
        for (const child of node.children) {
          collectComponents(child, options, out);
        }
      }
      return;
    case "input":
      out.push({
        kind: "input",
        slot: node.slot,
        label: node.label,
        placeholder: node.placeholder,
        maxLength: node.maxLength,
      });
      return;
    case "cloze": {
      // 多空 bank 走"选词"焦点组件；单空/无 bank 回退逐空位文本输入。
      const layout = clozeBankLayout(node);
      if (layout !== null) {
        out.push({ kind: "cloze-bank", layout, label: node.label });
        return;
      }
      for (const token of node.tokens) {
        if (token.type !== "blank") continue;
        out.push({
          kind: "blank",
          slot: token.id,
          placeholder: token.placeholder,
          width: token.width,
        });
      }
      return;
    }
    case "choices":
      out.push({
        kind: "choices",
        slot: node.slot,
        options: node.options,
        multiple: node.multiple === true,
        label: node.label,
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
      // text / heading / divider / progress / button / annotation / tags
      // 以及运行期未知节点：都不是可交互组件
      return;
  }
}

/** reveal 当前是否展开（h 覆盖 > after-submit > auto > manual） */
export function resolveRevealOpen(
  node: RevealViewNode,
  options: ComponentCollectOptions,
): boolean {
  if (options.revealOverride !== undefined) return options.revealOverride;
  if (node.open === "auto") return true;
  if (node.open === "after-submit") {
    return (options.phase ?? "input") !== "input";
  }
  return false;
}

// ============================================================================
// 渲染状态
// ============================================================================

/** 选择题的渲染状态 */
export interface ChoicesRenderState {
  /** 光标所在选项下标 */
  readonly active: number;
  /** 已选中的 option id（单选最多 1 个） */
  readonly selected: ReadonlySet<string>;
}

/** 渲染一帧所需的状态（全部只读，控制器提供） */
export interface PuzzleRenderState {
  /** 顶部标题/进度，如 `cngk-t · u/xxx · quick_review` */
  readonly title?: string;
  /** 终端列数 */
  readonly width: number;
  /** 是否输出 ANSI 样式 */
  readonly color: boolean;
  /** 当前阶段 */
  readonly phase: TuiPhase;
  /** 当前焦点组件的序号（= 组件遍历下标） */
  readonly focusIndex: number;
  /** 文本输入当前值：slot → 文本 */
  readonly values: ReadonlyMap<string, string>;
  /** 选择题状态：slot → 状态 */
  readonly choices: ReadonlyMap<string, ChoicesRenderState>;
  /** 自评选择：组件序号 → rating */
  readonly ratings: ReadonlyMap<number, number>;
  /** h 键的全局展开覆盖 */
  readonly revealOverride?: boolean;
  /** 判分结果（feedback 阶段） */
  readonly outcome?: PuzzleOutcome;
  /** 已提交的交互（feedback 阶段；用来展示每个 slot 的用户答案） */
  readonly interaction?: PuzzleInteraction;
  /** 一次性提示（如「请先按 0–5 选择记忆程度」） */
  readonly warning?: string;
}

// ============================================================================
// 带样式的行
// ============================================================================

/** 语义样式（渲染层不硬编码业务样式，只映射语义） */
type SegmentStyle =
  | "plain"
  | "title"
  | "heading"
  | "primary"
  | "secondary"
  | "annotation"
  | "translation"
  | "hint"
  | "explanation"
  | "muted"
  | "divider"
  | "progress"
  | "label"
  | "value"
  | "focus"
  | "correct"
  | "wrong"
  | "warning"
  | "rating";

/** 一段同一样式的文本 */
interface Segment {
  readonly text: string;
  readonly style: SegmentStyle;
}

/** 一条逻辑行（折行前） */
type StyledLine = Segment[];

/** 每个语义样式对应的 SGR 参数（只着色不上语义） */
const STYLE_CODES: Readonly<Record<Exclude<SegmentStyle, "plain">, string>> = {
  title: "1;36",
  heading: "1;36",
  primary: "1",
  secondary: "2",
  annotation: "3",
  translation: "36",
  hint: "33",
  explanation: "36",
  muted: "2",
  divider: "2",
  progress: "36",
  label: "1",
  value: "36",
  focus: "1;7",
  correct: "1;32",
  wrong: "1;31",
  warning: "33",
  rating: "1;35",
};

/** ViewRole → 渲染样式 */
const ROLE_STYLES: Readonly<Record<ViewRole, SegmentStyle>> = {
  primary: "primary",
  secondary: "secondary",
  annotation: "annotation",
  translation: "translation",
  hint: "hint",
  explanation: "explanation",
  muted: "muted",
};

// ============================================================================
// 渲染入口
// ============================================================================

/**
 * 渲染完整一帧（不清屏、不折行前的 ANSI 前缀也没有；由控制器写终端）
 *
 * @param instance 谜题实例
 * @param state 渲染状态
 * @returns 带换行的多行文本（已按 `state.width` 折行、按 `state.color` 着色）
 */
export function renderPuzzleFrame(
  instance: PuzzleInstance,
  state: PuzzleRenderState,
): string {
  const lines: StyledLine[] = [];
  const context: RenderContext = {
    instance,
    state,
    lines,
    focus: { index: 0 },
    indent: 0,
  };

  if (state.title !== undefined && state.title !== "") {
    pushText(context, state.title, "title");
    lines.push([]);
  }
  renderNode(instance.view, context);
  renderStatus(context);

  const width = Math.max(2, Math.floor(state.width) || 80);
  const rows: string[] = [];
  for (const line of lines) {
    for (const row of wrapStyledLine(line, width)) {
      rows.push(paintLine(row, state.color));
    }
  }
  return rows.join("\n");
}

/** 去掉 ANSI 转义（测试断言/宽度测量用） */
export function stripAnsi(text: string): string {
  // 覆盖 SGR 与清屏等 CSI 序列；控制字符是这里要匹配的目标
  // deno-lint-ignore no-control-regex
  return text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
}

// ============================================================================
// 节点渲染
// ============================================================================

interface RenderContext {
  readonly instance: PuzzleInstance;
  readonly state: PuzzleRenderState;
  readonly lines: StyledLine[];
  /** 焦点序号游标（与 collectViewComponents 的遍历顺序严格一致） */
  readonly focus: { index: number };
  readonly indent: number;
}

function renderNode(node: ViewNode, context: RenderContext): void {
  switch (node.type) {
    case "text":
      renderText(node, context);
      return;
    case "heading":
      renderHeading(node, context);
      return;
    case "column":
      renderColumn(node, context);
      return;
    case "row":
      renderRow(node, context);
      return;
    case "grid":
      renderGrid(node, context);
      return;
    case "divider":
      renderDivider(node, context);
      return;
    case "progress":
      renderProgress(node, context);
      return;
    case "cloze":
      renderCloze(node, context);
      return;
    case "choices":
      renderChoices(node, context);
      return;
    case "input":
      renderInput(node, context);
      return;
    case "self-rate":
      renderSelfRate(node, context);
      return;
    case "reveal":
      renderReveal(node, context);
      return;
    case "actions":
      renderActions(node, context);
      return;
    case "button":
      renderButton(node, context);
      return;
    case "annotation":
      renderAnnotation(node, context);
      return;
    case "tags":
      renderTags(node, context);
      return;
    default:
      renderUnknown(node, context);
  }
}

function renderText(node: TextViewNode, context: RenderContext): void {
  // 未知 role（手工构造/未来 IR 的非法枚举）降级为 plain，避免生成
  // \x1b[undefinedm 之类的非法 ANSI；IR 校验层会先拒绝，这里只是渲染兜底。
  const style = node.role !== undefined
    ? ROLE_STYLES[node.role] ?? "plain"
    : "plain";
  for (const line of node.text.split(/\r?\n/)) pushText(context, line, style);
}

function renderHeading(node: HeadingViewNode, context: RenderContext): void {
  const prefix = node.level === 3 ? "· " : node.level === 2 ? "── " : "━━ ";
  pushLine(context, [{ text: prefix + node.text, style: "heading" }]);
}

function renderColumn(node: ColumnViewNode, context: RenderContext): void {
  const gap = gapBlankLines(node.gap);
  for (const [index, child] of node.children.entries()) {
    if (index > 0) {
      for (let count = 0; count < gap; count += 1) context.lines.push([]);
    }
    renderNode(child, context);
  }
}

function renderRow(node: RowViewNode, context: RenderContext): void {
  const gap = gapSpaces(node.gap);
  const children: StyledLine[][] = node.children.map((child) => {
    const lines: StyledLine[] = [];
    renderNode(child, { ...context, lines, indent: 0 });
    return lines;
  });

  // 横排只对「每个子节点恰好一行」有意义；否则退化为纵向排列
  if (children.every((lines) => lines.length === 1)) {
    const combined: Segment[] = [];
    for (const [index, lines] of children.entries()) {
      if (index > 0 && gap > 0) {
        combined.push({ text: " ".repeat(gap), style: "plain" });
      }
      combined.push(...(lines[0] ?? []));
    }
    pushLine(context, combined);
    return;
  }
  for (const lines of children) {
    for (const line of lines) pushLine(context, line);
  }
}

function renderGrid(node: GridViewNode, context: RenderContext): void {
  const columns = Math.max(1, Math.floor(node.columns));
  const cells = node.children.map((child) => {
    const lines: StyledLine[] = [];
    renderNode(child, { ...context, lines, indent: 0 });
    return lines;
  });
  const rowCount = Math.ceil(cells.length / columns);
  for (let rowIndex = 0; rowIndex < rowCount; rowIndex += 1) {
    const group = cells.slice(rowIndex * columns, (rowIndex + 1) * columns);
    const widths = group.map((lines) =>
      Math.max(0, ...lines.map((line) => lineWidth(line)))
    );
    const height = Math.max(1, ...group.map((lines) => lines.length));
    for (let lineIndex = 0; lineIndex < height; lineIndex += 1) {
      const segments: Segment[] = [];
      for (const [columnIndex, lines] of group.entries()) {
        if (columnIndex > 0) segments.push({ text: "  ", style: "plain" });
        const line = lines[lineIndex] ?? [];
        segments.push(...line);
        const padding = (widths[columnIndex] ?? 0) - lineWidth(line);
        if (padding > 0) {
          segments.push({ text: " ".repeat(padding), style: "plain" });
        }
      }
      pushLine(context, segments);
    }
  }
}

function renderDivider(node: DividerViewNode, context: RenderContext): void {
  void node;
  const width = Math.max(
    8,
    Math.min(40, context.state.width - context.indent),
  );
  pushLine(context, [{ text: "─".repeat(width), style: "divider" }]);
}

function renderProgress(node: ProgressViewNode, context: RenderContext): void {
  const total = Math.max(1, node.total);
  const ratio = Math.min(1, Math.max(0, node.current / total));
  const available = Math.max(6, Math.min(20, context.state.width - 16));
  const filled = Math.round(ratio * available);
  const bar = "█".repeat(filled) + "░".repeat(available - filled);
  const label = node.label !== undefined ? ` ${node.label}` : "";
  pushLine(context, [
    {
      text: `[${bar}] ${node.current}/${node.total}${label}`,
      style: "progress",
    },
  ]);
}

function renderCloze(node: ClozeViewNode, context: RenderContext): void {
  if (node.label !== undefined) pushText(context, node.label, "label");
  const bankLayout = clozeBankLayout(node);
  if (bankLayout !== null) {
    renderBankCloze(node, bankLayout, context);
    return;
  }
  const segments: Segment[] = [];
  for (const token of node.tokens) {
    if (token.type === "text") {
      segments.push({ text: token.text, style: "plain" });
      continue;
    }
    const focused = context.focus.index === context.state.focusIndex;
    context.focus.index += 1;
    const value = context.state.values.get(token.id) ?? "";
    const placeholder = token.placeholder ??
      "_".repeat(Math.max(2, token.width ?? 4));
    const content = value !== "" ? value : placeholder;
    const style: SegmentStyle = focused
      ? "focus"
      : value !== ""
      ? "value"
      : "muted";
    segments.push({ text: focused ? "【" : "〔", style });
    segments.push({ text: content, style });
    segments.push({ text: focused ? "】" : "〕", style });
  }
  pushLine(context, segments);
}

/**
 * 选词填空：空位行 + 词库行（一个焦点组件，遍历序与 collectViewComponents 一致）
 *
 * 可用性按**值的使用次数**判定（同值 `×N` 表示有 N 份），重复答案不会被
 * 误判为"已用完"；单空/无 bank 的节点不会走到这里。
 */
function renderBankCloze(
  node: ClozeViewNode,
  layout: ClozeBankLayout,
  context: RenderContext,
): void {
  const focused = context.focus.index === context.state.focusIndex;
  context.focus.index += 1;

  const segments: Segment[] = [];
  for (const token of node.tokens) {
    if (token.type === "text") {
      segments.push({ text: token.text, style: "plain" });
      continue;
    }
    const value = context.state.values.get(token.id) ?? "";
    const placeholder = "_".repeat(Math.max(2, token.width ?? 4));
    const content = value !== "" ? value : placeholder;
    const style: SegmentStyle = value !== "" ? "value" : "muted";
    segments.push({ text: "〔", style });
    segments.push({ text: content, style });
    segments.push({ text: "〕", style });
  }
  pushLine(context, segments);

  const choices = bankWordChoices(layout.bank);
  // 只统计本空位的作答：values 是整题共享的 slot→文本表，别把其它控件的
  // 输入误算成词库词的使用次数。
  const answers: Record<string, string> = {};
  for (const slot of layout.blankSlots) {
    const value = context.state.values.get(slot);
    if (value !== undefined && value !== "") answers[slot] = value;
  }
  const chips: Segment[] = [{
    text: focused ? "❯ 词库 " : "  词库 ",
    style: focused ? "focus" : "label",
  }];
  for (const [index, choice] of choices.entries()) {
    if (index > 0) chips.push({ text: "  ", style: "plain" });
    const remaining = bankWordRemaining(layout.bank, answers, choice.word);
    const usedUp = remaining === 0;
    const label = choice.total > 1
      ? choice.word + "×" + String(choice.total)
      : choice.word;
    chips.push({
      text: String(index + 1) + ". " + label,
      style: usedUp ? "muted" : remaining < choice.total ? "value" : "plain",
    });
    if (usedUp) chips.push({ text: "（已用完）", style: "muted" });
  }
  pushLine(context, chips);
}

function renderChoices(node: ChoicesViewNode, context: RenderContext): void {
  const focused = context.focus.index === context.state.focusIndex;
  context.focus.index += 1;
  const choiceState = context.state.choices.get(node.slot);
  const active = choiceState?.active ?? 0;
  const selected = choiceState?.selected ?? new Set<string>();
  const marker = focused ? "❯ " : "  ";

  const title = node.label ?? (node.multiple === true ? "多选" : "单选");
  const suffix = node.multiple === true ? "（空格切换）" : "";
  pushLine(context, [{
    text: `${marker}${title}${suffix}`,
    style: focused ? "focus" : "label",
  }]);

  for (const [index, option] of node.options.entries()) {
    const isSelected = selected.has(option.id);
    const isActive = index === active;
    const box = node.multiple === true
      ? (isSelected ? "[x]" : "[ ]")
      : (isSelected ? "◉" : "○");
    const cursor = isActive ? "▸" : " ";
    const segments: Segment[] = [
      { text: `  ${marker}${cursor} `, style: focused ? "focus" : "plain" },
      { text: `${box} ${index + 1}. ${option.label}`, style: "plain" },
    ];
    if (isSelected) {
      segments.push({ text: " 已选", style: "value" });
    }
    pushLine(context, segments);
  }
}

function renderInput(node: InputViewNode, context: RenderContext): void {
  const focused = context.focus.index === context.state.focusIndex;
  context.focus.index += 1;
  const value = context.state.values.get(node.slot) ?? "";
  const label = node.label ?? node.slot;
  const segments: Segment[] = [
    { text: focused ? "❯ " : "  ", style: focused ? "focus" : "plain" },
    { text: `${label}: `, style: focused ? "focus" : "label" },
  ];
  if (value !== "") {
    segments.push({ text: value, style: focused ? "focus" : "value" });
  } else if (node.placeholder !== undefined) {
    segments.push({ text: node.placeholder, style: "muted" });
  } else {
    segments.push({ text: "（空）", style: "muted" });
  }
  if (focused) segments.push({ text: "▏", style: "focus" });
  pushLine(context, segments);
}

function renderSelfRate(node: SelfRateViewNode, context: RenderContext): void {
  const index = context.focus.index;
  const focused = index === context.state.focusIndex;
  context.focus.index += 1;
  const selected = context.state.ratings.get(index);
  const marker = focused ? "❯ " : "  ";
  const label = node.label ?? "自我评分";
  pushLine(context, [{
    text: `${marker}${label}（按 0–5 直接提交）`,
    style: focused ? "focus" : "label",
  }]);
  for (const option of node.options) {
    const isSelected = selected === option.rating;
    pushLine(context, [
      { text: `  ${marker}${isSelected ? "●" : "○"} `, style: "plain" },
      { text: `${option.rating} `, style: "value" },
      { text: option.label, style: "plain" },
    ]);
  }
}

function renderReveal(node: RevealViewNode, context: RenderContext): void {
  const open = resolveRevealOpen(node, {
    phase: context.state.phase,
    revealOverride: context.state.revealOverride,
  });
  if (!open) {
    pushText(context, `▸ ${node.label}（按 h 展开）`, "hint");
    return;
  }
  pushText(context, `▾ ${node.label}`, "label");
  const childContext: RenderContext = {
    ...context,
    indent: context.indent + 2,
  };
  for (const child of node.children) renderNode(child, childContext);
}

function renderActions(
  node: Extract<ViewNode, { type: "actions" }>,
  context: RenderContext,
): void {
  const inline: Segment[] = [];
  const rest: ViewNode[] = [];
  for (const child of node.children) {
    if (child.type !== "button") {
      rest.push(child);
      continue;
    }
    if (inline.length > 0) inline.push({ text: "  ", style: "plain" });
    inline.push(...buttonSegments(child));
  }
  if (inline.length > 0) pushLine(context, inline);
  for (const child of rest) renderNode(child, context);
}

function renderButton(node: ButtonViewNode, context: RenderContext): void {
  pushLine(context, buttonSegments(node));
}

function buttonSegments(node: ButtonViewNode): Segment[] {
  return [{
    text: `[${node.label}]`,
    style: node.tone === "primary" ? "primary" : "muted",
  }];
}

function renderAnnotation(
  node: AnnotationViewNode,
  context: RenderContext,
): void {
  if (node.label !== undefined) pushText(context, node.label, "label");
  for (const item of node.items) pushText(context, `· ${item}`, "annotation");
}

function renderTags(node: TagsViewNode, context: RenderContext): void {
  const label = node.label ?? "标签";
  pushLine(context, [
    { text: `${label}: `, style: "label" },
    { text: node.items.join(" · "), style: "annotation" },
  ]);
}

/** 运行期未知节点：降级为「警告 + 可提取文本」 */
function renderUnknown(node: ViewNode, context: RenderContext): void {
  const raw: unknown = node;
  const type = unknownField(raw, "type");
  const name = typeof type === "string" ? type : "?";
  pushText(context, `⚠ 未知组件 ${name}（已降级为文本）`, "warning");
  const text = unknownField(raw, "text") ?? unknownField(raw, "label");
  if (typeof text === "string" && text.length > 0) {
    pushText(context, text, "secondary");
  }
}

function unknownField(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null) return undefined;
  return (value as Record<string, unknown>)[key];
}

// ============================================================================
// 状态行（提示/反馈/帮助）
// ============================================================================

/** 输入阶段底部帮助 */
const INPUT_HELP =
  "Tab/↑↓ 切换焦点 · Enter 提交 · h 提示/答案 · r 重置 · q 中止";

/** 词库点选聚焦时的帮助（数字选词 / Backspace 撤回） */
const BANK_INPUT_HELP =
  "1–9 选词（填入第一个空位） · Backspace 撤回最后空位 · Enter 提交 · h 提示 · r 重置 · q 中止";

function renderStatus(context: RenderContext): void {
  const { state } = context;
  if (state.phase === "input") {
    context.lines.push([]);
    if (state.warning !== undefined) {
      pushText(context, `⚠ ${state.warning}`, "warning");
    }
    const focused = collectViewComponents(context.instance.view, {
      phase: state.phase,
      revealOverride: state.revealOverride,
    })[state.focusIndex];
    pushText(
      context,
      focused?.kind === "cloze-bank" ? BANK_INPUT_HELP : INPUT_HELP,
      "muted",
    );
    return;
  }

  context.lines.push([]);
  pushText(context, "── 反馈 ──", "divider");
  if (state.phase === "aborted") {
    pushText(context, "已中止（本次交互不提交）", "wrong");
    return;
  }
  if (state.warning !== undefined) {
    pushText(context, `⚠ ${state.warning}`, "warning");
  }
  renderFeedback(context);
  pushText(context, "按 Enter 返回 · h 切换提示/答案 · q 退出", "muted");
}

function renderFeedback(context: RenderContext): void {
  const { instance, state } = context;
  const outcome = state.outcome;
  if (outcome === undefined) return;

  if (instance.grading.mode === "self") {
    pushText(context, `✓ 自评已记录：rating ${outcome.rating}`, "correct");
    return;
  }

  pushText(
    context,
    outcome.correct === true ? "✓ 正确" : "✗ 错误",
    outcome.correct === true ? "correct" : "wrong",
  );

  const interaction = state.interaction;
  if (interaction === undefined || interaction.mode !== "auto") return;

  if (instance.grading.mode === "auto") {
    for (const [slot, expected] of Object.entries(instance.grading.expected)) {
      const correct = outcome.details?.[slot] === true;
      pushLine(context, [
        {
          text: correct ? "  ✓ " : "  ✗ ",
          style: correct ? "correct" : "wrong",
        },
        { text: `${slot}：`, style: "label" },
        { text: formatActual(interaction.values[slot]), style: "plain" },
      ]);
      pushLine(context, [
        { text: "    正确答案 ", style: "muted" },
        { text: formatExpected(expected), style: "correct" },
      ]);
    }
  }
  pushText(context, `rating: ${outcome.rating}`, "rating");
}

function formatActual(value: string | string[] | undefined): string {
  if (value === undefined) return "（未作答）";
  if (Array.isArray(value)) {
    return value.length === 0 ? "（未选择）" : value.join(" | ");
  }
  return value === "" ? "（空）" : value;
}

function formatExpected(value: string | string[]): string {
  return Array.isArray(value) ? value.join(" | ") : value;
}

// ============================================================================
// 工具
// ============================================================================

function pushLine(context: RenderContext, segments: readonly Segment[]): void {
  const line: Segment[] = [];
  if (context.indent > 0) {
    line.push({ text: " ".repeat(context.indent), style: "plain" });
  }
  line.push(...segments);
  context.lines.push(line);
}

function pushText(
  context: RenderContext,
  text: string,
  style: SegmentStyle,
): void {
  pushLine(context, [{ text, style }]);
}

/** gap 对应的空行数 */
function gapBlankLines(gap: "sm" | "md" | "lg" | undefined): number {
  switch (gap) {
    case "md":
      return 1;
    case "lg":
      return 2;
    default:
      return 0;
  }
}

/** gap 对应的横向空格数 */
function gapSpaces(gap: "sm" | "md" | "lg" | undefined): number {
  switch (gap) {
    case "md":
      return 2;
    case "lg":
      return 3;
    default:
      return 1;
  }
}

/** 逻辑行的显示宽度 */
function lineWidth(line: StyledLine): number {
  let width = 0;
  for (const segment of line) width += stringWidth(sanitizeText(segment.text));
  return width;
}

/** 去掉控制字符，避免 IR 文本注入 ANSI 或破坏排版 */
function sanitizeText(text: string): string {
  // 保留普通可打印字符；控制字符（含 ESC）一律剔除（有意匹配控制字符）
  // deno-lint-ignore no-control-regex
  return text.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "");
}

/** 按显示宽度折行（中文/emoji 占 2 列，宽字符不会被从中间切开） */
function wrapStyledLine(line: StyledLine, width: number): StyledLine[] {
  const rows: StyledLine[] = [];
  let row: StyledLine = [];
  let column = 0;
  const flush = (): void => {
    rows.push(row);
    row = [];
    column = 0;
  };

  for (const segment of line) {
    const text = sanitizeText(segment.text);
    let chunk = "";
    for (const char of text) {
      const charColumns = charWidth(char.codePointAt(0) ?? 0);
      if (charColumns > 0 && column + charColumns > width) {
        if (chunk !== "") {
          row.push({ text: chunk, style: segment.style });
          chunk = "";
        }
        flush();
      }
      chunk += char;
      column += charColumns;
    }
    if (chunk !== "") row.push({ text: chunk, style: segment.style });
  }
  rows.push(row);
  return rows;
}

/** 给一行加上 SGR 样式（color=false 时输出纯文本） */
function paintLine(line: StyledLine, color: boolean): string {
  let output = "";
  for (const segment of line) {
    const text = sanitizeText(segment.text);
    if (!color || segment.style === "plain") {
      output += text;
      continue;
    }
    const code = STYLE_CODES[segment.style];
    // 未知样式值：按纯文本输出，绝不产出 "undefined" SGR 参数
    if (code === undefined) {
      output += text;
      continue;
    }
    output += `\x1b[${code}m${text}\x1b[0m`;
  }
  return output;
}
