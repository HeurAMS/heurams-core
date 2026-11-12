/**
 * 构建浏览器端 Web Demo 产物到 build/web/
 *
 * `web/app.ts` 是浏览器入口；用 `deno bundle --platform browser` 打包后，
 * 由 main.ts 作为静态资源服务。需要 --allow-read --allow-write --allow-run。
 *
 * 产物：
 *   build/web/index.html
 *   build/web/styles.css
 *   build/web/app.js（含 IR 渲染器，无 Deno API）
 *   build/web/lite.html（单文件精简前端 + 调试侧栏）
 * @module
 */

const webDirectory = decodeURIComponent(new URL(".", import.meta.url).pathname);
const outputDirectory = decodeURIComponent(
  new URL("../../../build/web/", import.meta.url).pathname,
);

async function main(argv: readonly string[]): Promise<number> {
  let output = outputDirectory;
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--out") {
      const value = argv[++index];
      if (value === undefined) throw new Error("--out 缺少值");
      output = value.endsWith("/") ? value : `${value}/`;
      continue;
    }
    if (argv[index] === "--help" || argv[index] === "-h") {
      console.log(
        "用法: deno run --allow-read --allow-write --allow-run web/build.ts [--out <dir>]",
      );
      return 0;
    }
    throw new Error(`未知参数: ${argv[index]}`);
  }

  await Deno.mkdir(output, { recursive: true });
  const bundle = await new Deno.Command("deno", {
    args: [
      "bundle",
      "--platform",
      "browser",
      "--packages",
      "bundle",
      "-o",
      `${output}app.js`,
      `${webDirectory}app.ts`,
    ],
    cwd: webDirectory,
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (!bundle.success) {
    const stderr = new TextDecoder().decode(bundle.stderr);
    throw new Error(`deno bundle 失败:\n${stderr}`);
  }

  await Promise.all([
    Deno.copyFile(`${webDirectory}index.html`, `${output}index.html`),
    Deno.copyFile(`${webDirectory}styles.css`, `${output}styles.css`),
    Deno.copyFile(`${webDirectory}lite.html`, `${output}lite.html`),
  ]);
  console.log(`Web 产物已写入: ${output}`);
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
