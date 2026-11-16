/**
 * 作者工具 CLI 测试
 *
 * - 纯函数（参数拆分/路径/预览 HTML/HTTP handler）不需要权限；
 * - init→lint→inspect→pack→preview 链路与错误路径需要 read/write 权限
 *   （deno task test 会授权；裸 deno test 下自动 ignore）。
 *
 * @module
 */

import {
  assert,
  assertEquals,
  assertMatch,
  assertStringIncludes,
} from "@std/assert";
import { snapshotFromV2Texts } from "./from_v2.ts";
import {
  CLI_VERSION,
  type CliIo,
  formatBytes,
  resolvePath,
  runCli,
  splitGlobalArgs,
} from "./cli.ts";
import {
  buildPreviewHtml,
  createPreviewRequestHandler,
  mergeMaterialHighlights,
} from "./preview.ts";
import type { RepoSnapshot } from "./types.ts";

// ============================================================================
// 工具
// ============================================================================

const fsPermissions =
  (await Deno.permissions.query({ name: "read" })).state === "granted" &&
  (await Deno.permissions.query({ name: "write" })).state === "granted";

interface Capture {
  io: Partial<CliIo>;
  stdout(): string;
  stderr(): string;
}

function createCapture(cwd: string): Capture {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: {
      cwd,
      stdout: (text: string) => out.push(text),
      stderr: (text: string) => err.push(text),
      color: false,
    },
    stdout: () => out.join(""),
    stderr: () => err.join(""),
  };
}

interface CliResult {
  code: number;
  out: string;
  err: string;
}

async function run(cwd: string, argv: string[]): Promise<CliResult> {
  const capture = createCapture(cwd);
  const code = await runCli(argv, capture.io);
  return { code, out: capture.stdout(), err: capture.stderr() };
}

async function withTempDir(
  runTest: (root: string) => Promise<void>,
): Promise<void> {
  const root = await Deno.makeTempDir({ prefix: "heurams-cli-" });
  try {
    await runTest(root);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

function joinPath(directory: string, name: string): string {
  return directory + "/" + name;
}

function asRecord(value: unknown): Record<string, unknown> {
  assert(
    typeof value === "object" && value !== null && !Array.isArray(value),
    "期望对象: " + JSON.stringify(value),
  );
  return value as Record<string, unknown>;
}

function asArray(value: unknown): unknown[] {
  assert(Array.isArray(value), "期望数组: " + JSON.stringify(value));
  return value as unknown[];
}

function parseJson(text: string): Record<string, unknown> {
  return asRecord(JSON.parse(text));
}

function diagnosticsOf(
  json: Record<string, unknown>,
): Array<Record<string, unknown>> {
  return asArray(json["diagnostics"]).map(asRecord);
}

function findDiagnostic(
  json: Record<string, unknown>,
  code: string,
): Record<string, unknown> | undefined {
  return diagnosticsOf(json).find((item) => item["code"] === code);
}

async function writeFile(
  root: string,
  relative: string,
  content: string,
): Promise<void> {
  const path = joinPath(root, relative);
  const directory = path.slice(0, path.lastIndexOf("/"));
  await Deno.mkdir(directory, { recursive: true });
  await Deno.writeTextFile(path, content);
}

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
}

/** 生成能通过所有命令的仓库（init 的产物）并返回目录 */
async function initRepoAt(root: string, name = "my-pack"): Promise<string> {
  const directory = joinPath(root, name);
  const result = await run(root, ["init", directory]);
  assertEquals(result.code, 0, result.err);
  return directory;
}

// ============================================================================
// 纯函数：参数拆分 / 路径 / 格式化
// ============================================================================

Deno.test("cli: splitGlobalArgs 支持全局选项前后置与 --version 例外", () => {
  const before = splitGlobalArgs(["-q", "--json", "lint", "my-pack"]);
  assertEquals(before.quiet, true);
  assertEquals(before.json, true);
  assertEquals(before.rest, ["lint", "my-pack"]);

  const after = splitGlobalArgs(["lint", "my-pack", "--no-color", "-v"]);
  assertEquals(after.verbose, true);
  assertEquals(after.noColor, true);
  assertEquals(after.rest, ["lint", "my-pack"]);

  // pack 之后的 --version 是内容包版本，不是 CLI 版本
  const pack = splitGlobalArgs(["pack", "--version", "1.2.3"]);
  assertEquals(pack.version, false);
  assertEquals(pack.rest, ["pack", "--version", "1.2.3"]);

  // CLI 版本：-V 任何时候；--version 在命令前
  assertEquals(splitGlobalArgs(["pack", "-V"]).version, true);
  assertEquals(splitGlobalArgs(["--version"]).version, true);

  // 命令后的 -h 属于子命令
  assertEquals(splitGlobalArgs(["-h"]).help, true);
  assertEquals(splitGlobalArgs(["lint", "-h"]).help, false);
  assertEquals(splitGlobalArgs(["lint", "-h"]).rest, ["lint", "-h"]);

  // -C 值 / "--" 忽略
  const withDirectory = splitGlobalArgs(["-C", "/tmp/x", "lint", "--"]);
  assertEquals(withDirectory.directory, "/tmp/x");
  assertEquals(withDirectory.rest, ["lint"]);
});

Deno.test("cli: resolvePath 规范化 . / .. 与绝对路径", () => {
  assertEquals(resolvePath("/a/b", "../c"), "/a/c");
  assertEquals(resolvePath("/a/b", "./x/./y"), "/a/b/x/y");
  assertEquals(resolvePath("/a", "/x/./y"), "/x/y");
  assertEquals(resolvePath("/", "pack"), "/pack");
});

Deno.test("cli: formatBytes 输出人类可读大小", () => {
  assertEquals(formatBytes(0), "0 B");
  assertEquals(formatBytes(1023), "1023 B");
  assertEquals(formatBytes(2048), "2.0 KiB");
  assertEquals(formatBytes(15 * 1024), "15 KiB");
  assertEquals(formatBytes(1024 * 1024), "1.0 MiB");
});

// ============================================================================
// 纯函数：预览 HTML / 高亮合并 / HTTP handler
// ============================================================================

function previewFixtureSnapshot(): RepoSnapshot {
  return snapshotFromV2Texts({
    manifest: [
      'title = "预览测试"',
      'package = "preview-test"',
      'version = "0.1.0"',
      "format_version = 2",
      "",
    ].join("\n"),
    typedef: [
      "[common]",
      'delimiter = "/"',
      "",
    ].join("\n"),
    schedule: [
      'schedule = ["recognition"]',
      "[routes]",
      'recognition = [["Recognition", "1.0"]]',
      "",
    ].join("\n"),
    payload: [
      "[[unit]]",
      'ident = "u1"',
      "[unit.data]",
      'content = "<script>alert(1)</script>"',
      'ref = "[1:1~1:3]@教材.txt"',
      "",
      "[[unit]]",
      'ident = "u2"',
      "[unit.data]",
      'content = "普通内容"',
      "",
    ].join("\n"),
    materials: {
      "教材.txt": "第一行内容\n第二行内容\n",
    },
  });
}

Deno.test("preview: buildPreviewHtml 渲染单元/材料/高亮并转义 HTML", () => {
  const document = buildPreviewHtml(previewFixtureSnapshot());
  assertEquals(document.unitCount, 2);
  assertEquals(document.materialCount, 1);
  assertEquals(document.refCount, 1);
  assertEquals(document.highlightCount, 1);
  assertStringIncludes(document.html, "u1");
  assertStringIncludes(document.html, "u2");
  assertStringIncludes(document.html, 'data-units="0"');
  assertStringIncludes(document.html, "<mark");
  // 材料全文与高亮
  assertStringIncludes(document.html, "第二行内容");
  assertStringIncludes(document.html, "preview-test");
  // 单元内容里的 <script> 必须被转义，不能原样出现在页面里
  assert(!document.html.includes("<script>alert(1)</script>"));
  assertStringIncludes(document.html, "&lt;script&gt;alert(1)&lt;/script&gt;");
  // 高亮只覆盖 [1:1~1:3)（UTF-16 前两个字符）
  assertStringIncludes(
    document.html,
    ">第一</mark>行内容",
  );
});

Deno.test("preview: mergeMaterialHighlights 合并重叠区间但保留相邻区间", () => {
  const merged = mergeMaterialHighlights([
    { start: 0, end: 5, units: [0] },
    { start: 3, end: 8, units: [1] },
    { start: 8, end: 10, units: [2] },
    { start: 2, end: 4, units: [2] },
  ]);
  assertEquals(merged, [
    { start: 0, end: 8, units: [0, 1, 2] },
    { start: 8, end: 10, units: [2] },
  ]);
});

Deno.test("preview: createPreviewRequestHandler 只读、只认固定路径", async () => {
  const handler = createPreviewRequestHandler("<html>报告</html>");
  const response = handler(new Request("http://127.0.0.1:8787/"));
  assertEquals(response.status, 200);
  assertEquals(
    response.headers.get("content-type"),
    "text/html; charset=utf-8",
  );
  assertEquals(await response.text(), "<html>报告</html>");

  for (const path of ["/index.html", "/report.html"]) {
    assertEquals(
      handler(new Request("http://127.0.0.1:8787" + path)).status,
      200,
    );
  }
  const missing = handler(new Request("http://127.0.0.1:8787/nope"));
  assertEquals(missing.status, 404);

  const head = handler(
    new Request("http://127.0.0.1:8787/", { method: "HEAD" }),
  );
  assertEquals(head.status, 200);
  assertEquals(await head.text(), "");

  const post = handler(
    new Request("http://127.0.0.1:8787/", { method: "POST" }),
  );
  assertEquals(post.status, 405);
  assertEquals(post.headers.get("allow"), "GET, HEAD");
});

// ============================================================================
// 帮助 / 版本 / 用法错误（不需要文件系统）
// ============================================================================

Deno.test("cli: --help / -V / 子命令 --help 退出码 0，无命令与未知命令退出码 2", async () => {
  const help = await run(Deno.cwd(), ["--help"]);
  assertEquals(help.code, 0);
  assertStringIncludes(help.out, "用法: repo <命令>");
  assertStringIncludes(help.out, "init");
  assertStringIncludes(help.out, "preview");

  for (const argv of [["-V"], ["--version"], ["version"]]) {
    const version = await run(Deno.cwd(), argv);
    assertEquals(version.code, 0, argv.join(" "));
    assertStringIncludes(version.out, CLI_VERSION);
  }

  const lintHelp = await run(Deno.cwd(), ["lint", "--help"]);
  assertEquals(lintHelp.code, 0);
  assertStringIncludes(lintHelp.out, "--strict");

  const helpCommand = await run(Deno.cwd(), ["help", "pack"]);
  assertEquals(helpCommand.code, 0);
  assertStringIncludes(helpCommand.out, "--envelope");

  const noCommand = await run(Deno.cwd(), []);
  assertEquals(noCommand.code, 2);
  assertStringIncludes(noCommand.err, "缺少命令");

  const unknown = await run(Deno.cwd(), ["bogus"]);
  assertEquals(unknown.code, 2);
  assertStringIncludes(unknown.err, "未知命令");

  const unknownOption = await run(Deno.cwd(), ["lint", "--nope"]);
  assertEquals(unknownOption.code, 2);
  assertStringIncludes(unknownOption.err, "未知选项");

  const unknownGlobal = await run(Deno.cwd(), ["--nope", "lint"]);
  assertEquals(unknownGlobal.code, 2);
  assertStringIncludes(unknownGlobal.err, "未知全局选项");

  const unknownHelp = await run(Deno.cwd(), ["help", "bogus"]);
  assertEquals(unknownHelp.code, 2);
});

Deno.test("cli: --json 下的用法错误也是结构化 JSON", async () => {
  const result = await run(Deno.cwd(), ["lint", "--nope", "--json"]);
  assertEquals(result.code, 2);
  const json = parseJson(result.out);
  assertEquals(json["ok"], false);
  assertEquals(json["command"], "lint");
  assertEquals(asRecord(json["error"])["code"], "USAGE");
});

// ============================================================================
// init
// ============================================================================

Deno.test({
  name: "init: 生成最小 repo v2 目录并通过 lint/inspect/pack 链路",
  ignore: !fsPermissions,
  fn: async () => {
    await withTempDir(async (root) => {
      const directory = joinPath(root, "my-pack");
      const init = await run(root, ["init", directory]);
      assertEquals(init.code, 0, init.err);
      assertStringIncludes(init.out, "my-pack");
      for (
        const name of [
          "manifest.toml",
          "typedef.toml",
          "schedule.toml",
          "payload.toml",
          "README.md",
        ]
      ) {
        assert(await exists(joinPath(directory, name)), "缺少 " + name);
      }
      assert((await Deno.stat(joinPath(directory, "materials"))).isDirectory);

      // init --json 结构化输出
      const initJson = await run(root, [
        "init",
        joinPath(root, "other"),
        "--json",
      ]);
      assertEquals(initJson.code, 0);
      const initResult = parseJson(initJson.out);
      assertEquals(initResult["command"], "init");
      assertEquals(asArray(initResult["files"]).length, 5);

      // lint：0 error 0 warning，contentHash 可生成
      const lint = await run(root, ["lint", directory, "--json"]);
      assertEquals(lint.code, 0, lint.out);
      const lintJson = parseJson(lint.out);
      assertEquals(lintJson["ok"], true);
      assertEquals(lintJson["errors"], 0);
      assertEquals(lintJson["warnings"], 0);
      const contentHash = lintJson["contentHash"];
      assert(typeof contentHash === "string");
      assertMatch(contentHash, /^sha256:[0-9a-f]{64}$/);
      assertEquals(asRecord(lintJson["stats"])["units"], 1);

      // inspect：统计与 contentHash 与 lint 一致
      const inspect = await run(root, ["inspect", directory, "--json"]);
      assertEquals(inspect.code, 0, inspect.out);
      const inspectJson = parseJson(inspect.out);
      assertEquals(inspectJson["unitCount"], 1);
      assertEquals(inspectJson["materialCount"], 0);
      assertEquals(inspectJson["refCount"], 0);
      assertEquals(inspectJson["formatVersion"], 2);
      assertEquals(inspectJson["contentHash"], contentHash);
      assert((inspectJson["packageSizeBytes"] as number) > 0);

      // pack：产物与 repo:pack 布局一致
      const out = joinPath(root, "packages");
      const pack = await run(root, [
        "pack",
        directory,
        "-o",
        out,
        "--envelope",
        "--json",
      ]);
      assertEquals(pack.code, 0, pack.err);
      const packJson = parseJson(pack.out);
      const packageDir = packJson["packageDir"];
      assert(typeof packageDir === "string");
      assert(await exists(joinPath(packageDir, "repo.snapshot.json")));
      assert(await exists(joinPath(packageDir, "package.json")));
      const meta = parseJson(
        await Deno.readTextFile(joinPath(packageDir, "package.json")),
      );
      assertEquals(meta["contentHash"], contentHash);
      assertEquals(meta["package"], "my-pack");
      const envelope = asRecord(packJson["envelope"]);
      const envelopePath = envelope["path"];
      assert(typeof envelopePath === "string");
      assertMatch(envelopePath, /\.heur$/);
      assert(await exists(envelopePath));

      // 包的 repo.snapshot.json 里 algodata 必须被剥离为空
      const snapshot = parseJson(
        await Deno.readTextFile(joinPath(packageDir, "repo.snapshot.json")),
      );
      assertEquals(asArray(snapshot["algodata"]).length, 0);
    });
  },
});

Deno.test({
  name: "init: 不覆盖非空目录，--force 才覆盖；未知模板是用法错误",
  ignore: !fsPermissions,
  fn: async () => {
    await withTempDir(async (root) => {
      const directory = joinPath(root, "occupied");
      await writeFile(directory, "keep.txt", "keep");

      const refused = await run(root, ["init", directory]);
      assertEquals(refused.code, 1);
      assertStringIncludes(refused.err, "非空");
      assert(await exists(joinPath(directory, "keep.txt")));

      const forced = await run(root, ["init", directory, "--force"]);
      assertEquals(forced.code, 0, forced.err);
      assert(await exists(joinPath(directory, "manifest.toml")));
      // --force 不删除其它文件
      assert(await exists(joinPath(directory, "keep.txt")));

      const unknownTemplate = await run(root, [
        "init",
        joinPath(root, "x"),
        "--template",
        "fancy",
      ]);
      assertEquals(unknownTemplate.code, 2);
      assertStringIncludes(unknownTemplate.err, "未知模板");

      const missingArgument = await run(root, ["init"]);
      assertEquals(missingArgument.code, 2);
      assertStringIncludes(missingArgument.err, "缺少目标目录");
    });
  },
});

// ============================================================================
// lint
// ============================================================================

Deno.test({
  name: "lint: 重复 ident 报错并带 payload.toml 行号",
  ignore: !fsPermissions,
  fn: async () => {
    await withTempDir(async (root) => {
      const directory = await initRepoAt(root);
      const payload = await Deno.readTextFile(
        joinPath(directory, "payload.toml"),
      );
      await Deno.writeTextFile(
        joinPath(directory, "payload.toml"),
        payload +
          [
            "[[unit]]",
            'ident = "示例单元"',
            "[unit.data]",
            'content = "重复"',
            "",
          ].join("\n"),
      );
      const result = await run(root, ["lint", directory, "--json"]);
      assertEquals(result.code, 1);
      const json = parseJson(result.out);
      assertEquals(json["ok"], false);
      const diagnostic = findDiagnostic(json, "PAYLOAD_DUPLICATE_IDENT");
      assert(diagnostic !== undefined, "缺少 PAYLOAD_DUPLICATE_IDENT 诊断");
      assertEquals(diagnostic["file"], "payload.toml");
      assert(typeof diagnostic["line"] === "number");
      assert((diagnostic["line"] as number) > 1);
      assertStringIncludes(String(diagnostic["message"]), "示例单元");
    });
  },
});

Deno.test({
  name: "lint: 材料缺失 / 区间越界 / 非法 ref 都报错",
  ignore: !fsPermissions,
  fn: async () => {
    await withTempDir(async (root) => {
      const directory = await initRepoAt(root);
      await writeFile(directory, "materials/教材.txt", "第一行\n第二行\n");
      const payload = [
        "[[unit]]",
        'ident = "缺失材料"',
        "[unit.data]",
        'content = "a"',
        'ref = "[1:1~1:2]@不存在.txt"',
        "",
        "[[unit]]",
        'ident = "越界"',
        "[unit.data]",
        'content = "b"',
        'ref = "[9:1~9:2]@教材.txt"',
        "",
        "[[unit]]",
        'ident = "语法错误"',
        "[unit.data]",
        'content = "c"',
        'ref = "不是合法引用"',
        "",
      ].join("\n");
      await Deno.writeTextFile(joinPath(directory, "payload.toml"), payload);

      const result = await run(root, ["lint", directory, "--json"]);
      assertEquals(result.code, 1);
      const json = parseJson(result.out);
      assert(findDiagnostic(json, "REF_MATERIAL_MISSING") !== undefined);
      assert(findDiagnostic(json, "REF_INVALID") !== undefined);
      assertEquals(asRecord(json["stats"])["materials"], 1);
      // 材料只有部分区间可解析时仍统计有效引用数
      assertEquals(asRecord(json["stats"])["refs"], 0);
    });
  },
});

Deno.test({
  name: "lint: --strict 把 warning 当失败；--quiet 只留诊断",
  ignore: !fsPermissions,
  fn: async () => {
    await withTempDir(async (root) => {
      const directory = await initRepoAt(root);
      await writeFile(directory, "materials/未用.md", "# 没人引用\n");

      const normal = await run(root, ["lint", directory, "--json"]);
      assertEquals(normal.code, 0);
      const normalJson = parseJson(normal.out);
      assertEquals(normalJson["ok"], true);
      assertEquals(normalJson["warnings"], 1);
      assert(findDiagnostic(normalJson, "MATERIAL_UNUSED") !== undefined);

      const strict = await run(root, ["lint", directory, "--strict", "--json"]);
      assertEquals(strict.code, 1);
      assertEquals(parseJson(strict.out)["ok"], false);

      const quiet = await run(root, ["lint", directory, "--quiet"]);
      assertEquals(quiet.code, 0);
      assertEquals(quiet.out, "");
      assertEquals(quiet.err, "");

      const quietStrict = await run(root, [
        "lint",
        directory,
        "--strict",
        "--quiet",
      ]);
      assertEquals(quietStrict.code, 1);
      // --quiet 只输出错误：warning 与摘要都不打印（与 uv -q 语义一致）
      assertEquals(quietStrict.out, "");
      assertEquals(quietStrict.err, "");
    });
  },
});

Deno.test({
  name: "lint: TOML 解析错误与缺文件都进诊断",
  ignore: !fsPermissions,
  fn: async () => {
    await withTempDir(async (root) => {
      const directory = await initRepoAt(root);
      await Deno.writeTextFile(
        joinPath(directory, "payload.toml"),
        '[[unit]\nident = "x"\n',
      );
      const broken = await run(root, ["lint", directory, "--json"]);
      assertEquals(broken.code, 1);
      const brokenJson = parseJson(broken.out);
      const diagnostic = findDiagnostic(brokenJson, "TOML_PARSE");
      assert(diagnostic !== undefined);
      assertEquals(diagnostic["file"], "payload.toml");
      assert(typeof diagnostic["line"] === "number");

      await Deno.remove(joinPath(directory, "manifest.toml"));
      const missing = await run(root, ["lint", directory, "--json"]);
      assertEquals(missing.code, 1);
      const missingJson = parseJson(missing.out);
      assert(findDiagnostic(missingJson, "MISSING_FILE") !== undefined);
    });
  },
});

Deno.test({
  name: "lint: 人类可读输出包含严重级别/代码/文件名行号",
  ignore: !fsPermissions,
  fn: async () => {
    await withTempDir(async (root) => {
      const directory = await initRepoAt(root);
      const payload = await Deno.readTextFile(
        joinPath(directory, "payload.toml"),
      );
      await Deno.writeTextFile(
        joinPath(directory, "payload.toml"),
        payload +
          [
            "[[unit]]",
            'ident = "示例单元"',
            "[unit.data]",
            'content = "重复"',
            "",
          ].join("\n"),
      );
      const result = await run(root, ["lint", directory, "--verbose"]);
      assertEquals(result.code, 1);
      assertStringIncludes(result.out, "error");
      assertStringIncludes(result.out, "PAYLOAD_DUPLICATE_IDENT");
      assertStringIncludes(result.out, "payload.toml:");
      assertStringIncludes(result.out, "目录:");
      assertStringIncludes(result.out, "校验失败");
    });
  },
});

// ============================================================================
// inspect / pack 错误路径
// ============================================================================

Deno.test({
  name: "inspect: 坏仓库退出码 1 且 --json 输出结构化错误",
  ignore: !fsPermissions,
  fn: async () => {
    await withTempDir(async (root) => {
      const empty = joinPath(root, "empty");
      await Deno.mkdir(empty);
      const result = await run(root, ["inspect", empty, "--json"]);
      assertEquals(result.code, 1);
      const json = parseJson(result.out);
      assertEquals(json["ok"], false);
      assertEquals(json["command"], "inspect");
      assert(typeof asRecord(json["error"])["message"] === "string");

      const missing = await run(root, ["inspect", joinPath(root, "nope")]);
      assertEquals(missing.code, 1);
      assertStringIncludes(missing.err, "错误:");
    });
  },
});

Deno.test({
  name: "pack: 目标包目录已存在时拒绝，--force 覆盖",
  ignore: !fsPermissions,
  fn: async () => {
    await withTempDir(async (root) => {
      const directory = await initRepoAt(root);
      const out = joinPath(root, "packages");
      const first = await run(root, ["pack", directory, "-o", out]);
      assertEquals(first.code, 0, first.err);
      const second = await run(root, ["pack", directory, "-o", out]);
      assertEquals(second.code, 1);
      assertStringIncludes(second.err, "已存在");
      const forced = await run(root, [
        "pack",
        directory,
        "-o",
        out,
        "--force",
      ]);
      assertEquals(forced.code, 0, forced.err);

      // pack 的 --version 是内容包版本（不是 CLI 版本）
      const versioned = await run(root, [
        "pack",
        directory,
        "-o",
        joinPath(root, "versioned"),
        "--version",
        "9.9.9",
        "--json",
      ]);
      assertEquals(versioned.code, 0, versioned.err);
      const versionedJson = parseJson(versioned.out);
      assertEquals(asRecord(versionedJson["meta"])["version"], "9.9.9");
    });
  },
});

// ============================================================================
// preview
// ============================================================================

Deno.test({
  name: "preview: 默认写报告到 build/preview 并打印路径",
  ignore: !fsPermissions,
  fn: async () => {
    await withTempDir(async (root) => {
      const directory = await initRepoAt(root);
      const result = await run(root, ["preview", directory, "--json"]);
      assertEquals(result.code, 0, result.err);
      const json = parseJson(result.out);
      assertEquals(json["mode"], "report");
      const path = json["path"];
      assert(typeof path === "string");
      assertStringIncludes(path, "/build/preview/");
      assertMatch(path, /\.html$/);
      assert(await exists(path));
      const html = await Deno.readTextFile(path);
      assertStringIncludes(html, "示例单元");
      assertStringIncludes(html, "contentHash");
    });
  },
});

Deno.test({
  name: "preview: 材料全文与 ref 区间高亮进入报告",
  ignore: !fsPermissions,
  fn: async () => {
    await withTempDir(async (root) => {
      const directory = await initRepoAt(root);
      await writeFile(
        directory,
        "materials/教材.txt",
        "第一行内容\n第二行内容\n",
      );
      await Deno.writeTextFile(
        joinPath(directory, "payload.toml"),
        [
          "[[unit]]",
          'ident = "单元一"',
          "[unit.data]",
          'content = "内容"',
          'ref = "[1:1~1:3]@教材.txt"',
          "",
        ].join("\n"),
      );
      const reportPath = joinPath(root, "report.html");
      const result = await run(root, [
        "preview",
        directory,
        "--out",
        reportPath,
        "--json",
      ]);
      assertEquals(result.code, 0, result.err);
      const json = parseJson(result.out);
      assertEquals(json["path"], reportPath);
      assertEquals(json["refCount"], 1);
      assertEquals(json["highlightCount"], 1);
      const html = await Deno.readTextFile(reportPath);
      assertStringIncludes(html, "<mark");
      assertStringIncludes(html, "第一");
      assertStringIncludes(html, "第二行内容");
      assertStringIncludes(html, "教材.txt");
    });
  },
});

Deno.test({
  name: "preview: --port 与 --out 互斥，端口非法是用法错误",
  ignore: !fsPermissions,
  fn: async () => {
    await withTempDir(async (root) => {
      const directory = await initRepoAt(root);
      const conflict = await run(root, [
        "preview",
        directory,
        "--port",
        "8787",
        "--out",
        joinPath(root, "x.html"),
      ]);
      assertEquals(conflict.code, 2);
      assertStringIncludes(conflict.err, "--out");

      const badPort = await run(root, [
        "preview",
        directory,
        "--port",
        "not-a-port",
      ]);
      assertEquals(badPort.code, 2);
      assertStringIncludes(badPort.err, "--port");
    });
  },
});

// ============================================================================
// 全局 -C
// ============================================================================

Deno.test({
  name: "cli: -C/--directory 作为相对路径基准",
  ignore: !fsPermissions,
  fn: async () => {
    await withTempDir(async (root) => {
      const directory = await initRepoAt(root);
      const lint = await run(root, ["-C", directory, "lint", "--json"]);
      assertEquals(lint.code, 0, lint.out);
      const json = parseJson(lint.out);
      assertEquals(json["ok"], true);
      assertEquals(json["directory"], directory);

      // 位置参数相对 -C 解析
      const inspect = await run(root, [
        "--directory",
        root,
        "inspect",
        "my-pack",
        "--json",
      ]);
      assertEquals(inspect.code, 0, inspect.out);
      assertEquals(parseJson(inspect.out)["unitCount"], 1);
    });
  },
});
