/// <reference lib="dom" />
/// <reference lib="dom.iterable" />

/**
 * Puzzle IR → DOM 渲染器
 *
 * 只解析 IR v1 的 `view` 抽象组件树，不执行 Lisp、不读取 `data`/`needs`：
 *
 * - 把 16 种原语渲染成可访问的 DOM（column/row/grid/divider/progress/
 *   text/heading/cloze+blank/choices/input/self-rate/reveal/actions/button/
 *   annotation/tags）；
 * - 收集用户输入，交给 `model.ts` 组装成 `PuzzleInteraction`；
 * - 提交后禁用表单、展开 `after-submit` 的 reveal、展示判分反馈。
 *
 * 未知原语（未来 IR 版本）降级为「警告 + 可提取文本」，绝不让整页崩溃。
 * 本文件只用 DOM/fetch 类型，不 import Deno API。
 * @module
 */

import type { Rating } from "../models/particles/types.ts";
import {
  assignBankWord,
  bankWordChoices,
  bankWordRemaining,
  type ClozeBankLayout,
  clozeBankLayout,
} from "../puzzles/bank.ts";
import type {
  ButtonViewNode,
  ChoicesViewNode,
  ClozeViewNode,
  InputViewNode,
  ProgressViewNode,
  PuzzleInstance,
  PuzzleInteraction,
  PuzzleOutcome,
  RevealViewNode,
  SelfRateViewNode,
  ViewNode,
} from "../puzzles/ir.ts";
import {
  buildFeedback,
  buildInteraction,
  describeBlank,
  type FeedbackModel,
  resolveRevealOpen,
  type WebPuzzlePhase,
} from "./model.ts";

/** 渲染器回调；渲染器只负责 UI，网络请求由 app 决定 */
export interface RendererOptions {
  /** 用户请求提交（点击 IR 的 submit 按钮，或在输入项里按 Enter） */
  onSubmit: () => void;
  /** 用户请求重置当前题（点击 IR 的 reset 按钮）；不传则按钮无动作 */
  onReset?: () => void;
}

/** 渲染器对外 API */
export interface PuzzleRenderer {
  /**
   * 从当前 DOM 收集 `PuzzleInteraction`。
   *
   * 自评题未选择时返回 `null`，并在页面上显示提示（不抛错）。
   */
  getInteraction(): PuzzleInteraction | null;
  /** 展示判分反馈：禁用输入、展开 after-submit 的 reveal、追加反馈卡片 */
  showOutcome(outcome: PuzzleOutcome, interaction: PuzzleInteraction): void;
  /** 清空反馈、恢复作答阶段（反馈禁用状态会解除） */
  clearFeedback(): void;
  /** 显示行内提示（如「请先选择记忆程度」） */
  showWarning(message: string): void;
  /** 清除行内提示 */
  clearWarning(): void;
  /** 请求进行中：临时禁用所有控件，防止重复提交 */
  setBusy(busy: boolean): void;
  /** 聚焦第一个可交互控件（键盘可达性） */
  focusFirst(): void;
  /** 从容器上移除 DOM 与监听器 */
  destroy(): void;
}

/**
 * 在容器里渲染一个谜题。
 *
 * 会替换容器原有内容；同一容器重复渲染前请先 `destroy()` 旧实例。
 */
export function renderPuzzle(
  container: HTMLElement,
  instance: PuzzleInstance,
  options: RendererOptions,
): PuzzleRenderer {
  return new PuzzleDomRenderer(container, instance, options);
}

// ============================================================================
// 控件注册表
// ============================================================================

interface ChoiceControl {
  readonly multiple: boolean;
  readonly options: readonly { readonly disabled?: boolean }[];
  readonly inputs: readonly HTMLInputElement[];
}

interface RevealControl {
  readonly element: HTMLDetailsElement;
  readonly open: "manual" | "auto" | "after-submit";
}

/** 新建元素的小工具（带可选 class / 文本，避免各处重复 setAttribute） */
function createElement<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (className !== undefined) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

/** 文本 role → CSS class（role 是 IR 枚举，映射失败时回退 primary） */
function roleClass(role: string | undefined): string {
  switch (role) {
    case "secondary":
    case "annotation":
    case "translation":
    case "hint":
    case "explanation":
    case "muted":
      return `hw-role-${role}`;
    default:
      return "hw-role-primary";
  }
}

/** 数字键盘快捷键 "0"–"5" → Rating，其他返回 null */
function shortcutRating(key: string): Rating | null {
  switch (key) {
    case "0":
      return 0;
    case "1":
      return 1;
    case "2":
      return 2;
    case "3":
      return 3;
    case "4":
      return 4;
    case "5":
      return 5;
    default:
      return null;
  }
}

/** 运行期未知节点：安全地读出 type/text/label */
function unknownRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

// ============================================================================
// DOM 渲染器
// ============================================================================

class PuzzleDomRenderer implements PuzzleRenderer {
  readonly #instance: PuzzleInstance;
  readonly #options: RendererOptions;
  readonly #root: HTMLDivElement;
  readonly #warningEl: HTMLParagraphElement;
  readonly #feedbackHost: HTMLDivElement;

  readonly #textControls = new Map<
    string,
    HTMLInputElement | HTMLTextAreaElement
  >();
  /** 词库点选：空位 → 当前填入的值（只含已填；提交时并入 text） */
  #bankAnswers: Record<string, string> = {};
  /** 词库空位元素（判分后标绿/标红；重渲染时自动清理失效元素） */
  readonly #bankBlankControls = new Map<string, HTMLButtonElement>();
  /** 词库词条按钮（锁定/用完态由 #syncDisabled 统一处理） */
  #bankWordButtons: HTMLButtonElement[] = [];
  readonly #choiceControls = new Map<string, ChoiceControl>();
  readonly #rateButtons: HTMLButtonElement[] = [];
  readonly #revealControls: RevealControl[] = [];
  readonly #submitButtons: HTMLButtonElement[] = [];
  readonly #resetButtons: HTMLButtonElement[] = [];

  #phase: WebPuzzlePhase = "input";
  #busy = false;
  #selectedRating: Rating | null = null;
  /**
   * 自评题且视图没有 submit 按钮（如 legacy recognition）时，点击 0–5 选项
   * 立即提交——IR 契约里没有别的提交方式（TUI 参考实现同样如此）。
   */
  #autoSubmitSelfRate = false;
  #uniqueId = 0;
  #disposed = false;

  constructor(
    container: HTMLElement,
    instance: PuzzleInstance,
    options: RendererOptions,
  ) {
    this.#instance = instance;
    this.#options = options;

    const root = createElement("div", "hw-puzzle");
    root.setAttribute("role", "form");
    root.setAttribute("aria-label", instance.kind);
    root.dataset["puzzleId"] = instance.id;

    const warning = createElement("p", "hw-warning");
    warning.setAttribute("role", "status");
    warning.hidden = true;

    const feedbackHost = createElement("div", "hw-feedback-host");
    root.append(this.#renderNode(instance.view), warning, feedbackHost);
    root.addEventListener("keydown", this.#handleKeyDown);
    container.replaceChildren(root);

    this.#root = root;
    this.#warningEl = warning;
    this.#feedbackHost = feedbackHost;
    this.#autoSubmitSelfRate = instance.grading.mode === "self" &&
      this.#submitButtons.length === 0 && this.#rateButtons.length > 0;

    this.#syncDisabled();
  }

  // --------------------------------------------------------------------------
  // 对外 API
  // --------------------------------------------------------------------------

  getInteraction(): PuzzleInteraction | null {
    if (this.#disposed || this.#phase !== "input") return null;

    const text: Record<string, string> = {};
    for (const [slot, element] of this.#textControls) {
      text[slot] = element.value;
    }
    // 词库点选的作答与文本输入走同一个 draft.text 通道（cloze slot → 词）。
    for (const [slot, value] of Object.entries(this.#bankAnswers)) {
      text[slot] = value;
    }
    const choices: Record<string, readonly string[]> = {};
    for (const [slot, control] of this.#choiceControls) {
      choices[slot] = control.inputs
        .filter((input) => input.checked && !input.disabled)
        .map((input) => input.value);
    }

    const result = buildInteraction(this.#instance, {
      text,
      choices,
      rating: this.#selectedRating,
    });
    if (!result.ok) {
      this.showWarning(result.error);
      this.#rateButtons[0]?.focus({ preventScroll: true });
      return null;
    }
    this.clearWarning();
    return result.interaction;
  }

  showOutcome(outcome: PuzzleOutcome, interaction: PuzzleInteraction): void {
    if (this.#disposed) return;
    this.#phase = "feedback";
    this.#syncDisabled();

    // after-submit 的 reveal 在判分后自动展开
    for (const reveal of this.#revealControls) {
      if (reveal.open === "after-submit") reveal.element.open = true;
    }

    // 文本/填空：按权威 details 给输入框/词库空位标绿/标红，便于快速定位
    if (outcome.details !== undefined) {
      for (const [slot, correct] of Object.entries(outcome.details)) {
        const className = correct ? "hw-correct" : "hw-wrong";
        this.#textControls.get(slot)?.classList.add(className);
        this.#bankBlankControls.get(slot)?.classList.add(className);
      }
    }

    const model = buildFeedback(this.#instance, interaction, outcome);
    this.#feedbackHost.replaceChildren(this.#renderFeedback(model));
    this.#root.classList.add("hw-locked");
    this.#feedbackHost.scrollIntoView({ block: "nearest" });
  }

  clearFeedback(): void {
    if (this.#disposed) return;
    this.#phase = "input";
    this.#feedbackHost.replaceChildren();
    this.#root.classList.remove("hw-locked");
    this.#selectedRating = null;
    for (const button of this.#rateButtons) {
      button.setAttribute("aria-pressed", "false");
      button.classList.remove("hw-rate-selected");
    }
    for (const element of this.#textControls.values()) {
      element.classList.remove("hw-correct", "hw-wrong");
    }
    for (const element of this.#bankBlankControls.values()) {
      element.classList.remove("hw-correct", "hw-wrong");
    }
    this.#syncDisabled();
  }

  showWarning(message: string): void {
    this.#warningEl.textContent = message;
    this.#warningEl.hidden = message === "";
  }

  clearWarning(): void {
    this.showWarning("");
  }

  setBusy(busy: boolean): void {
    if (this.#disposed) return;
    this.#busy = busy;
    this.#root.setAttribute("aria-busy", busy ? "true" : "false");
    this.#syncDisabled();
  }

  focusFirst(): void {
    const preferred = this.#root.querySelector<HTMLElement>(
      ".hw-bank-word:not([disabled]), .hw-input, .hw-choice-input, .hw-rate-btn",
    );
    preferred?.focus({ preventScroll: true });
  }

  destroy(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#root.removeEventListener("keydown", this.#handleKeyDown);
    this.#root.remove();
  }

  // --------------------------------------------------------------------------
  // 禁用状态
  // --------------------------------------------------------------------------

  #syncDisabled(): void {
    const locked = this.#phase === "feedback" || this.#busy;
    for (const element of this.#textControls.values()) {
      element.disabled = locked;
    }
    for (const control of this.#choiceControls.values()) {
      for (const [index, input] of control.inputs.entries()) {
        const optionDisabled = control.options[index]?.disabled === true;
        input.disabled = locked || optionDisabled;
      }
    }
    for (const button of this.#rateButtons) button.disabled = locked;
    for (const button of this.#bankWordButtons) {
      button.disabled = locked || button.dataset["remaining"] === "0";
    }
    for (const element of this.#bankBlankControls.values()) {
      element.disabled = locked || element.dataset["filled"] !== "true";
    }
    for (const button of this.#submitButtons) button.disabled = locked;
    for (const button of this.#resetButtons) button.disabled = locked;
  }

  // --------------------------------------------------------------------------
  // 键盘
  // --------------------------------------------------------------------------

  readonly #handleKeyDown = (event: KeyboardEvent): void => {
    if (this.#disposed || this.#phase !== "input" || this.#busy) return;
    // 中文 IME 组词中的 Enter 不提交：isComposing 是标准信号，keyCode 229 兜底
    if (event.isComposing || event.keyCode === 229) return;

    const target = event.target;

    if (event.key === "Enter") {
      // textarea 里 Enter 是换行；按钮/summary 保持原生行为，避免重复触发
      if (target instanceof HTMLTextAreaElement) return;
      if (target instanceof HTMLButtonElement) return;
      if (target instanceof HTMLElement && target.tagName === "SUMMARY") return;
      event.preventDefault();
      this.#options.onSubmit();
      return;
    }

    if (this.#rateButtons.length === 0) return;
    if (target instanceof HTMLInputElement) return;
    if (target instanceof HTMLTextAreaElement) return;
    const rating = shortcutRating(event.key);
    if (rating === null) return;
    event.preventDefault();
    this.#selectRating(rating);
  };

  #selectRating(rating: Rating): void {
    this.#selectedRating = rating;
    for (const button of this.#rateButtons) {
      const selected = button.dataset["rating"] === String(rating);
      button.setAttribute("aria-pressed", selected ? "true" : "false");
      button.classList.toggle("hw-rate-selected", selected);
    }
    this.clearWarning();
    if (this.#autoSubmitSelfRate) this.#options.onSubmit();
  }

  // --------------------------------------------------------------------------
  // 视图节点渲染
  // --------------------------------------------------------------------------

  #nextId(): string {
    this.#uniqueId += 1;
    return `hw-${this.#uniqueId}`;
  }

  #renderChildren(
    className: string,
    children: readonly ViewNode[],
    gap?: "sm" | "md" | "lg",
  ): HTMLElement {
    const element = createElement("div", className);
    if (gap !== undefined) element.classList.add(`hw-gap-${gap}`);
    for (const child of children) element.append(this.#renderNode(child));
    return element;
  }

  #renderNode(node: ViewNode): Node {
    switch (node.type) {
      case "text":
        return createElement("p", `hw-text ${roleClass(node.role)}`, node.text);

      case "heading": {
        const tag = node.level === 1 ? "h1" : node.level === 3 ? "h3" : "h2";
        return createElement(tag, "hw-heading", node.text);
      }

      case "column":
        return this.#renderChildren("hw-column", node.children, node.gap);

      case "row": {
        const element = this.#renderChildren("hw-row", node.children, node.gap);
        if (node.wrap === true) element.classList.add("hw-wrap");
        return element;
      }

      case "grid": {
        const element = createElement("div", "hw-grid");
        const columns = Math.max(1, Math.floor(node.columns));
        element.style.setProperty("--hw-cols", String(columns));
        for (const child of node.children) {
          element.append(this.#renderNode(child));
        }
        return element;
      }

      case "divider":
        return createElement("hr", "hw-divider");

      case "progress":
        return this.#renderProgress(node);

      case "cloze":
        return this.#renderCloze(node);

      case "choices":
        return this.#renderChoices(node);

      case "input":
        return this.#renderInput(node);

      case "self-rate":
        return this.#renderSelfRate(node);

      case "reveal":
        return this.#renderReveal(node);

      case "actions": {
        const element = createElement("div", "hw-actions");
        for (const child of node.children) {
          element.append(this.#renderNode(child));
        }
        return element;
      }

      case "button":
        return this.#renderButton(node);

      case "annotation": {
        const element = createElement("aside", "hw-annotation");
        if (node.label !== undefined) {
          element.append(createElement("p", "hw-label", node.label));
        }
        const list = createElement("ul", "hw-annotation-list");
        for (const item of node.items) {
          list.append(createElement("li", "hw-annotation-item", item));
        }
        element.append(list);
        return element;
      }

      case "tags": {
        const element = createElement("div", "hw-tags");
        if (node.label !== undefined) {
          element.append(createElement("span", "hw-label", node.label));
        }
        const list = createElement("ul", "hw-tag-list");
        for (const item of node.items) {
          list.append(createElement("li", "hw-tag", item));
        }
        element.append(list);
        return element;
      }

      default: {
        // 运行期未知节点（未来 IR 版本）：降级为警告 + 可提取文本
        const raw: unknown = node;
        return this.#renderUnknown(raw);
      }
    }
  }

  #renderUnknown(raw: unknown): HTMLElement {
    const record = unknownRecord(raw);
    const rawType = record?.["type"];
    const type = typeof rawType === "string" ? rawType : "?";
    const wrapper = createElement("div", "hw-unknown");
    wrapper.append(
      createElement("p", "hw-warning", `⚠ 未支持的组件「${type}」已降级为文本`),
    );
    const rawText = record?.["text"] ?? record?.["label"];
    if (typeof rawText === "string" && rawText !== "") {
      wrapper.append(createElement("p", "hw-text hw-role-secondary", rawText));
    }
    return wrapper;
  }

  #renderProgress(node: ProgressViewNode): HTMLElement {
    const wrapper = createElement("div", "hw-progress");
    if (node.label !== undefined) {
      wrapper.append(createElement("span", "hw-progress-label", node.label));
    }
    const total = Math.max(0, node.total);
    const current = Math.min(total, Math.max(0, node.current));
    const track = createElement("div", "hw-progress-track");
    track.setAttribute("role", "progressbar");
    track.setAttribute("aria-valuemin", "0");
    track.setAttribute("aria-valuemax", String(total));
    track.setAttribute("aria-valuenow", String(current));
    const fill = createElement("div", "hw-progress-fill");
    fill.style.width = total > 0
      ? `${Math.round((current / total) * 100)}%`
      : "0%";
    track.append(fill);
    wrapper.append(
      track,
      createElement("span", "hw-progress-text", `${current} / ${total}`),
    );
    return wrapper;
  }

  #renderCloze(node: ClozeViewNode): HTMLElement {
    // 多空 bank 走点选；无 bank / 单空（含旧 IR 单空 bank）回退文本输入。
    const layout = clozeBankLayout(node);
    if (layout !== null) return this.#renderBankCloze(node, layout);
    return this.#renderTextCloze(node);
  }

  /** 文本输入型 cloze（无 bank / 单空回退） */
  #renderTextCloze(node: ClozeViewNode): HTMLElement {
    const wrapper = createElement("div", "hw-cloze");
    wrapper.setAttribute("role", "group");
    if (node.label !== undefined) {
      wrapper.setAttribute("aria-label", node.label);
      wrapper.append(createElement("p", "hw-label", node.label));
    }
    if (node.size !== undefined) {
      wrapper.classList.add("hw-cloze-" + node.size);
    }

    let blankIndex = 0;
    for (const token of node.tokens) {
      if (token.type === "text") {
        wrapper.append(createElement("span", "hw-cloze-text", token.text));
        continue;
      }
      blankIndex += 1;
      const input = createElement("input", "hw-input hw-blank");
      input.type = "text";
      input.autocomplete = "off";
      input.spellcheck = false;
      input.setAttribute("aria-label", describeBlank(node.label, blankIndex));
      input.dataset["slot"] = token.id;
      if (token.placeholder !== undefined) {
        input.placeholder = token.placeholder;
      }
      const width = Math.min(40, Math.max(4, token.width ?? 8));
      input.style.width = width + "ch";
      this.#textControls.set(token.id, input);
      wrapper.append(input);
    }
    return wrapper;
  }

  /**
   * 多空词库点选 cloze
   *
   * 点词 → 填入第一个空位（同值多份时按剩余次数判断，重复答案不会卡死）；
   * 点已填的空位 → 清空。行为与 TUI 参考实现共享 `puzzles/bank.ts` 的语义。
   */
  #renderBankCloze(
    node: ClozeViewNode,
    layout: ClozeBankLayout,
  ): HTMLElement {
    const wrapper = createElement("div", "hw-cloze hw-cloze-bank");
    wrapper.setAttribute("role", "group");
    if (node.size !== undefined) {
      wrapper.classList.add("hw-cloze-" + node.size);
    }

    const render = (): void => {
      // 清掉上一轮渲染后已脱离文档的元素登记
      for (const [slot, element] of [...this.#bankBlankControls]) {
        if (!element.isConnected) this.#bankBlankControls.delete(slot);
      }
      this.#bankWordButtons = this.#bankWordButtons.filter((button) =>
        button.isConnected
      );

      const tokens = createElement("div", "hw-bank-tokens");
      let blankIndex = 0;
      for (const token of node.tokens) {
        if (token.type === "text") {
          tokens.append(createElement("span", "hw-cloze-text", token.text));
          continue;
        }
        blankIndex += 1;
        const value = this.#bankAnswers[token.id] ?? "";
        const blank = createElement("button", "hw-bank-blank");
        blank.type = "button";
        blank.dataset["slot"] = token.id;
        blank.dataset["filled"] = value === "" ? "false" : "true";
        blank.setAttribute("aria-label", describeBlank(node.label, blankIndex));
        if (value === "") {
          blank.textContent = token.placeholder ?? "＿＿";
          blank.classList.add("hw-bank-blank-empty");
        } else {
          blank.textContent = value;
          blank.addEventListener("click", () => {
            if (!this.#canEdit()) return;
            this.#clearBankBlank(token.id);
            render();
          });
        }
        this.#bankBlankControls.set(token.id, blank);
        tokens.append(blank);
      }

      wrapper.replaceChildren();
      if (node.label !== undefined) {
        wrapper.append(createElement("p", "hw-label", node.label));
      }
      wrapper.append(tokens);
      wrapper.append(this.#renderBankWords(layout, render));
      this.#syncDisabled();
    };

    render();
    return wrapper;
  }

  /** 词库词条行；`rerender` 在点词成功后重画当前 cloze 节点 */
  #renderBankWords(
    layout: ClozeBankLayout,
    rerender: () => void,
  ): HTMLElement {
    const host = createElement("div", "hw-bank-words");
    host.append(createElement("span", "hw-bank-label", "词库："));
    for (const choice of bankWordChoices(layout.bank)) {
      const remaining = bankWordRemaining(
        layout.bank,
        this.#bankAnswers,
        choice.word,
      );
      const button = createElement("button", "hw-bank-word");
      button.type = "button";
      button.dataset["word"] = choice.word;
      button.dataset["remaining"] = String(remaining);
      const label = choice.total > 1
        ? choice.word + "（" + remaining + "/" + choice.total + "）"
        : choice.word;
      button.textContent = label;
      if (remaining === 0) button.classList.add("hw-bank-word-used");
      button.setAttribute(
        "aria-label",
        remaining === 0 ? choice.word + "（已用完）" : label,
      );
      button.addEventListener("click", () => {
        if (!this.#canEdit()) return;
        const next = assignBankWord(layout, this.#bankAnswers, choice.word);
        if (next === null) return;
        this.#bankAnswers = next;
        rerender();
      });
      this.#bankWordButtons.push(button);
      host.append(button);
    }
    return host;
  }

  /** 当前是否允许编辑（输入阶段 + 未销毁 + 非请求中） */
  #canEdit(): boolean {
    return !this.#disposed && this.#phase === "input" && !this.#busy;
  }

  /** 清空一个词库空位（点已填空位） */
  #clearBankBlank(slot: string): void {
    if (!(slot in this.#bankAnswers)) return;
    const next: Record<string, string> = { ...this.#bankAnswers };
    delete next[slot];
    this.#bankAnswers = next;
  }

  #renderChoices(node: ChoicesViewNode): HTMLElement {
    const fieldset = createElement("fieldset", "hw-choices");
    fieldset.append(
      createElement(
        "legend",
        "hw-label",
        node.label ?? (node.multiple === true ? "多选" : "单选"),
      ),
    );

    const list = createElement("div", "hw-choice-list");
    const groupName = this.#nextId();
    const inputs: HTMLInputElement[] = [];
    for (const option of node.options) {
      const label = createElement("label", "hw-choice");
      const input = createElement("input", "hw-choice-input");
      input.type = node.multiple === true ? "checkbox" : "radio";
      input.name = groupName;
      input.value = option.id;
      if (option.disabled === true) {
        input.disabled = true;
        label.classList.add("hw-choice-disabled");
      }
      label.append(
        input,
        createElement("span", "hw-choice-label", option.label),
      );
      list.append(label);
      inputs.push(input);
    }
    fieldset.append(list);
    fieldset.dataset["slot"] = node.slot;
    this.#choiceControls.set(node.slot, {
      multiple: node.multiple === true,
      options: node.options,
      inputs,
    });
    return fieldset;
  }

  #renderInput(node: InputViewNode): HTMLElement {
    const wrapper = createElement("div", "hw-input-group");
    const id = this.#nextId();
    const label = createElement("label", "hw-label", node.label ?? node.slot);
    label.htmlFor = id;

    let control: HTMLInputElement | HTMLTextAreaElement;
    if (node.multiline === true) {
      const textarea = createElement("textarea", "hw-input hw-input-multiline");
      textarea.rows = 4;
      if (node.maxLength !== undefined) textarea.maxLength = node.maxLength;
      control = textarea;
    } else {
      const input = createElement("input", "hw-input");
      input.type = "text";
      if (node.maxLength !== undefined) input.maxLength = node.maxLength;
      control = input;
    }
    control.id = id;
    control.autocomplete = "off";
    control.dataset["slot"] = node.slot;
    if (node.placeholder !== undefined) control.placeholder = node.placeholder;

    this.#textControls.set(node.slot, control);
    wrapper.append(label, control);
    return wrapper;
  }

  #renderSelfRate(node: SelfRateViewNode): HTMLElement {
    const fieldset = createElement("fieldset", "hw-self-rate");
    fieldset.append(
      createElement("legend", "hw-label", node.label ?? "自我评分"),
    );

    const list = createElement("div", "hw-rate-list");
    for (const option of node.options) {
      const button = createElement("button", "hw-rate-btn");
      button.type = "button";
      button.setAttribute("aria-pressed", "false");
      button.dataset["rating"] = String(option.rating);
      button.dataset["widget"] = "self-rate";
      if (option.tone !== undefined) {
        button.classList.add(`hw-tone-${option.tone}`);
      }
      button.append(
        createElement("span", "hw-rate-value", String(option.rating)),
        createElement("span", "hw-rate-label", option.label),
      );
      if (option.shortcut !== undefined) {
        button.append(
          createElement("kbd", "hw-rate-shortcut", option.shortcut),
        );
      }
      button.addEventListener("click", () => {
        if (this.#disposed || this.#phase !== "input" || this.#busy) return;
        this.#selectRating(option.rating);
      });
      this.#rateButtons.push(button);
      list.append(button);
    }
    fieldset.append(list);
    return fieldset;
  }

  #renderReveal(node: RevealViewNode): HTMLElement {
    const details = createElement("details", "hw-reveal");
    const open = node.open ?? "manual";
    if (resolveRevealOpen(node, { phase: this.#phase })) details.open = true;

    details.append(createElement("summary", "hw-reveal-summary", node.label));
    const body = createElement("div", "hw-reveal-body");
    for (const child of node.children) body.append(this.#renderNode(child));
    details.append(body);

    this.#revealControls.push({ element: details, open });
    return details;
  }

  #renderButton(node: ButtonViewNode): HTMLElement {
    const button = createElement(
      "button",
      `hw-btn hw-btn-${node.tone ?? "primary"} hw-action-${node.action}`,
      node.label,
    );
    button.type = "button";
    button.dataset["action"] = node.action;
    if (node.action === "submit") {
      this.#submitButtons.push(button);
      button.addEventListener("click", () => {
        if (this.#disposed || this.#phase !== "input" || this.#busy) return;
        this.#options.onSubmit();
      });
    } else {
      this.#resetButtons.push(button);
      button.addEventListener("click", () => {
        if (this.#disposed || this.#phase !== "input" || this.#busy) return;
        this.#options.onReset?.();
      });
    }
    return button;
  }

  // --------------------------------------------------------------------------
  // 反馈渲染
  // --------------------------------------------------------------------------

  #renderFeedback(model: FeedbackModel): HTMLElement {
    const section = createElement(
      "section",
      `hw-feedback hw-feedback-${model.tone}`,
    );
    section.setAttribute("role", "status");

    const header = createElement("div", "hw-feedback-header");
    const icon = createElement(
      "span",
      "hw-feedback-icon",
      model.tone === "danger" ? "✗" : "✓",
    );
    icon.setAttribute("aria-hidden", "true");
    header.append(icon, createElement("h2", "hw-feedback-title", model.title));
    section.append(header);

    if (model.slots.length > 0) {
      const list = createElement("ul", "hw-feedback-slots");
      for (const slot of model.slots) {
        const item = createElement(
          "li",
          `hw-feedback-slot ${
            slot.correct ? "hw-slot-correct" : "hw-slot-wrong"
          }`,
        );
        const status = createElement(
          "span",
          "hw-feedback-status",
          slot.correct ? "✓" : "✗",
        );
        status.setAttribute("aria-label", slot.correct ? "正确" : "错误");

        const main = createElement("div", "hw-feedback-slot-main");
        main.append(
          createElement("span", "hw-feedback-label", slot.label),
          createElement("span", "hw-feedback-actual", slot.actual),
        );
        item.append(
          status,
          main,
          createElement(
            "span",
            "hw-feedback-expected",
            `正确答案：${slot.expected}`,
          ),
        );
        list.append(item);
      }
      section.append(list);
    }

    const rating = createElement("p", "hw-feedback-rating");
    rating.append(
      createElement("span", "hw-feedback-rating-label", "rating"),
      createElement("span", "hw-feedback-rating-value", String(model.rating)),
    );
    section.append(rating);
    return section;
  }
}
