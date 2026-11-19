/**
 * 读取 bench/out/*.json，打印 Deno(V8) / QuickJS 的 metric 对照表
 *
 * 用法: deno run --allow-read bench/summarize_results.ts <a.json> [b.json ...]
 * 只依赖 Deno 标准库（JSON.parse），不依赖第三方包。
 */

interface BenchFile {
  engine: string;
  engineVersion: string;
  coreCommit: string;
  repo: { title: string; entries: number; contentHash: string };
  iterations: number;
  metrics: Record<string, number | null | Record<string, number | null>>;
  sanity?: { warnings?: string[] };
}

const METRIC_ORDER = [
  "repo_decode_ms",
  "assemble_all_atoms_ms",
  "summarize_selection_ms",
  "materialize_selected_ms",
  "machine_create_ms",
  "machine_round_ms",
  "puzzle_materialize_ms",
  "algodata_roundtrip_ms",
  "electron_revise_ms",
];

const ALGORITHMS = ["SM-2", "NSP-0", "SM-15M", "FSRS"];

function formatMs(value: number | null | undefined): string {
  if (value === null || value === undefined) return "null";
  if (value >= 100) return value.toFixed(1);
  if (value >= 10) return value.toFixed(2);
  return value.toFixed(3);
}

function getMetric(file: BenchFile, name: string): number | null {
  const value = file.metrics[name];
  if (typeof value === "number" || value === null) {
    return value as number | null;
  }
  return null;
}

function getAlgo(file: BenchFile, name: string): number | null {
  const table = file.metrics["algorithm_revise_ms"];
  if (table === null || table === undefined) return null;
  const value = (table as Record<string, number | null>)[name];
  return value === undefined ? null : value;
}

async function readFiles(paths: readonly string[]): Promise<BenchFile[]> {
  const files: BenchFile[] = [];
  for (const path of paths) {
    try {
      files.push(JSON.parse(await Deno.readTextFile(path)) as BenchFile);
    } catch (error) {
      console.error(
        "无法读取 " + path + ": " +
          (error instanceof Error ? error.message : String(error)),
      );
    }
  }
  return files;
}

function printTable(files: readonly BenchFile[]): void {
  if (files.length === 0) return;
  const first = files[0];
  console.log(
    "repo: " + first.repo.title + "（" + first.repo.entries + " 条） " +
      "contentHash=" + first.repo.contentHash.slice(0, 20) + "…",
  );
  console.log(
    files
      .map((file) =>
        file.engine + " (" + file.engineVersion + ", core " + file.coreCommit +
        ")"
      )
      .join("  |  "),
  );
  console.log("");

  const header = ["metric (ms, median)"].concat(
    files.map((file) => file.engine),
  );
  if (files.length === 2) header.push("v8/qjs");
  console.log(header.map((cell) => cell.padEnd(24)).join(" "));
  console.log("-".repeat(24 * header.length));

  const rows: Array<{ label: string; values: Array<number | null> }> = [];
  for (const name of METRIC_ORDER) {
    rows.push({
      label: name,
      values: files.map((file) => getMetric(file, name)),
    });
  }
  for (const algorithm of ALGORITHMS) {
    rows.push({
      label: "algorithm_revise_ms[" + algorithm + "]",
      values: files.map((file) => getAlgo(file, algorithm)),
    });
  }

  for (const row of rows) {
    const cells = [row.label.padEnd(24)];
    for (const value of row.values) cells.push(formatMs(value).padEnd(24));
    if (files.length === 2) {
      const [a, b] = row.values;
      if (
        a !== null && b !== null && a !== undefined && b !== undefined && b > 0
      ) {
        cells.push((a / b).toFixed(2) + "x");
      } else {
        cells.push("-");
      }
    }
    console.log(cells.join(" "));
  }

  for (const file of files) {
    const warnings = file.sanity?.warnings ?? [];
    if (warnings.length > 0) {
      console.error("");
      console.error(
        file.engine + " 有 " + warnings.length + " 条 sanity 警告:",
      );
      for (const warning of warnings) console.error("  - " + warning);
    }
  }
}

if (import.meta.main) {
  const files = await readFiles(Deno.args);
  if (files.length === 0) {
    console.error(
      "用法: deno run --allow-read bench/summarize_results.ts <a.json> [b.json ...]",
    );
    Deno.exit(2);
  }
  printTable(files);
}
