#!/usr/bin/env python3
"""把 HeurAMS 新核心（Deno/V8、QuickJS）与旧 Python 核心的 benchmark JSON
归一化后输出 Markdown 对照表。

用法: python3 bench/summarize_all.py <results-dir|json...>
"""
from __future__ import annotations

import glob
import json
import os
import sys

ENGINE_ORDER = ["deno-v8", "quickjs-native", "quickjs-wasm", "python-cpython"]
ENGINE_LABEL = {
    "deno-v8": "Deno/V8",
    "quickjs-native": "QuickJS(native)",
    "quickjs-wasm": "QuickJS(WASM)",
    "python-cpython": "Python(旧核心)",
}

MS_METRICS = [
    ("repo_decode_ms", "仓库解析 / Decode"),
    ("assemble_all_atoms_ms", "全量对象组装(950)"),
    ("summarize_selection_ms", "摘要+选材"),
    ("materialize_selected_ms", "按需物化选中"),
    ("machine_create_ms", "机器/会话创建"),
    ("machine_round_ms", "一轮调度(machine_round)"),
    ("puzzle_materialize_ms", "谜题物化"),
    ("algodata_roundtrip_ms", "algodata JSON 往返"),
]
ALGOS = ["SM-2", "NSP-0", "SM-15M", "FSRS"]


def load_inputs(paths: list[str]) -> dict[str, dict]:
    files: list[str] = []
    for path in paths:
        if os.path.isdir(path):
            files.extend(sorted(glob.glob(os.path.join(path, "*.json"))))
        else:
            files.append(path)
    results: dict[str, dict] = {}
    for path in files:
        base = os.path.basename(path)
        if base.endswith(".samples.json") or base.endswith(".stdout.json"):
            continue
        try:
            with open(path, encoding="utf-8") as handle:
                data = json.load(handle)
        except (OSError, json.JSONDecodeError):
            continue
        engine = data.get("engine")
        if engine in ENGINE_ORDER:
            results[engine] = data
    return results


def fmt(value, digits: int = 3) -> str:
    if value is None or not isinstance(value, (int, float)):
        return "-"
    if value >= 1000:
        return f"{value:,.0f}"
    if value >= 100:
        return f"{value:.1f}"
    if value >= 10:
        return f"{value:.2f}"
    return f"{value:.3g}"


def ratio(a, b) -> str:
    if not isinstance(a, (int, float)) or not isinstance(b, (int, float)):
        return "-"
    if a <= 0 or b <= 0:
        return "-"
    return f"{b / a:.1f}x"


def per_call_ms(data: dict, kind: str) -> float | None:
    metrics = data.get("metrics", {})
    sanity = data.get("sanity", {})
    engine = data.get("engine")
    if engine == "python-cpython":
        if kind == "electron":
            calls = (sanity.get("electron_revise") or {}).get("atoms")
            total = metrics.get("electron_revise_ms")
        else:
            value = (sanity.get("algorithm_per_call_ms") or {}).get(kind)
            return value if isinstance(value, (int, float)) and value > 0 else None
        if not isinstance(total, (int, float)) or not isinstance(calls, int) or calls <= 0:
            return None
        return total / calls
    counters = sanity.get("counters") or {}
    if kind == "electron":
        calls = counters.get("electronReviseCallsPerIteration")
        total = metrics.get("electron_revise_ms")
    else:
        calls = (counters.get("algorithmReviseCallsPerIteration") or {}).get(kind)
        total = (metrics.get("algorithm_revise_ms") or {}).get(kind)
    if not isinstance(total, (int, float)) or not isinstance(calls, int) or calls <= 0:
        return None
    return total / calls


def main(argv: list[str]) -> int:
    if len(argv) < 2:
        print(__doc__.strip())
        return 2
    results = load_inputs(argv[1:])
    if not results:
        print("没有找到可识别的 benchmark JSON", file=sys.stderr)
        return 1
    present = [name for name in ENGINE_ORDER if name in results]
    sample = results[present[0]]
    repo = sample.get("repo", {})
    lines: list[str] = []
    lines.append("# HeurAMS 跨核心 benchmark")
    lines.append("")
    lines.append(
        "- 仓库: " + str(repo.get("title", "?")) + " / " + str(repo.get("entries", "?"))
        + " 条（contentHash: " + str(repo.get("contentHash") or "n/a") + "）"
    )
    lines.append("- iterations: " + str(sample.get("iterations", "?")) + "（每项 warmup 1 + N 次取 median）")
    for name in present:
        data = results[name]
        lines.append("- " + ENGINE_LABEL[name] + ": " + str(data.get("engineVersion", "?")))
    lines.append("")
    lines.append("## 延迟（ms，越小越好）")
    lines.append("")
    header = "| 指标 | " + " | ".join(ENGINE_LABEL[n] for n in present) + " | V8/QuickJS | V8/Python |"
    lines.append(header)
    lines.append("| --- | " + " | ".join("---:" for _ in present) + " | ---: | ---: |")

    for key, label in MS_METRICS:
        values = {n: results[n].get("metrics", {}).get(key) for n in present}
        lines.append(
            "| " + label + " | "
            + " | ".join(fmt(values[n]) for n in present)
            + " | " + ratio(values.get("deno-v8"), values.get("quickjs-native"))
            + " | " + ratio(values.get("deno-v8"), values.get("python-cpython")) + " |"
        )

    lines.append("")
    lines.append("## 单次调用成本（microsecond/次，越小越好；统一按每次 revise 归一化）")
    lines.append("")
    lines.append(header)
    lines.append("| --- | " + " | ".join("---:" for _ in present) + " | ---: | ---: |")
    for algo in ALGOS:
        values = {n: per_call_ms(results[n], algo) for n in present}
        us = {n: (None if v is None else v * 1000.0) for n, v in values.items()}
        lines.append(
            "| " + algo + " revise | "
            + " | ".join(fmt(us[n]) for n in present)
            + " | " + ratio(values.get("deno-v8"), values.get("quickjs-native"))
            + " | " + ratio(values.get("deno-v8"), values.get("python-cpython")) + " |"
        )
    values = {n: per_call_ms(results[n], "electron") for n in present}
    us = {n: (None if v is None else v * 1000.0) for n, v in values.items()}
    lines.append(
        "| Electron.revise | "
        + " | ".join(fmt(us[n]) for n in present)
        + " | " + ratio(values.get("deno-v8"), values.get("quickjs-native"))
        + " | " + ratio(values.get("deno-v8"), values.get("python-cpython")) + " |"
    )

    lines.extend([
        "",
        "## 口径说明",
        "",
        "- 新核心三端跑同一份 JS bundle（bench/core_bench.js），仅 JS 引擎不同；",
        "  QuickJS(native) 由 bench 脚本从源码编译，WASM 是 quickjs-emscripten 降级；",
        "- 单次算法成本：新核心用 sanity.counters.algorithmReviseCallsPerIteration 归一化；",
        "  旧核心用其 sanity.algorithm_per_call_ms。旧版 SM-15M/FSRS 每次 revise 会读写全局",
        "  状态文件、不是纯函数，数值代表旧版实现而非算法纯计算成本；",
        "- 旧核心指标是近似映射：repo_decode 含 Lict/索引补全；machine_create/machine_round",
        "  按旧版 UI 逻辑复刻；summarize_selection/materialize_selected 旧版无对应层，记 -；",
        "- 旧核心默认关闭 heurAMS DEBUG 文件日志（否则再慢约 2x），与新核心口径一致；",
        "  两边都在同一台机器、相近负载下运行；建议看 median 与量级，不要纠结个位数百分比；",
        "- machine_round 两边的一次“轮”都按 cngk recognition+final_review 题目序列构造；",
        "  旧版是复刻驱动，不是原生 API，只用于量级比较。",
        "",
    ])
    text = "\n".join(lines) + "\n"
    out_dir = argv[1] if os.path.isdir(argv[1]) else None
    if out_dir:
        with open(os.path.join(out_dir, "summary.md"), "w", encoding="utf-8") as handle:
            handle.write(text)
    print(text)
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
