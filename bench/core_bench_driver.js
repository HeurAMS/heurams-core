/**
 * HeurAMS 新核心 benchmark 统一测试序列（Deno / QuickJS / QuickJS-WASM 共用）
 *
 * 计时逻辑放在这里（而不是 entry 里），引擎无关；每个 runner 只负责：
 * 1. 加载 bench/core_bench.js（同一份 JS 产物）；
 * 2. 读取 repo / config 文本；
 * 3. 提供高精度 now()（performance.now / os.now / Date.now）；
 * 4. 调 HeurAMSBenchDriver.run()，再补上 engine/engineVersion/coreCommit。
 *
 * 所有 metric 都是「warmup 1 次 + iterations 次」取 median（ms）。
 * 算法/Electron 的 revise 是微秒级操作，内部循环 iterations*500（至少 1000）次，
 * 报告的是循环总耗时；这是任务里“内部可循环更多次数取吞吐”的落地方式。
 */
globalThis.HeurAMSBenchDriver = (function () {
  "use strict";

  /** Electron / 轻量算法 revise 每次迭代的调用次数（至少 1000，保证可测） */
  function reviseCallsFor(iterations) {
    return Math.max(1000, Math.floor(iterations) * 200);
  }

  /**
   * 每种算法每次迭代的 revise 调用次数
   *
   * SM-15M 每次 revise 都要重建 20x20 遗忘曲线矩阵 + O-Factor 回归，单次代价是
   * 其它算法的数百倍；为了不让它独占 benchmark 时间，单独使用更小的调用次数。
   * 同一算法在 Deno/QuickJS 上调用次数完全一致，横向对比仍然公平。
   */
  function algorithmCallsFor(name, iterations) {
    if (name === "SM-15M") {
      return Math.max(50, Math.floor(iterations) * 10);
    }
    return reviseCallsFor(iterations);
  }

  function median(values) {
    if (values.length === 0) return null;
    var sorted = values.slice().sort(function (a, b) {
      return a - b;
    });
    var middle = Math.floor(sorted.length / 2);
    if (sorted.length % 2 === 1) return sorted[middle];
    return (sorted[middle - 1] + sorted[middle]) / 2;
  }

  function cloneJson(value) {
    if (value === null || typeof value !== "object") return value;
    if (Array.isArray(value)) return value.map(cloneJson);
    var result = {};
    for (var key in value) {
      if (Object.prototype.hasOwnProperty.call(value, key)) {
        result[key] = cloneJson(value[key]);
      }
    }
    return result;
  }

  /**
   * 跑一组测量
   * @param setup 每次测量前准备输入（不计时）
   * @param fn 被测函数（计时）
   * @returns {{median:number|null, samples:number[], result:any}}
   */
  function measure(setup, fn, iterations) {
    var warmInput = setup();
    var warmResult = fn(warmInput); // warmup
    var samples = [];
    var lastResult = warmResult;
    for (var index = 0; index < iterations; index += 1) {
      var input = setup();
      var startedAt = now();
      lastResult = fn(input);
      var elapsed = now() - startedAt;
      samples.push(elapsed);
    }
    return { median: median(samples), samples: samples, result: lastResult };
  }

  /**
   * 与 {@link measure} 相同，但每次采样后调用 cleanup(input, result)（不计时）。
   *
   * bridge 的 createSession 会分配会话句柄，必须在计时区外释放，否则 handle
   * 泄漏会污染后续采样与内存。
   */
  function measureWithCleanup(setup, fn, cleanup, iterations) {
    var warmInput = setup();
    var warmResult = fn(warmInput);
    cleanup(warmInput, warmResult);
    var samples = [];
    var lastResult = warmResult;
    for (var index = 0; index < iterations; index += 1) {
      var input = setup();
      var startedAt = now();
      lastResult = fn(input);
      var elapsed = now() - startedAt;
      cleanup(input, lastResult);
      samples.push(elapsed);
    }
    return { median: median(samples), samples: samples, result: lastResult };
  }

  var now = null;

  function run(options) {
    var Bench = globalThis.HeurAMSBench;
    if (!Bench) {
      throw new Error("HeurAMSBench 未加载：请先 eval bench/core_bench.js");
    }
    now = options.now;
    if (typeof now !== "function") {
      throw new Error("options.now 必须是函数");
    }

    var iterations = Math.max(1, Math.floor(options.iterations || 5));
    var selectedCount = options.selectedCount === undefined
      ? 35
      : Math.max(1, Math.floor(options.selectedCount));
    var puzzleAtoms = options.puzzleAtoms === undefined
      ? 50
      : Math.max(1, Math.floor(options.puzzleAtoms));
    var reviseCalls = reviseCallsFor(iterations);

    var config = Bench.decodeConfig(options.configText);
    var repoInfo = Bench.decodeRepo(options.repoText);
    var template = Bench.decodeRepoForSetup(options.repoText, false);
    var expectedEntries = template.payload.length;

    /** 每次测量拿一份干净的 algodata，避免上一次的写穿状态泄漏到下一次 */
    function freshRepo() {
      var copy = {};
      for (var key in template) {
        if (Object.prototype.hasOwnProperty.call(template, key)) {
          copy[key] = template[key];
        }
      }
      copy.algodata = template.algodata.map(function (entry) {
        return [entry[0], cloneJson(entry[1])];
      });
      return copy;
    }

    var metrics = {
      repo_decode_ms: null,
      assemble_all_atoms_ms: null,
      summarize_selection_ms: null,
      materialize_selected_ms: null,
      machine_create_ms: null,
      machine_round_ms: null,
      puzzle_materialize_ms: null,
      algodata_roundtrip_ms: null,
      electron_revise_ms: null,
      bridge_plan_ms: null,
      bridge_overview_ms: null,
      bridge_create_session_ms: null,
      bridge_answer_ms: null,
      bridge_snapshot_ms: null,
      algorithm_revise_ms: {
        "SM-2": null,
        "NSP-0": null,
        "SM-15M": null,
        "FSRS": null,
      },
    };
    var samples = {};
    var warnings = [];
    var results = {};

    function runMetric(name, setup, fn) {
      try {
        var outcome = measure(setup, fn, iterations);
        metrics[name] = outcome.median;
        samples[name] = outcome.samples;
        results[name] = outcome.result;
        return outcome.result;
      } catch (error) {
        metrics[name] = null;
        samples[name] = [];
        results[name] = null;
        warnings.push(
          name + " 失败: " +
            (error instanceof Error ? error.message : String(error)),
        );
        return null;
      }
    }

    // --- 1. repo 解码（含 contentHash 全量重算，完整校验） ---
    runMetric(
      "repo_decode_ms",
      function () {
        return options.repoText;
      },
      function (repoText) {
        return Bench.decodeRepo(repoText);
      },
    );

    // --- 2. 全量对象组装 ---
    runMetric("assemble_all_atoms_ms", freshRepo, function (repo) {
      return Bench.assembleAll(repo, config);
    });

    // --- 3. 效率层：summary + selection ---
    runMetric("summarize_selection_ms", freshRepo, function (repo) {
      return Bench.summarizeSelection(repo, config);
    });

    // --- 4. 效率层：按需物化选中项 ---
    runMetric("materialize_selected_ms", freshRepo, function (repo) {
      return Bench.materializeSelected(repo, config, selectedCount);
    });

    // --- 5. 机器会话创建 ---
    runMetric("machine_create_ms", freshRepo, function (repo) {
      return Bench.machineCreate(repo, config);
    });

    // --- 6. 一轮完整调度 ---
    runMetric("machine_round_ms", freshRepo, function (repo) {
      return Bench.machineRound(repo, config);
    });

    // --- 7. 谜题物化（legacy + Lisp） ---
    runMetric("puzzle_materialize_ms", freshRepo, function (repo) {
      return Bench.materializePuzzles(repo, puzzleAtoms, config);
    });

    // --- 8. algodata JSON 往返 ---
    runMetric("algodata_roundtrip_ms", freshRepo, function (repo) {
      return Bench.algodataJsonRoundtrip(repo);
    });

    // --- 9. Electron.revise 循环 ---
    runMetric("electron_revise_ms", freshRepo, function (repo) {
      return Bench.electronRevise(repo, reviseCalls);
    });

    // --- 10. 四种算法各自 revise 循环 ---
    var algorithms = Bench.algorithms;
    var algorithmCalls = {};
    for (
      var algorithmIndex = 0;
      algorithmIndex < algorithms.length;
      algorithmIndex += 1
    ) {
      algorithmCalls[algorithms[algorithmIndex]] = algorithmCallsFor(
        algorithms[algorithmIndex],
        iterations,
      );
    }
    for (var index = 0; index < algorithms.length; index += 1) {
      (function (algorithmName) {
        var calls = algorithmCalls[algorithmName];
        try {
          var outcome = measure(
            freshRepo,
            function (repo) {
              return Bench.algorithmRevise(repo, calls, algorithmName);
            },
            iterations,
          );
          metrics.algorithm_revise_ms[algorithmName] = outcome.median;
          samples["algorithm_revise_ms:" + algorithmName] = outcome.samples;
          results["algorithm_revise_ms:" + algorithmName] = outcome.result;
        } catch (error) {
          metrics.algorithm_revise_ms[algorithmName] = null;
          samples["algorithm_revise_ms:" + algorithmName] = [];
          warnings.push(
            "algorithm_revise_ms:" + algorithmName + " 失败: " +
              (error instanceof Error ? error.message : String(error)),
          );
        }
      })(algorithms[index]);
    }

    // --- 11. bridge 同步调用路径（宿主真实边界：JSON 文本进、envelope 出） ---
    function runBridgeMetric(name, setup, fn, cleanup) {
      if (typeof Bench.bridgePlan !== "function" || !globalThis.HeurAMS) {
        warnings.push(name + " 跳过: bridge API 不可用");
        return;
      }
      try {
        var outcome = measureWithCleanup(setup, fn, cleanup, iterations);
        metrics[name] = outcome.median;
        samples[name] = outcome.samples;
        results[name] = outcome.result;
      } catch (error) {
        metrics[name] = null;
        samples[name] = [];
        results[name] = null;
        warnings.push(
          name + " 失败: " +
            (error instanceof Error ? error.message : String(error)),
        );
      }
    }
    function disposeCreated(input, result) {
      var handle = input && input.handle
        ? input.handle
        : (result && result.handle ? result.handle : null);
      if (handle) Bench.bridgeDispose(handle);
    }
    function noopCleanup() {}
    runBridgeMetric(
      "bridge_plan_ms",
      function () {
        return null;
      },
      function () {
        return Bench.bridgePlan(options.repoText, options.configText);
      },
      noopCleanup,
    );
    runBridgeMetric(
      "bridge_overview_ms",
      function () {
        return null;
      },
      function () {
        return Bench.bridgeOverview(options.repoText, options.configText, 500);
      },
      noopCleanup,
    );
    runBridgeMetric(
      "bridge_create_session_ms",
      function () {
        return null;
      },
      function () {
        return Bench.bridgeCreateSession(options.repoText, options.configText);
      },
      disposeCreated,
    );
    runBridgeMetric(
      "bridge_answer_ms",
      function () {
        return Bench.bridgeCreateSession(options.repoText, options.configText);
      },
      function (created) {
        if (!created || !created.handle) {
          throw new Error("bridge createSession 没有 handle");
        }
        return Bench.bridgeAnswer(created.handle);
      },
      disposeCreated,
    );
    runBridgeMetric(
      "bridge_snapshot_ms",
      function () {
        return Bench.bridgeCreateSession(options.repoText, options.configText);
      },
      function (created) {
        if (!created || !created.handle) {
          throw new Error("bridge createSession 没有 handle");
        }
        return Bench.bridgeSnapshot(created.handle);
      },
      disposeCreated,
    );
    // --- sanity check：所有计数自洽才说明这一轮跑的是真逻辑 ---
    var checks = [];
    function check(label, actual, expected) {
      checks.push({
        label: label,
        actual: actual,
        expected: expected,
        ok: actual === expected,
      });
    }
    var assemble = results.assemble_all_atoms_ms;
    var summary = results.summarize_selection_ms;
    var materialized = results.materialize_selected_ms;
    var create = results.machine_create_ms;
    var round = results.machine_round_ms;
    var puzzles = results.puzzle_materialize_ms;
    var roundtrip = results.algodata_roundtrip_ms;
    var electron = results.electron_revise_ms;

    check("repo.entries", repoInfo.entries, expectedEntries);
    if (assemble) check("assemble.atoms", assemble.atoms, expectedEntries);
    if (summary) check("summarize.total", summary.total, expectedEntries);
    if (materialized) {
      check(
        "materialize.materialized",
        materialized.materialized,
        Math.min(materialized.selected, selectedCount),
      );
    }
    if (create) {
      check("machineCreate.selected", create.selected, summary.selected);
    }
    if (round && round.selected > 0) {
      check("machineRound.finished", round.finished, true);
      if (round.reports <= 0) {
        checks.push({
          label: "machineRound.reports>0",
          actual: round.reports,
          expected: ">0",
          ok: false,
        });
      }
    }
    if (puzzles && puzzles.atoms > 0) {
      if (puzzles.materialized <= 0) {
        checks.push({
          label: "puzzle.materialized>0",
          actual: puzzles.materialized,
          expected: ">0",
          ok: false,
        });
      }
    }
    if (roundtrip) {
      check("algodata.entries", roundtrip.entries, template.algodata.length);
      if (roundtrip.bytes <= 0) {
        checks.push({
          label: "algodata.bytes>0",
          actual: roundtrip.bytes,
          expected: ">0",
          ok: false,
        });
      }
    }
    if (electron) check("electron.revises", electron.revises, reviseCalls);
    for (var name in metrics.algorithm_revise_ms) {
      if (metrics.algorithm_revise_ms[name] === null) continue;
      var algoResult = results["algorithm_revise_ms:" + name];
      if (algoResult) {
        check(
          "algorithmRevise." + name,
          algoResult.revises,
          algorithmCalls[name],
        );
      }
    }
    var bridgePlan = results.bridge_plan_ms;
    if (bridgePlan) check("bridge.plan.ok", bridgePlan.ok, true);
    var bridgeOverview = results.bridge_overview_ms;
    if (bridgeOverview) {
      check("bridge.overview.ok", bridgeOverview.ok, true);
      check(
        "bridge.overview.entriesTotal",
        bridgeOverview.entriesTotal,
        expectedEntries,
      );
      if (bridgeOverview.entries > 500) {
        warnings.push("bridge.overview.entries 超过默认 limit 500");
      }
    }
    var bridgeCreate = results.bridge_create_session_ms;
    if (bridgeCreate) {
      check("bridge.createSession.ok", bridgeCreate.ok, true);
      check(
        "bridge.createSession.handle",
        typeof bridgeCreate.handle === "string" && bridgeCreate.handle.length > 0,
        true,
      );
    }
    var bridgeAnswer = results.bridge_answer_ms;
    if (bridgeAnswer) {
      check("bridge.answer.ok", bridgeAnswer.ok, true);
      if (!(bridgeAnswer.bytes > 0)) {
        warnings.push("bridge.answer.bytes 应 > 0");
      }
    }
    var bridgeSnapshot = results.bridge_snapshot_ms;
    if (bridgeSnapshot) check("bridge.snapshot.ok", bridgeSnapshot.ok, true);
    for (var checkIndex = 0; checkIndex < checks.length; checkIndex += 1) {
      if (!checks[checkIndex].ok) {
        warnings.push(
          "sanity 失败: " + JSON.stringify(checks[checkIndex]),
        );
      }
    }

    return {
      metrics: metrics,
      samples: samples,
      sanity: {
        repo: repoInfo,
        checks: checks,
        warnings: warnings,
        config: {
          algorithm: config.algorithm,
          scheduledNew: config.scheduledNew,
        },
        counters: {
          iterations: iterations,
          selectedCount: selectedCount,
          puzzleAtoms: puzzleAtoms,
          electronReviseCallsPerIteration: reviseCalls,
          algorithmReviseCallsPerIteration: algorithmCalls,
        },
      },
      operations: {
        assemble: assemble,
        summarize: summary,
        materialize: materialized,
        machineCreate: create,
        machineRound: round,
        puzzles: puzzles,
        roundtrip: roundtrip,
        electron: electron,
        bridgePlan: results.bridge_plan_ms,
        bridgeOverview: results.bridge_overview_ms,
        bridgeCreateSession: results.bridge_create_session_ms,
        bridgeAnswer: results.bridge_answer_ms,
        bridgeSnapshot: results.bridge_snapshot_ms,
      },
    };
  }

  return { run: run, median: median, reviseCallsFor: reviseCallsFor };
})();
