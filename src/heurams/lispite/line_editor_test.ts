/**
 * 行编辑器测试
 * 覆盖显示宽度、按键解析、行缓冲编辑、折行布局与编辑器的键盘交互
 * @module
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";

import {
  charWidth,
  type KeyEvent,
  KeyParser,
  type KeyReader,
  layoutLine,
  LineBuffer,
  LineEditor,
  stringWidth,
} from "./line_editor.ts";

/** 用固定事件序列伪造按键流; 用完返回 null (等价 EOF) */
function keyEvents(events: readonly KeyEvent[]): KeyReader {
  let index = 0;
  return {
    next: () => Promise.resolve(index < events.length ? events[index++] : null),
  };
}

/** 把若干字符转成 char 按键 */
function chars(...values: string[]): KeyEvent[] {
  return values.map((char) => ({ type: "char", char }) as const);
}

function collectWriter(): {
  write: (text: string) => void;
  output: () => string;
} {
  const parts: string[] = [];
  return {
    write: (text) => {
      parts.push(text);
    },
    output: () => parts.join(""),
  };
}

// ============================================================================
// 显示宽度
// ============================================================================

Deno.test("宽度: ASCII / 中文 / emoji / 组合字符", () => {
  assertEquals(charWidth(0x61), 1);
  assertEquals(charWidth(0x4e2d), 2); // 中
  assertEquals(charWidth(0x1f600), 2); // 😀
  assertEquals(charWidth(0x0301), 0); // 组合重音
  assertEquals(charWidth(0x200d), 0); // ZWJ
  assertEquals(charWidth(0x09), 0); // tab 由调用方展开
  assertEquals(stringWidth("中文abc"), 7);
  assertEquals(stringWidth("😀!"), 3);
});

// ============================================================================
// 按键解析
// ============================================================================

Deno.test("按键: 方向键 / 编辑键序列", () => {
  const parser = new KeyParser();
  assertEquals(parser.feed("\x1b[D"), [{ type: "left" }]);
  assertEquals(parser.feed("\x1b[C"), [{ type: "right" }]);
  assertEquals(parser.feed("\x1b[A"), [{ type: "up" }]);
  assertEquals(parser.feed("\x1b[B"), [{ type: "down" }]);
  assertEquals(parser.feed("\x1b[H"), [{ type: "home" }]);
  assertEquals(parser.feed("\x1b[F"), [{ type: "end" }]);
  assertEquals(parser.feed("\x1b[3~"), [{ type: "delete" }]);
  assertEquals(parser.feed("\x1b[1;5D"), [{ type: "word-left" }]);
  assertEquals(parser.feed("\x1b[1;5C"), [{ type: "word-right" }]);
});

Deno.test("按键: 转义序列被切分到多个块也能拼回", () => {
  const parser = new KeyParser();
  assertEquals(parser.feed("\x1b"), []);
  assertEquals(parser.feed("["), []);
  assertEquals(parser.feed("D"), [{ type: "left" }]);

  assertEquals(parser.feed("\x1b[1;5"), []);
  assertEquals(parser.feed("D"), [{ type: "word-left" }]);
});

Deno.test("按键: 回车 / CRLF / 控制键", () => {
  const parser = new KeyParser();
  assertEquals(parser.feed("\r"), [{ type: "enter" }]);
  assertEquals(parser.feed("\n"), []); // CRLF 的 LF 被吞掉
  assertEquals(parser.feed("\x03"), [{ type: "interrupt" }]);
  assertEquals(parser.feed("\x04"), [{ type: "eof" }]);
  assertEquals(parser.feed("\x01"), [{ type: "home" }]);
  assertEquals(parser.feed("\x05"), [{ type: "end" }]);
  assertEquals(parser.feed("\x15"), [{ type: "kill-to-start" }]);
  assertEquals(parser.feed("\x0b"), [{ type: "kill-to-end" }]);
  assertEquals(parser.feed("\x17"), [{ type: "delete-word-before" }]);
  assertEquals(parser.feed("\x0c"), [{ type: "clear-screen" }]);
  assertEquals(parser.feed("\x7f"), [{ type: "backspace" }]);
});

Deno.test("按键: 多字节字符与 Alt 组合", () => {
  const parser = new KeyParser();
  assertEquals(parser.feed("中"), [{ type: "char", char: "中" }]);
  assertEquals(parser.feed("😀"), [{ type: "char", char: "😀" }]);
  assertEquals(parser.feed("\x1bb"), [{ type: "word-left" }]);
  assertEquals(parser.feed("\x1bf"), [{ type: "word-right" }]);
});

Deno.test("按键: 不认识的 CSI/SS3 序列整段丢弃, 不污染后续输入", () => {
  const parser = new KeyParser();
  assertEquals(parser.feed("\x1b[15~"), []); // F5
  assertEquals(parser.feed("\x1bOP"), []); // F1
  assertEquals(parser.feed("a"), [{ type: "char", char: "a" }]);
});

// ============================================================================
// 行缓冲
// ============================================================================

Deno.test("行缓冲: 插入、移动与删除", () => {
  const buffer = new LineBuffer();
  buffer.insert("hello");
  assertEquals(buffer.text, "hello");
  assertEquals(buffer.cursor, 5);
  assert(buffer.atEnd);

  buffer.moveHome();
  buffer.moveRight();
  buffer.insert("X");
  assertEquals(buffer.text, "hXello");
  assertEquals(buffer.cursor, 2);

  assert(buffer.backspace());
  assertEquals(buffer.text, "hello");
  assertEquals(buffer.cursor, 1);
  assert(buffer.moveLeft());
  assertEquals(buffer.cursor, 0);
  assertEquals(buffer.moveLeft(), false);

  buffer.moveEnd();
  assertEquals(buffer.moveRight(), false);
  assertEquals(buffer.deleteForward(), false);
  buffer.moveHome();
  assert(buffer.deleteForward());
  assertEquals(buffer.text, "ello");
});

Deno.test("行缓冲: 按词移动与按词删除", () => {
  const buffer = new LineBuffer();
  buffer.setText("foo bar baz");
  assertEquals(buffer.cursor, 11);

  buffer.moveWordLeft();
  assertEquals(buffer.cursor, 8); // 在 baz 前
  buffer.moveWordLeft();
  assertEquals(buffer.cursor, 4); // 在 bar 前
  buffer.moveWordRight();
  assertEquals(buffer.cursor, 7); // 在 bar 后
  buffer.moveHome();
  assertEquals(buffer.cursor, 0);
  buffer.moveWordRight();
  assertEquals(buffer.cursor, 3);

  buffer.setText("foo bar baz");
  assertEquals(buffer.deleteWordBefore(), "baz");
  assertEquals(buffer.text, "foo bar ");
  assertEquals(buffer.cursor, 8);

  buffer.killToEnd();
  assertEquals(buffer.text, "foo bar ");
  buffer.moveHome();
  assertEquals(buffer.killToStart(), "");
  assertEquals(buffer.text, "foo bar ");
});

Deno.test("行缓冲: 按码点编辑 Unicode 文本", () => {
  const buffer = new LineBuffer();
  buffer.insert("a中😀b");
  assertEquals(buffer.length, 4);
  assert(buffer.backspace()); // 删 b
  assert(buffer.backspace()); // 删 😀 整个码点
  assertEquals(buffer.text, "a中");
  assertEquals(buffer.cursor, 2);
});

// ============================================================================
// 折行布局
// ============================================================================

Deno.test("布局: 不折行与光标位置", () => {
  const layout = layoutLine("> ", "abc", 3, 20);
  assertEquals(layout.rows, ["> abc"]);
  assertEquals(layout.cursorRow, 0);
  assertEquals(layout.cursorCol, 5);
});

Deno.test("布局: 超宽折行", () => {
  const layout = layoutLine("> ", "abcdefghij", 10, 10);
  assertEquals(layout.rows, ["> abcdefgh", "ij"]);
  assertEquals(layout.cursorRow, 1);
  assertEquals(layout.cursorCol, 2);
});

Deno.test("布局: 行尾刚好填满时视觉光标仍在最后一列", () => {
  const layout = layoutLine("> ", "abcdefgh", 8, 10); // 2 + 8 = 10
  assertEquals(layout.rows, ["> abcdefgh"]);
  assertEquals(layout.cursorRow, 0);
  assertEquals(layout.cursorCol, 9);
});

Deno.test("布局: 宽字符整体换行, 不劈开", () => {
  const layout = layoutLine("", "中文", 2, 3);
  assertEquals(layout.rows, ["中", "文"]);
  assertEquals(layout.cursorRow, 1);
  assertEquals(layout.cursorCol, 2);

  const narrow = layoutLine("", "a中", 2, 2);
  assertEquals(narrow.rows, ["a", "中"]);
  assertEquals(narrow.cursorRow, 1);
  assertEquals(narrow.cursorCol, 1);
});

Deno.test("布局: 光标刚好在折行点前", () => {
  const layout = layoutLine("> ", "abcdefghij", 8, 10);
  assertEquals(layout.cursorRow, 1);
  assertEquals(layout.cursorCol, 0);
});

// ============================================================================
// 行编辑器
// ============================================================================

Deno.test("编辑器: 左右键移动后再插入", async () => {
  const writer = collectWriter();
  const editor = new LineEditor({
    keys: keyEvents([
      ...chars("a", "b"),
      { type: "left" },
      ...chars("X"),
      { type: "enter" },
    ]),
    write: writer.write,
    columns: () => 40,
  });

  const result = await editor.readLine("> ");
  assertEquals(result, { kind: "line", text: "aXb" });
  assertStringIncludes(writer.output(), "> aXb");
});

Deno.test("编辑器: Home / End / Backspace / Delete", async () => {
  const writer = collectWriter();
  const editor = new LineEditor({
    keys: keyEvents([
      ...chars("a", "b"),
      { type: "home" },
      ...chars("c"),
      { type: "end" },
      ...chars("d"),
      { type: "backspace" },
      { type: "enter" },
    ]),
    write: writer.write,
    columns: () => 40,
  });
  assertEquals(await editor.readLine("> "), { kind: "line", text: "cab" });
});

Deno.test("编辑器: 上下键翻历史, 下键恢复草稿", async () => {
  const writer = collectWriter();
  const editor = new LineEditor({
    history: ["first", "second"],
    keys: keyEvents([
      ...chars("x"),
      { type: "up" },
      { type: "up" },
      { type: "down" },
      { type: "down" },
      { type: "enter" },
    ]),
    write: writer.write,
    columns: () => 40,
  });

  assertEquals(await editor.readLine("> "), { kind: "line", text: "x" });
});

Deno.test("编辑器: 回车后历史记录去重", async () => {
  const writer = collectWriter();
  const editor = new LineEditor({
    keys: keyEvents([...chars("a", "b", "c"), { type: "enter" }]),
    write: writer.write,
    columns: () => 40,
  });
  assertEquals(await editor.readLine("> "), { kind: "line", text: "abc" });
  assertEquals(editor.history, ["abc"]);
});

Deno.test("编辑器: Ctrl-C 返回中断且不进入历史", async () => {
  const writer = collectWriter();
  const editor = new LineEditor({
    keys: keyEvents([...chars("a"), { type: "interrupt" }]),
    write: writer.write,
    columns: () => 40,
  });
  assertEquals(await editor.readLine("> "), { kind: "interrupt" });
  assertEquals(editor.history, []);
  assertStringIncludes(writer.output(), "^C");
});

Deno.test("编辑器: Ctrl-D 空行退出, 非空行删除光标处字符", async () => {
  const emptyWriter = collectWriter();
  const emptyEditor = new LineEditor({
    keys: keyEvents([{ type: "eof" }]),
    write: emptyWriter.write,
    columns: () => 40,
  });
  assertEquals(await emptyEditor.readLine("> "), { kind: "eof" });

  const writer = collectWriter();
  const editor = new LineEditor({
    keys: keyEvents([
      ...chars("a", "b"),
      { type: "left" },
      { type: "eof" },
      { type: "enter" },
    ]),
    write: writer.write,
    columns: () => 40,
  });
  assertEquals(await editor.readLine("> "), { kind: "line", text: "a" });
});

Deno.test("编辑器: 超宽输入折行, Ctrl-L 清屏", async () => {
  const writer = collectWriter();
  const editor = new LineEditor({
    keys: keyEvents([
      { type: "clear-screen" },
      ...chars(...Array.from("abcdefghijkl")),
      { type: "enter" },
    ]),
    write: writer.write,
    columns: () => 10,
  });

  assertEquals(await editor.readLine("> "), {
    kind: "line",
    text: "abcdefghijkl",
  });
  const output = writer.output();
  assertStringIncludes(output, "\x1b[2J");
  assertStringIncludes(output, "\r\n");
});

Deno.test("编辑器: 提示符着色不改宽度", async () => {
  const writer = collectWriter();
  const editor = new LineEditor({
    keys: keyEvents([...chars("a"), { type: "enter" }]),
    write: writer.write,
    columns: () => 40,
    paintPrompt: (prompt) => `\x1b[36m${prompt}\x1b[0m`,
  });
  assertEquals(await editor.readLine("> "), { kind: "line", text: "a" });
  assertStringIncludes(writer.output(), "\x1b[36m> \x1b[0m");
});
