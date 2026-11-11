/**
 * TUI 终端抽象
 *
 * 控制器只依赖 {@link TuiTerminal}；生产实现 {@link DenoTerminal} 是本目录里
 * **唯一**直接触碰 `Deno.stdin` / `Deno.stdout` 的地方。测试用 FakeTerminal
 * 注入按键序列、捕获输出，不依赖真实 TTY。
 *
 * 终端状态（raw 模式）由 {@link runPuzzleTui} 统一管理，构造函数不产生副作用。
 * @module
 */

import { type KeyEvent, StdinKeyReader } from "../../lispite/line_editor.ts";

/** 拿不到终端宽度时的回退列数 */
const FALLBACK_WIDTH = 80;

/** TUI 渲染/交互所需的最小终端能力 */
export interface TuiTerminal {
  /** 写出一段文本（原样写出，不做折行/着色） */
  write(text: string): void;
  /** 读取下一个按键；输入流结束返回 null */
  readKey(): Promise<KeyEvent | null>;
  /** 终端列数（渲染器按它折行） */
  readonly width: number;
  /** 是否真实交互终端（决定是否清屏/上色） */
  readonly interactive: boolean;
  /** 切换终端 raw 模式（可选；由 runPuzzleTui 在运行前后调用） */
  setRawMode?(enabled: boolean): void;
}

/** Deno 标准输入/输出实现 */
export class DenoTerminal implements TuiTerminal {
  readonly #width: number;
  readonly #interactive: boolean;
  readonly #encoder = new TextEncoder();
  #keys: StdinKeyReader | undefined;

  /**
   * @param options.width 覆盖终端列数（默认取 `Deno.consoleSize().columns`）
   */
  constructor(options: { width?: number } = {}) {
    this.#width = normalizeWidth(options.width) ?? defaultWidth();
    this.#interactive = Deno.stdin.isTerminal();
  }

  get width(): number {
    return this.#width;
  }

  get interactive(): boolean {
    return this.#interactive;
  }

  /** 同步写出，保证「清屏 + 全帧」不会被交错 */
  write(text: string): void {
    Deno.stdout.writeSync(this.#encoder.encode(text));
  }

  /** 复用 lispite 的按键解析（raw 模式下的增量解析器） */
  readKey(): Promise<KeyEvent | null> {
    this.#keys ??= new StdinKeyReader();
    return this.#keys.next();
  }

  /** 切换 raw 模式；拿不到 TTY 等情况下静默忽略 */
  setRawMode(enabled: boolean): void {
    try {
      Deno.stdin.setRaw(enabled);
    } catch {
      // 非 TTY（管道/CI）或平台不支持：保持现状即可
    }
  }
}

/** 正数宽度才采用，否则视为未提供 */
function normalizeWidth(width: number | undefined): number | undefined {
  if (width === undefined) return undefined;
  if (!Number.isFinite(width) || width <= 0) return undefined;
  return Math.floor(width);
}

/** 取终端宽度；非 TTY / 未设置窗口大小时回退 80 列 */
function defaultWidth(): number {
  try {
    const size = Deno.consoleSize();
    if (Number.isFinite(size.columns) && size.columns > 0) {
      return size.columns;
    }
  } catch {
    // 拿不到窗口大小就按 80 列排版
  }
  return FALLBACK_WIDTH;
}
