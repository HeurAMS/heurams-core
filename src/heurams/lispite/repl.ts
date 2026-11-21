/**
 * Lispite 交互式解释器 (CLI REPL)
 *
 * 交互模式: 逐行读取表达式并求值, 全局环境跨行保持; 括号或字符串未闭合时自动进入
 * 续行; 支持 `:help` / `:load` / `:env` / `:budget` / `:reset` / `:quit` 命令.
 *
 * 非交互模式:
 * - `--eval/-e <源码>` 求值后退出 (可重复);
 * - 从管道读取时按行批量求值, 不打印提示符;
 * - `--load/-l <文件>` 在启动前载入文件 (可重复).
 *
 * 每次求值都包在 budget.ts 的执行预算里 (步数 / 墙钟 / 分配字节): Lispite 带
 * 尾调用优化, 没有预算的话 `(define (loop) (loop))` 会把 REPL 永远卡死; 一次分配
 * 巨量内存的表达式也会被 bytes 预算拦住. 预算帧是栈式的, 重入求值同时计入外层.
 *
 * @example
 * ```sh
 * deno task lispite:repl
 * deno run --allow-read lispite/repl.ts -e '(+ 1 2)'
 * echo '(+ 1 2)' | deno run --allow-read lispite/repl.ts
 * ```
 * @module
 */

import {
  Lispite,
  LispiteError,
  LispiteSyntaxError,
  type LispiteValue,
  parseProgram,
} from "./index.ts";
import { formatValue } from "./values.ts";
import { LineEditor } from "./line_editor.ts";
import {
  DEFAULT_BUDGET,
  LispiteBudgetError,
  type LispiteBudgetOptions,
  type ResolvedBudget,
  validateBudget,
  withBudget,
} from "./budget.ts";

/** REPL 版本号 */
export const REPL_VERSION = "0.2.0";

/** 主提示符 */
export const PRIMARY_PROMPT = "lispite> ";

/** 续行提示符 (与主提示符等宽) */
export const CONTINUATION_PROMPT = "       > ";

/** 下一行应使用的提示符 */
export type ReplPrompt = "primary" | "continuation";

/** 一次输入的结局 */
export type ReplStatus = "ok" | "error" | "continuation" | "quit";

/** REPL 对一行输入的处理结果 */
export interface ReplOutcome {
  /** 要打印的行, 不含换行符; 空数组表示无需输出 */
  output: string[];
  /** 结局: 正常 / 错误 / 需要续行 / 退出 */
  status: ReplStatus;
  /** 读完这一行后应显示的提示符 */
  prompt: ReplPrompt;
}

/** ReplSession 的配置 */
export interface ReplOptions {
  /** 初始宿主绑定, 与 Lispite 构造器一致 */
  bindings?: Record<string, LispiteValue>;
  /** 单次求值预算, 缺省取 DEFAULT_BUDGET */
  budget?: LispiteBudgetOptions;
  /** 读取文件的实现, 便于测试注入; 缺省为 Deno.readTextFile */
  readFile?: (path: string) => Promise<string>;
}

/** `:help` 输出的命令说明 */
const COMMAND_HELP: readonly string[] = [
  "Lispite REPL 命令:",
  "  :help, :h, :?         显示本帮助",
  "  :quit, :q             退出 (也可按 Ctrl-D)",
  "  :load <文件>          载入并依次求值文件 (需要 --allow-read)",
  "  :env [前缀]           列出全局绑定, 可按前缀过滤",
  "  :budget [步数 [毫秒]] 查看或设置单次求值预算 (分配字节用默认值)",
  "  :reset                重置解释器, 清空用户定义",
  "其他输入按 Lispite 表达式求值; 括号 / 字符串未闭合时自动续行.",
  "行编辑: 左右键移动, 上下键翻历史, Home/End 或 Ctrl-A/E, Ctrl-U/K 删到行首/尾,",
  "        Ctrl-C 取消当前行, Ctrl-D 退出, Ctrl-L 清屏.",
  "值模型: 表 = 数组, 字典 = 对象, 符号 = 裸标识符; () 与 #f 为假.",
];

/** 把错误转换成 REPL 展示用的行 */
export function formatReplError(error: unknown): string[] {
  if (error instanceof LispiteBudgetError) {
    return [
      `预算超限: ${error.message}`,
      error.kind === "bytes"
        ? "分配字节预算使用默认值; 可用 :budget <步数> [毫秒] 调整步数 / 时间上限"
        : "可用 :budget <步数> [毫秒] 调整单次求值预算",
    ];
  }
  if (error instanceof LispiteSyntaxError) {
    return [`语法错误: ${error.message}`];
  }
  if (error instanceof LispiteError) {
    return [`求值错误: ${error.message}`];
  }
  if (
    error instanceof RangeError && /call stack|stack size/i.test(error.message)
  ) {
    return [
      `递归过深: ${error.message}`,
      "提示: 只有尾位置递归享受 TCO, 非尾递归会耗尽 JS 调用栈",
    ];
  }
  if (error instanceof Error) {
    return [`内部错误: ${error.message}`];
  }
  return [`内部错误: ${String(error)}`];
}

/**
 * 输入是否还需要继续读下一行 (缺少右括号 / 闭合引号)
 *
 * 依据 {@link LispiteSyntaxError.code} 而不是消息文本: 文案会变, 而且其它错误
 * 的消息也可能恰好以"缺少右括号"开头.
 *
 * @param error 解析错误
 * @returns 是否需要续行
 */
export function isIncompleteInput(error: unknown): boolean {
  if (!(error instanceof LispiteSyntaxError)) return false;
  return error.code === "unexpected-eof" ||
    error.code === "unterminated-string";
}

/**
 * 输入是否只有空白 / 注释, 没有可求值的表达式
 *
 * @param error 解析错误
 * @returns 是否为空输入
 */
export function isEmptyInput(error: unknown): boolean {
  return error instanceof LispiteSyntaxError && error.code === "empty-source";
}

/** 把结果按行折行, 便于 `:env` 之类的长列表输出 */
function wrapNames(names: readonly string[], width = 76): string[] {
  const lines: string[] = [];
  let current = "";
  for (const name of names) {
    const candidate = current === "" ? name : `${current}  ${name}`;
    if (candidate.length > width && current !== "") {
      lines.push(current);
      current = name;
    } else {
      current = candidate;
    }
  }
  if (current !== "") lines.push(current);
  return lines;
}

/**
 * 一次 REPL 会话 (不含 I/O)
 *
 * 交互循环、提示符、颜色都在 runRepl 里, 这里只负责: 维护解释器状态、判断输入是否
 * 完整、执行命令与求值. 这样 REPL 的核心语义可以在单元测试里直接驱动.
 */
export class ReplSession {
  #lispite: Lispite;
  #budget: ResolvedBudget;
  #readFile: (path: string) => Promise<string>;
  #initialBindings: Record<string, LispiteValue>;
  /** 正在等待续行的半截输入 */
  #pending = "";

  constructor(options: ReplOptions = {}) {
    this.#initialBindings = { ...(options.bindings ?? {}) };
    this.#lispite = new Lispite(this.#initialBindings);
    this.#budget = {
      steps: options.budget?.steps ?? DEFAULT_BUDGET.steps,
      ms: options.budget?.ms ?? DEFAULT_BUDGET.ms,
      bytes: options.budget?.bytes ?? DEFAULT_BUDGET.bytes,
    };
    validateBudget(this.#budget);
    this.#readFile = options.readFile ?? ((path) => Deno.readTextFile(path));
  }

  /** 当前应显示的提示符 */
  get prompt(): ReplPrompt {
    return this.#pending === "" ? "primary" : "continuation";
  }

  /** 是否有半截输入在等待续行 */
  get awaitingContinuation(): boolean {
    return this.#pending !== "";
  }

  /** 当前预算 (只读快照) */
  get budget(): ResolvedBudget {
    return { ...this.#budget };
  }

  /** 解释器实例 (宿主可直接操作绑定) */
  get interpreter(): Lispite {
    return this.#lispite;
  }

  /** 丢弃正在等待续行的半截输入 (Ctrl-C 用) */
  discardPending(): void {
    this.#pending = "";
  }

  /**
   * 重置解释器: 丢弃用户定义, 恢复到构造时的初始绑定
   *
   * @returns 提示信息
   */
  reset(): string {
    this.#lispite = new Lispite(this.#initialBindings);
    this.#pending = "";
    return "解释器已重置 (用户定义已清空)";
  }

  /**
   * 修改单次求值预算
   *
   * @param steps 步数上限, 省略则保持当前值
   * @param ms 墙钟上限 (毫秒), 省略则保持当前值
   * @returns 提示信息
   * @throws 参数不是正整数时抛出 RangeError
   */
  setBudget(steps?: number, ms?: number): string {
    // 分配字节预算沿用构造时的配置 (REPL 不提供修改入口, 保持默认保守值)
    const next: ResolvedBudget = {
      steps: steps ?? this.#budget.steps,
      ms: ms ?? this.#budget.ms,
      bytes: this.#budget.bytes,
    };
    validateBudget(next);
    this.#budget = next;
    return `已设置单次求值预算: 步数 ${next.steps}, 时间 ${next.ms} ms, 分配 ${next.bytes} 字节`;
  }

  /**
   * 直接求值一段源码 (协议同 REPL 输入, 但不识别 `:` 命令)
   *
   * 供 `--eval` 与 `:load` 使用; 解析 / 求值 / 预算错误都会转成错误输出, 不抛出.
   *
   * @param source 源码文本
   * @returns 处理结果
   */
  runSource(source: string): ReplOutcome {
    let forms: LispiteValue[];
    try {
      forms = parseProgram(source);
    } catch (error) {
      return {
        output: formatReplError(error),
        status: "error",
        prompt: "primary",
      };
    }
    return this.#evaluateForms(forms);
  }

  /**
   * 处理一行用户输入 (命令 / 表达式 / 续行)
   *
   * @param line 不含换行符的一行输入
   * @returns 处理结果; 输出交给调用方打印
   */
  async submit(line: string): Promise<ReplOutcome> {
    // 命令只在主提示符下识别; 续行中的 ":" 是普通源码字符
    if (this.#pending === "" && line.trim().startsWith(":")) {
      return await this.#command(line.trim());
    }

    const source = this.#pending === "" ? line : `${this.#pending}\n${line}`;

    let forms: LispiteValue[];
    try {
      forms = parseProgram(source);
    } catch (error) {
      if (isIncompleteInput(error)) {
        this.#pending = source;
        return { output: [], status: "continuation", prompt: "continuation" };
      }
      this.#pending = "";
      if (isEmptyInput(error)) {
        return { output: [], status: "ok", prompt: "primary" };
      }
      return {
        output: formatReplError(error),
        status: "error",
        prompt: "primary",
      };
    }

    this.#pending = "";
    if (forms.length === 0) {
      return { output: [], status: "ok", prompt: "primary" };
    }
    return this.#evaluateForms(forms);
  }

  #evaluateForms(forms: readonly LispiteValue[]): ReplOutcome {
    try {
      const value = withBudget(
        this.#budget,
        () => this.#lispite.evaluateBody(forms),
      );
      return {
        output: [formatValue(value)],
        status: "ok",
        prompt: "primary",
      };
    } catch (error) {
      return {
        output: formatReplError(error),
        status: "error",
        prompt: "primary",
      };
    }
  }

  async #command(line: string): Promise<ReplOutcome> {
    const [rawName, ...args] = line.split(/\s+/);
    const name = rawName.toLowerCase();
    switch (name) {
      case ":help":
      case ":h":
      case ":?":
        return okOutcome([...COMMAND_HELP]);
      case ":quit":
      case ":q":
        return { output: [], status: "quit", prompt: "primary" };
      case ":load":
        return await this.#load(args);
      case ":env":
      case ":bindings":
        return okOutcome(this.#envLines(args));
      case ":budget":
        return this.#budgetCommand(args);
      case ":reset":
        return okOutcome([this.reset()]);
      default:
        return errorOutcome(
          [`未知命令: ${rawName}`, "输入 :help 查看可用命令"],
        );
    }
  }

  async #load(args: string[]): Promise<ReplOutcome> {
    const path = args.join(" ").trim();
    if (path === "") {
      return errorOutcome([":load 需要一个文件路径"]);
    }

    let source: string;
    try {
      source = await this.#readFile(path);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return errorOutcome([`无法读取 ${path}: ${message}`]);
    }

    if (source.trim() === "") {
      return okOutcome([`文件为空: ${path}`]);
    }

    let forms: LispiteValue[];
    try {
      forms = parseProgram(source);
    } catch (error) {
      return errorOutcome([
        ...formatReplError(error),
        `(以上错误来自 ${path})`,
      ]);
    }
    if (forms.length === 0) {
      return okOutcome([`文件没有可求值的表达式: ${path}`]);
    }

    const outcome = this.#evaluateForms(forms);
    if (outcome.status === "error") {
      return errorOutcome([...outcome.output, `(以上错误来自 ${path})`]);
    }
    return okOutcome([`已载入 ${path} → ${outcome.output.join(" ")}`]);
  }

  #envLines(args: string[]): string[] {
    const prefix = args[0] ?? "";
    const names = this.#lispite.globalEnvironment
      .names()
      .filter((name) => name.startsWith(prefix))
      .sort();
    if (names.length === 0) {
      return [
        prefix === "" ? "当前没有全局绑定" : `没有以 ${prefix} 开头的全局绑定`,
      ];
    }
    return [`全局绑定 (${names.length}):`, ...wrapNames(names)];
  }

  #budgetCommand(args: string[]): ReplOutcome {
    if (args.length > 2) {
      return errorOutcome([":budget 用法: :budget [步数 [毫秒]]"]);
    }
    if (args.length === 0) {
      return okOutcome([
        `单次求值预算: 步数 ${this.#budget.steps}, 时间 ${this.#budget.ms} ms, 分配 ${this.#budget.bytes} 字节`,
        "用法: :budget [步数 [毫秒]] (分配字节预算固定为默认值)",
      ]);
    }

    const steps = Number(args[0]);
    const ms = args.length === 2 ? Number(args[1]) : undefined;
    try {
      return okOutcome([this.setBudget(steps, ms)]);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return errorOutcome([`预算无效: ${message}`]);
    }
  }
}

function okOutcome(output: string[]): ReplOutcome {
  return { output, status: "ok", prompt: "primary" };
}

function errorOutcome(output: string[]): ReplOutcome {
  return { output, status: "error", prompt: "primary" };
}

// ============================================================================
// CLI: 参数解析
// ============================================================================

/** CLI 参数 */
export interface ReplCliArgs {
  readonly help: boolean;
  readonly version: boolean;
  readonly quiet: boolean;
  readonly color: boolean;
  readonly interactive: boolean | undefined;
  readonly steps: number | undefined;
  readonly timeMs: number | undefined;
  readonly loads: readonly string[];
  readonly evals: readonly string[];
}

/** CLI 用法说明 */
export const CLI_HELP: string = [
  "Lispite 交互式解释器 (HeurAMS)",
  "",
  "用法:",
  "  deno run --allow-read lispite/repl.ts [选项]",
  "",
  "选项:",
  "  -e, --eval <源码>   求值源码后退出, 可重复",
  "  -l, --load <文件>   启动前载入并求值文件, 可重复",
  "      --steps <n>     单次求值步数预算 (默认 1000000)",
  "      --time <ms>     单次求值墙钟预算, 毫秒 (默认 10000)",
  `      分配字节预算固定为默认值 (${DEFAULT_BUDGET.bytes} 字节)`,
  "      --interactive   强制交互模式 (默认由 stdin 是否 TTY 决定)",
  "      --no-interactive 强制非交互模式",
  "  -q, --quiet         不打印启动横幅",
  "      --no-color      关闭 ANSI 颜色",
  "  -h, --help          显示本帮助",
  "  -V, --version       显示版本",
  "",
  "交互模式命令见 :help; 括号 / 字符串未闭合时会自动续行.",
  "行编辑: 左右键移动光标, 上下键翻命令历史, Ctrl-A/E 行首尾,",
  "        Ctrl-U/K 删到行首/尾, Ctrl-W 删前一个词, Ctrl-C 取消当前行, Ctrl-D 退出.",
].join("\n");

function parsePositiveInt(raw: string, flag: string): number {
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${flag} 需要正整数, 收到: ${raw}`);
  }
  return value;
}

/** 解析 CLI 参数; 未知参数 / 缺值 / 非法数字都抛 Error */
export function parseArgs(argv: readonly string[]): ReplCliArgs {
  const result = {
    help: false,
    version: false,
    quiet: false,
    color: true,
    interactive: undefined as boolean | undefined,
    steps: undefined as number | undefined,
    timeMs: undefined as number | undefined,
    loads: [] as string[],
    evals: [] as string[],
  };

  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index];
    let name = raw;
    let inline: string | undefined;
    if (raw.startsWith("--")) {
      const eq = raw.indexOf("=");
      if (eq >= 0) {
        name = raw.slice(0, eq);
        inline = raw.slice(eq + 1);
      }
    }

    const takeValue = (): string => {
      if (inline !== undefined) return inline;
      index += 1;
      if (index >= argv.length) throw new Error(`${name} 缺少值`);
      return argv[index];
    };

    switch (name) {
      case "-h":
      case "--help":
        result.help = true;
        break;
      case "-V":
      case "--version":
        result.version = true;
        break;
      case "-q":
      case "--quiet":
        result.quiet = true;
        break;
      case "--color":
        result.color = true;
        break;
      case "--no-color":
        result.color = false;
        break;
      case "--interactive":
        result.interactive = true;
        break;
      case "--no-interactive":
        result.interactive = false;
        break;
      case "-e":
      case "--eval":
        result.evals.push(takeValue());
        break;
      case "-l":
      case "--load":
        result.loads.push(takeValue());
        break;
      case "--steps":
        result.steps = parsePositiveInt(takeValue(), "--steps");
        break;
      case "--time":
        result.timeMs = parsePositiveInt(takeValue(), "--time");
        break;
      default:
        throw new Error(`未知参数: ${raw}`);
    }
  }

  return {
    help: result.help,
    version: result.version,
    quiet: result.quiet,
    color: result.color,
    interactive: result.interactive,
    steps: result.steps,
    timeMs: result.timeMs,
    loads: [...result.loads],
    evals: [...result.evals],
  };
}

// ============================================================================
// CLI: I/O 驱动
// ============================================================================

const encoder = new TextEncoder();

interface Painter {
  readonly enabled: boolean;
  dim(text: string): string;
  cyan(text: string): string;
  red(text: string): string;
}

function createPainter(enabled: boolean): Painter {
  const paint = (code: number, text: string): string =>
    enabled ? `\x1b[${code}m${text}\x1b[0m` : text;
  return {
    enabled,
    dim: (text) => paint(2, text),
    cyan: (text) => paint(36, text),
    red: (text) => paint(31, text),
  };
}

async function write(text: string): Promise<void> {
  await Deno.stdout.write(encoder.encode(text));
}

async function writeOutcome(
  outcome: ReplOutcome,
  painter: Painter,
): Promise<void> {
  if (outcome.output.length === 0) return;
  const text = outcome.output.join("\n");
  if (outcome.status === "error") {
    await write(`${painter.red(text)}\n`);
  } else {
    await write(`${text}\n`);
  }
}

/** 逐行读取 stdin; 兼容 CRLF, EOF 时若还有未换行的内容也作为一行返回 */
async function* stdinLines(): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of Deno.stdin.readable) {
    buffer += decoder.decode(chunk, { stream: true });
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      yield buffer.slice(0, newline).replace(/\r$/, "");
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf("\n");
    }
  }
  buffer += decoder.decode();
  if (buffer !== "") yield buffer.replace(/\r$/, "");
}

/**
 * 运行 REPL / 批量求值
 *
 * @param cli 已解析的 CLI 参数
 * @returns 进程退出码: 0 正常, 1 求值或载入失败
 */
export async function runRepl(cli: ReplCliArgs): Promise<number> {
  const painter = createPainter(
    cli.color && Deno.stdout.isTerminal() && !Deno.noColor,
  );

  const budget: LispiteBudgetOptions = {};
  if (cli.steps !== undefined) budget.steps = cli.steps;
  if (cli.timeMs !== undefined) budget.ms = cli.timeMs;
  const session = new ReplSession({ budget });

  // 启动前载入文件
  for (const path of cli.loads) {
    const outcome = await session.submit(`:load ${path}`);
    await writeOutcome(outcome, painter);
    if (outcome.status === "error") return 1;
  }

  // 批量求值: 有 --eval 就不再进入交互循环
  if (cli.evals.length > 0) {
    let code = 0;
    for (const source of cli.evals) {
      const outcome = session.runSource(source);
      await writeOutcome(outcome, painter);
      if (outcome.status === "error") code = 1;
    }
    return code;
  }

  const interactive = cli.interactive ?? Deno.stdin.isTerminal();
  if (interactive && !cli.quiet) {
    await write(painter.dim(`Lispite REPL ${REPL_VERSION} (HeurAMS)\n`));
    await write(painter.dim("输入 :help 查看命令, Ctrl-D 退出\n"));
  }

  const promptText = (prompt: ReplPrompt): string =>
    prompt === "primary" ? PRIMARY_PROMPT : CONTINUATION_PROMPT;

  // 有 TTY 时自己接管行编辑 (raw 模式); 拿不到 raw 就退回 canonical 读行
  let editor: LineEditor | null = null;
  let rawMode = false;
  if (interactive && Deno.stdin.isTerminal() && Deno.stdout.isTerminal()) {
    try {
      Deno.stdin.setRaw(true);
      rawMode = true;
      editor = new LineEditor({
        paintPrompt: (text) => painter.enabled ? painter.cyan(text) : text,
      });
    } catch {
      editor = null;
      rawMode = false;
    }
  }

  const lines = stdinLines()[Symbol.asyncIterator]();
  let prompt: ReplPrompt = "primary";
  let hadError = false;
  let incomplete = false;
  let exitCode = 0;

  try {
    while (true) {
      let line: string;
      if (editor !== null) {
        const result = await editor.readLine(promptText(prompt));
        if (result.kind === "eof") {
          await write("\n");
          break;
        }
        if (result.kind === "interrupt") {
          session.discardPending();
          prompt = "primary";
          continue;
        }
        line = result.text;
      } else {
        if (interactive) await write(painter.cyan(promptText(prompt)));
        const next = await lines.next();
        if (next.done) {
          if (interactive) await write("\n");
          break;
        }
        line = next.value;
      }

      const outcome = await session.submit(line);
      if (outcome.status === "error") hadError = true;
      await writeOutcome(outcome, painter);
      if (outcome.status === "quit") break;
      prompt = outcome.prompt;
    }

    if (session.awaitingContinuation) {
      incomplete = true;
      await writeOutcome(
        errorOutcome(["错误: 输入未完成 (缺少右括号或闭合引号)"]),
        painter,
      );
    } else if (!interactive) {
      // 管道输入按批处理看待: 中途出过错就以非零退出码结束, 方便脚本判断
      exitCode = hadError ? 1 : 0;
    }
  } finally {
    if (rawMode) {
      try {
        Deno.stdin.setRaw(false);
      } catch {
        // 终端已经关闭时不值得再报错
      }
    }
  }

  if (incomplete) return 1;
  return exitCode;
}

if (import.meta.main) {
  let cli: ReplCliArgs;
  try {
    cli = parseArgs(Deno.args);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`参数错误: ${message}`);
    console.error("用 --help 查看用法");
    Deno.exit(2);
  }

  if (cli.help) {
    console.log(CLI_HELP);
    Deno.exit(0);
  }
  if (cli.version) {
    console.log(`lispite ${REPL_VERSION}`);
    Deno.exit(0);
  }

  Deno.exit(await runRepl(cli));
}
