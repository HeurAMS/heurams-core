/**
 * Deno(V8) benchmark runner
 *
 * 与被测引擎 QuickJS 跑**同一份** `bench/core_bench.js` 产物（build_core_bench.sh
 * 用 deno bundle 生成），保证对比不受实现差异干扰。
 *
 * 用法（仓库根目录）：
 *   deno run --allow-read --allow-write bench/core_bench_runner_deno.ts \
 *     [--repo build/repo-cngk/repo.snapshot.json] \
 *     [--config bench/core_bench_config.json] \
 *     [--bundle bench/core_bench.js] [--driver bench/core_bench_driver.js] \
 *     [--meta bench/core_bench_meta.json] \
 *     [--iterations 5] [--selected-count 35] [--puzzle-atoms 50] \
 *     [--out bench/out/deno-v8.json] [--samples-out ...]
 *
 * 计时/中位数逻辑在 core_bench_driver.js（与 qjs runner 完全一致），本文件只负责
 * Deno 侧的文件 I/O 与引擎元信息。
 */

interface RunnerOptions {
  repo?: string;
  config?: string;
  bundle?: string;
  driver?: string;
  meta?: string;
  iterations?: number;
  selectedCount?: number;
  puzzleAtoms?: number;
  out?: string;
  samplesOut?: string;
  engineVersion?: string;
  coreCommit?: string;
}

const USAGE =
  "用法: deno run --allow-read --allow-write bench/core_bench_runner_deno.ts " +
  "[--repo FILE] [--config FILE] [--iterations N] [--out FILE]";

function parseArgs(argv: readonly string[]): RunnerOptions {
  const options: RunnerOptions = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    switch (arg) {
      case "--repo":
        options.repo = argv[++index];
        break;
      case "--config":
        options.config = argv[++index];
        break;
      case "--bundle":
        options.bundle = argv[++index];
        break;
      case "--driver":
        options.driver = argv[++index];
        break;
      case "--meta":
        options.meta = argv[++index];
        break;
      case "--iterations":
        options.iterations = Number(argv[++index]);
        break;
      case "--selected-count":
        options.selectedCount = Number(argv[++index]);
        break;
      case "--puzzle-atoms":
        options.puzzleAtoms = Number(argv[++index]);
        break;
      case "--out":
        options.out = argv[++index];
        break;
      case "--samples-out":
        options.samplesOut = argv[++index];
        break;
      case "--engine-version":
        options.engineVersion = argv[++index];
        break;
      case "--core-commit":
        options.coreCommit = argv[++index];
        break;
      case "--help":
      case "-h":
        console.log(USAGE);
        Deno.exit(0);
        break;
      default:
        throw new Error("未知参数: " + arg);
    }
  }
  return options;
}

interface BenchResult {
  metrics: Record<string, unknown>;
  samples: Record<string, unknown>;
  sanity: {
    repo: { title: string; entries: number; contentHash: string };
    warnings: string[];
    [key: string]: unknown;
  };
  operations: Record<string, unknown>;
}

interface DriverApi {
  run(options: Record<string, unknown>): BenchResult;
}

async function readOptionalText(path: string): Promise<string | null> {
  try {
    return await Deno.readTextFile(path);
  } catch (_error) {
    return null;
  }
}

async function main(argv: readonly string[]): Promise<number> {
  const options = parseArgs(argv);
  const bundlePath = options.bundle ?? "bench/core_bench.js";
  const driverPath = options.driver ?? "bench/core_bench_driver.js";
  const repoPath = options.repo ?? "build/repo-cngk/repo.snapshot.json";
  const configPath = options.config ?? "bench/core_bench_config.json";
  const metaPath = options.meta ?? "bench/core_bench_meta.json";
  const iterations = options.iterations ?? 5;

  let meta: Record<string, unknown> = {};
  const metaText = await readOptionalText(metaPath);
  if (metaText !== null) {
    try {
      meta = JSON.parse(metaText) as Record<string, unknown>;
    } catch (_error) {
      meta = {};
    }
  }

  const engineVersion = options.engineVersion ??
    "deno " + Deno.version.deno + " / v8 " + Deno.version.v8;
  const coreCommit = options.coreCommit ??
    (typeof meta["coreCommit"] === "string"
      ? meta["coreCommit"] as string
      : "unknown");

  const repoText = await Deno.readTextFile(repoPath);
  const configText = await Deno.readTextFile(configPath);
  let bundleText: string;
  try {
    bundleText = await Deno.readTextFile(bundlePath);
  } catch (error) {
    throw new Error(
      "无法读取 bundle " + bundlePath + "（先跑 bench/build_core_bench.sh）: " +
        (error instanceof Error ? error.message : String(error)),
    );
  }
  const driverText = await Deno.readTextFile(driverPath);

  // 与 qjs runner 完全一致：eval 到全局，再调同一个 driver
  (0, eval)(bundleText);
  (0, eval)(driverText);

  const bench =
    (globalThis as unknown as { HeurAMSBench?: object }).HeurAMSBench;
  const driver = (globalThis as unknown as { HeurAMSBenchDriver?: DriverApi })
    .HeurAMSBenchDriver;
  if (bench === undefined || driver === undefined) {
    throw new Error(
      "bundle/driver 未正确挂载 globalThis（检查产物是否含 export/import）",
    );
  }

  const result = driver.run({
    repoText,
    configText,
    iterations,
    selectedCount: options.selectedCount,
    puzzleAtoms: options.puzzleAtoms,
    now: () => performance.now(),
  });

  const repo = result.sanity.repo;
  const output = {
    engine: "deno-v8",
    engineVersion,
    coreCommit,
    repo: {
      title: repo.title,
      entries: repo.entries,
      contentHash: repo.contentHash,
    },
    iterations,
    metrics: result.metrics,
    sanity: result.sanity,
    operations: result.operations,
  };

  const json = JSON.stringify(output, null, 2) + "\n";
  if (options.out !== undefined) {
    const parent = options.out.includes("/")
      ? options.out.slice(0, options.out.lastIndexOf("/"))
      : ".";
    await Deno.mkdir(parent, { recursive: true });
    await Deno.writeTextFile(options.out, json);
    if (options.samplesOut !== undefined) {
      await Deno.writeTextFile(
        options.samplesOut,
        JSON.stringify(result.samples, null, 2) + "\n",
      );
    }
    console.log(
      "deno-v8 完成: iter=" + iterations + " repo=" + repo.entries +
        " entries out=" + options.out,
    );
    if (result.sanity.warnings.length > 0) {
      console.error(
        "注意: " + result.sanity.warnings.length + " 条 sanity 警告\n  " +
          result.sanity.warnings.join("\n  "),
      );
    }
  } else {
    console.log(json);
  }
  return 0;
}

if (import.meta.main) {
  try {
    Deno.exit(await main(Deno.args));
  } catch (error) {
    console.error(
      "deno-v8 runner 失败: " +
        (error instanceof Error ? error.stack ?? error.message : String(error)),
    );
    Deno.exit(1);
  }
}
