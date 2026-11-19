#!/usr/bin/env python3
"""HeurAMS-Classic (Python 旧核心) 基准测试.

本脚本只依赖标准库 + 旧仓库自身的运行环境, 不修改旧仓库任何文件, 不在旧仓库
目录内写入任何文件 (工作目录会被切到一个临时目录, 因为旧版 heurams.context
在 import 时会向 cwd 拷贝 data/ 并写 heurams.log).

运行示例::

    # 在旧仓库 .venv 中运行
    /path/to/HeurAMS-Classic/.venv/bin/python bench/python_bench.py

    # 用系统 python + PYTHONPATH 也能跑 (需自行安装 toml/transitions/fsrs 等)
    PYTHONPATH=/path/to/HeurAMS-Classic/src python3 bench/python_bench.py \\
        --repo-dir /path/to/HeurAMS-Classic/data/repo/cngk-t --iterations 3

    # uv 方式
    uv run --directory /path/to/HeurAMS-Classic --python 3.12 python bench/python_bench.py

输出: 统一 JSON schema (与新核心 bench 对齐), 见 _run_benchmarks 的 result;
诊断信息写 stderr, 纯 JSON 写 stdout (--out 可另存文件).

指标与旧版 API 的对应关系以及"可严格对比 / 仅近似 / 不可行"的判定写在
METRIC_NOTES 中, 会随 JSON 一起输出 (顶层 notes), 便于和新核心比对.
"""

from __future__ import annotations

import argparse
import json
import logging
import os
import platform
import shutil
import statistics
import subprocess
import sys
import tempfile
import time
from copy import deepcopy
from pathlib import Path

# ---------------------------------------------------------------------------
# 常量
# ---------------------------------------------------------------------------

ALGO_NAMES = ("SM-2", "NSP-0", "SM-15M", "FSRS")

# 各算法默认内层循环次数 (取吞吐; 可用 --algo-loops 统一覆盖).
# 旧版 FSRS / SM-15M 每次 revisor 都会读写 data/misc 下的全局调度器状态文件,
# SM-15M 的状态还会随调用次数线性膨胀, 所以循环次数取得小.
DEFAULT_ALGO_LOOPS = {
    "SM-2": 1000,
    "NSP-0": 1000,
    "SM-15M": 10,
    "FSRS": 200,
}

METRIC_KEYS = (
    "repo_decode_ms",
    "assemble_all_atoms_ms",
    "summarize_selection_ms",
    "materialize_selected_ms",
    "machine_create_ms",
    "machine_round_ms",
    "puzzle_materialize_ms",
    "algodata_roundtrip_ms",
    "electron_revise_ms",
    "algorithm_revise_ms",
)

METRIC_NOTES = [
    "repo_decode_ms: Repo.from_repodir() —— toml/json 解析 + Lict 容器构建 + "
    "_generate_particles_data() 的索引/algodata 补全. 与新核心 decodeRepo(仅解析)"
    "相比旧版多做了一点点索引工作, 属于近似但偏差很小.",
    "assemble_all_atoms_ms: 对全部 950 条执行 Nucleon.from_data(Evalizer 模板 eval + "
    "deepcopy) + Electron.from_data + Atom() 组装, 严格对应新核心 atomsFromRepo(全量组装), "
    "可严格对比 (旧版多了 logger/config 开销).",
    "summarize_selection_ms: null —— 旧版没有效率层 (AtomSummary/selectAtoms), "
    "无法与新核心 summarizeRepo+selectAtoms 对比.",
    "materialize_selected_ms: null —— 旧版没有按 ident 惰性物化 Atom 的入口, "
    "只能全量组装, 不可对比.",
    "machine_create_ms: 旧版 launch() 等价路径 = 选材 (is_activated/is_due + "
    "scheduled_num=35 个新单元) + Router 构造 + current_procession + 首个 Expander 与首题"
    "内核对象物化. 近似新核心 LearningMachine.create(选材 35); 差异: 旧版 Router 用 "
    "transitions.Machine (状态机注册开销重), 新核心是手写 FSM.",
    "machine_round_ms: 旧版没有内核级整轮驱动 API, 这里按 interface/screens/memoqueue.py "
    "的 UI 驱动逻辑复刻: 每步 report(5)+forward(), 全部谜题答完后收尾原子/队列, 每步"
    "物化一次内核 puzzle 对象 (对应 UI mount_puzzle -> puzzle 组件 _load). 近似新核心 "
    "machineRound(create 后 report(5) 推进到 finished), 不含 textual 组件渲染.",
    "puzzle_materialize_ms: 对前 N 个原子按轨道 routes 里的别名构造 Cloze/MCQ/Recognition "
    "内核 puzzle 并 refresh() (对应旧版 puzzle 组件的 _load 路径, 不含 textual 渲染). "
    "近似新核心 materializePuzzles(legacy+Lisp IR).",
    "algodata_roundtrip_ms: dict(repo.algodata) -> json.dumps -> json.loads 一次. "
    "严格对应新核心 algodataJsonRoundtrip (注意旧版 algodata.json 含 Infinity, "
    "Python json 原生支持, 新核心 jsonCodec 是否支持需另行确认).",
    "electron_revise_ms: 对全量 950 个 Atom 的 Electron.revisor(quality=5, "
    "is_new_activation=atom.runtime.new_activation) 循环一次的总耗时; 对应新核心 "
    "electronRevise 循环, 近似对比 (旧版每次调用都走 config_var 懒加载 + logger.debug).",
    "algorithm_revise_ms: 每个算法连续 N 次 revisor(feedback=5, is_new_activation=True) "
    "的总耗时中位数 (N 见 sanity.algorithm_loops; 默认 SM-2/NSP-0=1000, SM-15M=10, "
    "FSRS=200). sanity.algorithm_per_call_ms 给出单次值, 便于跨引擎/跨循环次数比较. "
    "旧版 FSRS/SM-15M 每次调用都读写全局调度器状态文件, 数值不是纯算法计算.",
    "测试环境一致性: 旧版 logger 默认 DEBUG+文件轮转, 会严重干扰计时, 默认已禁用 "
    "(heurams logger 置 CRITICAL 且移除 handler); 传入 --keep-logging 可测真实 UI 配置.",
]


# ---------------------------------------------------------------------------
# 基础工具
# ---------------------------------------------------------------------------

def _median(values):
    return statistics.median(values)


def _measure(prepare, fn, iterations, warmup=1):
    """warmup 次 + iterations 次计时, 返回 (中位数 ms, 样本 ms 列表).

    prepare() 在计时之外执行, 用于每次迭代重建互不污染的前置状态.
    """
    for _ in range(max(0, warmup)):
        prepare()
        fn()
    samples = []
    for _ in range(iterations):
        prepare()
        start = time.perf_counter()
        fn()
        elapsed = (time.perf_counter() - start) * 1000.0
        samples.append(elapsed)
    return _median(samples), samples


def _run_metric(metrics, errors, name, prepare, fn, iterations, warmup=1,
                samples_out=None):
    try:
        median_ms, samples = _measure(prepare, fn, iterations, warmup)
    except Exception as exc:  # noqa: BLE001 - 基准脚本需要把失败如实写进 JSON
        metrics[name] = None
        errors.append(f"{name}: {type(exc).__name__}: {exc}")
        return None
    metrics[name] = round(median_ms, 3)
    if samples_out is not None:
        samples_out[name] = [round(value, 3) for value in samples]
    return median_ms


# ---------------------------------------------------------------------------
# 旧版核心调用封装
# ---------------------------------------------------------------------------

_CTX = {}


def _load_repo():
    """Repo.from_repodir —— 对应 repo_decode_ms."""
    return _CTX["Repo"].from_repodir(_CTX["repo_dir"])


def _assemble_atoms(repo):
    """全量组装 Atom (Nucleon + Electron + Atom), 对应 assemble_all_atoms_ms."""
    Nucleon = _CTX["Nucleon"]
    Electron = _CTX["Electron"]
    Atom = _CTX["Atom"]
    algo_name = repo.config["algorithm"]
    atoms = []
    for ident in repo.ident_index:
        nucleon = Nucleon.from_data(repo.nucleonic_data_lict.get_itemic_unit(ident))
        electron = Electron.from_data(
            repo.electronic_data_lict.get_itemic_unit(ident), algo_name=algo_name
        )
        atoms.append(Atom(nucleon, electron, repo.orbitic_data))
    return atoms


def _select_atoms(atoms, scheduled_num):
    """复刻 interface/screens/preparation.py::launch 的选材逻辑."""
    provided = []
    left_new = scheduled_num
    for atom in atoms:
        electron = atom.registry["electron"]
        if electron.is_activated():
            if electron.is_due():
                provided.append(atom)
        else:
            left_new -= 1
            if left_new >= 0:
                provided.append(atom)
    return provided


def _instantiate_puzzle(atom, alia):
    """复刻 puzzle 组件 _load: 构造内核 puzzle 并 refresh."""
    puzzles = _CTX["puzzles"]
    setting = atom.registry["nucleon"]["puzzles"][alia]
    origin = setting["__origin__"]
    puzzle_cls = puzzles.puzzles[origin]
    if origin == "cloze":
        puzzle = puzzle_cls(
            text=setting["text"],
            delimiter=setting["delimiter"],
            min_denominator=int(setting["min_denominator"]),
        )
    elif origin == "mcq":
        puzzle = puzzle_cls(
            setting["mapping"],
            setting["jammer"],
            int(setting["max_riddles_num"]),
            setting["prefix"],
        )
    else:
        puzzle = puzzle_cls()
    puzzle.refresh()
    return puzzle


def _route_aliases(repo):
    """轨道 routes 中出现的谜题别名, 按首次出现顺序去重."""
    aliases = []
    for route_items in repo.schedule.get("routes", {}).values():
        for item in route_items:
            alia = item[0]
            if alia not in aliases:
                aliases.append(alia)
    return aliases


def _machine_create(repo, atoms, scheduled_num):
    """选材 + Router + 当前 Procession/Expander + 首题物化 (对齐 LearningMachine.create)."""
    Router = _CTX["Router"]
    provided = _select_atoms(atoms, scheduled_num)
    router = Router(provided)
    first_puzzle = None
    if provided:
        procession = router.current_procession()
        if procession.route != _CTX["RouterState"].FINISHED:
            atom = procession.current_atom
            expander = procession.get_expander()
            first_puzzle = expander.get_current_puzzle_inf()
            _instantiate_puzzle(atom, first_puzzle["alia"])
    return router, provided, first_puzzle


def _drive_round(router):
    """按 memoqueue.py 的 UI 逻辑驱动 Router 直到 FINISHED (rating 恒为 5)."""
    RouterState = _CTX["RouterState"]
    steps = 0
    puzzle_instances = 0
    puzzle_failures = 0
    while True:
        procession = router.current_procession()
        if procession.route == RouterState.FINISHED:
            break
        atom = procession.current_atom
        expander = procession.get_expander()
        while expander.state != "retronly":
            try:
                info = expander.get_current_puzzle_inf()
                _instantiate_puzzle(atom, info["alia"])
                puzzle_instances += 1
            except Exception:  # noqa: BLE001 - 与 UI 的"无法生成谜题"降级一致
                puzzle_failures += 1
            expander.report(5)
            expander.forward()
            steps += 1

        quality = expander.get_quality()
        runtime = atom.registry["runtime"]
        electron = atom.registry["electron"]
        if not runtime["locked"]:
            if not electron.is_activated():
                electron.activate()
                atom.lock(1)
                atom.minimize(5)
            else:
                atom.minimize(quality)
        if quality is not None and quality <= 3:
            procession.append()
        procession.forward(1)
    return {
        "steps": steps,
        "puzzle_instances": puzzle_instances,
        "puzzle_failures": puzzle_failures,
    }


def _reset_global_state_files():
    """清掉 FSRS / SM-15M 的全局调度器状态文件, 避免跨迭代累积."""
    for name in ("fsrs_scheduler_state.json", "sm15m_global_state.json"):
        path = _CTX["workdir"] / "data" / "misc" / name
        try:
            path.unlink()
        except FileNotFoundError:
            pass


def _algorithm_algodata(algo_name):
    """构造一条算法 algodata 记录 (仓库只有 NSP-0 记录, 其余用 defaults 克隆)."""
    algorithm = _CTX["algorithms"][algo_name]
    record = deepcopy(algorithm.defaults)
    record["is_activated"] = 1
    return {algo_name: record}


def _bench_algorithm(algo_name, loops):
    """返回 (总耗时 ms, 单次耗时 ms), 内部自行做 warmup/迭代."""

    def prepare():
        _reset_global_state_files()
        _CTX["algo_algodata"] = _algorithm_algodata(algo_name)

    algorithm = _CTX["algorithms"][algo_name]

    def run():
        algodata = _CTX["algo_algodata"]
        for _ in range(loops):
            algorithm.revisor(algodata, feedback=5, is_new_activation=True)

    median_ms, samples = _measure(prepare, run, _CTX["iterations"], _CTX["warmup"])
    return median_ms, median_ms / loops, samples


# ---------------------------------------------------------------------------
# 主流程
# ---------------------------------------------------------------------------

def _default_classic_root():
    """按优先级探测 HeurAMS-Classic 仓库根目录."""
    here = Path(__file__).resolve()
    # python_bench.py 位于 <HeurAMS>/heurams-core/bench/
    projects = here.parents[3] if len(here.parents) > 3 else here.parent
    candidates = []
    env_root = os.environ.get("HEURAMS_CLASSIC_ROOT")
    if env_root:
        candidates.append(Path(env_root))
    # 常见布局 1: <个人项目>/HeurAMS-OLD/HeurAMS-Classic
    candidates.append(projects / "HeurAMS-OLD" / "HeurAMS-Classic")
    # 常见布局 2: <HeurAMS>/HeurAMS-OLD/HeurAMS-Classic
    candidates.append(here.parents[2] / "HeurAMS-OLD" / "HeurAMS-Classic")
    # 常见布局 3: 与 bench 脚本同级的旧仓库
    candidates.append(here.parent / "HeurAMS-Classic")
    for candidate in candidates:
        if (candidate / "src" / "heurams").is_dir():
            return candidate
    return candidates[0]


def _parse_args(argv):
    parser = argparse.ArgumentParser(
        description="HeurAMS-Classic (Python 旧核心) 基准测试, 输出统一 JSON schema",
    )
    parser.add_argument(
        "--repo-dir",
        type=Path,
        default=None,
        help="classic 仓库目录 (含 manifest.toml/payload.toml/...), "
        "默认 <HeurAMS-OLD>/HeurAMS-Classic/data/repo/cngk-t",
    )
    parser.add_argument(
        "--classic-root",
        type=Path,
        default=None,
        help="HeurAMS-Classic 仓库根目录 (用于把 src/ 加入 sys.path), 默认由仓库目录推导",
    )
    parser.add_argument("--iterations", type=int, default=5, help="计时迭代次数 (默认 5)")
    parser.add_argument("--warmup", type=int, default=1, help="warmup 次数 (默认 1)")
    parser.add_argument(
        "--algo-loops",
        type=int,
        default=None,
        help="四种算法统一的内层循环次数 (默认 "
        + ", ".join(f"{k}={v}" for k, v in DEFAULT_ALGO_LOOPS.items())
        + ")",
    )
    parser.add_argument(
        "--puzzle-atoms",
        type=int,
        default=950,
        help="puzzle_materialize_ms 处理的原子数 (默认 950, 超过仓库条数则截断)",
    )
    parser.add_argument(
        "--scheduled-num",
        type=int,
        default=None,
        help="覆盖 repo.config['scheduled_num'] (默认取仓库/全局配置, cngk-t 为 35)",
    )
    parser.add_argument("--out", type=Path, default=None, help="把结果 JSON 另存到文件")
    parser.add_argument(
        "--workdir",
        type=Path,
        default=None,
        help="工作目录 (旧版 import 会向 cwd 写 data/ 与 heurams.log), 默认新建临时目录",
    )
    parser.add_argument(
        "--keep-workdir", action="store_true", help="结束后保留工作目录 (调试用)"
    )
    parser.add_argument(
        "--keep-logging",
        action="store_true",
        help="保留旧版默认 DEBUG 文件日志 (会显著拖慢, 仅用于测量真实 UI 配置)",
    )
    parser.add_argument(
        "--json-indent", type=int, default=2, help="输出 JSON 缩进 (默认 2, 0 表示紧凑)"
    )
    return parser.parse_args(argv)


def _resolve_paths(args):
    repo_dir = args.repo_dir or (_default_classic_root() / "data" / "repo" / "cngk-t")
    repo_dir = repo_dir.expanduser().resolve()
    if args.classic_root is not None:
        classic_root = args.classic_root.expanduser().resolve()
    elif args.repo_dir is not None:
        # 允许 --repo-dir 指向任意位置: 在 repo-dir 的各级父目录里找 src/heurams.
        classic_root = None
        for candidate in [repo_dir, *repo_dir.parents]:
            if (candidate / "src" / "heurams").is_dir():
                classic_root = candidate
                break
        if classic_root is None:
            classic_root = _default_classic_root().resolve()
    else:
        classic_root = _default_classic_root().resolve()
    return repo_dir, classic_root


def _bootstrap(args, repo_dir, classic_root):
    """切工作目录, 挂 sys.path, import 旧核心, 按需关闭日志."""
    if args.workdir is not None:
        workdir = args.workdir.expanduser().resolve()
        workdir.mkdir(parents=True, exist_ok=True)
        cleanup = False
    else:
        workdir = Path(tempfile.mkdtemp(prefix="heurams-classic-bench-")).resolve()
        cleanup = True
    os.chdir(workdir)

    src_dir = classic_root / "src"
    if not (src_dir / "heurams").is_dir():
        raise SystemExit(
            f"找不到旧版 heurams 包: {src_dir}/heurams 不存在, 请用 --classic-root 指定"
        )
    sys.path.insert(0, str(src_dir))

    try:
        import heurams  # noqa: F401  (import 会向 cwd 写 data/ 与 heurams.log)
        import heurams.kernel.puzzles as puzzles
        from heurams.kernel.algorithms import algorithms
        from heurams.kernel.particles import Atom, Electron, Nucleon
        from heurams.kernel.reactor import Router
        from heurams.kernel.reactor.states import RouterState
        from heurams.kernel.repolib import Repo
    except ImportError as exc:
        raise SystemExit(
            f"导入旧版 heurams 失败: {exc}. 请用旧仓库 .venv 的 python, 或安装依赖: "
            "uv sync / pip install toml transitions fsrs (接口层不需要 textual)"
        ) from exc

    logging_was_disabled = False
    if not args.keep_logging:
        logging.getLogger("heurams").handlers.clear()
        logging.getLogger("heurams").setLevel(logging.CRITICAL)
        logging.getLogger("heurams").propagate = False
        logging_was_disabled = True

    _CTX.update(
        workdir=workdir,
        repo_dir=repo_dir,
        classic_root=classic_root,
        heurams_path=Path(heurams.__file__).resolve(),
        Repo=Repo,
        Atom=Atom,
        Electron=Electron,
        Nucleon=Nucleon,
        Router=Router,
        RouterState=RouterState,
        puzzles=puzzles,
        algorithms=algorithms,
        iterations=args.iterations,
        warmup=args.warmup,
        logging_disabled=logging_was_disabled,
        cleanup=cleanup,
    )


def _classic_git(classic_root):
    try:
        result = subprocess.run(
            ["git", "-C", str(classic_root), "rev-parse", "--short", "HEAD"],
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
        return result.stdout.strip() or None
    except Exception:  # noqa: BLE001
        return None


def _run_benchmarks(args, classic_root):
    errors = []
    sanity = {
        "warmup": args.warmup,
        "iterations": args.iterations,
        "logging": "disabled"
        if _CTX["logging_disabled"]
        else "kept(old DEBUG file handler)",
        "workdir": str(_CTX["workdir"]),
        "errors": errors,
        "warnings": [],
    }

    t0 = time.perf_counter()
    repo = _load_repo()
    sanity["initial_repo_load_ms"] = round((time.perf_counter() - t0) * 1000.0, 3)
    entries = len(repo)
    manifest_title = repo.manifest.get("title", "")
    scheduled_num = (
        args.scheduled_num
        if args.scheduled_num is not None
        else repo.config["scheduled_num"]
    )
    algo_name = repo.config["algorithm"]
    if algo_name not in _CTX["algorithms"]:
        sanity["warnings"].append(
            f"repo.config['algorithm']={algo_name!r} 不在算法注册表中, 回退 SM-2"
        )
        algo_name = "SM-2"
        repo.config["algorithm"] = algo_name

    sanity.update(
        repo_entries=entries,
        repo_manifest=dict(repo.manifest),
        algorithms=sorted(_CTX["algorithms"].keys()),
        selected_algorithm=algo_name,
        scheduled_num=scheduled_num,
        classic_root=str(classic_root),
        classic_git=_classic_git(classic_root),
        heurams_module=str(_CTX["heurams_path"]),
        local_timestamp=time.strftime("%Y-%m-%dT%H:%M:%S%z"),
    )

    metrics = {key: None for key in METRIC_KEYS}
    samples_ms = {}
    algo_samples_ms = {}
    metrics["summarize_selection_ms"] = None
    metrics["materialize_selected_ms"] = None
    metrics["algorithm_revise_ms"] = {name: None for name in ALGO_NAMES}

    # --- 1. repo_decode ---
    def decode_prepare():
        return None

    _run_metric(
        metrics, errors, "repo_decode_ms", decode_prepare, _load_repo,
        args.iterations, args.warmup, samples_ms,
    )

    # --- 2. assemble_all_atoms (每次重建 repo, 保证 algodata 未被污染) ---
    state = {}

    def assemble_prepare():
        state["repo"] = _load_repo()
        state["atoms"] = None

    def assemble_run():
        state["atoms"] = _assemble_atoms(state["repo"])

    _run_metric(
        metrics, errors, "assemble_all_atoms_ms", assemble_prepare, assemble_run,
        args.iterations, args.warmup, samples_ms,
    )
    sanity["assembled_atoms"] = len(state.get("atoms") or [])

    # --- 3. machine_create ---
    mstate = {}

    def machine_create_prepare():
        fresh_repo = _load_repo()
        mstate["repo"] = fresh_repo
        mstate["atoms"] = _assemble_atoms(fresh_repo)

    def machine_create_run():
        router, provided, first_puzzle = _machine_create(
            mstate["repo"], mstate["atoms"], scheduled_num
        )
        mstate["router"] = router
        mstate["provided"] = provided
        mstate["first_puzzle"] = first_puzzle

    _run_metric(
        metrics, errors, "machine_create_ms", machine_create_prepare, machine_create_run,
        args.iterations, args.warmup, samples_ms,
    )
    created_router = mstate.get("router")
    sanity["machine_atoms_selected"] = len(mstate.get("provided") or [])
    sanity["machine_processions"] = (
        len(created_router.processions) if created_router is not None else None
    )

    # --- 4. machine_round ---
    rstate = {}

    def round_prepare():
        fresh_repo = _load_repo()
        rstate["repo"] = fresh_repo
        rstate["atoms"] = _assemble_atoms(fresh_repo)

    def round_run():
        router, provided, _first = _machine_create(
            rstate["repo"], rstate["atoms"], scheduled_num
        )
        rstate["provided"] = len(provided)
        rstate["round"] = _drive_round(router)

    _run_metric(
        metrics, errors, "machine_round_ms", round_prepare, round_run,
        args.iterations, args.warmup, samples_ms,
    )
    sanity["machine_round"] = rstate.get("round")

    # --- 5. puzzle_materialize (前 N 个原子, 轨道 routes 的全部别名) ---
    pstate = {}

    def puzzle_prepare():
        fresh_repo = _load_repo()
        pstate["repo"] = fresh_repo
        pstate["atoms"] = _assemble_atoms(fresh_repo)
        pstate["aliases"] = _route_aliases(fresh_repo)

    def puzzle_run():
        atoms = pstate["atoms"]
        aliases = pstate["aliases"]
        limit = min(args.puzzle_atoms, len(atoms))
        count = 0
        failures = 0
        for atom in atoms[:limit]:
            puzzles_cfg = atom.registry["nucleon"]["puzzles"]
            for alia in aliases:
                if alia not in puzzles_cfg:
                    continue
                try:
                    _instantiate_puzzle(atom, alia)
                    count += 1
                except Exception:  # noqa: BLE001
                    failures += 1
        pstate["count"] = count
        pstate["failures"] = failures

    _run_metric(
        metrics, errors, "puzzle_materialize_ms", puzzle_prepare, puzzle_run,
        args.iterations, args.warmup, samples_ms,
    )
    sanity["puzzle_materialize"] = {
        "atoms": min(args.puzzle_atoms, entries),
        "aliases": pstate.get("aliases"),
        "instances": pstate.get("count"),
        "failures": pstate.get("failures"),
    }

    # --- 6. algodata roundtrip ---
    astate = {}

    def algodata_prepare():
        astate["repo"] = _load_repo()

    def algodata_run():
        payload = json.dumps(dict(astate["repo"].algodata), ensure_ascii=False)
        astate["decoded"] = json.loads(payload)
        astate["bytes"] = len(payload)

    _run_metric(
        metrics, errors, "algodata_roundtrip_ms", algodata_prepare, algodata_run,
        args.iterations, args.warmup, samples_ms,
    )
    sanity["algodata_roundtrip"] = {
        "entries": len(astate.get("decoded") or {}),
        "json_bytes": astate.get("bytes"),
    }

    # --- 7. electron_revise (全量 Atom) ---
    estate = {}

    def electron_prepare():
        fresh_repo = _load_repo()
        estate["atoms"] = _assemble_atoms(fresh_repo)

    def electron_run():
        for atom in estate["atoms"]:
            atom.registry["electron"].revisor(
                5,
                is_new_activation=atom.registry["runtime"]["new_activation"],
            )

    _run_metric(
        metrics, errors, "electron_revise_ms", electron_prepare, electron_run,
        args.iterations, args.warmup, samples_ms,
    )
    sanity["electron_revise"] = {
        "atoms": len(estate.get("atoms") or []),
        "quality": 5,
        "is_new_activation": "atom.runtime.new_activation (全部新单元为 True)",
    }

    # --- 8. algorithm_revise ---
    algo_loops = {}
    algo_per_call = {}
    for name in ALGO_NAMES:
        if name not in _CTX["algorithms"]:
            errors.append(f"algorithm_revise_ms[{name}]: 算法未注册")
            continue
        loops = (
            args.algo_loops
            if args.algo_loops is not None
            else DEFAULT_ALGO_LOOPS[name]
        )
        loops = max(1, int(loops))
        try:
            median_ms, per_call_ms, algo_raw = _bench_algorithm(name, loops)
        except Exception as exc:  # noqa: BLE001
            errors.append(f"algorithm_revise_ms[{name}]: {type(exc).__name__}: {exc}")
            continue
        algo_loops[name] = loops
        algo_per_call[name] = round(per_call_ms, 6)
        algo_samples_ms[name] = [round(value, 3) for value in algo_raw]
        metrics["algorithm_revise_ms"][name] = round(median_ms, 3)
    sanity["samples_ms"] = samples_ms
    sanity["algorithm_samples_ms"] = algo_samples_ms
    sanity["algorithm_loops"] = algo_loops
    sanity["algorithm_per_call_ms"] = algo_per_call
    sanity["algorithm_feedback"] = 5
    sanity["algorithm_is_new_activation"] = True
    sanity["algorithm_algodata"] = (
        "各算法 defaults 克隆 + is_activated=1 (仓库 algodata 实际只含 NSP-0 记录)"
    )
    sanity["algorithm_state_files"] = (
        "旧版 FSRS/SM-15M 每次 revisor 都读写 data/misc 全局状态文件; "
        "每次迭代前已删除该文件, 迭代内按真实调用累积 (SM-15M 队列随调用次数增长)"
    )

    # --- sanity checks (防止空跑) ---
    checks = {
        "repo_entries_positive": entries > 0,
        "assembled_atoms_match_entries": sanity.get("assembled_atoms") == entries,
        "four_algorithms_registered": all(
            name in _CTX["algorithms"] for name in ALGO_NAMES
        ),
        "machine_selected_positive": (sanity.get("machine_atoms_selected") or 0) > 0,
        "machine_round_steps_positive": (
            (sanity.get("machine_round") or {}).get("steps", 0) > 0
        ),
        "puzzle_instances_positive": (
            (sanity.get("puzzle_materialize") or {}).get("instances", 0) > 0
        ),
        "algodata_entries_match": (
            (sanity.get("algodata_roundtrip") or {}).get("entries") == entries
        ),
    }
    sanity["checks"] = checks
    sanity["ok"] = all(checks.values())
    if not sanity["ok"]:
        sanity["warnings"].append(
            "sanity check 未全部通过: "
            + ", ".join(name for name, passed in checks.items() if not passed)
        )

    result = {
        "engine": "python-cpython",
        "engineVersion": platform.python_version(),
        "coreCommit": "HeurAMS-Classic",
        "repo": {
            "title": manifest_title,
            "entries": entries,
            "contentHash": None,
        },
        "iterations": args.iterations,
        "metrics": metrics,
        "sanity": sanity,
        "notes": METRIC_NOTES,
    }
    return result


def _cleanup_workdir():
    workdir = _CTX.get("workdir")
    cleanup = _CTX.get("cleanup")
    if workdir and cleanup:
        shutil.rmtree(workdir, ignore_errors=True)


def main(argv=None):
    args = _parse_args(argv)
    repo_dir, classic_root = _resolve_paths(args)
    if not (repo_dir / "manifest.toml").is_file():
        raise SystemExit(
            f"仓库目录不合法 (缺少 manifest.toml): {repo_dir}; 用 --repo-dir 指定"
        )
    if not (classic_root / "src" / "heurams").is_dir():
        raise SystemExit(
            f"旧版仓库根目录不合法: {classic_root}; 用 --classic-root 指定"
        )

    _bootstrap(args, repo_dir, classic_root)
    try:
        result = _run_benchmarks(args, classic_root)
    finally:
        _cleanup_workdir()

    if args.json_indent and args.json_indent > 0:
        text = json.dumps(result, ensure_ascii=False, indent=args.json_indent)
    else:
        text = json.dumps(result, ensure_ascii=False, separators=(",", ":"))
    print(text)
    if args.out is not None:
        args.out.expanduser().resolve().write_text(text + "\n", encoding="utf-8")

    # 人类可读摘要 -> stderr
    print("\n=== HeurAMS-Classic (Python) bench summary ===", file=sys.stderr)
    print(
        f"python {platform.python_version()} | repo {result['repo']['title']!r} "
        f"({result['repo']['entries']} entries) | iterations={result['iterations']}",
        file=sys.stderr,
    )
    for key in METRIC_KEYS:
        value = result["metrics"][key]
        if isinstance(value, dict):
            print(
                f"  {key}: " + ", ".join(f"{k}={v}" for k, v in value.items()),
                file=sys.stderr,
            )
        else:
            print(f"  {key}: {value}", file=sys.stderr)
    print(f"  sanity.ok: {result['sanity']['ok']}", file=sys.stderr)
    for warning in result["sanity"]["warnings"]:
        print(f"  [warn] {warning}", file=sys.stderr)
    for error in result["sanity"]["errors"]:
        print(f"  [error] {error}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
