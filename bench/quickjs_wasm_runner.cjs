/**
 * QuickJS-WASM（降级 backend）benchmark runner —— Node + quickjs-emscripten
 *
 * 什么时候用它：
 * - 本机拿不到原生 qjs（例如没有编译器），又想要一个非 V8 的对照；
 * - 需要在不允许装二进制工具链的环境做冒烟测试。
 *
 * 注意：WASM 版性能与原生 qjs 有差距（通常更慢，且受 wasm 堆大小限制），
 * 报告里的 engine 字段是 quickjs-wasm，不能和 quickjs-native 直接等价。
 *
 * 首次使用：
 *   cd bench/quickjs-wasm && npm install
 *   node bench/quickjs_wasm_runner.cjs --iterations 5 --out bench/out/quickjs-wasm.json
 *
 * 依赖声明：bench/quickjs-wasm/package.json（node_modules 已 gitignore）。
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');

const BENCH_DIR = __dirname;

function parseArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    switch (arg) {
      case '--repo':
        options.repo = argv[++index];
        break;
      case '--config':
        options.config = argv[++index];
        break;
      case '--bundle':
        options.bundle = argv[++index];
        break;
      case '--driver':
        options.driver = argv[++index];
        break;
      case '--meta':
        options.meta = argv[++index];
        break;
      case '--iterations':
        options.iterations = Number(argv[++index]);
        break;
      case '--selected-count':
        options.selectedCount = Number(argv[++index]);
        break;
      case '--puzzle-atoms':
        options.puzzleAtoms = Number(argv[++index]);
        break;
      case '--out':
        options.out = argv[++index];
        break;
      case '--samples-out':
        options.samplesOut = argv[++index];
        break;
      case '--engine-version':
        options.engineVersion = argv[++index];
        break;
      case '--core-commit':
        options.coreCommit = argv[++index];
        break;
      case '--help':
      case '-h':
        console.log(
          '用法: node bench/quickjs_wasm_runner.cjs [--repo FILE] [--config FILE] ' +
            '[--iterations N] [--out FILE]',
        );
        process.exit(0);
        break;
      default:
        throw new Error('未知参数: ' + arg);
    }
  }
  return options;
}

function readText(filePath, label) {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    throw new Error(
      '无法读取' + label + ' ' + filePath + ': ' +
        (error && error.message ? error.message : String(error)),
    );
  }
}

function readOptionalJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (_error) {
    return {};
  }
}

/** 在 VM 里 eval，失败时把 QuickJS 异常转成可读错误 */
function evalCode(vm, code, filename) {
  const result = vm.evalCode(code, filename);
  if (result.error) {
    const dumped = vm.dump(result.error);
    result.error.dispose();
    throw new Error(
      'QuickJS-WASM eval 失败 (' + filename + '): ' +
        (typeof dumped === 'string' ? dumped : JSON.stringify(dumped)),
    );
  }
  return result.value;
}

function evalJson(vm, code, filename) {
  const handle = evalCode(vm, code, filename);
  try {
    return JSON.parse(vm.getString(handle));
  } finally {
    handle.dispose();
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const bundlePath = options.bundle || path.join(BENCH_DIR, 'core_bench.js');
  const driverPath = options.driver ||
    path.join(BENCH_DIR, 'core_bench_driver.js');
  const repoPath = options.repo ||
    path.join(BENCH_DIR, '..', 'build', 'repo-cngk', 'repo.snapshot.json');
  const configPath = options.config ||
    path.join(BENCH_DIR, 'core_bench_config.json');
  const metaPath = options.meta ||
    path.join(BENCH_DIR, 'core_bench_meta.json');
  const iterations = options.iterations || 5;

  const meta = readOptionalJson(metaPath);
  const quickjsEmscriptenVersion = JSON.parse(
    fs.readFileSync(
      path.join(
        BENCH_DIR,
        'quickjs-wasm',
        'node_modules',
        'quickjs-emscripten',
        'package.json',
      ),
      'utf8',
    ),
  ).version;
  const engineVersion = options.engineVersion ||
    'quickjs-emscripten ' + quickjsEmscriptenVersion + ' (wasm)';
  const coreCommit = options.coreCommit ||
    (typeof meta.coreCommit === 'string' ? meta.coreCommit : 'unknown');

  const repoText = readText(repoPath, ' repo');
  const configText = readText(configPath, ' config');
  const bundleText = readText(
    bundlePath,
    ' bundle（先跑 bench/build_core_bench.sh）',
  );
  const driverText = readText(driverPath, ' driver');

  const { getQuickJS } = require(path.join(
    BENCH_DIR,
    'quickjs-wasm',
    'node_modules',
    'quickjs-emscripten',
  ));
  const QuickJS = await getQuickJS();
  const runtime = QuickJS.newRuntime();
  // repo 约 500KB、950 条 atom，给足 QuickJS 堆空间。
  // 注意：不要调大 setMaxStackSize —— WASM 侧 C 栈并不会跟着变大，
  // 过大的 stack 上限会让 eval bundle 时静默失败（错误对象为空）。
  runtime.setMemoryLimit(1024 * 1024 * 1024);
  const vm = runtime.newContext();

  try {
    // 1) 加载同一份 bundle + driver（与原生 qjs runner 完全一致）
    const bundleResult = evalCode(vm, bundleText, 'core_bench.js');
    bundleResult.dispose();
    const driverResult = evalCode(vm, driverText, 'core_bench_driver.js');
    driverResult.dispose();

    // 2) 传入输入与高精度时钟（宿主函数；计时跨 wasm 边界有少量固定开销）
    for (const [key, value] of [
      ['__benchRepoText', repoText],
      ['__benchConfigText', configText],
    ]) {
      const handle = vm.newString(value);
      vm.setProp(vm.global, key, handle);
      handle.dispose();
    }
    const nowHandle = vm.newFunction('__benchNow', function () {
      return vm.newNumber(performance.now());
    });
    vm.setProp(vm.global, '__benchNow', nowHandle);
    nowHandle.dispose();

    const selectedLiteral = options.selectedCount === undefined
      ? 'undefined'
      : String(Math.floor(options.selectedCount));
    const puzzleLiteral = options.puzzleAtoms === undefined
      ? 'undefined'
      : String(Math.floor(options.puzzleAtoms));
    const callCode = 'JSON.stringify((function () {' +
      'var r = globalThis.HeurAMSBenchDriver.run({' +
      'repoText: globalThis.__benchRepoText,' +
      'configText: globalThis.__benchConfigText,' +
      'iterations: ' + Number(iterations) + ',' +
      'selectedCount: ' + selectedLiteral + ',' +
      'puzzleAtoms: ' + puzzleLiteral + ',' +
      'now: globalThis.__benchNow' +
      '});' +
      'return {metrics: r.metrics, sanity: r.sanity, operations: r.operations, samples: r.samples};' +
      '})())';
    const raw = evalJson(vm, callCode, 'bench-driver-call');

    const repo = raw.sanity.repo;
    const output = {
      engine: 'quickjs-wasm',
      engineVersion,
      coreCommit,
      repo: {
        title: repo.title,
        entries: repo.entries,
        contentHash: repo.contentHash,
      },
      iterations: Number(iterations),
      metrics: raw.metrics,
      sanity: raw.sanity,
      operations: raw.operations,
    };

    const outPath = options.out ||
      path.join(BENCH_DIR, 'out', 'quickjs-wasm.json');
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(output, null, 2) + '\n');
    if (options.samplesOut) {
      fs.writeFileSync(
        options.samplesOut,
        JSON.stringify(raw.samples, null, 2) + '\n',
      );
    }
    console.log(
      'quickjs-wasm 完成: iter=' + iterations + ' repo=' + repo.entries +
        ' entries out=' + outPath,
    );
    const warnings = raw.sanity.warnings || [];
    if (warnings.length > 0) {
      console.error('注意: ' + warnings.length + ' 条 sanity 警告');
      for (const warning of warnings) console.error('  - ' + warning);
    }
  } finally {
    vm.dispose();
    runtime.dispose();
  }
}

main().catch(function (error) {
  console.error(
    'quickjs-wasm runner 失败: ' +
      (error && error.stack ? error.stack : String(error)),
  );
  process.exit(1);
});
