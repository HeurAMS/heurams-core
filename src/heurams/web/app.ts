/// <reference lib="dom" />
/// <reference lib="dom.iterable" />

/**
 * Web 版 Puzzle IR 浏览器入口
 *
 * 只消费服务端返回的 `WebPuzzleState`（IR + 顶部信息）并提交
 * `PuzzleInteraction`；不执行 Lisp、不读 repo、不 import Deno API。
 *
 * 页面状态机：
 *
 * ```text
 * 加载 ──▶ 作答中 ──提交──▶ 已反馈 ──下一题──▶ 下一题作答中
 *                │                      └──完成──▶ 完成页 ──重置──▶ 第一题
 *                └──IR 的 reset 按钮──▶ 重新渲染当前题
 * ```
 *
 * @module
 */

import type { PuzzleInstance, PuzzleInteraction } from "../puzzles/ir.ts";
import {
  buildFinishedMessage,
  buildProgressText,
  describeError,
  hasClozeBank,
  hasSubmitButton,
  parseInteractionResponse,
  parseWebPuzzleState,
} from "./model.ts";
import {
  WEB_API,
  type WebInteractionResponse,
  type WebPuzzleState,
} from "./protocol.ts";
import { type PuzzleRenderer, renderPuzzle } from "./renderer.ts";

// ============================================================================
// DOM 元素
// ============================================================================

/** 页面里用到的所有元素（启动时一次性校验，后续不用再判空） */
interface AppElements {
  readonly title: HTMLElement;
  readonly progressTrack: HTMLElement;
  readonly progressFill: HTMLElement;
  readonly progressText: HTMLElement;
  readonly phaseChip: HTMLElement;
  readonly atomChip: HTMLElement;
  readonly puzzleSection: HTMLElement;
  readonly puzzleHost: HTMLElement;
  readonly loading: HTMLElement;
  readonly finishedSection: HTMLElement;
  readonly finishedMessage: HTMLElement;
  readonly resetButton: HTMLButtonElement;
  readonly errorSection: HTMLElement;
  readonly errorMessage: HTMLElement;
  readonly retryButton: HTMLButtonElement;
  readonly footerMessage: HTMLElement;
  readonly nextButton: HTMLButtonElement;
  readonly footerHint: HTMLElement;
}

function htmlElement(selector: string): HTMLElement {
  const found = document.querySelector(selector);
  if (found instanceof HTMLElement) return found;
  throw new Error(`页面缺少元素：${selector}`);
}

function buttonElement(selector: string): HTMLButtonElement {
  const found = document.querySelector(selector);
  if (found instanceof HTMLButtonElement) return found;
  throw new Error(`页面缺少按钮：${selector}`);
}

function collectElements(): AppElements {
  return {
    title: htmlElement("#app-title"),
    progressTrack: htmlElement("#progress-track"),
    progressFill: htmlElement("#progress-fill"),
    progressText: htmlElement("#progress-text"),
    phaseChip: htmlElement("#phase-chip"),
    atomChip: htmlElement("#atom-chip"),
    puzzleSection: htmlElement("#puzzle-section"),
    puzzleHost: htmlElement("#puzzle-host"),
    loading: htmlElement("#loading"),
    finishedSection: htmlElement("#finished-section"),
    finishedMessage: htmlElement("#finished-message"),
    resetButton: buttonElement("#reset-button"),
    errorSection: htmlElement("#error-section"),
    errorMessage: htmlElement("#error-message"),
    retryButton: buttonElement("#retry-button"),
    footerMessage: htmlElement("#footer-message"),
    nextButton: buttonElement("#next-button"),
    footerHint: htmlElement("#footer-hint"),
  };
}

// ============================================================================
// HTTP（只用 fetch + JSON）
// ============================================================================

/**
 * 请求 JSON 接口。
 *
 * 非 2xx 时优先展示服务端 `{ error }` 文案；空响应/坏 JSON 都会变成可读错误。
 */
async function requestJson(
  path: string,
  method: "GET" | "POST",
  body?: unknown,
): Promise<unknown> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (body !== undefined) headers["content-type"] = "application/json";

  const response = await fetch(path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(errorMessageFromBody(text, response.status));
  }
  if (text.trim() === "") throw new Error("服务端返回了空响应");
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed;
  } catch {
    throw new Error("服务端返回的不是合法 JSON");
  }
}

/** 从错误响应体里提取文案；不是 JSON 就回退到 HTTP 状态 */
function errorMessageFromBody(text: string, status: number): string {
  const fallback = `请求失败（HTTP ${status}）`;
  if (text.trim() === "") return fallback;
  try {
    const parsed: unknown = JSON.parse(text);
    if (
      typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
    ) {
      const error = (parsed as Record<string, unknown>)["error"];
      if (typeof error === "string" && error !== "") return error;
    }
  } catch {
    // 非 JSON 错误体：使用回退文案
  }
  return fallback;
}

async function fetchState(): Promise<WebPuzzleState> {
  return parseWebPuzzleState(await requestJson(WEB_API.state, "GET"));
}

async function postInteraction(
  interaction: PuzzleInteraction,
): Promise<WebInteractionResponse> {
  return parseInteractionResponse(
    await requestJson(WEB_API.interaction, "POST", interaction),
  );
}

async function postReset(): Promise<WebPuzzleState> {
  return parseWebPuzzleState(await requestJson(WEB_API.reset, "POST"));
}

// ============================================================================
// 应用状态机
// ============================================================================

class WebApp {
  readonly #elements: AppElements;

  #renderer: PuzzleRenderer | null = null;
  #state: WebPuzzleState | null = null;
  /** 提交成功后服务端已推进到的新状态，等用户点「下一题」再渲染 */
  #pendingState: WebPuzzleState | null = null;
  #busy = false;
  /** 是否处于不可恢复的页面级错误（加载/渲染失败） */
  #fatalError = false;

  constructor(elements: AppElements) {
    this.#elements = elements;
  }

  /** 绑定事件并拉取第一份状态 */
  start(): void {
    const elements = this.#elements;
    elements.nextButton.addEventListener("click", () => this.#goNext());
    elements.resetButton.addEventListener("click", () => {
      void this.#resetSession();
    });
    elements.retryButton.addEventListener("click", () => {
      void this.#loadState();
    });
    void this.#loadState();
  }

  // --------------------------------------------------------------------------
  // 加载 / 应用状态
  // --------------------------------------------------------------------------

  async #loadState(): Promise<void> {
    if (this.#busy) return;
    this.#setBusy(true);
    this.#showLoading(true);
    this.#hideError();
    this.#setFooterMessage(null);
    try {
      this.#applyState(await fetchState());
    } catch (error) {
      this.#showError(`加载失败：${describeError(error)}`);
    } finally {
      this.#setBusy(false);
      this.#showLoading(false);
    }
  }

  #applyState(state: WebPuzzleState): void {
    this.#state = state;
    this.#pendingState = null;
    this.#destroyRenderer();
    this.#hideError();
    this.#hideNextButton();
    this.#updateHeader(state);
    this.#elements.loading.hidden = true;

    if (state.finished) {
      this.#elements.finishedMessage.textContent = buildFinishedMessage(
        state.progress,
      );
      this.#elements.footerHint.textContent =
        "本轮已完成；点「重新开始」可以再复习一轮。";
      this.#syncChrome();
      this.#elements.resetButton.focus({ preventScroll: true });
      return;
    }

    const instance = state.instance;
    if (instance === null) {
      this.#syncChrome();
      this.#showError("服务端状态异常：状态未完成，但没有谜题实例。");
      return;
    }
    this.#renderInstance(instance);
    this.#syncChrome();
  }

  /** 渲染当前谜题（首题、下一题、IR 的「重来」都走这里） */
  #renderInstance(instance: PuzzleInstance): void {
    this.#destroyRenderer();
    this.#elements.puzzleSection.hidden = false;
    this.#elements.finishedSection.hidden = true;
    if (instance.grading.mode === "self") {
      this.#elements.footerHint.textContent = hasSubmitButton(instance.view)
        ? "点击 0–5 选择记忆程度，再按 Enter 或点「提交」。"
        : "点击 0–5 记忆程度即提交自评；展开提示可先确认答案。";
    } else if (hasClozeBank(instance.view)) {
      this.#elements.footerHint.textContent =
        "先点词库里的词填入空位（点已填的空位可清空），再按 Enter 或点「提交」。";
    } else {
      this.#elements.footerHint.textContent =
        "填写/选择答案后，按 Enter 或点「提交」；折叠的提示可点击展开。";
    }

    try {
      this.#renderer = renderPuzzle(this.#elements.puzzleHost, instance, {
        onSubmit: () => {
          void this.#submit();
        },
        onReset: () => {
          this.#resetCurrentPuzzle();
        },
      });
      this.#renderer.focusFirst();
    } catch (error) {
      this.#renderer = null;
      this.#showError(`渲染谜题失败：${describeError(error)}`);
    }
  }

  // --------------------------------------------------------------------------
  // 提交 / 下一题 / 重置
  // --------------------------------------------------------------------------

  async #submit(): Promise<void> {
    const renderer = this.#renderer;
    if (this.#busy || renderer === null || this.#pendingState !== null) return;

    const interaction = renderer.getInteraction();
    if (interaction === null) return; // 渲染器已显示行内提示

    this.#setBusy(true);
    renderer.setBusy(true);
    this.#setFooterMessage(null);
    try {
      const response = await postInteraction(interaction);
      this.#pendingState = response.state;
      renderer.showOutcome(response.outcome, interaction);
      renderer.setBusy(false);
      this.#showNextButton(response.state);
    } catch (error) {
      renderer.setBusy(false);
      this.#setFooterMessage(`提交失败：${describeError(error)}`, "danger");
    } finally {
      this.#setBusy(false);
    }
  }

  /** 反馈阶段点「下一题 / 查看完成情况」：渲染服务端已推进的新状态 */
  #goNext(): void {
    if (this.#busy) return;
    const pending = this.#pendingState;
    if (pending === null) return;
    this.#applyState(pending);
  }

  /** IR 里的 reset 按钮：重新渲染当前题，不重置整轮进度 */
  #resetCurrentPuzzle(): void {
    if (this.#busy || this.#pendingState !== null) return;
    const state = this.#state;
    if (state === null || state.instance === null) return;
    this.#renderInstance(state.instance);
    this.#setFooterMessage(null);
    this.#syncChrome();
  }

  /** 完成页的「重新开始」：POST /api/reset 重置整轮会话 */
  async #resetSession(): Promise<void> {
    if (this.#busy) return;
    this.#setBusy(true);
    this.#setFooterMessage(null);
    try {
      this.#applyState(await postReset());
    } catch (error) {
      this.#setFooterMessage(`重置失败：${describeError(error)}`, "danger");
    } finally {
      this.#setBusy(false);
    }
  }

  // --------------------------------------------------------------------------
  // 顶部 / 底部 / 错误展示
  // --------------------------------------------------------------------------

  #updateHeader(state: WebPuzzleState): void {
    const elements = this.#elements;
    const title = state.title !== "" ? state.title : "HeurAMS 复习";
    elements.title.textContent = title;
    document.title = `${title} · HeurAMS`;

    const progress = state.progress;
    const total = Math.max(0, Math.floor(progress.puzzleCount));
    const index = Math.max(0, Math.floor(progress.puzzleIndex));
    const current = total > 0 ? Math.min(index + 1, total) : 0;
    elements.progressTrack.setAttribute("aria-valuemax", String(total));
    elements.progressTrack.setAttribute("aria-valuenow", String(current));
    elements.progressFill.style.width = total > 0
      ? `${Math.round((current / total) * 100)}%`
      : "0%";
    elements.progressText.textContent = state.finished
      ? `共 ${total} 题`
      : buildProgressText(progress);

    const phase = progress.phase;
    elements.phaseChip.hidden = phase === "";
    elements.phaseChip.textContent = phase.replaceAll("_", " ");

    const atom = progress.atom;
    elements.atomChip.hidden = atom === null || atom === "";
    elements.atomChip.textContent = atom ?? "";
  }

  #showNextButton(state: WebPuzzleState): void {
    const button = this.#elements.nextButton;
    button.hidden = false;
    button.disabled = false;
    button.textContent = state.finished ? "查看完成情况" : "下一题";
    this.#elements.footerHint.textContent = state.finished
      ? "已提交最后一题；点「查看完成情况」查看总结。"
      : "已提交；点「下一题」或按 Enter 继续。";
    button.focus({ preventScroll: true });
  }

  #hideNextButton(): void {
    const button = this.#elements.nextButton;
    button.hidden = true;
    button.disabled = true;
    button.textContent = "下一题";
  }

  #showLoading(show: boolean): void {
    this.#elements.loading.hidden = !show;
  }

  #showError(message: string): void {
    this.#fatalError = true;
    this.#elements.errorMessage.textContent = message;
    this.#elements.errorSection.hidden = false;
    this.#elements.nextButton.hidden = true;
    this.#elements.puzzleSection.hidden = true;
    this.#elements.finishedSection.hidden = true;
    this.#elements.footerHint.textContent =
      "页面遇到错误，可点击「重试」重新加载当前状态。";
  }

  #hideError(): void {
    this.#fatalError = false;
    this.#elements.errorSection.hidden = true;
  }

  #setFooterMessage(
    message: string | null,
    tone: "info" | "danger" = "info",
  ): void {
    const element = this.#elements.footerMessage;
    element.hidden = message === null;
    element.textContent = message ?? "";
    element.classList.toggle(
      "is-danger",
      message !== null && tone === "danger",
    );
  }

  #setBusy(busy: boolean): void {
    this.#busy = busy;
    this.#syncChrome();
  }

  /** 根据当前状态同步区块可见性与按钮可用性 */
  #syncChrome(): void {
    const elements = this.#elements;
    const state = this.#state;
    if (this.#fatalError || state === null) {
      elements.finishedSection.hidden = true;
      elements.puzzleSection.hidden = true;
    } else {
      elements.finishedSection.hidden = !state.finished;
      elements.puzzleSection.hidden = state.finished;
    }
    elements.nextButton.disabled = this.#busy;
    elements.resetButton.disabled = this.#busy;
    elements.retryButton.disabled = this.#busy;
  }

  #destroyRenderer(): void {
    if (this.#renderer !== null) {
      this.#renderer.destroy();
      this.#renderer = null;
    }
  }
}

// ============================================================================
// 启动
// ============================================================================

function main(): void {
  try {
    new WebApp(collectElements()).start();
  } catch (error) {
    const panel = document.createElement("div");
    panel.className = "hw-fatal";
    panel.setAttribute("role", "alert");
    panel.textContent = `页面启动失败：${describeError(error)}`;
    document.body.replaceChildren(panel);
  }
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", main, { once: true });
} else {
  main();
}
