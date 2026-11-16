/**
 * classic → v2 仓库转换 CLI
 *
 * 用法：
 *   deno run --allow-read --allow-write repo/convert_cli.ts <经典仓库目录> <v2输出目录> [--force] [--no-snapshot]
 *
 * 转换是纯数据操作（见 from_classic/to_v2），这里只负责读写目录。
 * @module
 */

import { convertClassicRepoDir } from "./deno_store.ts";

const USAGE =
  "用法: deno run --allow-read --allow-write repo/convert_cli.ts <经典仓库目录> <v2输出目录> [--force] [--no-snapshot]";

async function main(args: readonly string[]): Promise<number> {
  let force = false;
  let writeSnapshotArtifact = true;
  const positional: string[] = [];

  for (const arg of args) {
    if (arg === "--force") force = true;
    else if (arg === "--no-snapshot") writeSnapshotArtifact = false;
    else if (arg.startsWith("-")) {
      console.error(`未知参数: ${arg}`);
      console.error(USAGE);
      return 2;
    } else positional.push(arg);
  }

  if (positional.length !== 2) {
    console.error(USAGE);
    return 2;
  }
  const [source, destination] = positional;

  try {
    const result = await convertClassicRepoDir(source, destination, {
      force,
      writeSnapshotArtifact,
    });
    console.log(`源仓库: ${source}`);
    console.log(`目标目录: ${destination}`);
    console.log(`单元数: ${result.units}`);
    console.log(`algodata 条目: ${result.algodataEntries}`);
    console.log(`迁移 eval: 模板: ${result.legacyTemplates}`);
    console.log(`内容指纹: ${result.contentHash}`);
    console.log("输出文件:");
    for (const name of result.files) {
      const size = result.bytes[fileSizeKey(name)];
      console.log(`  ${name}  ${size === undefined ? "?" : `${size} B`}`);
    }
    return 0;
  } catch (error) {
    console.error(
      `转换失败: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 1;
  }
}

/** 文件名 → 统计键 */
function fileSizeKey(name: string): string {
  if (name.endsWith(".toml")) return name.slice(0, -".toml".length);
  if (name === "repo.snapshot.json") return "snapshot";
  if (name.startsWith("materials/")) return "materials";
  if (name.startsWith("puzzles/")) return "puzzles";
  return "algodata";
}

if (import.meta.main) {
  Deno.exit(await main(Deno.args));
}
