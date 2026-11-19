/**
 * QuickJS（原生 qjs）benchmark runner
 *
 * 用法：
 *   qjs --std bench/core_bench_runner_qjs.js \
 *     [--bundle bench/core_bench.js] \
 *     [--driver bench/core_bench_driver.js] \
 *     [--repo build/repo-cngk/repo.snapshot.json] \
 *     [--config bench/core_bench_config.json] \
 *     [--meta bench/core_bench_meta.json] \
 *     [--iterations 5] [--selected-count 35] [--puzzle-atoms 50] \
 *     [--out bench/out/quickjs-native.json] [--samples-out ...]
 *
 * 说明：
 * - QuickJS 没有 TextEncoder/structuredClone，polyfill 由 bundle 里的
 *   src/heurams/bridge/polyfills.ts 装好；
 * - 高精度计时用 performance.now()（QuickJS 2026 已支持），退化到 os.now()/Date.now()；
 * - 所有计时/中位数逻辑在 core_bench_driver.js，本文件只做引擎 I/O。
 * @param {string} 由 qjs 直接作为脚本执行，不使用 ES module。
 */
(function () {
  "use strict";

  var EXIT_OK = 0;
  var EXIT_ERROR = 1;

  function fail(message) {
    console.error("quickjs-native runner 失败: " + message);
    if (typeof std !== "undefined" && typeof std.exit === "function") {
      std.exit(EXIT_ERROR);
    }
    throw new Error(message);
  }

  function hasOwn(object, key) {
    return Object.prototype.hasOwnProperty.call(object, key);
  }

  function parseArgs(argv) {
    var options = {};
    for (var index = 0; index < argv.length; index += 1) {
      var arg = argv[index];
      if (arg === "--repo") options.repo = argv[++index];
      else if (arg === "--config") options.config = argv[++index];
      else if (arg === "--bundle") options.bundle = argv[++index];
      else if (arg === "--driver") options.driver = argv[++index];
      else if (arg === "--meta") options.meta = argv[++index];
      else if (arg === "--iterations") {
        options.iterations = Number(argv[++index]);
      } else if (arg === "--selected-count") {
        options.selectedCount = Number(argv[++index]);
      } else if (arg === "--puzzle-atoms") {
        options.puzzleAtoms = Number(argv[++index]);
      } else if (arg === "--out") options.out = argv[++index];
      else if (arg === "--samples-out") options.samplesOut = argv[++index];
      else if (arg === "--engine-version") {
        options.engineVersion = argv[++index];
      } else if (arg === "--core-commit") options.coreCommit = argv[++index];
      else if (arg === "--help" || arg === "-h") {
        console.log(
          "用法: qjs --std bench/core_bench_runner_qjs.js [--repo FILE] [--config FILE] [--iterations N] [--out FILE]",
        );
        std.exit(EXIT_OK);
      } else {
        fail("未知参数: " + arg);
      }
    }
    return options;
  }

  function readText(path, label) {
    var text = std.loadFile(path);
    if (text === null || text === undefined) {
      fail("无法读取" + label + ": " + path);
    }
    return text;
  }

  function writeText(path, text) {
    var file = std.open(path, "w");
    if (!file) fail("无法写入: " + path);
    file.puts(text);
    file.close();
  }

  function makeNow() {
    if (
      typeof performance !== "undefined" &&
      typeof performance.now === "function"
    ) {
      return function () {
        return performance.now();
      };
    }
    if (typeof os !== "undefined" && typeof os.now === "function") {
      return function () {
        return os.now();
      };
    }
    return function () {
      return Date.now();
    };
  }

  function main() {
    var scriptArgsList = typeof scriptArgs !== "undefined" && scriptArgs
      ? scriptArgs.slice(1)
      : [];
    var options = parseArgs(scriptArgsList);

    var bundlePath = options.bundle || "bench/core_bench.js";
    var driverPath = options.driver || "bench/core_bench_driver.js";
    var repoPath = options.repo || "build/repo-cngk/repo.snapshot.json";
    var configPath = options.config || "bench/core_bench_config.json";
    var metaPath = options.meta || "bench/core_bench_meta.json";
    var iterations = options.iterations || 5;

    var meta = {};
    try {
      var metaText = std.loadFile(metaPath);
      if (metaText !== null && metaText !== undefined) {
        meta = JSON.parse(metaText);
      }
    } catch (_error) {
      meta = {};
    }

    var engineVersion = options.engineVersion ||
      (hasOwn(meta, "quickjsVersion") ? meta.quickjsVersion : "unknown");
    var coreCommit = options.coreCommit ||
      (hasOwn(meta, "coreCommit") ? meta.coreCommit : "unknown");

    var repoText = readText(repoPath, " repo");
    var configText = readText(configPath, " config");
    var bundleText = readText(
      bundlePath,
      " bundle（先跑 bench/build_core_bench.sh）",
    );
    var driverText = readText(driverPath, " driver");

    // 同一份 bundle + driver 在 Deno/QuickJS 里都是直接 eval 到全局
    (0, eval)(bundleText);
    (0, eval)(driverText);

    if (
      typeof globalThis.HeurAMSBench !== "object" ||
      typeof globalThis.HeurAMSBenchDriver !== "object"
    ) {
      fail(
        "bundle/driver 未正确挂载 globalThis（检查产物是否含 export/import）",
      );
    }

    var result = globalThis.HeurAMSBenchDriver.run({
      repoText: repoText,
      configText: configText,
      iterations: iterations,
      selectedCount: options.selectedCount,
      puzzleAtoms: options.puzzleAtoms,
      now: makeNow(),
    });

    var repo = result.sanity.repo;
    var output = {
      engine: "quickjs-native",
      engineVersion: engineVersion,
      coreCommit: coreCommit,
      repo: {
        title: repo.title,
        entries: repo.entries,
        contentHash: repo.contentHash,
      },
      iterations: iterations,
      metrics: result.metrics,
      sanity: result.sanity,
      operations: result.operations,
    };

    var json = JSON.stringify(output, null, 2);
    if (options.out) {
      writeText(options.out, json + "\n");
      if (options.samplesOut) {
        writeText(
          options.samplesOut,
          JSON.stringify(result.samples, null, 2) + "\n",
        );
      }
      console.log(
        "quickjs-native 完成: iter=" + iterations +
          " repo=" + repo.entries + " entries" +
          " out=" + options.out,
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
    std.exit(EXIT_OK);
  }

  try {
    main();
  } catch (error) {
    fail(error instanceof Error ? error.stack || error.message : String(error));
  }
})();
