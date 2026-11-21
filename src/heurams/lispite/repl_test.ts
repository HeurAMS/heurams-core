/**
 * Lispite REPL 测试
 * 覆盖输入完整性判断、命令、预算刹车与 CLI 参数解析
 * @module
 */

import {
  assert,
  assertEquals,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";

import { DEFAULT_BUDGET } from "./budget.ts";
import { LispiteSyntaxError } from "./errors.ts";
import {
  CONTINUATION_PROMPT,
  isEmptyInput,
  isIncompleteInput,
  parseArgs,
  PRIMARY_PROMPT,
  type ReplOutcome,
  ReplSession,
} from "./repl.ts";

/** 取 REPL 输出文本 (按行连接) */
function text(outcome: ReplOutcome): string {
  return outcome.output.join("\n");
}

Deno.test("REPL: 提示符初始为主提示符", () => {
  const session = new ReplSession();
  assertEquals(session.prompt, "primary");
  assertEquals(session.awaitingContinuation, false);
  assert(PRIMARY_PROMPT.length === CONTINUATION_PROMPT.length);
});

Deno.test("REPL: 求值并打印结果", async () => {
  const session = new ReplSession();
  const outcome = await session.submit("(+ 1 2)");
  assertEquals(outcome.output, ["3"]);
  assertEquals(outcome.status, "ok");
  assertEquals(outcome.prompt, "primary");
});

Deno.test("REPL: 定义跨行保持, 字符串按 write 风格渲染", async () => {
  const session = new ReplSession();
  assertEquals((await session.submit('(define name "临安")')).output, [
    '"临安"',
  ]);
  const outcome = await session.submit("name");
  assertEquals(outcome.output, ['"临安"']);
});

Deno.test("REPL: 同一行多个表达式返回最后一个结果", async () => {
  const session = new ReplSession();
  const outcome = await session.submit("(+ 1 2) (+ 3 4)");
  assertEquals(outcome.output, ["7"]);
});

Deno.test("REPL: 括号未闭合自动续行", async () => {
  const session = new ReplSession();
  const first = await session.submit("(+ 1");
  assertEquals(first.status, "continuation");
  assertEquals(first.output, []);
  assertEquals(first.prompt, "continuation");
  assertEquals(session.prompt, "continuation");
  assertEquals(session.awaitingContinuation, true);

  const second = await session.submit("  2)");
  assertEquals(second.status, "ok");
  assertEquals(second.output, ["3"]);
  assertEquals(session.prompt, "primary");
});

Deno.test("REPL: 字符串未闭合自动续行", async () => {
  const session = new ReplSession();
  const first = await session.submit('(string-length "abc');
  assertEquals(first.status, "continuation");

  const second = await session.submit('def")');
  assertEquals(second.status, "ok");
  // 续行补上的源码里字符串跨行, 因此长度是 "abc\ndef" = 7
  assertEquals(second.output, ["7"]);
});

Deno.test("REPL: 续行时语法错误会被丢弃, 不影响下一次输入", async () => {
  const session = new ReplSession();
  await session.submit("(+ 1");

  const broken = await session.submit("))");
  assertEquals(broken.status, "error");
  assertStringIncludes(text(broken), "多余的右括号");
  assertEquals(session.awaitingContinuation, false);

  const next = await session.submit("(+ 2 3)");
  assertEquals(next.output, ["5"]);
});

Deno.test("REPL: discardPending 丢弃续行状态", async () => {
  const session = new ReplSession();
  await session.submit("(+ 1");
  assertEquals(session.awaitingContinuation, true);

  session.discardPending();
  assertEquals(session.awaitingContinuation, false);

  const next = await session.submit("(+ 2 3)");
  assertEquals(next.output, ["5"]);
});

Deno.test("REPL: 求值错误不中断会话", async () => {
  const session = new ReplSession();
  const broken = await session.submit("(car 1)");
  assertEquals(broken.status, "error");
  assertStringIncludes(text(broken), "求值错误");

  const next = await session.submit("(+ 1 1)");
  assertEquals(next.output, ["2"]);
});

Deno.test("REPL: 空白行与纯注释行被忽略", async () => {
  const session = new ReplSession();
  assertEquals((await session.submit("   ")).output, []);
  const comment = await session.submit("; 只有注释");
  assertEquals(comment.status, "ok");
  assertEquals(comment.output, []);
});

Deno.test("REPL: :help 列出命令", async () => {
  const session = new ReplSession();
  const help = await session.submit(":help");
  for (const command of [":quit", ":load", ":env", ":budget", ":reset"]) {
    assertStringIncludes(text(help), command);
  }
});

Deno.test("REPL: :quit 结束会话", async () => {
  const session = new ReplSession();
  const outcome = await session.submit(":q");
  assertEquals(outcome.status, "quit");
});

Deno.test("REPL: 未知命令报错", async () => {
  const session = new ReplSession();
  const outcome = await session.submit(":nope");
  assertEquals(outcome.status, "error");
  assertStringIncludes(text(outcome), "未知命令");
});

Deno.test("REPL: :env 列出绑定并支持前缀过滤", async () => {
  const session = new ReplSession();
  await session.submit("(define payload 1)");
  await session.submit("(define plain 2)");

  const all = await session.submit(":env");
  assertStringIncludes(text(all), "payload");
  assertStringIncludes(text(all), "plain");

  const filtered = await session.submit(":env pay");
  assertStringIncludes(text(filtered), "payload");
  assert(!text(filtered).includes("plain"));

  const missing = await session.submit(":env zzz");
  assertStringIncludes(text(missing), "没有以 zzz 开头");
});

Deno.test("REPL: :reset 清空用户定义并保留初始绑定", async () => {
  const session = new ReplSession({ bindings: { host: 7 } });
  await session.submit("(define temp 1)");

  const outcome = await session.submit(":reset");
  assertEquals(outcome.status, "ok");
  assertStringIncludes(text(outcome), "已重置");

  assertEquals(
    (await session.submit("temp")).status,
    "error",
  );
  assertEquals((await session.submit("host")).output, ["7"]);
});

Deno.test("REPL: :budget 查看与设置（分配字节保持默认）", async () => {
  const session = new ReplSession({ budget: { steps: 5000, ms: 2000 } });
  assertStringIncludes(text(await session.submit(":budget")), "5000");
  assertStringIncludes(
    text(await session.submit(":budget")),
    String(DEFAULT_BUDGET.bytes),
  );

  const set = await session.submit(":budget 1234 567");
  assertEquals(set.status, "ok");
  assertEquals(session.budget, {
    steps: 1234,
    ms: 567,
    bytes: DEFAULT_BUDGET.bytes,
  });

  const invalid = await session.submit(":budget 0 100");
  assertEquals(invalid.status, "error");
  assertStringIncludes(text(invalid), "预算无效");
});

Deno.test("REPL: 续行 / 空输入判断依据结构化 code, 不依赖消息前缀", () => {
  // 消息文本恰好以"缺少右括号"开头, 但 code 表示非续行错误: 不能被误判
  const misleading = new LispiteSyntaxError(
    "缺少右括号的测试消息",
    1,
    1,
    "unexpected-close",
  );
  assertEquals(isIncompleteInput(misleading), false);
  assertEquals(isEmptyInput(misleading), false);

  // 真正的续行错误
  assert(
    isIncompleteInput(
      new LispiteSyntaxError("缺少右括号", 1, 1, "unexpected-eof"),
    ),
  );
  assert(
    isIncompleteInput(
      new LispiteSyntaxError("字符串缺少闭合引号", 1, 1, "unterminated-string"),
    ),
  );
  // 空输入
  assert(
    isEmptyInput(new LispiteSyntaxError("源码为空", 1, 1, "empty-source")),
  );
  assertEquals(isIncompleteInput(new Error("缺少右括号")), false);
});

Deno.test("REPL: 非续行语法错误不会被当成续行", async () => {
  const session = new ReplSession();
  // 多余的右括号属于结构错误, 不能等待续行
  const outcome = await session.submit("(+ 1 2))");
  assertEquals(outcome.status, "error");
  assertEquals(session.awaitingContinuation, false);
  assertEquals((await session.submit("(+ 1 2)")).output, ["3"]);
});

Deno.test("REPL: 预算能刹住尾递归死循环, 且会话可继续使用", async () => {
  const session = new ReplSession({ budget: { steps: 3000, ms: 5000 } });
  assertEquals(
    (await session.submit("(define (loop) (loop))")).status,
    "ok",
  );

  const runaway = await session.submit("(loop)");
  assertEquals(runaway.status, "error");
  assertStringIncludes(text(runaway), "预算超限");
  assertStringIncludes(text(runaway), "步数");

  const next = await session.submit("(+ 20 22)");
  assertEquals(next.output, ["42"]);
});

Deno.test("REPL: :load 载入文件并保留其中的定义", async () => {
  const files = new Map([
    ["demo.lisp", "(define y 7)\n(+ y 1)"],
    ["empty.lisp", "  \n; nothing\n"],
  ]);
  const session = new ReplSession({
    readFile: (path) => {
      const content = files.get(path);
      if (content === undefined) throw new Error("no such file");
      return Promise.resolve(content);
    },
  });

  const loaded = await session.submit(":load demo.lisp");
  assertEquals(loaded.status, "ok");
  assertStringIncludes(text(loaded), "已载入 demo.lisp");
  assertEquals((await session.submit("y")).output, ["7"]);

  const empty = await session.submit(":load empty.lisp");
  assertStringIncludes(text(empty), "没有可求值的表达式");

  const missing = await session.submit(":load nope.lisp");
  assertEquals(missing.status, "error");
  assertStringIncludes(text(missing), "无法读取 nope.lisp");

  const noArgs = await session.submit(":load");
  assertEquals(noArgs.status, "error");
  assertStringIncludes(text(noArgs), "需要一个文件路径");
});

Deno.test("REPL: runSource 供宿主直接求值", () => {
  const session = new ReplSession();
  assertEquals(session.runSource("(+ 2 3)").output, ["5"]);

  const broken = session.runSource("(unbound)");
  assertEquals(broken.status, "error");
  assertStringIncludes(text(broken), "未绑定");
});

Deno.test("CLI: 参数解析", () => {
  const defaults = parseArgs([]);
  assertEquals(defaults, {
    help: false,
    version: false,
    quiet: false,
    color: true,
    interactive: undefined,
    steps: undefined,
    timeMs: undefined,
    loads: [],
    evals: [],
  });

  const parsed = parseArgs([
    "-e",
    "(+ 1 2)",
    "--eval=(+ 3 4)",
    "-l",
    "a.lisp",
    "--steps=100",
    "--time",
    "200",
    "--no-color",
    "--quiet",
    "--no-interactive",
  ]);
  assertEquals(parsed.evals, ["(+ 1 2)", "(+ 3 4)"]);
  assertEquals(parsed.loads, ["a.lisp"]);
  assertEquals(parsed.steps, 100);
  assertEquals(parsed.timeMs, 200);
  assertEquals(parsed.color, false);
  assertEquals(parsed.quiet, true);
  assertEquals(parsed.interactive, false);

  assertThrows(() => parseArgs(["--nope"]), Error, "未知参数");
  assertThrows(() => parseArgs(["-e"]), Error, "缺少值");
  assertThrows(() => parseArgs(["--steps", "0"]), Error, "正整数");
});
