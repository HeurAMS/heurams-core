/**
 * 终端行编辑器 (raw mode)
 *
 * 标准输入在 canonical 模式下由终端驱动负责回显和行编辑, 左右键的转义序列不会移动
 * 光标, 反而会以 `^[[D` 之类的字符进入缓冲区; 粘贴多行时回显和程序输出还会互相穿插.
 * 所以交互式 REPL 需要自己把终端切到 raw 模式, 自己解析按键、维护光标和重绘:
 *
 * - 左右 / Home / End / Ctrl-A / Ctrl-E 移动光标, Backspace / Delete / Ctrl-U /
 *   Ctrl-K / Ctrl-W 编辑;
 * - 上下键翻命令历史, Ctrl-L 清屏, Ctrl-C 丢弃当前行, Ctrl-D 退出;
 * - 输入超过终端宽度时按显示宽度折行重绘, 中文 / emoji 按 2 列宽计算.
 *
 * 这个文件只做"行"的编辑, 不认识 Lispite 语法; REPL 的续行、求值和历史命令在
 * repl.ts 里.
 * @module
 */

// ============================================================================
// 显示宽度
// ============================================================================

/** 组合符号 / 零宽字符区间 (起点, 终点, 含两端) */
const ZERO_WIDTH_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x0300, 0x036f], // combining diacritical marks
  [0x0483, 0x0489],
  [0x0591, 0x05bd],
  [0x0610, 0x061a],
  [0x064b, 0x065f],
  [0x0670, 0x0670],
  [0x06d6, 0x06ed],
  [0x0711, 0x0711],
  [0x0730, 0x074a],
  [0x07a6, 0x07b0],
  [0x0816, 0x082d],
  [0x0859, 0x085b],
  [0x08e3, 0x0903],
  [0x093a, 0x093c],
  [0x0941, 0x0948],
  [0x094d, 0x094d],
  [0x0951, 0x0957],
  [0x0962, 0x0963],
  [0x0981, 0x0981],
  [0x09bc, 0x09bc],
  [0x09c1, 0x09c4],
  [0x09cd, 0x09cd],
  [0x0e31, 0x0e31],
  [0x0e34, 0x0e3a],
  [0x0e47, 0x0e4e],
  [0x0eb1, 0x0eb1],
  [0x0eb4, 0x0eb9],
  [0x0ebb, 0x0ebc],
  [0x0ec8, 0x0ecd],
  [0x0f18, 0x0f19],
  [0x0f35, 0x0f35],
  [0x0f37, 0x0f37],
  [0x0f39, 0x0f39],
  [0x0f71, 0x0f7e],
  [0x0f80, 0x0f84],
  [0x0f86, 0x0f87],
  [0x0f8d, 0x0f97],
  [0x0f99, 0x0fbc],
  [0x0fc6, 0x0fc6],
  [0x1ab0, 0x1aff],
  [0x1dc0, 0x1dff],
  [0x200b, 0x200f], // zero width space / joiners
  [0x2060, 0x2064],
  [0x20d0, 0x20ff],
  [0xfe00, 0xfe0f], // variation selectors
  [0xfe20, 0xfe2f],
  [0x1f3fb, 0x1f3ff], // emoji skin tone modifiers
  [0xe0100, 0xe01ef],
];

/** 东亚宽字符区间 (起点, 终点, 含两端) */
const WIDE_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x1100, 0x115f],
  [0x2329, 0x232a],
  [0x2e80, 0x303e],
  [0x3041, 0x33ff],
  [0x3400, 0x4dbf],
  [0x4e00, 0x9fff],
  [0xa000, 0xa4cf],
  [0xa960, 0xa97f],
  [0xac00, 0xd7a3],
  [0xf900, 0xfaff],
  [0xfe10, 0xfe19],
  [0xfe30, 0xfe6f],
  [0xff00, 0xff60],
  [0xffe0, 0xffe6],
  [0x1b000, 0x1b001],
  [0x1f004, 0x1f004],
  [0x1f0cf, 0x1f0cf],
  [0x1f18e, 0x1f18e],
  [0x1f191, 0x1f19a],
  [0x1f200, 0x1f320],
  [0x1f300, 0x1f5ff],
  [0x1f600, 0x1f64f],
  [0x1f680, 0x1f6ff],
  [0x1f900, 0x1f9ff],
  [0x1fa70, 0x1faff],
  [0x20000, 0x3fffd],
];

function inRanges(
  codePoint: number,
  ranges: ReadonlyArray<readonly [number, number]>,
): boolean {
  let low = 0;
  let high = ranges.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const [start, end] = ranges[mid];
    if (codePoint < start) high = mid - 1;
    else if (codePoint > end) low = mid + 1;
    else return true;
  }
  return false;
}

/**
 * 单个码点的终端显示宽度
 *
 * 控制字符与组合符号为 0, 东亚宽字符 / emoji 为 2, 其余为 1.
 *
 * @param codePoint Unicode 码点
 * @returns 显示宽度 (列)
 */
export function charWidth(codePoint: number): number {
  if (codePoint === 0) return 0;
  if (codePoint < 0x20 || (codePoint >= 0x7f && codePoint < 0xa0)) return 0;
  if (inRanges(codePoint, ZERO_WIDTH_RANGES)) return 0;
  if (inRanges(codePoint, WIDE_RANGES)) return 2;
  return 1;
}

/**
 * 字符串的终端显示宽度
 *
 * @param text 文本
 * @returns 显示宽度 (列)
 */
export function stringWidth(text: string): number {
  let width = 0;
  for (const char of text) width += charWidth(char.codePointAt(0) ?? 0);
  return width;
}

// ============================================================================
// 按键解析
// ============================================================================

/** 解析后的一次按键 */
export type KeyEvent =
  | { type: "char"; char: string }
  | { type: "enter" }
  | { type: "backspace" }
  | { type: "delete" }
  | { type: "left" }
  | { type: "right" }
  | { type: "up" }
  | { type: "down" }
  | { type: "home" }
  | { type: "end" }
  | { type: "word-left" }
  | { type: "word-right" }
  | { type: "kill-to-end" }
  | { type: "kill-to-start" }
  | { type: "delete-word-before" }
  | { type: "clear-screen" }
  | { type: "interrupt" }
  | { type: "eof" };

/** 按键来源 (测试可注入) */
export interface KeyReader {
  /** 读取下一个按键; 输入流结束返回 null */
  next(): Promise<KeyEvent | null>;
}

const ESCAPE_SEQUENCES: ReadonlyArray<readonly [string, KeyEvent]> = [
  ["\x1b[1;5D", { type: "word-left" }],
  ["\x1b[1;5C", { type: "word-right" }],
  ["\x1b[3~", { type: "delete" }],
  ["\x1b[1~", { type: "home" }],
  ["\x1b[7~", { type: "home" }],
  ["\x1b[4~", { type: "end" }],
  ["\x1b[8~", { type: "end" }],
  ["\x1b[H", { type: "home" }],
  ["\x1b[F", { type: "end" }],
  ["\x1b[A", { type: "up" }],
  ["\x1b[B", { type: "down" }],
  ["\x1b[C", { type: "right" }],
  ["\x1b[D", { type: "left" }],
  ["\x1bOH", { type: "home" }],
  ["\x1bOF", { type: "end" }],
];

const CONTROL_KEYS: Readonly<Record<string, KeyEvent>> = {
  "\x01": { type: "home" }, // Ctrl-A
  "\x02": { type: "left" }, // Ctrl-B
  "\x03": { type: "interrupt" }, // Ctrl-C
  "\x04": { type: "eof" }, // Ctrl-D
  "\x05": { type: "end" }, // Ctrl-E
  "\x06": { type: "right" }, // Ctrl-F
  "\x0b": { type: "kill-to-end" }, // Ctrl-K
  "\x0c": { type: "clear-screen" }, // Ctrl-L
  "\x0e": { type: "down" }, // Ctrl-N
  "\x10": { type: "up" }, // Ctrl-P
  "\x15": { type: "kill-to-start" }, // Ctrl-U
  "\x17": { type: "delete-word-before" }, // Ctrl-W
};

/**
 * 增量式按键解析器
 *
 * 输入是任意切分的 UTF-8 解码后文本块, 输出完整的按键事件; 半个转义序列会留在内部
 * 等下一个块. 不认识的 CSI / SS3 序列 (F1、Insert 等) 整段丢弃, 不会把残留字符
 * 插进输入.
 */
export class KeyParser {
  #pending = "";
  #skipLF = false;

  /**
   * 喂入一段解码后的文本
   *
   * @param chunk 文本块
   * @returns 已解析出的按键事件
   */
  feed(chunk: string): KeyEvent[] {
    this.#pending += chunk;
    const events: KeyEvent[] = [];
    while (this.#pending !== "") {
      const parsed = this.#parseOne();
      if (parsed === null) break;
      if (parsed !== undefined) events.push(parsed);
    }
    return events;
  }

  /** null = 需要更多输入, undefined = 已消费但忽略 */
  #parseOne(): KeyEvent | null | undefined {
    if (this.#skipLF) {
      this.#skipLF = false;
      if (this.#pending.startsWith("\n")) {
        this.#pending = this.#pending.slice(1);
        return undefined;
      }
    }

    const first = this.#pending[0];

    if (first === "\x1b") {
      return this.#parseEscape();
    }
    if (first === "\r") {
      this.#pending = this.#pending.slice(1);
      this.#skipLF = true;
      return { type: "enter" };
    }
    if (first === "\n") {
      this.#pending = this.#pending.slice(1);
      return { type: "enter" };
    }
    if (first === "\x7f" || first === "\x08") {
      this.#pending = this.#pending.slice(1);
      return { type: "backspace" };
    }
    if (first === "\t") {
      this.#pending = this.#pending.slice(1);
      return { type: "char", char: "\t" };
    }
    if (first.charCodeAt(0) < 0x20) {
      this.#pending = this.#pending.slice(1);
      return CONTROL_KEYS[first];
    }

    const codePoint = this.#pending.codePointAt(0);
    if (codePoint === undefined) return null;
    const char = String.fromCodePoint(codePoint);
    this.#pending = this.#pending.slice(char.length);
    return { type: "char", char };
  }

  #parseEscape(): KeyEvent | null | undefined {
    for (const [sequence, event] of ESCAPE_SEQUENCES) {
      if (this.#pending.startsWith(sequence)) {
        this.#pending = this.#pending.slice(sequence.length);
        return event;
      }
    }
    // 可能是更长序列的前缀: 等下一个块
    if (this.#pending.length === 1) return null;

    const [second] = this.#pending.slice(1);
    if (second === "[") return this.#consumeCsi();
    if (second === "O") return this.#consumeSs3();

    // Alt-<键>: 只认识 Alt-B / Alt-F (按词移动)
    const combined = this.#pending.slice(0, 2);
    const isPrefix = ESCAPE_SEQUENCES.some(([sequence]) =>
      sequence.startsWith(combined)
    );
    if (isPrefix) return null;
    this.#pending = this.#pending.slice(2);
    if (second === "b" || second === "B") return { type: "word-left" };
    if (second === "f" || second === "F") return { type: "word-right" };
    return undefined;
  }

  /** 丢弃一个 CSI 序列: ESC [ 参数/中间字节 终止字节(0x40-0x7e) */
  #consumeCsi(): KeyEvent | null | undefined {
    for (let index = 2; index < this.#pending.length; index += 1) {
      const code = this.#pending.charCodeAt(index);
      if (code >= 0x40 && code <= 0x7e) {
        this.#pending = this.#pending.slice(index + 1);
        return undefined;
      }
      if (code < 0x20 || code > 0x7e) break;
    }
    if (this.#pending.length > 64) {
      this.#pending = "";
      return undefined;
    }
    return null;
  }

  /** 丢弃一个 SS3 序列: ESC O 终止字节 */
  #consumeSs3(): KeyEvent | null | undefined {
    if (this.#pending.length < 3) return null;
    this.#pending = this.#pending.slice(3);
    return undefined;
  }
}

/** 从 stdin 读取按键 (raw 模式) */
export class StdinKeyReader implements KeyReader {
  #reader: ReadableStreamDefaultReader<Uint8Array>;
  #decoder = new TextDecoder();
  #parser = new KeyParser();
  #queue: KeyEvent[] = [];

  constructor(stream: ReadableStream<Uint8Array> = Deno.stdin.readable) {
    this.#reader = stream.getReader();
  }

  async next(): Promise<KeyEvent | null> {
    while (this.#queue.length === 0) {
      const { value, done } = await this.#reader.read();
      if (done) return null;
      const text = this.#decoder.decode(value, { stream: true });
      this.#queue.push(...this.#parser.feed(text));
    }
    return this.#queue.shift() ?? null;
  }
}

// ============================================================================
// 行缓冲
// ============================================================================

const WORD_CHAR = /[\p{L}\p{N}_*+\-/<=>!?%&^~$@.]/u;

/** 光标按词移动时的"词字符"判定 */
export function isWordChar(char: string): boolean {
  return WORD_CHAR.test(char);
}

/** 可编辑的一行文本 (按 Unicode 码点存储, 光标是码点下标) */
export class LineBuffer {
  #chars: string[] = [];
  #cursor = 0;

  /** 当前文本 */
  get text(): string {
    return this.#chars.join("");
  }

  /** 光标位置 (码点下标, 0..length) */
  get cursor(): number {
    return this.#cursor;
  }

  /** 码点长度 */
  get length(): number {
    return this.#chars.length;
  }

  /** 光标是否在行尾 */
  get atEnd(): boolean {
    return this.#cursor === this.#chars.length;
  }

  /** 整体替换文本, 光标移到行尾 */
  setText(text: string): void {
    this.#chars = Array.from(text);
    this.#cursor = this.#chars.length;
  }

  /** 在光标处插入文本 */
  insert(text: string): void {
    const chars = Array.from(text);
    this.#chars.splice(this.#cursor, 0, ...chars);
    this.#cursor += chars.length;
  }

  /** 删除光标前一个码点, 返回是否删除 */
  backspace(): boolean {
    if (this.#cursor === 0) return false;
    this.#chars.splice(this.#cursor - 1, 1);
    this.#cursor -= 1;
    return true;
  }

  /** 删除光标处一个码点, 返回是否删除 */
  deleteForward(): boolean {
    if (this.#cursor >= this.#chars.length) return false;
    this.#chars.splice(this.#cursor, 1);
    return true;
  }

  /** 光标左移一位, 返回是否移动 */
  moveLeft(): boolean {
    if (this.#cursor === 0) return false;
    this.#cursor -= 1;
    return true;
  }

  /** 光标右移一位, 返回是否移动 */
  moveRight(): boolean {
    if (this.#cursor >= this.#chars.length) return false;
    this.#cursor += 1;
    return true;
  }

  /** 光标移到行首 */
  moveHome(): void {
    this.#cursor = 0;
  }

  /** 光标移到行尾 */
  moveEnd(): void {
    this.#cursor = this.#chars.length;
  }

  /** 光标左移一个词 */
  moveWordLeft(): void {
    let index = this.#cursor;
    while (index > 0 && !isWordChar(this.#chars[index - 1])) index -= 1;
    while (index > 0 && isWordChar(this.#chars[index - 1])) index -= 1;
    this.#cursor = index;
  }

  /** 光标右移一个词 */
  moveWordRight(): void {
    let index = this.#cursor;
    while (
      index < this.#chars.length && !isWordChar(this.#chars[index])
    ) index += 1;
    while (index < this.#chars.length && isWordChar(this.#chars[index])) {
      index += 1;
    }
    this.#cursor = index;
  }

  /** 删除光标到行尾, 返回被删除的文本 */
  killToEnd(): string {
    return this.#chars.splice(this.#cursor).join("");
  }

  /** 删除行首到光标, 返回被删除的文本 */
  killToStart(): string {
    const removed = this.#chars.splice(0, this.#cursor).join("");
    this.#cursor = 0;
    return removed;
  }

  /** 删除光标前一个词, 返回被删除的文本 */
  deleteWordBefore(): string {
    let index = this.#cursor;
    while (index > 0 && !isWordChar(this.#chars[index - 1])) index -= 1;
    while (index > 0 && isWordChar(this.#chars[index - 1])) index -= 1;
    const removed = this.#chars.splice(index, this.#cursor - index).join("");
    this.#cursor = index;
    return removed;
  }
}

// ============================================================================
// 折行布局
// ============================================================================

/** 折行后的布局 */
export interface LineLayout {
  /** 每一行的可见文本 (第一行含提示符) */
  rows: string[];
  /** 光标所在行 */
  cursorRow: number;
  /** 光标所在列 */
  cursorCol: number;
}

/**
 * 计算提示符 + 文本在给定终端宽度下的折行布局
 *
 * @param prompt 提示符 (纯文本, 不含 ANSI 转义)
 * @param text 输入文本
 * @param cursor 光标码点下标
 * @param columns 终端列数
 * @returns 折行布局与光标位置
 */
export function layoutLine(
  prompt: string,
  text: string,
  cursor: number,
  columns: number,
): LineLayout {
  const width = Math.max(2, columns);
  const promptChars = Array.from(prompt);
  const textChars = Array.from(text);
  const rows: string[] = [""];
  let row = 0;
  let col = 0;
  const displayCursor = promptChars.length + Math.max(0, cursor);
  let cursorRow = 0;
  let cursorCol = 0;

  for (let index = 0; index < promptChars.length + textChars.length; index++) {
    const char = index < promptChars.length
      ? promptChars[index]
      : textChars[index - promptChars.length];
    const charColumns = charWidth(char.codePointAt(0) ?? 0);
    if (charColumns > 0 && col + charColumns > width) {
      rows.push("");
      row += 1;
      col = 0;
    }
    if (index === displayCursor) {
      cursorRow = row;
      cursorCol = col;
    }
    rows[row] += char;
    col += charColumns;
  }
  if (displayCursor >= promptChars.length + textChars.length) {
    cursorRow = row;
    cursorCol = col;
  }
  // 行尾刚好填满一行时, 终端处于"待折行"状态: 视觉光标仍在最后一列
  if (cursorCol >= width) cursorCol = width - 1;

  return { rows, cursorRow, cursorCol };
}

// ============================================================================
// 行编辑器
// ============================================================================

/** readLine 的结果 */
export type ReadLineResult =
  | { kind: "line"; text: string }
  | { kind: "eof" }
  | { kind: "interrupt" };

/** 行编辑器依赖的可注入能力 */
export interface LineEditorOptions {
  /** 初始命令历史 */
  history?: readonly string[];
  /** 历史条数上限 */
  maxHistory?: number;
  /** 终端列数, 每次重绘都会调用 (支持窗口缩放); 缺省取 Deno.consoleSize() */
  columns?: () => number;
  /** 输出实现, 缺省写 stdout */
  write?: (text: string) => void | Promise<void>;
  /** 按键来源, 缺省读 stdin */
  keys?: KeyReader;
  /** 提示符着色函数 (返回带 ANSI 的文本) */
  paintPrompt?: (prompt: string) => string;
}

const DEFAULT_MAX_HISTORY = 1000;

function defaultColumns(): number {
  try {
    const size = Deno.consoleSize();
    // 某些终端复用器 / 未设置窗口大小时会返回 0
    if (size.columns > 1) return size.columns;
  } catch {
    // 拿不到就按 80 列排版
  }
  return 80;
}

function defaultWrite(text: string): Promise<void> {
  return Deno.stdout.write(new TextEncoder().encode(text)).then(() => {});
}

/**
 * raw 模式行编辑器
 *
 * 调用方负责把终端切到 raw 模式 (见 repl.ts); 编辑器只消费按键流并重绘.
 * `readLine` 返回一次完整的行输入, 不处理 Lispite 语义.
 */
export class LineEditor {
  #keys: KeyReader;
  #write: (text: string) => void | Promise<void>;
  #columns: () => number;
  #paintPrompt: ((prompt: string) => string) | undefined;
  #maxHistory: number;
  #history: string[];
  #buffer = new LineBuffer();
  #historyIndex = -1;
  #draft = "";
  #renderedCursorRow = 0;
  #renderedRows = 1;

  constructor(options: LineEditorOptions = {}) {
    this.#keys = options.keys ?? new StdinKeyReader();
    this.#write = options.write ?? defaultWrite;
    this.#columns = options.columns ?? defaultColumns;
    this.#paintPrompt = options.paintPrompt;
    this.#maxHistory = Math.max(1, options.maxHistory ?? DEFAULT_MAX_HISTORY);
    this.#history = [...(options.history ?? [])];
  }

  /** 当前命令历史 (只读快照) */
  get history(): readonly string[] {
    return [...this.#history];
  }

  /**
   * 读取一行
   *
   * @param prompt 提示符纯文本 (不含 ANSI)
   * @returns 行内容 / 输入结束 / Ctrl-C 中断
   */
  async readLine(prompt: string): Promise<ReadLineResult> {
    this.#buffer = new LineBuffer();
    this.#historyIndex = this.#history.length;
    this.#draft = "";
    this.#renderedCursorRow = 0;
    this.#renderedRows = 1;
    await this.#render(prompt);

    while (true) {
      const key = await this.#keys.next();
      if (key === null) {
        await this.#moveToEnd();
        await this.#write("\r\n");
        return { kind: "eof" };
      }

      switch (key.type) {
        case "char": {
          if (key.char === "\t") this.#buffer.insert("  ");
          else this.#buffer.insert(key.char);
          await this.#render(prompt);
          break;
        }
        case "enter": {
          await this.#moveToEnd();
          await this.#write("\r\n");
          const text = this.#buffer.text;
          this.#remember(text);
          return { kind: "line", text };
        }
        case "backspace":
          if (this.#buffer.backspace()) await this.#render(prompt);
          break;
        case "delete":
          if (this.#buffer.deleteForward()) await this.#render(prompt);
          break;
        case "left":
          if (this.#buffer.moveLeft()) await this.#render(prompt);
          break;
        case "right":
          if (this.#buffer.moveRight()) await this.#render(prompt);
          break;
        case "home":
          this.#buffer.moveHome();
          await this.#render(prompt);
          break;
        case "end":
          this.#buffer.moveEnd();
          await this.#render(prompt);
          break;
        case "word-left":
          this.#buffer.moveWordLeft();
          await this.#render(prompt);
          break;
        case "word-right":
          this.#buffer.moveWordRight();
          await this.#render(prompt);
          break;
        case "kill-to-end":
          this.#buffer.killToEnd();
          await this.#render(prompt);
          break;
        case "kill-to-start":
          this.#buffer.killToStart();
          await this.#render(prompt);
          break;
        case "delete-word-before":
          this.#buffer.deleteWordBefore();
          await this.#render(prompt);
          break;
        case "up":
          this.#historyUp();
          await this.#render(prompt);
          break;
        case "down":
          this.#historyDown();
          await this.#render(prompt);
          break;
        case "clear-screen":
          await this.#write("\x1b[2J\x1b[H");
          this.#renderedCursorRow = 0;
          this.#renderedRows = 1;
          await this.#render(prompt);
          break;
        case "interrupt":
          await this.#moveToEnd();
          await this.#write("^C\r\n");
          return { kind: "interrupt" };
        case "eof":
          if (this.#buffer.length === 0) {
            await this.#moveToEnd();
            await this.#write("\r\n");
            return { kind: "eof" };
          }
          if (this.#buffer.deleteForward()) await this.#render(prompt);
          break;
      }
    }
  }

  #remember(text: string): void {
    if (text === "") return;
    if (this.#history[this.#history.length - 1] === text) return;
    this.#history.push(text);
    if (this.#history.length > this.#maxHistory) this.#history.shift();
  }

  #historyUp(): void {
    if (this.#history.length === 0) return;
    if (this.#historyIndex === this.#history.length) {
      this.#draft = this.#buffer.text;
    }
    if (this.#historyIndex > 0) {
      this.#historyIndex -= 1;
      this.#buffer.setText(this.#history[this.#historyIndex]);
    }
  }

  #historyDown(): void {
    if (this.#history.length === 0) return;
    if (this.#historyIndex < this.#history.length - 1) {
      this.#historyIndex += 1;
      this.#buffer.setText(this.#history[this.#historyIndex]);
    } else if (this.#historyIndex === this.#history.length - 1) {
      this.#historyIndex = this.#history.length;
      this.#buffer.setText(this.#draft);
    }
  }

  /** 把光标移到已渲染内容的末尾 (回车/中断前调用, 避免在折行中间换行) */
  async #moveToEnd(): Promise<void> {
    const down = this.#renderedRows - 1 - this.#renderedCursorRow;
    if (down <= 0) return;
    await this.#write(`\x1b[${down}B`);
    this.#renderedCursorRow = this.#renderedRows - 1;
  }

  async #render(prompt: string): Promise<void> {
    const columns = this.#columns();
    const layout = layoutLine(
      prompt,
      this.#buffer.text,
      this.#buffer.cursor,
      columns,
    );

    let output = "\r";
    if (this.#renderedCursorRow > 0) {
      output += `\x1b[${this.#renderedCursorRow}A`;
    }
    output += "\x1b[J";

    const first = layout.rows[0] ?? "";
    if (
      this.#paintPrompt !== undefined && first.startsWith(prompt) &&
      !prompt.includes("\x1b")
    ) {
      output += this.#paintPrompt(prompt) + first.slice(prompt.length);
    } else {
      output += first;
    }
    for (let index = 1; index < layout.rows.length; index += 1) {
      output += `\r\n${layout.rows[index]}`;
    }

    // 从最后一行行尾定位到光标
    output += "\r";
    const up = layout.rows.length - 1 - layout.cursorRow;
    if (up > 0) output += `\x1b[${up}A`;
    if (layout.cursorCol > 0) output += `\x1b[${layout.cursorCol}C`;

    this.#renderedRows = layout.rows.length;
    this.#renderedCursorRow = layout.cursorRow;
    await this.#write(output);
  }
}
