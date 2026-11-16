/**
 * TOML 桥接测试
 *
 * 覆盖：正常对象往返、写回前深度校验（null/undefined/非有限数字）带路径报错、
 * 以及 v2 源文件写出时不会静默丢字段。
 * @module
 */

import { assert, assertEquals, assertThrows } from "@std/assert";

import type { JsonValue } from "../core/mod.ts";
import { parseTomlObject, stringifyTomlObject } from "./toml_util.ts";
import { v2FilesFromSnapshot } from "./to_v2.ts";
import { REPO_FORMAT_VERSION, RepoError, type RepoSnapshot } from "./types.ts";

Deno.test("toml: 对象往返（嵌套表 / 数组 / 字符串转义）", () => {
  const value = {
    title: "临安/春雨",
    nested: {
      count: 3,
      ratio: 1.5,
      enabled: true,
      words: ["a", "b"],
      deep: { note: '带"引号"与\\反斜杠' },
    },
  };

  const text = stringifyTomlObject(value);
  assertEquals(text.endsWith("\n"), true);
  assertEquals(parseTomlObject(text, "test.toml"), value);
});

Deno.test("toml: null / undefined / 非有限数字写回前报错并带路径", () => {
  const nullError = assertThrows(
    () =>
      stringifyTomlObject({
        unit: [{ data: { note: null } }],
      } as unknown as Record<string, JsonValue>),
    RepoError,
    "unit[0].data.note",
  );
  assert(nullError.message.includes("null"));

  assertThrows(
    () =>
      stringifyTomlObject({
        manifest: { title: undefined },
        // 运行时兜底：类型系统不允许 undefined，但 JS 调用方可能传进来
      } as unknown as Record<string, JsonValue>),
    RepoError,
    "manifest.title",
  );

  assertThrows(
    () => stringifyTomlObject({ next_date: Number.POSITIVE_INFINITY }),
    RepoError,
    "next_date",
  );
  assertThrows(
    () => stringifyTomlObject({ values: [1, Number.NaN] }),
    RepoError,
    "values[1]",
  );
});

Deno.test("toml: 写出 v2 源文件时含 null 的内容直接报错（不静默丢字段）", () => {
  const snapshot = {
    formatVersion: REPO_FORMAT_VERSION,
    manifest: { format_version: REPO_FORMAT_VERSION },
    typedef: { common: {} },
    schedule: { schedule: [], routes: {} },
    payload: [{ ident: "u1", data: { content: null } }],
    puzzles: [],
    algodata: [],
    contentHash: "sha256:test",
  } as unknown as RepoSnapshot;

  assertThrows(
    () => v2FilesFromSnapshot(snapshot),
    RepoError,
    "unit[0].data.content",
  );
});
