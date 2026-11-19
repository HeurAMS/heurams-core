/**
 * 校验 bridge 产物的调试 API 门槛（release 默认关闭，宿主可显式开启）。
 *
 * 用法（cwd = src/heurams）：
 *   deno run -A bridge/verify_release.ts
 *
 * 步骤：
 *  1. 构建 release 产物与 dev 产物到临时目录；
 *  2. 在 Deno 里加载 release 产物：HeurAMS.debugEval / lispiteEval / lispiteReset
 *     必须不存在，正常 API（plan/createSession）必须存在；
 *  3. 加载 release 产物前设置 globalThis.HEURAMS_DEBUG_API = true：调试 API 必须出现
 *     （KiriMemo kDebugMode 的开发者工具依赖这个开关）；
 *  4. 加载 dev 产物：调试 API 默认存在且可执行。
 *
 * 退出码：0 通过 / 1 断言失败 / 2 构建失败。
 */

const bridgeDir = decodeURIComponent(new URL(".", import.meta.url).pathname)
  .replace(/\/$/, "");
const buildScript = bridgeDir + "/build.ts";
const tempDir = await Deno.makeTempDir({ prefix: "heur-bridge-release-" });

interface Envelope {
  ok?: boolean;
  data?: unknown;
  error?: { code?: string; message?: string };
}

interface BridgeLike {
  version?: string;
  plan?: unknown;
  createSession?: unknown;
  debugEval?: unknown;
  lispiteEval?: unknown;
  lispiteReset?: unknown;
}

const failures: string[] = [];
let counter = 0;

function check(condition: boolean, message: string): void {
  if (condition) {
    console.log("  ✓ " + message);
  } else {
    failures.push(message);
    console.error("  ✗ " + message);
  }
}

async function build(output: string, release: boolean): Promise<void> {
  const args = ["run", "-A", buildScript, "--out", output];
  if (release) args.push("--release");
  const result = await new Deno.Command("deno", {
    args,
    cwd: bridgeDir,
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (!result.success) {
    console.error(new TextDecoder().decode(result.stderr));
    throw new Error("bridge build failed: " + output);
  }
}

async function load(output: string, debugApi?: boolean): Promise<BridgeLike> {
  const globals = globalThis as unknown as Record<string, unknown>;
  delete globals.HeurAMS;
  delete globals.HEURAMS_RELEASE;
  if (debugApi === undefined) {
    delete globals.HEURAMS_DEBUG_API;
  } else {
    globals.HEURAMS_DEBUG_API = debugApi;
  }
  counter += 1;
  const url = "file://" + encodeURI(output) + "?load=" + counter;
  await import(url);
  return globals.HeurAMS as BridgeLike;
}

try {
  const releasePath = tempDir + "/release.js";
  const devPath = tempDir + "/dev.js";
  console.log("heur bridge release check");
  await build(releasePath, true);
  await build(devPath, false);

  console.log("release artifact (default host):");
  const release = await load(releasePath);
  check(typeof release.plan === "function", "normal API (plan) is present");
  check(
    typeof release.createSession === "function",
    "normal API (createSession) is present",
  );
  check(release.debugEval === undefined, "debugEval is absent");
  check(release.lispiteEval === undefined, "lispiteEval is absent");
  check(release.lispiteReset === undefined, "lispiteReset is absent");

  console.log("release artifact (debug host opt-in):");
  const optedIn = await load(releasePath, true);
  check(
    typeof optedIn.debugEval === "function",
    "debugEval is present when HEURAMS_DEBUG_API = true",
  );
  check(
    typeof optedIn.lispiteEval === "function",
    "lispiteEval is present when HEURAMS_DEBUG_API = true",
  );

  console.log("dev artifact:");
  const dev = await load(devPath);
  check(typeof dev.debugEval === "function", "debugEval is present by default");
  check(
    typeof dev.lispiteEval === "function",
    "lispiteEval is present by default",
  );
  if (typeof dev.debugEval === "function") {
    const result = (dev.debugEval as (source: string) => string)("1 + 2");
    const parsed = JSON.parse(result) as Envelope;
    check(parsed.ok === true, "debugEval executes in dev artifact");
  }
} catch (error) {
  console.error(
    "[bridge-release] " +
      (error instanceof Error ? error.message : String(error)),
  );
  await Deno.remove(tempDir, { recursive: true }).catch(() => {});
  Deno.exit(2);
}

await Deno.remove(tempDir, { recursive: true }).catch(() => {});
if (failures.length > 0) {
  console.error("");
  console.error("[bridge-release] " + failures.length + " check(s) failed");
  Deno.exit(1);
}
console.log("");
console.log("[bridge-release] ok");
