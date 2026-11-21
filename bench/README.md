# HeurAMS 新核心 benchmark（Deno/V8 + QuickJS）

同一份核心逻辑（对象组装 / 选材 / 算法 revise / 谜题物化 / 机器会话）在
**同一份 JS 产物**上分别跑 Deno(V8) 与 QuickJS(native，可选 WASM 降级)，
用统一 JSON schema 输出、便于和旧 Python 核心的基准对齐。

只新增 `bench/` 下文件，**不修改  `src/`**，也不做任何 git commit。

## 一键跨核心对比（推荐，脚本可直接运行）

除了上面的「新核心 V8 vs QuickJS」，还提供一个统一脚本，把**旧 Python 核心**
（HeurAMS-Classic，同一套 cngk-t 950 条仓库）也拉进来，输出归一化对照表：

```bash
# 仓库根目录（任意位置执行均可）
bash bench/run_all_bench.sh --iterations 5
```

它会依次：

1. 构建同一份 `bench/core_bench.js`，跑 Deno(V8) + 原生 QuickJS（缺少 qjs 时自动下载源码编译）；
2. 用 `<old-root>/.venv/bin/python`（其次 `uv`，再次 `python3` + PYTHONPATH）跑
   `bench/python_bench.py`，处理 `<old-root>/data/repo/cngk-t`；
3. 用 `bench/summarize_all.py` 把三方结果统一成「每次调用」成本，打印 Markdown 并
   保存到结果目录（默认 `bench/results/<timestamp>/`：原始 JSON + `summary.md`）。

常用参数：

```bash
bash bench/run_all_bench.sh --iterations 3 --out bench/results/my-run
bash bench/run_all_bench.sh --old-root /path/to/HeurAMS-Classic --old-repo-dir /path/to/data/repo/cngk-t
bash bench/run_all_bench.sh --no-qjs --no-python          # 只跑 Deno(V8)
bash bench/run_all_bench.sh --with-wasm                  # 额外 QuickJS-WASM
bash bench/run_all_bench.sh --quickjs /usr/bin/qjs        # 指定已有 qjs
```

前置条件：

- `deno`；没有 qjs 时需要 `gcc/make/curl/xz`（脚本自动编译，产物在 `bench/toolchain/`，gitignore）；
- 旧核心需要可运行环境：优先 `<old-root>/.venv/bin/python`，其次 `uv run --frozen`，
  最后 `python3` + `PYTHONPATH=<old-root>/src`；
- 新核心需要已转换的仓库快照（默认 `build/repo-cngk/repo.snapshot.json`）。

### 本机示例结果（iterations=2，median；同机、同一 cngk 950 条）

| 指标 | Deno/V8 | QuickJS(native) | Python(旧核心) | V8/QuickJS | V8/Python |
| --- | ---: | ---: | ---: | ---: | ---: |
| 仓库解析 | 24.1 ms | 609.9 ms | 144.7 ms | 25.3× | 6.0× |
| 全量对象组装(950) | 173.1 ms | 1,511 ms | 595.3 ms | 8.7× | 3.4× |
| 摘要+选材 | 0.46 ms | 5.11 ms | —（旧版无效率层） | 11.2× | — |
| 按需物化选中 | 6.77 ms | 67.4 ms | — | 10.0× | — |
| 机器/会话创建 | 8.29 ms | 60.6 ms | 2.95 ms | 7.3× | 0.4× |
| 一轮调度 | 14.4 ms | 81.2 ms | 77.4 ms | 5.6× | 5.4× |
| 谜题物化 | 12.4 ms | 89.2 ms | 11.8 ms | 7.2× | 0.9× |
| algodata JSON 往返 | 10.0 ms | 83.5 ms | 5.88 ms | 8.3× | 0.6× |
| SM-2 revise（µs/次） | 0.78 | 4.62 | 350 | 6.0× | 452× |
| NSP-0 revise（µs/次） | 0.72 | 4.10 | 346 | 5.7× | 481× |
| SM-15M revise（µs/次） | 3,423 | 17,138 | 88,411 | 5.0× | 25.8× |
| FSRS revise（µs/次） | 9.13 | 82.1 | 2,001 | 9.0× | 219× |
| Electron.revise（µs/次） | 1.03 | 4.37 | 365 | 4.2× | 353× |

注意（完整口径见结果目录的 `summary.md`）：

- 旧 Python 核心的 `machine_create/machine_round/puzzle_materialize` 是按旧版 UI 逻辑
  复刻的近似指标（旧版没有效率层/惰性物化入口），不要和 V8 的严格数值对比绝对值；
- 旧版 SM-15M/FSRS 每次 revise 会读写全局状态文件，不是纯函数，单次成本包含 I/O；
- 旧 Python 默认关闭 heurAMS 的 DEBUG 文件日志（否则约再慢 2×），与新核心口径一致；
- 建议看 median 与量级：新核心 V8 比原生 QuickJS 快约 5–25×，而 Python 纯算法/
  Electron 层比 QuickJS 还慢 1–2 个数量级；对象组装/解析 V8 比 Python 快 3–6×。

## 快速开始

```bash
# 仓库根目录；默认读取 build/repo-cngk/repo.snapshot.json（950 条 cngk 仓库）
bash bench/build_core_bench.sh --iterations 5
```

脚本会依次：

1. `deno bundle --platform browser --packages bundle` 生成 `bench/core_bench.js`，
   并校验产物无 `export`/`import` 残留（QuickJS 只能 eval 普通脚本）；
2. 找原生 `qjs`：`$QJS` / `bench/toolchain/quickjs-<ver>/qjs` / `PATH`，都没有就
   从 bellard.org 下载源码用 gcc/make 编译到 `bench/toolchain/`（gitignore）；
3. 写 `bench/core_bench_meta.json`（core commit / deno / quickjs 版本）；
4. 跑 Deno(V8) 与 QuickJS(native)，JSON 落到 `bench/out/`；
5. 打印 metric 对照表（V8 相对 QuickJS 的倍率）。

常用参数：

```bash
bash bench/build_core_bench.sh --no-run              # 只构建产物
bash bench/build_core_bench.sh --no-qjs              # 只跑 Deno
bash bench/build_core_bench.sh --with-wasm           # 额外跑 WASM 降级 backend
bash bench/build_core_bench.sh --repo path/to/repo.snapshot.json --iterations 3
bash bench/build_core_bench.sh --quickjs /usr/bin/qjs --rebuild-toolchain
```

也可以分步手动跑：

```bash
deno bundle --platform browser --packages bundle \
  -o bench/core_bench.js bench/core_bench_entry.ts

deno run --allow-read --allow-write bench/core_bench_runner_deno.ts \
  --repo build/repo-cngk/repo.snapshot.json --iterations 5 \
  --out bench/out/deno-v8.json

qjs --std bench/core_bench_runner_qjs.js \
  --repo build/repo-cngk/repo.snapshot.json --iterations 5 \
  --out bench/out/quickjs-native.json

deno run --allow-read bench/summarize_results.ts \
  bench/out/deno-v8.json bench/out/quickjs-native.json
```

## 文件

| 文件 | 作用 |
| --- | --- |
| `core_bench_entry.ts` | 无 Deno API 的入口；import 现有 `src/heurams/**` 纯模块，把纯函数挂到 `globalThis.HeurAMSBench`。计时不在这一层。 |
| `core_bench_driver.js` | **Deno / QuickJS 共用的测试序列与计时**（warmup 1 + iterations 次取 median），保证两种引擎跑的是同一套操作。 |
| `core_bench_runner_qjs.js` | 原生 `qjs` runner：`std.loadFile` 读文件 + `eval` bundle/driver + `performance.now()` 计时 + 写 JSON。 |
| `core_bench_runner_deno.ts` | Deno(V8) runner：`Deno.readTextFile` + `eval` 同一份 bundle/driver，输出同一 schema。 |
| `quickjs_wasm_runner.cjs` | 可选降级 backend：Node + `quickjs-emscripten`（WASM）。`engine=quickjs-wasm`。 |
| `quickjs-wasm/package.json` | WASM backend 的依赖声明（`node_modules` 已 gitignore）。 |
| `build_core_bench.sh` | 一键构建 + 获取/编译 qjs + 跑双侧 + 打印对照。 |
| `summarize_results.ts` | 把任意个结果 JSON 打印成对照表（含 V8/qjs 倍率与 sanity 警告）。 |
| `core_bench_config.json` | benchmark 用的 LearningConfig（SM-2、`scheduledNew=35`、cngk 的 puzzleDefaults）。 |
| `.gitignore` | 忽略 `core_bench.js` / `core_bench_meta.json` / `out/` / `toolchain/` / wasm node_modules。 |

## 输出 schema（与 Python 侧对齐）

```json
{
  "engine": "deno-v8 | quickjs-native | quickjs-wasm",
  "engineVersion": "...",
  "coreCommit": "...",
  "repo": { "title": "...", "entries": 950, "contentHash": "sha256:..." },
  "iterations": 5,
  "metrics": {
    "repo_decode_ms": 0,
    "assemble_all_atoms_ms": 0,
    "summarize_selection_ms": 0,
    "materialize_selected_ms": 0,
    "machine_create_ms": 0,
    "machine_round_ms": 0,
    "puzzle_materialize_ms": 0,
    "algodata_roundtrip_ms": 0,
    "electron_revise_ms": 0,
    "algorithm_revise_ms": { "SM-2": 0, "NSP-0": 0, "SM-15M": 0, "FSRS": 0 }
  },
  "sanity": { "repo": {}, "checks": [], "warnings": [], "counters": {} },
  "operations": { "...": "各操作的 count/状态，便于 sanity check" }
}
```

未测项是 `null`。`sanity` 与 `operations` 是额外的自检信息（不属于对齐字段），
`warnings` 非空代表有 metric 失败或计数不自洽，应视为无效结果。
逐次采样在 `bench/out/*.samples.json`（方便看抖动）。

## 计时语义（重要）

- 每个 metric：warmup 1 次 + `iterations` 次（默认 5），取 **median**（ms）。
- 每次采样前在计时区外重新解码/克隆 repo 快照，避免上一次的 algodata 写穿
  （`atomsFromRepo` / `materializeAtoms` 会向 `snapshot.algodata` 追加记录）污染下一次。
- `repo_decode_ms`：完整 `decodeRepoSnapshotText`，**含 contentHash 全量重算**
  （纯 TS SHA-256，QuickJS 上最慢的一项，移动端启动正因此可以关闭校验）。
- `assemble_all_atoms_ms`：`atomsFromRepo` 全量 950 条，**带 Lispite 内容展开**（真实启动路径）。
- `summarize_selection_ms`：效率层 `summarizeRepo + selectAtoms`，不展开内容。
- `materialize_selected_ms`：效率层完整路径 `summarize → select → materializeAtoms(前 35 个)`，
  对照 `assemble_all_atoms_ms` 看“只展开选中项”的收益。
- `machine_create_ms` / `machine_round_ms`：与 bridge 真实启动一致
  （summary → 选 35 → 只物化选中项 → `LearningMachine.create`；round 用 `report(5)` 推进到 finished）。
- `puzzle_materialize_ms`：前 50 个 atom，遍历轨道里出现的全部谜题别名，legacy 走 `__origin__`，
  字符串引用走 Lisp 谜题库；单题失败只计数不中断。
- `algodata_roundtrip_ms`：`encodeAlgodataFile → decodeAlgodataFile` 一次（含 `$num` 特殊数字标签）。
- `electron_revise_ms`：`Electron.revise` 循环，每次采样 1000 次（`iterations*200`，至少 1000）。
- `bridge_*_ms`（ISS-033）：直接把 `src/heurams/bridge/main.ts` 打进 bench bundle，
  用宿主真实边界（repoJson 文本 + configJson 文本进、envelope JSON 出）测
  plan / overview / createSession / debugRate（答题上报，含 algodata+session 导出）
  / snapshot。host 侧 `heur bench check` 用绝对预算拦截「退回全量物化 / 重复解码」
  这类数量级退化；QuickJS 只做对照、不进门禁。
- `algorithm_revise_ms`：**每个算法单独计时**。SM-2/NSP-0/FSRS 每次采样
  `max(1000, iterations*200)` 次 revise；SM-15M 每次 revise 都要重建 20×20
  遗忘曲线矩阵 + O-Factor 回归，单次代价是其它算法数百倍，因此每次采样只用
  `max(50, iterations*10)` 次。**同一算法在两种引擎上的调用次数完全一致**，横向比较有效；
  实际调用次数见 `sanity.counters.algorithmReviseCallsPerIteration`。
  记录每 64 次 revise 从 base clone 重置一次，避免 SM-2 的 interval 指数增长到 Infinity。

## QuickJS 获取方式

- 优先用已有 `qjs`：`--quickjs /path/to/qjs` 或 `QJS=/path/to/qjs`；
- 否则 `build_core_bench.sh` 自动下载 `https://bellard.org/quickjs/quickjs-2026-06-04.tar.xz`，
  `tar xJf` 后 `make -j qjs`，产物在 `bench/toolchain/quickjs-2026-06-04/qjs`（已 gitignore）；
- 本机需要 `gcc/make/curl/xz`；离线可用 `QUICKJS_TARBALL_URL` 指向本地/镜像 tar.xz；
- bellard 的 `qjs` 没有 `--version`，脚本用 `strings` 从二进制里抓 `YYYY-MM-DD` 版本号
  （可用 `QUICKJS_VERSION` 覆盖）；
- WASM 降级：`cd bench/quickjs-wasm && npm install`，然后
  `node bench/quickjs_wasm_runner.cjs --iterations 5 --out bench/out/quickjs-wasm.json`
  或 `bash bench/build_core_bench.sh --with-wasm`。

## 注意事项

- **同一份产物**：Deno 与 QuickJS 都 eval `bench/core_bench.js`，不各写一份实现；
  bundle 由 `deno bundle --platform browser --packages bundle` 生成，脚本会检查
  `export`/`import` 残留。
- QuickJS 缺 `TextEncoder`/`TextDecoder`/`structuredClone`：入口第一行 import 现有
  `src/heurams/bridge/polyfills.ts`（Flutter/QuickJS 桥同款），不需要改核心。
- 固定时钟（`1763200000.5` / daystamp `20406`）与固定 seed，所以两种引擎的语义结果
  （due/fresh/选中/题面序列/revise 结果）完全一致。
- `coreCommit` 来自 `git rev-parse --short HEAD`；如果 `src/` 有未提交改动，
  meta 里 `coreDirty: 1`，此时 commit 只代表 HEAD，不代表被测内容。
- 默认 repo 是 `build/repo-cngk/repo.snapshot.json`（gitignore 的本机数据）；
  换仓库用 `--repo`。repo 里 `puzzles` 为空、谜题都是 typedef 的 legacy 定义，
  Lisp 谜题库路径同样支持（字符串引用 + `repo.puzzles`）。
- **WASM 降级 backend 与原生 qjs 不等价**：engine 字段是 `quickjs-wasm`，
  且不要给 quickjs-emscripten 调大 `setMaxStackSize`（WASM C 栈不跟着变大，
  eval bundle 会静默失败）。
- 结果对机器负载敏感；要对比请在同一台机器、相近负载下跑，并看 median 而不是单次。

## 本机实测（2026-11，cngk 950 条仓库，iterations=5，median ms）

环境：Deno 2.9.8 / V8 15.0.245.2、原生 QuickJS 2026-06-04（gcc -O2）、
quickjs-emscripten 0.32.0（WASM 降级），core commit `4ae4d87`
（`src/` 有未提交改动，所以 meta 里 `coreDirty=1`，commit 只代表 HEAD）。

| metric | deno-v8 | quickjs-native | quickjs-wasm |
| --- | ---: | ---: | ---: |
| repo_decode_ms | 19.50 | 631.4 | 1192.2 |
| assemble_all_atoms_ms | 166.1 | 1518.6 | 2601.3 |
| summarize_selection_ms | 0.420 | 4.548 | 6.146 |
| materialize_selected_ms | 5.698 | 58.9 | 103.7 |
| machine_create_ms | 6.783 | 65.8 | 104.4 |
| machine_round_ms | 8.685 | 74.8 | 134.1 |
| puzzle_materialize_ms | 8.832 | 101.3 | 157.7 |
| algodata_roundtrip_ms | 4.001 | 88.5 | 185.5 |
| electron_revise_ms（1000 次） | 0.502 | 4.572 | 9.362 |
| algorithm_revise_ms[SM-2]（1000 次） | 0.600 | 4.794 | 8.973 |
| algorithm_revise_ms[NSP-0]（1000 次） | 0.555 | 4.320 | 8.507 |
| algorithm_revise_ms[SM-15M]（50 次） | 152.5 | 835.9 | 1528.3 |
| algorithm_revise_ms[FSRS]（1000 次） | 6.529 | 49.0 | 96.2 |

原始结果：`bench/out/deno-v8.json`、`bench/out/quickjs-native.json`、
`bench/out/quickjs-wasm.json`（`out/` 已 gitignore，重新跑会覆盖）；
逐次采样在对应 `*.samples.json`。三个 backend 的 `sanity.warnings` 均为空。

结论：

- 同一份核心逻辑在 V8 上普遍比原生 QuickJS 快 6–20 倍；
- `repo_decode_ms`（contentHash 全量 SHA-256 重算）与 `assemble_all_atoms_ms`
  （950 条 Lispite 全量展开）是 QuickJS 上最贵的两块启动成本——这正是
  `summarizeRepo` + `materializeAtoms` 效率层存在的理由：
  `summarize_selection_ms` 只要 ~4.5ms，按需物化 35 个也只要 ~59ms；
- `algodata_roundtrip_ms` 的差距最大（V8 快 ~22 倍），说明 UTF-8 编解码 +
  纯 JS SHA-256/JSON 是 QuickJS 的短板；
- WASM 降级 backend 平均再慢 ~2 倍，但完全可用，适合没有编译工具链的环境。