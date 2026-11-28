/**
 * 作者工具 CLI（uv 风格）：init / lint / inspect / pack / preview
 *
 * 目标：一个入口管好 repo v2 内容包的整个作者流程，参数可发现、帮助清晰、
 * 错误明确、退出码稳定（脚本/CI 友好）：
 *
 * - 单一入口 + 子命令（uv 风格），每个子命令都有 --help 与示例；
 * - 全局选项：-C/--directory、-q/--quiet、-v/--verbose、--no-color、
 *   --json、-V/--version、-h/--help；
 * - 退出码：0 成功、1 校验/运行失败、2 用法错误；
 * - 复用现有 repo 库逻辑（DenoRepoStore / packRepoSnapshot /
 *   writePackageDirectory / envelope / signature / materials），不重复实现。
 *
 * 约定（与既有 task 兼容）：
 *
 * - 旧的 deno task repo:pack / repo:convert / repo:review 保持不变；
 * - pack 的包目录/文件布局与 repo:pack 完全一致；
 * - 命令后的 --version 是**内容包版本**（pack），CLI 版本用 -V。
 *
 * @module
 */

import { parseArgs } from "@std/cli/parse-args";
import {
  CONTENT_ENVELOPE_EXTENSION,
  createContentEnvelope,
} from "./envelope.ts";
import { writeContentEnvelopeFile } from "./envelope_deno.ts";
import { DenoRepoStore } from "./deno_store.ts";
import {
  type Diagnostic,
  type LintReport,
  lintRepoSource,
  loadRepoSource,
  validateSnapshotMaterialRefs,
} from "./lint.ts";
import {
  DEFAULT_PACKAGE_VERSION,
  packageDirectoryName,
  type PackageMeta,
  packRepoSnapshot,
} from "./pack.ts";
import { writePackageDirectory, type WrittenPackageFile } from "./pack_cli.ts";
import {
  buildPreviewHtml,
  createPreviewRequestHandler,
  previewReportFileName,
} from "./preview.ts";
import {
  type PackageSignature,
  SIGNATURE_FILE_NAME,
  signPackage,
} from "./signature.ts";
import { RepoError } from "./types.ts";

/** CLI 名字（帮助/版本输出用） */
export const CLI_NAME = "repo";

/** CLI 版本 */
export const CLI_VERSION = "26.11.28";

/** 成功 */
export const EXIT_OK = 0;
/** 校验或运行失败 */
export const EXIT_FAILURE = 1;
/** 用法错误（未知命令/选项、缺参数） */
export const EXIT_USAGE = 2;

// ============================================================================
// IO / 错误
// ============================================================================

/** CLI 的输入输出（测试可注入） */
export interface CliIo {
  /** 解析相对路径的基准目录 */
  cwd: string;
  stdout(text: string): void;
  stderr(text: string): void;
  /** 是否输出 ANSI 颜色（--no-color / NO_COLOR / 非 TTY 时为 false） */
  color: boolean;
}

/** 用法错误（退出码 2） */
export class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CliUsageError";
  }
}

/** 运行失败（退出码默认 1） */
export class CliFailureError extends Error {
  readonly exitCode: number;

  constructor(
    message: string,
    options: { exitCode?: number; cause?: unknown } = {},
  ) {
    super(message, { cause: options.cause });
    this.name = "CliFailureError";
    this.exitCode = options.exitCode ?? EXIT_FAILURE;
  }
}

const textEncoder = new TextEncoder();

function writeStdout(text: string): void {
  Deno.stdout.writeSync(textEncoder.encode(text));
}

function writeStderr(text: string): void {
  Deno.stderr.writeSync(textEncoder.encode(text));
}

function defaultColor(): boolean {
  return !Deno.noColor && Deno.stdout.isTerminal();
}

// ============================================================================
// 全局参数
// ============================================================================

/** 全局选项 + 剩余参数（子命令与它的参数） */
export interface GlobalArgs {
  directory?: string;
  quiet: boolean;
  verbose: boolean;
  json: boolean;
  noColor: boolean;
  version: boolean;
  help: boolean;
  /** 子命令 + 子命令参数（原样保留） */
  rest: string[];
}

/**
 * 拆分全局选项与子命令参数
 *
 * 全局选项可以放在子命令前或后（uv 风格体验），但有两个例外：
 *
 * - pack 之后的 --version 属于 pack（内容包版本），CLI 版本用 -V；
 * - 子命令之后的 -h/--help 属于子命令（显示该命令帮助）。
 *
 * 单独的 "--"（deno task 转发时会带上）直接忽略。
 *
 * @throws {CliUsageError} 未知全局选项/缺值时
 */
export function splitGlobalArgs(argv: readonly string[]): GlobalArgs {
  const global: GlobalArgs = {
    quiet: false,
    verbose: false,
    json: false,
    noColor: false,
    version: false,
    help: false,
    rest: [],
  };
  let command: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--") continue;
    const afterCommand = command !== undefined;
    switch (arg) {
      case "-C":
      case "--directory": {
        const value = requireGlobalValue(argv, index + 1, arg);
        global.directory = value;
        index += 1;
        break;
      }
      case "-q":
      case "--quiet":
        global.quiet = true;
        break;
      case "-v":
      case "--verbose":
        global.verbose = true;
        break;
      case "--no-color":
        global.noColor = true;
        break;
      case "--json":
        global.json = true;
        break;
      case "-V":
        global.version = true;
        break;
      case "--version":
        if (command === "pack") {
          global.rest.push(arg);
        } else {
          global.version = true;
        }
        break;
      case "-h":
      case "--help":
        if (afterCommand) {
          global.rest.push(arg);
        } else {
          global.help = true;
        }
        break;
      default: {
        if (!afterCommand && arg.startsWith("-")) {
          throw new CliUsageError("未知全局选项: " + arg);
        }
        if (!afterCommand) command = arg;
        global.rest.push(arg);
      }
    }
  }
  return global;
}

function requireGlobalValue(
  argv: readonly string[],
  index: number,
  flag: string,
): string {
  const value = argv[index];
  if (value === undefined || value.length === 0) {
    throw new CliUsageError(flag + " 缺少值");
  }
  return value;
}

// ============================================================================
// 输出
// ============================================================================

class Printer {
  readonly io: CliIo;
  readonly global: GlobalArgs;

  constructor(io: CliIo, global: GlobalArgs) {
    this.io = io;
    this.global = global;
  }

  get jsonMode(): boolean {
    return this.global.json;
  }

  get quiet(): boolean {
    return this.global.quiet;
  }

  get verbose(): boolean {
    return this.global.verbose;
  }

  /** 直接输出一行（帮助/版本/诊断用，不受 quiet/json 影响） */
  line(text: string): void {
    this.io.stdout(text + "\n");
  }

  /** 普通提示（--quiet / --json 时不输出） */
  info(text: string): void {
    if (this.global.quiet || this.global.json) return;
    this.line(text);
  }

  /** 详细过程（仅 --verbose，且 --quiet / --json 时不输出） */
  detail(text: string): void {
    if (!this.global.verbose || this.global.quiet || this.global.json) return;
    this.line(text);
  }

  /** 错误到 stderr */
  error(text: string): void {
    this.io.stderr(text + "\n");
  }

  /** 结构化输出（--json） */
  json(value: unknown): void {
    this.line(JSON.stringify(value, null, 2));
  }

  style(code: string, text: string): string {
    return this.io.color ? "\u001b[" + code + "m" + text + "\u001b[0m" : text;
  }

  red(text: string): string {
    return this.style("31", text);
  }

  green(text: string): string {
    return this.style("32", text);
  }

  yellow(text: string): string {
    return this.style("33", text);
  }

  cyan(text: string): string {
    return this.style("36", text);
  }

  dim(text: string): string {
    return this.style("2", text);
  }
}

// ============================================================================
// 入口
// ============================================================================

/**
 * 运行 CLI（测试入口）
 *
 * @returns 退出码：0 成功、1 校验/运行失败、2 用法错误
 */
export async function runCli(
  argv: readonly string[],
  io: Partial<CliIo> = {},
): Promise<number> {
  const resolvedIo: CliIo = {
    cwd: io.cwd ?? Deno.cwd(),
    stdout: io.stdout ?? writeStdout,
    stderr: io.stderr ?? writeStderr,
    color: io.color ?? defaultColor(),
  };
  let global: GlobalArgs;
  try {
    global = splitGlobalArgs(argv);
  } catch (error) {
    // 此时还不知道 --json，只能走普通错误输出
    resolvedIo.stderr("错误: " + errorMessage(error) + "\n");
    resolvedIo.stderr("运行 " + CLI_NAME + " --help 查看用法\n");
    return EXIT_USAGE;
  }
  if (global.noColor) resolvedIo.color = false;
  const printer = new Printer(resolvedIo, global);
  let commandName: string | undefined;
  try {
    if (global.help) {
      printer.line(globalHelpText());
      return EXIT_OK;
    }
    if (global.version) {
      printer.line(CLI_NAME + " " + CLI_VERSION);
      return EXIT_OK;
    }
    const command = global.rest[0];
    commandName = command;
    const commandArgs = global.rest.slice(1);
    if (command === undefined) {
      printer.error(CLI_NAME + ": 缺少命令");
      printer.error("");
      printer.error(globalHelpText());
      return EXIT_USAGE;
    }
    const base = global.directory === undefined
      ? resolvedIo.cwd
      : resolvePath(resolvedIo.cwd, global.directory);
    switch (command) {
      case "init":
        return await runInit(printer, base, commandArgs);
      case "lint":
        return await runLint(printer, base, commandArgs);
      case "inspect":
        return await runInspect(printer, base, commandArgs);
      case "pack":
        return await runPack(printer, base, commandArgs);
      case "preview":
        return await runPreview(printer, base, commandArgs);
      case "help":
        return runHelp(printer, commandArgs);
      case "version":
        printer.line(CLI_NAME + " " + CLI_VERSION);
        return EXIT_OK;
      default:
        throw new CliUsageError(
          "未知命令: " + command +
            "（可用: init / lint / inspect / pack / preview）",
        );
    }
  } catch (error) {
    return reportError(printer, error, commandName);
  }
}

/** 默认 main：真实 IO + 真实退出码 */
export async function main(argv: readonly string[]): Promise<number> {
  return await runCli(argv);
}

function reportError(
  printer: Printer,
  error: unknown,
  command: string | undefined,
): number {
  const message = errorMessage(error);
  if (error instanceof CliUsageError) {
    if (printer.jsonMode) {
      printer.json({
        ok: false,
        command: command ?? null,
        error: { code: "USAGE", message },
      });
    } else {
      printer.error("错误: " + message);
      printer.error(
        "运行 " + CLI_NAME + " " + (command ?? "") + " --help 查看用法",
      );
    }
    return EXIT_USAGE;
  }
  const exitCode = error instanceof CliFailureError
    ? error.exitCode
    : EXIT_FAILURE;
  const code = error instanceof CliFailureError
    ? "FAILED"
    : error instanceof RepoError
    ? "REPO_ERROR"
    : "ERROR";
  if (printer.jsonMode) {
    printer.json({
      ok: false,
      command: command ?? null,
      error: { code, message },
    });
  } else {
    printer.error("错误: " + message);
  }
  return exitCode;
}

// ============================================================================
// init
// ============================================================================

/** init 选项 */
export interface InitOptions {
  template?: string;
  force?: boolean;
}

/** init 结果 */
export interface InitResult {
  directory: string;
  packageName: string;
  template: string;
  files: string[];
  materialsDir: string;
}

/**
 * 生成最小 repo v2 源目录（不覆盖非空目录，除非 force）
 *
 * 生成物可以直接通过 lint / inspect / pack，是作者的起点。
 */
export async function initRepo(
  directory: string,
  options: InitOptions = {},
): Promise<InitResult> {
  const template = options.template ?? "blank";
  if (template !== "blank") {
    throw new CliUsageError(
      "未知模板: " + JSON.stringify(template) + "（目前只支持 blank）",
    );
  }
  const stat = await statOrNull(directory);
  if (stat === null) {
    await Deno.mkdir(directory, { recursive: true });
  } else if (!stat.isDirectory) {
    throw new CliFailureError("目标路径已存在且不是目录: " + directory);
  } else if (options.force !== true) {
    const empty = await isDirectoryEmpty(directory);
    if (!empty) {
      throw new CliFailureError(
        "目标目录非空: " + directory + "（确认要覆盖模板文件时加 --force）",
      );
    }
  }
  const packageName = packageNameFromDirectory(directory);
  const files = blankTemplateFiles(packageName);
  for (const file of files) {
    await Deno.writeTextFile(joinPath(directory, file.name), file.content);
  }
  await Deno.mkdir(joinPath(directory, "materials"), { recursive: true });
  return {
    directory,
    packageName,
    template,
    files: files.map((file) => file.name),
    materialsDir: "materials",
  };
}

interface TemplateFile {
  name: string;
  content: string;
}

function blankTemplateFiles(packageName: string): TemplateFile[] {
  const manifest = [
    "# HeurAMS repo v2 manifest（由 repo init 生成；format_version 必须是 2）",
    "# package 决定内容包名：打包目录为 <package>-<version>-<contentHash 前 12 位>。",
    'title = "示例单元集"',
    'package = "' + packageName + '"',
    'version = "0.1.0"',
    'author = "你的名字"',
    'desc = "repo init 生成的最小内容包"',
    "format_version = 2",
    "",
  ].join("\n");
  const typedef = [
    "# HeurAMS repo v2 typedef",
    "# 模板只允许 lisp: 前缀（Lispite）；eval: 是经典仓库写法，加载时会被拒绝。",
    "",
    "[annotation]",
    'note = "笔记"',
    'content = "内容"',
    "",
    "[common]",
    'delimiter = "/"',
    "content = 'lisp:(get payload \"content\")'",
    "tts_text = 'lisp:(get payload \"content\")'",
    "",
  ].join("\n");
  const schedule = [
    "# HeurAMS repo v2 schedule",
    'schedule = ["recognition"]',
    "",
    "[routes]",
    'recognition = [["Recognition", "1.0"]]',
    "",
    "[annotation]",
    'recognition = "新知识"',
    "",
  ].join("\n");
  const payload = [
    "# HeurAMS repo v2 payload",
    "# 每条 [[unit]] 是一个单元；顺序即出现顺序，ident 全局唯一。",
    "[[unit]]",
    'ident = "示例单元"',
    "",
    "[unit.data]",
    'content = "临安/春雨/初霁/"',
    'note = ["陆游〔宋代〕"]',
    "",
  ].join("\n");
  const readme = [
    "# " + packageName,
    "",
    "由 repo init --template blank 生成的最小 HeurAMS repo v2 内容包。",
    "",
    "## 目录",
    "",
    "  manifest.toml      format_version = 2 + title/package/author/desc",
    "  typedef.toml       注解与公共字段（含题型定义 common.puzzles）",
    "  schedule.toml      调度阶段 + 路由",
    "  payload.toml       每条 [[unit]] 一个单元（ident + [unit.data]）",
    "  materials/         附带资料（.md / .txt），供 payload 的 ref 引用",
    "",
    "## 下一步",
    "",
    "1. 编辑 payload.toml：每条 [[unit]] 一个单元，ident 全局唯一，内容写在 [unit.data]。",
    '2. 可选：把 .md / .txt 放进 materials/，再给单元加 ref，例如 ref = "[1:1~2:3]@资料.txt"。',
    "3. repo lint .                     校验（--strict 把 warning 也当失败）",
    "4. repo inspect .                  查看单元/材料/引用统计与 contentHash",
    "5. repo pack . -o build/packages   打包（--envelope 生成单文件 .heur）",
    "6. repo preview .                  生成 HTML 预览报告（--port 8787 启动本地服务）",
    "",
    "更多说明见 heurams-core 的 src/heurams/repo/AUTHORING.md 与 FORMAT.md。",
    "",
  ].join("\n");
  return [
    { name: "manifest.toml", content: manifest },
    { name: "typedef.toml", content: typedef },
    { name: "schedule.toml", content: schedule },
    { name: "payload.toml", content: payload },
    { name: "README.md", content: readme },
  ];
}

async function runInit(
  printer: Printer,
  base: string,
  argv: readonly string[],
): Promise<number> {
  const args = parseCommandArgs("init", argv, {
    string: ["template"],
    boolean: ["force", "help"],
    alias: { t: "template", f: "force", h: "help" },
  });
  if (args.help === true) {
    printer.line(initHelpText());
    return EXIT_OK;
  }
  const positionals = positionalsOf(args);
  if (positionals.length === 0) {
    throw new CliUsageError("init: 缺少目标目录（示例: repo init my-pack）");
  }
  requireAtMostOnePositional("init", positionals);
  const directory = resolvePath(base, positionals[0]);
  const result = await initRepo(directory, {
    template: stringArg(args, "template") ?? "blank",
    force: args.force === true,
  });
  if (printer.jsonMode) {
    printer.json({ command: "init", ...result });
    return EXIT_OK;
  }
  printer.info("已初始化 repo v2 内容包: " + result.directory);
  printer.info("  package: " + result.packageName);
  printer.info("  模板: " + result.template);
  printer.info(
    "  文件: " + result.files.join(", ") + "，" + result.materialsDir + "/",
  );
  printer.info("");
  printer.info("下一步:");
  printer.info("  cd " + quotePath(result.directory));
  printer.info(
    "  " + CLI_NAME +
      " lint .                   # 校验（--strict 把 warning 也当失败）",
  );
  printer.info(
    "  " + CLI_NAME + " inspect .                # 统计与 contentHash",
  );
  printer.info(
    "  " + CLI_NAME + " pack . -o build/packages   # 打包",
  );
  printer.info(
    "  " + CLI_NAME + " preview .                # 生成 HTML 预览报告",
  );
  return EXIT_OK;
}

// ============================================================================
// lint
// ============================================================================

async function runLint(
  printer: Printer,
  base: string,
  argv: readonly string[],
): Promise<number> {
  const args = parseCommandArgs("lint", argv, {
    boolean: ["strict", "help"],
    alias: { h: "help" },
  });
  if (args.help === true) {
    printer.line(lintHelpText());
    return EXIT_OK;
  }
  const positionals = positionalsOf(args);
  requireAtMostOnePositional("lint", positionals);
  const directory = resolvePath(base, positionals[0] ?? ".");
  printer.detail("目录: " + directory);
  const source = await loadRepoSource(directory);
  const strict = args.strict === true;
  const report = lintRepoSource(source, { strict });
  if (printer.jsonMode) {
    printer.json({ command: "lint", ...report });
    return report.ok ? EXIT_OK : EXIT_FAILURE;
  }
  printLintReport(printer, report, strict);
  return report.ok ? EXIT_OK : EXIT_FAILURE;
}

/** 打印 lint 诊断与摘要（人类可读） */
function printLintReport(
  printer: Printer,
  report: LintReport,
  strict: boolean,
): void {
  for (const diagnostic of report.diagnostics) {
    if (printer.quiet && diagnostic.severity === "warning") continue;
    const severity = diagnostic.severity === "error"
      ? printer.red("error")
      : printer.yellow("warning");
    const location = diagnosticLocation(diagnostic);
    const prefix = severity + " " + printer.dim("[" + diagnostic.code + "]");
    printer.line(
      location.length === 0
        ? prefix + " " + diagnostic.message
        : prefix + " " + printer.cyan(location) + " " + diagnostic.message,
    );
  }
  if (printer.quiet) return;
  const verdict = report.ok
    ? printer.green("校验通过")
    : printer.red("校验失败");
  const parts = [
    report.stats.units + " 个单元",
    report.stats.materials + " 个材料",
    report.stats.refs + " 个引用",
  ];
  let summary = verdict + ": " + parts.join(" / ") + "；" + report.errors +
    " error, " + report.warnings + " warning";
  if (strict) summary += "（--strict）";
  printer.line(summary);
  if (report.contentHash !== undefined) {
    printer.line(printer.dim("contentHash: " + report.contentHash));
  }
}

function diagnosticLocation(diagnostic: Diagnostic): string {
  if (diagnostic.file === undefined) return "";
  let location = diagnostic.file;
  if (diagnostic.line !== undefined) location += ":" + diagnostic.line;
  if (diagnostic.column !== undefined) location += ":" + diagnostic.column;
  return location;
}

// ============================================================================
// inspect
// ============================================================================

/** inspect 结果 */
export interface InspectResult {
  directory: string;
  formatVersion: number;
  package: string;
  version: string;
  title?: string;
  author?: string;
  desc?: string;
  unitCount: number;
  materialCount: number;
  refCount: number;
  puzzleCount: number;
  algodataEntries: number;
  contentHash: string;
  /** 预计包大小 = repo.snapshot.json + package.json 字节 */
  packageSizeBytes: number;
  snapshotBytes: number;
  metaBytes: number;
}

/** 读取并统计一个可加载的 repo v2 源目录 */
export async function inspectRepo(directory: string): Promise<InspectResult> {
  const snapshot = await new DenoRepoStore(directory).load();
  const refCount = validateSnapshotMaterialRefs(snapshot);
  const packed = packRepoSnapshot(snapshot);
  const result: InspectResult = {
    directory,
    formatVersion: snapshot.formatVersion,
    package: packed.meta.package,
    version: packed.meta.version,
    unitCount: snapshot.payload.length,
    materialCount: Object.keys(snapshot.materials ?? {}).length,
    refCount,
    puzzleCount: snapshot.puzzles.length,
    algodataEntries: snapshot.algodata.length,
    contentHash: snapshot.contentHash,
    snapshotBytes: packed.snapshotBytes.byteLength,
    metaBytes: packed.metaBytes.byteLength,
    packageSizeBytes: packed.snapshotBytes.byteLength +
      packed.metaBytes.byteLength,
  };
  if (packed.meta.title !== undefined) result.title = packed.meta.title;
  if (packed.meta.author !== undefined) result.author = packed.meta.author;
  if (packed.meta.desc !== undefined) result.desc = packed.meta.desc;
  return result;
}

async function runInspect(
  printer: Printer,
  base: string,
  argv: readonly string[],
): Promise<number> {
  const args = parseCommandArgs("inspect", argv, {
    boolean: ["help"],
    alias: { h: "help" },
  });
  if (args.help === true) {
    printer.line(inspectHelpText());
    return EXIT_OK;
  }
  const positionals = positionalsOf(args);
  requireAtMostOnePositional("inspect", positionals);
  const directory = resolvePath(base, positionals[0] ?? ".");
  const result = await inspectRepo(directory);
  if (printer.jsonMode) {
    printer.json({ command: "inspect", ...result });
    return EXIT_OK;
  }
  printer.info("目录: " + result.directory);
  printer.info(
    "内容包: " + result.package + " v" + result.version +
      (result.title !== undefined ? "（" + result.title + "）" : ""),
  );
  if (result.desc !== undefined) printer.info("描述: " + result.desc);
  printer.info(
    "单元: " + result.unitCount + "   材料: " + result.materialCount +
      "   引用: " + result.refCount + "   谜题: " + result.puzzleCount,
  );
  printer.info("formatVersion: " + result.formatVersion);
  printer.info("contentHash: " + result.contentHash);
  printer.info(
    "预计包大小: " + formatBytes(result.packageSizeBytes) +
      "（repo.snapshot.json " + formatBytes(result.snapshotBytes) +
      " + package.json " + formatBytes(result.metaBytes) + "）",
  );
  printer.info(
    "用户状态: algodata " + result.algodataEntries + " 条" +
      (result.algodataEntries === 0 ? "（首次学习为空）" : ""),
  );
  return EXIT_OK;
}

// ============================================================================
// pack
// ============================================================================

/** pack 选项 */
export interface PackOptions {
  out?: string;
  version?: string;
  force?: boolean;
  includeState?: boolean;
  envelope?: boolean;
  /** Ed25519 私钥文件（base64url PKCS#8），提供时写 signature.json */
  signKey?: string;
}

/** pack 结果 */
export interface PackResult {
  source: string;
  out: string;
  packageDir: string;
  meta: PackageMeta;
  files: WrittenPackageFile[];
  envelope?: { path: string; bytes: number };
}

/**
 * 打包内容包（复用 pack.ts / pack_cli.ts 的既有逻辑）
 *
 * 产物布局与 deno task repo:pack 完全一致。
 */
export async function packRepo(
  source: string,
  options: PackOptions = {},
): Promise<PackResult> {
  const out = options.out ?? "build/packages";
  const snapshot = await new DenoRepoStore(source).load();
  const packed = packRepoSnapshot(snapshot, { version: options.version });
  const packageDir = joinPath(out, packageDirectoryName(packed.meta));
  const files = await writePackageDirectory(packageDir, packed, {
    force: options.force === true,
    includeState: options.includeState === true,
  });

  let signature: PackageSignature | undefined;
  if (options.signKey !== undefined) {
    if (options.signKey.length === 0) {
      throw new CliUsageError("pack: --sign-key 需要一个私钥文件路径");
    }
    const privateKey = (await Deno.readTextFile(options.signKey)).trim();
    signature = await signPackage(packed.meta.contentHash, privateKey);
    const signatureBytes = textEncoder.encode(
      JSON.stringify(signature, null, 2) + "\n",
    );
    await Deno.writeFile(
      joinPath(packageDir, SIGNATURE_FILE_NAME),
      signatureBytes,
    );
    files.push({
      name: SIGNATURE_FILE_NAME,
      bytes: signatureBytes.byteLength,
    });
  }

  const result: PackResult = {
    source,
    out,
    packageDir,
    meta: packed.meta,
    files,
  };
  if (options.envelope === true) {
    const envelope = createContentEnvelope(
      packed.meta,
      packed.snapshot,
      signature,
    );
    const path = joinPath(
      out,
      packageDirectoryName(packed.meta) + CONTENT_ENVELOPE_EXTENSION,
    );
    const bytes = await writeContentEnvelopeFile(path, envelope);
    result.envelope = { path, bytes };
  }
  return result;
}

async function runPack(
  printer: Printer,
  base: string,
  argv: readonly string[],
): Promise<number> {
  const args = parseCommandArgs("pack", argv, {
    string: ["out", "version", "sign-key"],
    boolean: ["force", "include-state", "envelope", "help"],
    alias: { o: "out", f: "force", h: "help" },
  });
  if (args.help === true) {
    printer.line(packHelpText());
    return EXIT_OK;
  }
  const positionals = positionalsOf(args);
  requireAtMostOnePositional("pack", positionals);
  const source = resolvePath(base, positionals[0] ?? ".");
  const out = resolvePath(base, stringArg(args, "out") ?? "build/packages");
  const version = stringArg(args, "version");
  const signKeyRaw = stringArg(args, "sign-key");
  const signKey = signKeyRaw === undefined
    ? undefined
    : resolvePath(base, signKeyRaw);
  const result = await packRepo(source, {
    out,
    version,
    force: args.force === true,
    includeState: args["include-state"] === true,
    envelope: args.envelope === true,
    signKey,
  });
  if (printer.jsonMode) {
    printer.json({ command: "pack", ...result });
    return EXIT_OK;
  }
  printPackResult(printer, result);
  return EXIT_OK;
}

function printPackResult(printer: Printer, result: PackResult): void {
  printer.info("源仓库: " + result.source);
  printer.info("输出目录: " + result.out);
  printer.info("内容包: " + result.packageDir);
  printer.info("  package: " + result.meta.package);
  printer.info("  version: " + result.meta.version);
  printer.info("  contentHash: " + result.meta.contentHash);
  printer.info("文件:");
  for (const file of result.files) {
    printer.info("  " + file.name + "  " + formatBytes(file.bytes));
  }
  if (result.envelope !== undefined) {
    printer.info(
      "单文件内容包: " + result.envelope.path + "（" +
        formatBytes(result.envelope.bytes) + "，" +
        CONTENT_ENVELOPE_EXTENSION + "，gzip）",
    );
  }
  printer.info("");
  printer.info("下一步:");
  printer.info(
    '  - Deno: new DenoSnapshotRepoStore("' + result.packageDir + '").load()',
  );
  if (result.envelope !== undefined) {
    printer.info(
      '  - 单文件: new DenoEnvelopeRepoStore("' + result.envelope.path +
        '").load()',
    );
  }
  printer.info(
    "  - 浏览器: 读取 repo.snapshot.json 放进 OPFS snapshot 布局；algodata.json 作为用户状态",
  );
}

// ============================================================================
// preview
// ============================================================================

async function runPreview(
  printer: Printer,
  base: string,
  argv: readonly string[],
): Promise<number> {
  const args = parseCommandArgs("preview", argv, {
    string: ["port", "out", "host"],
    boolean: ["help"],
    alias: { p: "port", o: "out", h: "help" },
  });
  if (args.help === true) {
    printer.line(previewHelpText());
    return EXIT_OK;
  }
  const positionals = positionalsOf(args);
  requireAtMostOnePositional("preview", positionals);
  const directory = resolvePath(base, positionals[0] ?? ".");
  const portValue = stringArg(args, "port");
  const outValue = stringArg(args, "out");
  const host = stringArg(args, "host") ?? "127.0.0.1";
  if (portValue !== undefined && outValue !== undefined) {
    throw new CliUsageError(
      "preview: --out 只用于报告模式，不能与 --port 同时使用",
    );
  }
  const snapshot = await new DenoRepoStore(directory).load();
  const document = buildPreviewHtml(snapshot);
  if (portValue === undefined) {
    const path = outValue === undefined
      ? joinPath(
        joinPath(base, "build/preview"),
        previewReportFileName(snapshot),
      )
      : resolvePath(base, outValue);
    await Deno.mkdir(directoryOf(path), { recursive: true });
    await Deno.writeTextFile(path, document.html);
    const bytes = textEncoder.encode(document.html).byteLength;
    if (printer.jsonMode) {
      printer.json({
        command: "preview",
        mode: "report",
        path,
        bytes,
        unitCount: document.unitCount,
        materialCount: document.materialCount,
        refCount: document.refCount,
        highlightCount: document.highlightCount,
      });
      return EXIT_OK;
    }
    printer.info("预览报告: " + path);
    printer.info(
      "  " + document.unitCount + " 个单元 / " + document.materialCount +
        " 个材料 / " + document.refCount + " 个引用，" +
        document.highlightCount + " 处高亮",
    );
    printer.info("  用浏览器打开即可（单文件，无外部依赖）");
    return EXIT_OK;
  }

  const port = parsePort(portValue);
  const url = "http://" + displayHost(host) + ":" + port + "/";
  if (printer.jsonMode) {
    printer.json({
      command: "preview",
      mode: "server",
      url,
      host,
      port,
      unitCount: document.unitCount,
      materialCount: document.materialCount,
      refCount: document.refCount,
      highlightCount: document.highlightCount,
    });
  } else {
    printer.info(
      "预览服务: " + url + "（只读；Ctrl-C 停止）",
    );
    printer.info(
      "  " + document.unitCount + " 个单元 / " + document.materialCount +
        " 个材料 / " + document.refCount + " 个引用，" +
        document.highlightCount + " 处高亮",
    );
  }
  const handler = createPreviewRequestHandler(document.html);
  let server: Deno.HttpServer;
  try {
    server = Deno.serve({ hostname: host, port }, handler);
  } catch (error) {
    throw new CliFailureError(
      "无法启动预览服务（" + url + "）: " + errorMessage(error),
      { cause: error },
    );
  }
  try {
    await server.finished;
  } catch (error) {
    throw new CliFailureError(
      "预览服务异常退出: " + errorMessage(error),
      { cause: error },
    );
  }
  return EXIT_OK;
}

function parsePort(value: string): number {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new CliUsageError(
      "preview: --port 必须是 1-65535 的整数，收到: " + value,
    );
  }
  return port;
}

function displayHost(host: string): string {
  return host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
}

// ============================================================================
// help / version
// ============================================================================

function runHelp(printer: Printer, argv: readonly string[]): number {
  const positionals = positionalsOf(
    parseCommandArgs("help", argv, { boolean: ["help"], alias: { h: "help" } }),
  );
  if (positionals.length === 0) {
    printer.line(globalHelpText());
    return EXIT_OK;
  }
  const help = helpTextFor(positionals[0]);
  if (help === undefined) {
    throw new CliUsageError(
      "help: 未知命令 " + JSON.stringify(positionals[0]),
    );
  }
  printer.line(help);
  return EXIT_OK;
}

function helpTextFor(command: string): string | undefined {
  switch (command) {
    case "init":
      return initHelpText();
    case "lint":
      return lintHelpText();
    case "inspect":
      return inspectHelpText();
    case "pack":
      return packHelpText();
    case "preview":
      return previewHelpText();
    case "help":
    case "version":
      return globalHelpText();
    default:
      return undefined;
  }
}

function globalHelpText(): string {
  return [
    "HeurAMS 内容包（repo v2）作者工具 - 统一入口",
    "",
    "用法: " + CLI_NAME + " <命令> [选项] [参数]",
    "",
    "命令:",
    "  init <dir>        初始化最小 repo v2 源目录（manifest/typedef/schedule/payload + materials/）",
    "  lint [dir]        校验源目录，输出文件/行号诊断（默认当前目录）",
    "  inspect [dir]     单元/材料/引用统计、contentHash、预计包大小",
    "  pack [dir]        打包内容包（package.json + repo.snapshot.json，可选 .heur）",
    "  preview [dir]     生成单文件 HTML 预览报告；--port 启动只读本地预览服务",
    "  help [命令]       显示帮助",
    "  version           显示版本",
    "",
    "全局选项:",
    "  -C, --directory <dir>  以该目录为基准解析其它相对路径（类似 uv -C）",
    "  -q, --quiet            只输出错误（隐藏 warning、提示与摘要，类似 uv -q）",
    "  -v, --verbose          输出更详细的过程信息",
    "      --json             以 JSON 输出结果（便于脚本/CI）",
    "      --no-color         关闭 ANSI 颜色",
    "  -h, --help             显示帮助；放在命令后显示该命令帮助",
    "  -V, --version          显示 CLI 版本（pack 后的 --version 是内容包版本）",
    "",
    "示例:",
    "  " + CLI_NAME + " init my-pack",
    "  " + CLI_NAME + " lint my-pack --json",
    "  " + CLI_NAME + " inspect my-pack",
    "  " + CLI_NAME + " pack my-pack -o build/packages --envelope",
    "  " + CLI_NAME + " preview my-pack --port 8787",
    "  " + CLI_NAME + " -C my-pack lint --strict",
    "",
    "退出码: 0 成功；1 校验或运行失败；2 用法错误。",
    "文档: src/heurams/repo/AUTHORING.md",
  ].join("\n");
}

function initHelpText(): string {
  return [
    "初始化最小 repo v2 源目录",
    "",
    "用法: " + CLI_NAME + " init <dir> [选项]",
    "",
    "生成:",
    "  manifest.toml   title/package/version/author/desc + format_version = 2",
    "  typedef.toml    annotation + common（lisp: 模板）",
    "  schedule.toml   schedule + routes",
    "  payload.toml    一条 [[unit]] 示例",
    "  README.md       下一步说明",
    "  materials/      空目录（放 .md / .txt 资料）",
    "",
    "选项:",
    "  --template <name>  模板（目前只支持 blank；默认 blank）",
    "  -f, --force        目标目录非空时也覆盖模板文件（不删除其它文件）",
    "  -h, --help         显示帮助",
    "",
    "示例:",
    "  " + CLI_NAME + " init my-pack",
    "  " + CLI_NAME + " init my-pack --force",
    "",
    "生成的目录可直接通过 " + CLI_NAME + " lint / inspect / pack。",
  ].join("\n");
}

function lintHelpText(): string {
  return [
    "校验 repo v2 源目录",
    "",
    "用法: " + CLI_NAME + " lint [dir] [选项]",
    "",
    "检查: TOML 可解析、ident 唯一、payload 结构、materials（.md/.txt、大小/mime）、",
    "      每个单元的 ref（语法/材料存在/区间越界）、contentHash 可生成。",
    "",
    "选项:",
    "  --strict   把 warning 也当失败（退出码 1）",
    "  -h, --help 显示帮助",
    "",
    "输出: 每条诊断带文件名与行号（能定位时）；--json 输出结构化结果。",
    "",
    "示例:",
    "  " + CLI_NAME + " lint",
    "  " + CLI_NAME + " lint my-pack --json",
    "  " + CLI_NAME + " lint my-pack --strict",
  ].join("\n");
}

function inspectHelpText(): string {
  return [
    "查看内容包统计",
    "",
    "用法: " + CLI_NAME + " inspect [dir] [选项]",
    "",
    "输出: 单元数 / 材料数 / 引用数 / 谜题数 / formatVersion / contentHash / 预计包大小。",
    "",
    "选项:",
    "  -h, --help 显示帮助",
    "",
    "示例:",
    "  " + CLI_NAME + " inspect .",
    "  " + CLI_NAME + " inspect my-pack --json",
  ].join("\n");
}

function packHelpText(): string {
  return [
    "打包内容包",
    "",
    "用法: " + CLI_NAME + " pack [dir] [选项]",
    "",
    "产物（与 deno task repo:pack 布局一致）:",
    "  <out>/<package>-<version>-<contentHash 前 12 位>/",
    "    repo.snapshot.json  内容快照（algodata 被剥离为空）",
    "    package.json        包元数据（确定性 JSON）",
    "    algodata.seed.json  仅 --include-state（初始状态，不属于内容）",
    "    signature.json      仅 --sign-key",
    "  <out>/<同名>.heur      仅 --envelope（gzip 单文件）",
    "",
    "选项:",
    "  -o, --out <dir>       输出目录（默认 build/packages）",
    "      --version <ver>   内容包版本（默认 manifest.version，再回退 " +
    DEFAULT_PACKAGE_VERSION + "）",
    "      --envelope        额外生成单文件 .heur",
    "      --include-state   额外写 algodata.seed.json",
    "      --sign-key <file> 用 Ed25519 私钥文件签名",
    "  -f, --force           目标包目录已存在时覆盖",
    "  -h, --help            显示帮助",
    "",
    "注意: 命令后的 --version 是内容包版本；CLI 版本用 -V。",
    "",
    "示例:",
    "  " + CLI_NAME + " pack . -o build/packages",
    "  " + CLI_NAME + " pack my-pack --version 0.2.0 --envelope",
    "  " + CLI_NAME +
    " pack my-pack --sign-key build/keys/ed25519.key --envelope",
  ].join("\n");
}

function previewHelpText(): string {
  return [
    "预览内容包",
    "",
    "用法: " + CLI_NAME + " preview [dir] [选项]",
    "",
    "默认生成单文件 HTML 报告（单元 payload + 材料全文 + ref 区间高亮）并打印路径；",
    "指定 --port 时改为启动只读本地 HTTP 服务（不依赖前端构建）。",
    "",
    "选项:",
    "  -p, --port <port>  启动预览服务的端口（不指定则只生成报告）",
    "      --host <host>  服务监听地址（默认 127.0.0.1）",
    "  -o, --out <file>   报告输出路径（仅报告模式；默认 build/preview/<package>-<version>-<hash>.html）",
    "  -h, --help         显示帮助",
    "",
    "示例:",
    "  " + CLI_NAME + " preview .",
    "  " + CLI_NAME + " preview my-pack --out /tmp/preview.html",
    "  " + CLI_NAME + " preview my-pack --port 8787",
  ].join("\n");
}

// ============================================================================
// 参数解析
// ============================================================================

type ParsedCommandArgs = { _: (string | number)[] } & Record<string, unknown>;

interface CommandSpec {
  string?: string[];
  boolean?: string[];
  alias?: Record<string, string>;
  [key: string]: unknown;
}

function parseCommandArgs(
  command: string,
  argv: readonly string[],
  spec: CommandSpec,
): ParsedCommandArgs {
  let parsed: unknown;
  try {
    parsed = parseArgs(argv as string[], {
      string: spec.string ?? [],
      boolean: spec.boolean ?? [],
      alias: spec.alias ?? {},
    });
  } catch (error) {
    throw new CliUsageError(command + ": " + errorMessage(error));
  }
  const result = parsed as ParsedCommandArgs;
  const allowed = new Set<string>([
    ...(spec.string ?? []),
    ...(spec.boolean ?? []),
    ...Object.keys(spec.alias ?? {}),
  ]);
  for (const key of Object.keys(result)) {
    if (key === "_") continue;
    if (!allowed.has(key)) {
      throw new CliUsageError(command + ": 未知选项: --" + key);
    }
  }
  return result;
}

function positionalsOf(args: ParsedCommandArgs): string[] {
  const positionals: string[] = [];
  for (const value of args._) {
    if (typeof value !== "string") {
      throw new CliUsageError("位置参数必须是字符串");
    }
    positionals.push(value);
  }
  return positionals;
}

function requireAtMostOnePositional(
  command: string,
  positionals: readonly string[],
): void {
  if (positionals.length > 1) {
    throw new CliUsageError(
      command + ": 最多只能指定一个目录，收到: " + positionals.join(" "),
    );
  }
}

function stringArg(
  args: ParsedCommandArgs,
  key: string,
): string | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length === 0) {
    throw new CliUsageError("选项 --" + key + " 需要一个非空值");
  }
  return value;
}

// ============================================================================
// 工具
// ============================================================================

/** 相对路径解析（POSIX；-C 与位置参数都用它） */
export function resolvePath(base: string, path: string): string {
  const combined = path.startsWith("/")
    ? path
    : base.replace(/\/+$/, "") + "/" + path;
  const segments: string[] = [];
  for (const segment of combined.split("/")) {
    if (segment.length === 0 || segment === ".") continue;
    if (segment === "..") {
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return "/" + segments.join("/");
}

function joinPath(directory: string, name: string): string {
  return directory.endsWith("/") ? directory + name : directory + "/" + name;
}

function directoryOf(path: string): string {
  const index = path.lastIndexOf("/");
  return index <= 0 ? "/" : path.slice(0, index);
}

function packageNameFromDirectory(directory: string): string {
  const trimmed = directory.replace(/[\\/]+$/, "");
  const base = trimmed.split(/[\\/]/).pop() ?? "";
  const sanitized = base
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .replace(/-+/g, "-");
  return sanitized.length === 0 ? "example" : sanitized;
}

async function isDirectoryEmpty(directory: string): Promise<boolean> {
  const entries = await Array.fromAsync(Deno.readDir(directory));
  return entries.length === 0;
}

async function statOrNull(path: string): Promise<Deno.FileInfo | null> {
  try {
    return await Deno.stat(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return null;
    throw error;
  }
}

/** 人类可读的字节数 */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return bytes + " B";
  const units = ["KiB", "MiB", "GiB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return (value >= 10 ? value.toFixed(0) : value.toFixed(1)) + " " +
    units[unit];
}

/** 需要时给路径加引号（打印下一步命令用） */
function quotePath(path: string): string {
  return /[ \t"'\\$]/.test(path) ? JSON.stringify(path) : path;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

if (import.meta.main) {
  Deno.exit(await main(Deno.args));
}
