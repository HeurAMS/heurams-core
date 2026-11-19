/**
 * Puzzle IR 通用交互控制器（终端 raw mode）
 *
 * 控制器只认 IR：遍历 `view` 提取可交互组件，维护焦点/输入/选择/自评状态，
 * 提交时调用 core 的 `gradePuzzle()` 得到权威 `PuzzleOutcome`，渲染反馈后返回。
 * 不针对 cngk / legacy 三型写死——新题型只要组合 IR v1 原语就能直接跑。
 *
 * 按键约定：
 *
 * - `Tab` / `↑` / `↓`：切换焦点（Shift-Tab 的 CSI 序列由 lispite 解析器丢弃，
 *   所以只提供单向 Tab + 上下键）；
 * - 文本输入：字符插入、`Backspace` 删除（中文按码点）；
 * - `choices`：`←` / `→` 移动并选择，数字 `1-9` 直接选，多选用空格切换；
 * - `cloze` 多空 bank：数字 `1-9` 选词填入第一个空位（同值按剩余次数占用），
 *   `Backspace` 撤回最后面已填的空位；单空/无 bank 时仍是文本输入；
 * - `self-rate`：数字 `0-5` 立即提交自评；
 * - `Enter`：提交 auto 题（空输入也提交，由 core 判错）；
 * - `h`：切换所有 reveal 的展开；`r`：重置当前题；`q`：中止；
 * - `Ctrl-C`：任意时刻中止。
 *
 * 注意：文本输入聚焦时 `q` / `r` / `h` 是普通字符（否则拼写题无法输入）；
 * 想在中止请用 `Ctrl-C`。反馈阶段 `Enter` / `q` 返回结果。
 * @module
 */

import type { KeyEvent } from "../../lispite/line_editor.ts";
import type { Rating } from "../../models/particles/types.ts";
import {
  assignBankWord,
  bankWordChoices,
  clearLastFilledBlank,
  type ClozeBankLayout,
  isBankComplete,
} from "../bank.ts";
import { gradePuzzle } from "../grade.ts";
import type {
  PuzzleInstance,
  PuzzleInteraction,
  PuzzleOutcome,
} from "../ir.ts";
import {
  type ChoicesComponent,
  type ClozeBankComponent,
  collectViewComponents,
  type PuzzleRenderState,
  renderPuzzleFrame,
  resolveRevealOpen,
  type TuiPhase,
  type ViewComponent,
} from "./render.ts";
import type { TuiTerminal } from "./terminal.ts";

/** 拿不到终端宽度时的回退列数 */
const FALLBACK_WIDTH = 80;

/** `runPuzzleTui` 选项 */
export interface PuzzleTuiOptions {
  terminal: TuiTerminal;
  /** 标题/进度（demo 会传 `"cngk-t · u/xxx · quick_review"`） */
  title?: string;
  /**
   * 非交互模式：直接用这个交互结果自动填充/判分/渲染反馈后返回，不读键盘。
   * demo `--auto` 与 headless 测试用；不能替代真实键盘测试。
   */
  autoInteraction?: PuzzleInteraction;
}

/** `runPuzzleTui` 结果 */
export interface PuzzleTuiResult {
  /** 提交（或中止时尽力收集）的交互 */
  interaction: PuzzleInteraction;
  /** core 判分结果（中止时为尽力判分，调用方应以 aborted 为准） */
  outcome: PuzzleOutcome;
  /** 是否被 q / Ctrl-C / EOF 中止（中止的交互不应回写调度） */
  aborted: boolean;
}

/** 运行一个谜题：渲染 → 收集交互 → 判分 → 反馈 → 返回 */
export async function runPuzzleTui(
  instance: PuzzleInstance,
  options: PuzzleTuiOptions,
): Promise<PuzzleTuiResult> {
  const controller = new PuzzleTuiController(instance, options);
  return await controller.run();
}

// ============================================================================
// 内部控制状态
// ============================================================================

/** 选择题的可变状态（渲染层只读） */
interface ChoiceState {
  active: number;
  selected: Set<string>;
}

/** 谜题交互控制器 */
class PuzzleTuiController {
  readonly #instance: PuzzleInstance;
  readonly #terminal: TuiTerminal;
  readonly #title: string | undefined;
  readonly #autoInteraction: PuzzleInteraction | undefined;

  #phase: TuiPhase = "input";
  #focusIndex = 0;
  #components: ViewComponent[] = [];
  readonly #values = new Map<string, string>();
  readonly #choices = new Map<string, ChoiceState>();
  readonly #ratings = new Map<number, Rating>();
  #revealOverride: boolean | undefined;
  #warning: string | undefined;
  #outcome: PuzzleOutcome | undefined;
  #interaction: PuzzleInteraction | undefined;
  #submitted: PuzzleTuiResult | undefined;
  #rawMode = false;

  constructor(instance: PuzzleInstance, options: PuzzleTuiOptions) {
    this.#instance = instance;
    this.#terminal = options.terminal;
    this.#title = options.title;
    this.#autoInteraction = options.autoInteraction;
  }

  /** 入口：管理 raw 模式，分发自动/交互流程 */
  async run(): Promise<PuzzleTuiResult> {
    if (this.#autoInteraction === undefined) {
      const setRawMode = this.#terminal.setRawMode;
      if (setRawMode !== undefined) {
        this.#rawMode = true;
        setRawMode.call(this.#terminal, true);
      }
    }
    try {
      if (this.#autoInteraction !== undefined) {
        return this.#runAuto(this.#autoInteraction);
      }
      return await this.#runInteractive();
    } finally {
      if (this.#rawMode) {
        this.#rawMode = false;
        this.#terminal.setRawMode?.(false);
      }
    }
  }

  // --------------------------------------------------------------------------
  // 流程
  // --------------------------------------------------------------------------

  /** 自动模式：填充 → 权威判分 → 渲染反馈 → 直接返回（不读键盘） */
  #runAuto(interaction: PuzzleInteraction): PuzzleTuiResult {
    this.#refreshComponents();
    this.#applyInteraction(interaction);
    const outcome = gradePuzzle(this.#instance, interaction);
    this.#phase = "feedback";
    this.#interaction = interaction;
    this.#outcome = outcome;
    this.#submitted = { interaction, outcome, aborted: false };
    this.#refreshComponents();
    this.#draw();
    return this.#submitted;
  }

  /** 交互模式：全量重绘 + 逐键处理 */
  async #runInteractive(): Promise<PuzzleTuiResult> {
    this.#refreshComponents();
    this.#draw();
    while (true) {
      const key = await this.#terminal.readKey();
      const result = key === null
        ? this.#handleEndOfInput()
        : this.#handleKey(key);
      // 全量重绘：每次按键后都按最新状态重画整帧
      this.#draw();
      if (result !== undefined) return result;
    }
  }

  #handleEndOfInput(): PuzzleTuiResult {
    if (this.#phase !== "input" && this.#submitted !== undefined) {
      return this.#submitted;
    }
    return this.#abort();
  }

  #handleKey(key: KeyEvent): PuzzleTuiResult | undefined {
    this.#warning = undefined;
    if (this.#phase !== "input") return this.#handleFeedbackKey(key);
    return this.#handleInputKey(key);
  }

  /** 反馈阶段：Enter/q 返回，h 继续切换 reveal */
  #handleFeedbackKey(key: KeyEvent): PuzzleTuiResult | undefined {
    switch (key.type) {
      case "enter":
      case "interrupt":
        return this.#submitted;
      case "char":
        if (key.char === "h" || key.char === "H") {
          this.#toggleReveals();
          return undefined;
        }
        if (key.char === "q" || key.char === "Q") return this.#submitted;
        return undefined;
      default:
        return undefined;
    }
  }

  /** 输入阶段：命令键 + 组件编辑 */
  #handleInputKey(key: KeyEvent): PuzzleTuiResult | undefined {
    switch (key.type) {
      case "interrupt":
      case "eof":
        return this.#abort();
      case "enter":
        this.#submit();
        return undefined;
      case "backspace":
      case "delete":
        this.#deleteBefore();
        return undefined;
      case "left":
        this.#moveChoice(-1);
        return undefined;
      case "right":
        this.#moveChoice(1);
        return undefined;
      case "up":
        this.#moveFocus(-1);
        return undefined;
      case "down":
        this.#moveFocus(1);
        return undefined;
      case "char":
        return this.#handleChar(key.char);
      default:
        // home/end/word-*/kill-*/clear-screen 等不影响本控制器的最小交互模型
        return undefined;
    }
  }

  /** 可打印字符：文本输入优先，其次才是命令键 */
  #handleChar(char: string): PuzzleTuiResult | undefined {
    if (char === "\t") {
      this.#moveFocus(1);
      return undefined;
    }

    const component = this.#focusedComponent();
    if (
      component !== undefined &&
      (component.kind === "input" || component.kind === "blank")
    ) {
      // 文本输入聚焦时 q/r/h 都是普通字符，避免拼写题无法输入
      this.#insertChar(component, char);
      return undefined;
    }

    switch (char) {
      case "q":
      case "Q":
        return this.#abort();
      case "r":
      case "R":
        this.#reset();
        return undefined;
      case "h":
      case "H":
        this.#toggleReveals();
        return undefined;
      case " ":
        this.#toggleActiveChoice();
        return undefined;
      default:
        break;
    }

    const digit = digitValue(char);
    if (digit === undefined) return undefined;
    return this.#handleDigit(digit, component);
  }

  /** 数字键：自评 / 选择 / 词库选词 / 兜底自评提交 */
  #handleDigit(
    digit: number,
    component: ViewComponent | undefined,
  ): PuzzleTuiResult | undefined {
    if (component !== undefined && component.kind === "cloze-bank") {
      this.#selectBankWord(component, digit);
      return undefined;
    }
    if (component !== undefined && component.kind === "self-rate") {
      this.#ratings.set(this.#focusIndex, digit as Rating);
      if (this.#instance.grading.mode === "self") this.#submit();
      return undefined;
    }
    if (component !== undefined && component.kind === "choices") {
      const index = digit - 1;
      if (index < 0 || index >= component.options.length) return undefined;
      this.#selectChoice(component, index, component.multiple);
      return undefined;
    }
    // 没有聚焦到自评组件时，self 题仍允许 0–5 直接提交（通用降级）
    if (this.#instance.grading.mode === "self") {
      if (digit < 0 || digit > 5) return undefined;
      const selfRateIndex = this.#components.findIndex((item) =>
        item.kind === "self-rate"
      );
      if (selfRateIndex >= 0) {
        this.#ratings.set(selfRateIndex, digit as Rating);
      }
      this.#submit();
    }
    return undefined;
  }

  // --------------------------------------------------------------------------
  // 提交 / 中止 / 重置
  // --------------------------------------------------------------------------

  /** 收集当前交互并交给 core 判分；进入反馈阶段。空输入也允许提交 */
  #submit(): void {
    const interaction = this.#buildInteraction();
    if (interaction === undefined) return; // 已设置 warning
    const outcome = gradePuzzle(this.#instance, interaction);
    this.#phase = "feedback";
    this.#interaction = interaction;
    this.#outcome = outcome;
    this.#warning = undefined;
    this.#submitted = { interaction, outcome, aborted: false };
    // after-submit 的 reveal 会在反馈阶段展开，同步一次组件表
    this.#refreshComponents();
  }

  /** 中止：尽力收集当前内容并给出结果，但 aborted=true 表示不应回写调度 */
  #abort(): PuzzleTuiResult {
    const interaction = this.#buildInteraction() ?? this.#fallbackInteraction();
    let outcome: PuzzleOutcome;
    try {
      outcome = gradePuzzle(this.#instance, interaction);
    } catch {
      // dry-run 判分理论上不会失败；万一失败也不能让中止流程崩溃
      outcome = { correct: null, rating: 0 };
    }
    this.#phase = "aborted";
    this.#warning = undefined;
    this.#interaction = undefined;
    this.#outcome = undefined;
    const result: PuzzleTuiResult = { interaction, outcome, aborted: true };
    this.#submitted = result;
    return result;
  }

  #fallbackInteraction(): PuzzleInteraction {
    if (this.#instance.grading.mode === "self") {
      return { mode: "self", rating: 0 };
    }
    return { mode: "auto", values: {} };
  }

  /** 重置当前题：清空输入/选择/自评/焦点/展开状态 */
  #reset(): void {
    this.#phase = "input";
    this.#focusIndex = 0;
    this.#values.clear();
    this.#choices.clear();
    this.#ratings.clear();
    this.#revealOverride = undefined;
    this.#warning = undefined;
    this.#outcome = undefined;
    this.#interaction = undefined;
    this.#submitted = undefined;
    this.#refreshComponents();
  }

  // --------------------------------------------------------------------------
  // 交互结果
  // --------------------------------------------------------------------------

  /** 按当前状态构造 `PuzzleInteraction`；self 题缺 self-rate 控件时降级 rating 0 */
  #buildInteraction(): PuzzleInteraction | undefined {
    const grading = this.#instance.grading;
    if (grading.mode === "self") {
      const rating = this.#currentSelfRating();
      if (rating !== undefined) return { mode: "self", rating };
      const hasSelfRate = this.#components.some((item) =>
        item.kind === "self-rate"
      );
      if (hasSelfRate) {
        this.#warning = "请先按 0–5 选择记忆程度（或 Ctrl-C 中止）";
        return undefined;
      }
      // 视图里没有 self-rate 控件也不能崩：用最低 rating 兜底
      return { mode: "self", rating: 0 };
    }

    const values: Record<string, string | string[]> = {};
    for (const component of this.#components) {
      switch (component.kind) {
        case "input":
        case "blank":
          values[component.slot] = this.#values.get(component.slot) ?? "";
          break;
        case "cloze-bank":
          for (const slot of component.layout.blankSlots) {
            values[slot] = this.#values.get(slot) ?? "";
          }
          break;
        case "choices": {
          const selected = this.#selectedOptionIds(component);
          values[component.slot] = component.multiple
            ? selected
            : (selected[0] ?? "");
          break;
        }
        case "self-rate":
          // auto 题不使用自评
          break;
      }
    }
    return { mode: "auto", values };
  }

  /** 数字选词：填入第一个空位（占用按值的使用次数判定） */
  #selectBankWord(component: ClozeBankComponent, digit: number): void {
    if (digit < 1) return;
    const choice = bankWordChoices(component.layout.bank)[digit - 1];
    if (choice === undefined) return;
    const answers = this.#bankAnswers(component.layout);
    const next = assignBankWord(component.layout, answers, choice.word);
    if (next === null) {
      this.#warning = isBankComplete(component.layout.blankSlots, answers)
        ? "所有空位已填满：Backspace 撤回最后空位后再换词"
        : "「" + choice.word + "」在词库里已用完";
      return;
    }
    this.#setBankAnswers(component.layout, next);
  }

  /** 撤回最后面已填的空位（终端没有点空位清空的指针操作） */
  #clearLastBankBlank(component: ClozeBankComponent): void {
    const answers = this.#bankAnswers(component.layout);
    const next = clearLastFilledBlank(component.layout.blankSlots, answers);
    this.#setBankAnswers(component.layout, next);
  }

  /** 当前空位作答（只取 blankSlots 里的值） */
  #bankAnswers(layout: ClozeBankLayout): Record<string, string> {
    const answers: Record<string, string> = {};
    for (const slot of layout.blankSlots) {
      const value = this.#values.get(slot);
      if (value !== undefined && value !== "") answers[slot] = value;
    }
    return answers;
  }

  #setBankAnswers(
    layout: ClozeBankLayout,
    answers: Readonly<Record<string, string>>,
  ): void {
    for (const slot of layout.blankSlots) {
      const value = answers[slot];
      if (value === undefined || value === "") {
        this.#values.delete(slot);
      } else {
        this.#values.set(slot, value);
      }
    }
  }

  /** 当前自评选择（优先聚焦组件的选择，否则取任意已选自评） */
  #currentSelfRating(): Rating | undefined {
    const focused = this.#focusedComponent();
    if (focused !== undefined && focused.kind === "self-rate") {
      const value = this.#ratings.get(this.#focusIndex);
      if (value !== undefined) return value;
    }
    for (const [index, component] of this.#components.entries()) {
      if (component.kind !== "self-rate") continue;
      const value = this.#ratings.get(index);
      if (value !== undefined) return value;
    }
    return undefined;
  }

  /** 自动模式下把 autoInteraction 填回控件状态（方便反馈帧展示） */
  #applyInteraction(interaction: PuzzleInteraction): void {
    if (interaction.mode === "self") {
      const selfRateIndex = this.#components.findIndex((component) =>
        component.kind === "self-rate"
      );
      if (selfRateIndex >= 0) {
        this.#ratings.set(selfRateIndex, interaction.rating);
      }
      return;
    }
    for (const component of this.#components) {
      if (component.kind === "self-rate") continue;
      switch (component.kind) {
        case "cloze-bank":
          for (const slot of component.layout.blankSlots) {
            const value = interaction.values[slot];
            if (typeof value === "string") {
              this.#values.set(slot, value);
            } else if (Array.isArray(value)) {
              this.#values.set(slot, value.join(", "));
            }
          }
          break;
        case "input":
        case "blank": {
          const value = interaction.values[component.slot];
          if (typeof value === "string") {
            this.#values.set(component.slot, value);
          } else if (Array.isArray(value)) {
            this.#values.set(component.slot, value.join(", "));
          }
          break;
        }
        case "choices": {
          const value = interaction.values[component.slot];
          const state = this.#choiceState(component);
          state.selected.clear();
          const ids = Array.isArray(value)
            ? value
            : typeof value === "string"
            ? [value]
            : [];
          for (const id of ids) {
            if (id !== "") state.selected.add(id);
          }
          break;
        }
      }
    }
  }

  // --------------------------------------------------------------------------
  // 焦点与编辑
  // --------------------------------------------------------------------------

  #focusedComponent(): ViewComponent | undefined {
    return this.#components[this.#focusIndex];
  }

  #moveFocus(delta: number): void {
    const count = this.#components.length;
    if (count === 0) return;
    this.#focusIndex = (this.#focusIndex + delta + count) % count;
  }

  /** ←/→：选择题移动并选择（文本输入无光标模型，忽略） */
  #moveChoice(delta: number): void {
    const component = this.#focusedComponent();
    if (component === undefined || component.kind !== "choices") return;
    const count = component.options.length;
    if (count === 0) return;
    const state = this.#choiceState(component);
    const next = (state.active + delta + count) % count;
    state.active = next;
    if (!component.multiple) {
      this.#selectChoice(component, next, false);
    }
  }

  /** 空格：多选切换当前光标选项 */
  #toggleActiveChoice(): void {
    const component = this.#focusedComponent();
    if (component === undefined || component.kind !== "choices") return;
    if (!component.multiple) return;
    this.#selectChoice(component, this.#choiceState(component).active, true);
  }

  #selectChoice(
    component: ChoicesComponent,
    index: number,
    toggle: boolean,
  ): void {
    const option = component.options[index];
    if (option === undefined || option.disabled === true) return;
    const state = this.#choiceState(component);
    state.active = index;
    if (component.multiple) {
      if (!toggle) {
        state.selected.add(option.id);
      } else if (state.selected.has(option.id)) {
        state.selected.delete(option.id);
      } else {
        state.selected.add(option.id);
      }
      return;
    }
    state.selected.clear();
    state.selected.add(option.id);
  }

  #selectedOptionIds(component: ChoicesComponent): string[] {
    const state = this.#choices.get(component.slot);
    if (state === undefined) return [];
    return component.options
      .filter((option) => state.selected.has(option.id))
      .map((option) => option.id);
  }

  #insertChar(
    component: Extract<ViewComponent, { kind: "input" | "blank" }>,
    char: string,
  ): void {
    if (char.length !== 1) return;
    const codePoint = char.codePointAt(0) ?? 0;
    if (codePoint < 0x20 || codePoint === 0x7f) return;
    const current = this.#values.get(component.slot) ?? "";
    if (
      component.kind === "input" && component.maxLength !== undefined &&
      Array.from(current).length >= component.maxLength
    ) {
      return;
    }
    this.#values.set(component.slot, current + char);
  }

  #deleteBefore(): void {
    const component = this.#focusedComponent();
    if (component === undefined) return;
    if (component.kind === "cloze-bank") {
      this.#clearLastBankBlank(component);
      return;
    }
    if (component.kind !== "input" && component.kind !== "blank") return;
    const chars = Array.from(this.#values.get(component.slot) ?? "");
    if (chars.length === 0) return;
    chars.pop();
    this.#values.set(component.slot, chars.join(""));
  }

  /** h：切换所有 reveal 的展开状态 */
  #toggleReveals(): void {
    this.#revealOverride = !this.#anyRevealOpen(this.#instance.view);
    this.#refreshComponents();
    if (this.#components.length === 0) {
      this.#focusIndex = 0;
    } else {
      this.#focusIndex = Math.min(
        this.#focusIndex,
        this.#components.length - 1,
      );
    }
  }

  #anyRevealOpen(node: PuzzleInstance["view"]): boolean {
    const options = {
      phase: this.#phase,
      revealOverride: this.#revealOverride,
    };
    const visit = (current: PuzzleInstance["view"]): boolean => {
      switch (current.type) {
        case "column":
        case "row":
        case "grid":
        case "actions":
          return current.children.some(visit);
        case "reveal":
          return resolveRevealOpen(current, options);
        default:
          return false;
      }
    };
    return visit(node);
  }

  // --------------------------------------------------------------------------
  // 组件表 / 选择状态
  // --------------------------------------------------------------------------

  /** 重建组件表（reveal 展开/phase 变化后焦点顺序会变） */
  #refreshComponents(): void {
    this.#components = collectViewComponents(this.#instance.view, {
      phase: this.#phase,
      revealOverride: this.#revealOverride,
    });
    if (this.#components.length === 0) {
      this.#focusIndex = 0;
    } else {
      this.#focusIndex = Math.min(
        this.#focusIndex,
        this.#components.length - 1,
      );
    }
    for (const component of this.#components) {
      if (component.kind === "choices") this.#choiceState(component);
    }
  }

  #choiceState(component: ChoicesComponent): ChoiceState {
    const existing = this.#choices.get(component.slot);
    if (existing !== undefined) return existing;
    const created: ChoiceState = { active: 0, selected: new Set() };
    this.#choices.set(component.slot, created);
    return created;
  }

  // --------------------------------------------------------------------------
  // 渲染
  // --------------------------------------------------------------------------

  /** 清屏 + 全量重绘；非交互终端只写纯文本（少 ANSI） */
  #draw(): void {
    const width = Number.isFinite(this.#terminal.width)
      ? Math.floor(this.#terminal.width)
      : FALLBACK_WIDTH;
    const state: PuzzleRenderState = {
      title: this.#title,
      width: Math.max(2, width),
      color: this.#terminal.interactive,
      phase: this.#phase,
      focusIndex: this.#focusIndex,
      values: this.#values,
      choices: this.#choices,
      ratings: this.#ratings,
      revealOverride: this.#revealOverride,
      outcome: this.#outcome,
      interaction: this.#interaction,
      warning: this.#warning,
    };
    const frame = renderPuzzleFrame(this.#instance, state);
    if (this.#terminal.interactive) {
      this.#terminal.write("\x1b[2J\x1b[H" + frame + "\r\n");
    } else {
      this.#terminal.write(frame + "\n");
    }
  }
}

// ============================================================================
// 工具
// ============================================================================

/** 数字字符 → 0–9；非数字返回 undefined */
function digitValue(char: string): number | undefined {
  if (char.length !== 1) return undefined;
  const code = char.codePointAt(0) ?? -1;
  if (code < 0x30 || code > 0x39) return undefined;
  return code - 0x30;
}
