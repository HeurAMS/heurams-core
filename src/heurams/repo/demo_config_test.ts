/**
 * demo 配置加载测试
 *
 * 回归：配置文件只写部分字段时，不能被全局默认值覆盖掉 demo 默认的
 * `scheduledNew=5` 与 cngk puzzleDefaults（docs/handover/2026-11-14-handover.md §5.10 R1）。
 * @module
 */

import { assertEquals, assertRejects } from "@std/assert";

import { ConfigError } from "../config/types.ts";
import {
  CNGK_PUZZLE_DEFAULTS,
  DEFAULT_DEMO_CONFIG,
  loadDemoConfig,
} from "./demo_config.ts";

const hasFs = (() => {
  try {
    Deno.readDirSync(".");
    return true;
  } catch {
    return false;
  }
})();

Deno.test({
  name:
    "loadDemoConfig: 只写 algorithm 时保留 demo 的 scheduledNew 与 puzzleDefaults",
  ignore: !hasFs,
  permissions: { read: true, write: true },
  fn: async () => {
    const root = await Deno.makeTempDir({ prefix: "heurams-demo-config-" });
    try {
      const path = `${root}/config.toml`;
      await Deno.writeTextFile(
        path,
        ["version = 1", 'algorithm = "NSP-0"', ""].join("\n"),
      );
      const config = await loadDemoConfig(path);
      assertEquals(config.algorithm, "NSP-0");
      // 关键回归：不能被全局默认 35 覆盖
      assertEquals(config.scheduledNew, 5);
      assertEquals(config.puzzleDefaults, CNGK_PUZZLE_DEFAULTS);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
});

Deno.test({
  name: "loadDemoConfig: 显式 scheduledNew 优先",
  ignore: !hasFs,
  permissions: { read: true, write: true },
  fn: async () => {
    const root = await Deno.makeTempDir({ prefix: "heurams-demo-config-" });
    try {
      const path = `${root}/config.json`;
      await Deno.writeTextFile(
        path,
        JSON.stringify({ version: 1, algorithm: "SM-2", scheduledNew: 20 }),
      );
      const config = await loadDemoConfig(path);
      assertEquals(config.scheduledNew, 20);
      assertEquals(config.puzzleDefaults, CNGK_PUZZLE_DEFAULTS);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
});

Deno.test({
  name: "loadDemoConfig: puzzleDefaults 与 cngk 默认值深合并",
  ignore: !hasFs,
  permissions: { read: true, write: true },
  fn: async () => {
    const root = await Deno.makeTempDir({ prefix: "heurams-demo-config-" });
    try {
      const path = `${root}/config.json`;
      await Deno.writeTextFile(
        path,
        JSON.stringify({
          version: 1,
          puzzleDefaults: { mcq: { max_riddles_num: "9" } },
        }),
      );
      const config = await loadDemoConfig(path);
      assertEquals(config.puzzleDefaults, {
        // 文件覆盖后写优先
        mcq: { max_riddles_num: "9" },
        // 文件没写的 cngk 默认值必须保留
        cloze: { min_denominator: " 2" },
      });
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
});

Deno.test("loadDemoConfig: 不传路径直接用 demo 默认配置", async () => {
  assertEquals(await loadDemoConfig(), DEFAULT_DEMO_CONFIG);
});

Deno.test({
  name: "loadDemoConfig: 非法配置文件仍然抛 ConfigError",
  ignore: !hasFs,
  permissions: { read: true, write: true },
  fn: async () => {
    const root = await Deno.makeTempDir({ prefix: "heurams-demo-config-" });
    try {
      const path = `${root}/config.json`;
      await Deno.writeTextFile(
        path,
        JSON.stringify({ version: 1, algorithm: "", scheduledNew: -1 }),
      );
      await assertRejects(() => loadDemoConfig(path), ConfigError);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
});
