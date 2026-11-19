/**
 * 重新生成 `fixtures/*.json`（fixture 与物化器的唯一同步方式）
 *
 * 用法（cwd `src/heurams`）：
 *
 * ```sh
 * deno run -A conformance/generate.ts
 * ```
 *
 * 只在**有意**升级 `PUZZLE_MATERIALIZER_VERSION` / 改题面语义时运行；平时
 * `conformance_test.ts` 会重新生成并与落盘 JSON 逐字段比对，漂移即失败。
 *
 * @module
 */

import {
  buildConformanceFixtures,
  CONFORMANCE_FIXTURE_NAMES,
} from "./fixture_sources.ts";

const fixtures = buildConformanceFixtures();
const directory = new URL("./fixtures/", import.meta.url);
await Deno.mkdir(directory, { recursive: true });

for (const name of CONFORMANCE_FIXTURE_NAMES) {
  const text = JSON.stringify(fixtures[name], null, 2) + "\n";
  await Deno.writeTextFile(new URL(name + ".json", directory), text);
  console.log("wrote fixtures/" + name + ".json");
}
