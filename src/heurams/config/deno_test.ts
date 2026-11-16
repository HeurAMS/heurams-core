/**
 * Deno 配置加载器测试（有 read/write 权限时运行）
 * @module
 */

import { assertEquals, assertRejects } from "@std/assert";
import { loadLearningConfigFile } from "./deno.ts";
import { createLearningConfig } from "./parse.ts";
import { ConfigError } from "./types.ts";

const hasFs = (() => {
  try {
    Deno.readDirSync(".");
    return true;
  } catch {
    return false;
  }
})();

Deno.test({
  name: "loadLearningConfigFile: JSON 文件加载并严格校验",
  ignore: !hasFs,
  permissions: { read: true, write: true },
  fn: async () => {
    const root = await Deno.makeTempDir({ prefix: "heurams-config-" });
    try {
      const path = `${root}/config.json`;
      await Deno.writeTextFile(
        path,
        JSON.stringify({
          version: 1,
          algorithm: "NSP-0",
          scheduledNew: 3,
          puzzleDefaults: { cloze: { min_denominator: " 2" } },
        }),
      );
      const config = await loadLearningConfigFile(path);
      assertEquals(config.algorithm, "NSP-0");
      assertEquals(config.scheduledNew, 3);
      assertEquals(config.puzzleDefaults["cloze"], { min_denominator: " 2" });
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
});

Deno.test({
  name: "loadLearningConfigFile: TOML 文件加载",
  ignore: !hasFs,
  permissions: { read: true, write: true },
  fn: async () => {
    const root = await Deno.makeTempDir({ prefix: "heurams-config-" });
    try {
      const path = `${root}/config.toml`;
      await Deno.writeTextFile(
        path,
        [
          "version = 1",
          'algorithm = "SM-15M"',
          "scheduledNew = 7",
          "[puzzleDefaults.mcq]",
          'max_riddles_num = "2"',
          "",
        ].join("\n"),
      );
      const config = await loadLearningConfigFile(path);
      assertEquals(config.algorithm, "SM-15M");
      assertEquals(config.scheduledNew, 7);
      assertEquals(config.puzzleDefaults["mcq"], { max_riddles_num: "2" });
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
});

Deno.test({
  name: "loadLearningConfigFile: base 提供缺省字段并深合并 puzzleDefaults",
  ignore: !hasFs,
  permissions: { read: true, write: true },
  fn: async () => {
    const root = await Deno.makeTempDir({ prefix: "heurams-config-" });
    try {
      const path = `${root}/config.json`;
      await Deno.writeTextFile(
        path,
        JSON.stringify({
          scheduledNew: 20,
          puzzleDefaults: { mcq: { max_riddles_num: "9" } },
        }),
      );
      const base = createLearningConfig({
        algorithm: "NSP-0",
        scheduledNew: 5,
        puzzleDefaults: {
          cloze: { min_denominator: " 2" },
          mcq: { max_riddles_num: "2" },
        },
      });
      const config = await loadLearningConfigFile(path, { base });
      assertEquals(config.algorithm, "NSP-0"); // 缺失 → base
      assertEquals(config.scheduledNew, 20); // 显式 → 文件
      assertEquals(config.puzzleDefaults, {
        cloze: { min_denominator: " 2" }, // 文件未写 → base 保留
        mcq: { max_riddles_num: "9" }, // 两边都有 → 文件值优先
      });
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
});

Deno.test({
  name: "loadLearningConfigFile: 文件不存在/坏 JSON/非法字段",
  ignore: !hasFs,
  permissions: { read: true, write: true },
  fn: async () => {
    const root = await Deno.makeTempDir({ prefix: "heurams-config-" });
    try {
      await assertRejects(
        () => loadLearningConfigFile(`${root}/missing.json`),
        ConfigError,
      );

      const bad = `${root}/bad.json`;
      await Deno.writeTextFile(bad, "{ not json");
      await assertRejects(() => loadLearningConfigFile(bad), ConfigError);

      const invalid = `${root}/invalid.json`;
      await Deno.writeTextFile(
        invalid,
        JSON.stringify({ version: 1, algorithm: "", scheduledNew: -1 }),
      );
      await assertRejects(() => loadLearningConfigFile(invalid), ConfigError);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
});
