/**
 * 构建 Flutter/QuickJS 内核桥 JS 产物
 *
 * `bridge/main.ts` 只向 globalThis.HeurAMS 挂 API，不导出 ES module 符号，
 * 因此 bundle 产物可直接被 QuickJS eval 或被浏览器 <script> 加载。
 *
 * 用法（在 src/heurams 下）：
 *   deno run --allow-read --allow-write --allow-run bridge/build.ts [--out <file>]
 * @module
 */

const bridgeDirectory = decodeURIComponent(
  new URL(".", import.meta.url).pathname,
);
const defaultOutput = decodeURIComponent(
  new URL("../../../build/kiri/heurams-core.js", import.meta.url).pathname,
);

async function main(argv: readonly string[]): Promise<number> {
  let output = defaultOutput;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--") {
      // deno task 会把分隔符原样传进来
      continue;
    }
    if (arg === "--out") {
      const value = argv[++index];
      if (value === undefined) throw new Error("--out 缺少值");
      output = value;
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      console.log(
        "用法: deno run --allow-read --allow-write --allow-run bridge/build.ts [--out <file>]",
      );
      return 0;
    }
    throw new Error(`未知参数: ${arg}`);
  }

  const parent = output.includes("/")
    ? output.slice(0, output.lastIndexOf("/"))
    : ".";
  await Deno.mkdir(parent, { recursive: true });

  const result = await new Deno.Command("deno", {
    args: [
      "bundle",
      "--platform",
      "browser",
      "--packages",
      "bundle",
      "-o",
      output,
      `${bridgeDirectory}main.ts`,
    ],
    cwd: bridgeDirectory,
    stdout: "piped",
    stderr: "piped",
  }).output();

  if (!result.success) {
    const stderr = new TextDecoder().decode(result.stderr);
    throw new Error(`deno bundle 失败:\n${stderr}`);
  }

  const text = await Deno.readTextFile(output);
  if (/^\s*export\s*\{/m.test(text)) {
    throw new Error(
      "bridge 产物仍含 ES module export，QuickJS 无法 eval；请从 bridge/main.ts 移除 export",
    );
  }
  const size = new TextEncoder().encode(text).byteLength;
  console.log(`内核桥产物: ${output} (${size} B, ${size / 1024} KiB)`);
  return 0;
}

if (import.meta.main) {
  try {
    Deno.exit(await main(Deno.args));
  } catch (error) {
    console.error(
      `构建失败: ${error instanceof Error ? error.message : String(error)}`,
    );
    Deno.exit(1);
  }
}
