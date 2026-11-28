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
  let release = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--") {
      // deno task 会把分隔符原样传进来
      continue;
    }
    if (arg === "--release") {
      release = true;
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
        "用法: deno run --allow-read --allow-write --allow-run bridge/build.ts [--out <file>] [--release]",
      );
      console.log(
        "  --release  产物默认关闭调试/代码执行 API（HEURAMS_RELEASE=true）",
      );
      return 0;
    }
    throw new Error(`未知参数: ${arg}`);
  }

  const parent = output.includes("/")
    ? output.slice(0, output.lastIndexOf("/"))
    : ".";
  await Deno.mkdir(parent, { recursive: true });

  // 内核展示版本带短 commit；源码/测试态保留占位符（降级为纯 calver）。
  let commit = "dev";
  try {
    const repoRoot = decodeURIComponent(
      new URL("../../../", import.meta.url).pathname,
    );
    const rev = await new Deno.Command("git", {
      args: ["-C", repoRoot, "rev-parse", "--short", "HEAD"],
      stdout: "piped",
      stderr: "piped",
    }).output();
    if (rev.success) commit = new TextDecoder().decode(rev.stdout).trim();
  } catch {
    // 无 git 环境时保留 dev
  }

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

  let text = await Deno.readTextFile(output);
  text = text.replaceAll("__HEURAMS_CORE_COMMIT__", commit);
  if (/^\s*export\s*\{/m.test(text)) {
    throw new Error(
      "bridge 产物仍含 ES module export，QuickJS 无法 eval；请从 bridge/main.ts 移除 export",
    );
  }
  if (release) {
    // Deno bundle 没有 --define；产物是自执行脚本，前置一行全局开关即可。
    text = "globalThis.HEURAMS_RELEASE = true;\n" + text;
    await Deno.writeTextFile(output, text);
  }
  const size = new TextEncoder().encode(text).byteLength;
  console.log(
    `内核桥产物: ${output} (${size} B, ${size / 1024} KiB)` +
      (release ? " [release: debug API off by default]" : ""),
  );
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
