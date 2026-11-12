/**
 * HeurAMS Web Demo 入口
 *
 * 启动一个本地 HTTP 服务：
 * - Deno 侧加载 cngk v2 仓库 / machine / 谜题物化与判分；
 * - 浏览器侧只加载 Web 版 Puzzle IR 渲染器（`web/app.ts`，需先 `deno task web:build`）；
 * - API 协议见 web/protocol.ts。
 *
 * 用法：
 *   deno task web:demo                 # 构建前端并启动（默认 build/repo-cngk，配置选材）
 *   deno task web:demo -- --showcase   # 三种 legacy 题型 showcase
 *   deno task web:demo -- --all        # 复习全部原子（注意 950 个）
 * @module
 */

import { loadDemoConfig } from "./repo/demo_config.ts";
import { DenoSessionStore } from "./repo/session_store_deno.ts";
import { createRepoController } from "./web/repo_controller.ts";
import { createShowcaseController } from "./web/showcase_controller.ts";
import { createWebHandler, loadWebAssets } from "./web/server.ts";

const DEFAULT_REPO = decodeURIComponent(
  new URL("../../build/repo-cngk", import.meta.url).pathname,
);
const DEFAULT_ASSETS = decodeURIComponent(
  new URL("../../build/web", import.meta.url).pathname,
);

interface CliOptions {
  port: number;
  hostname: string;
  repo: string;
  assets: string;
  limit: number | undefined;
  all: boolean;
  config?: string;
  algorithm?: string;
  sessionDir?: string;
  showcase: boolean;
  help: boolean;
}

async function main(argv: readonly string[]): Promise<number> {
  const options = parseArgs(argv);
  if (options.help) {
    console.log(helpText());
    return 0;
  }

  const baseConfig = await loadDemoConfig(options.config);
  const config = options.algorithm === undefined
    ? baseConfig
    : { ...baseConfig, algorithm: options.algorithm };
  const sessionStore = options.sessionDir === undefined
    ? undefined
    : new DenoSessionStore(options.sessionDir);

  let assets;
  try {
    assets = await loadWebAssets(options.assets);
  } catch (error) {
    console.error(
      `加载 Web 静态资源失败: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    console.error(
      "请先运行 deno task web:build（或用 deno task web:demo 一步构建+启动）",
    );
    return 1;
  }

  const controller = options.showcase
    ? await createShowcaseController({
      repoDirectory: options.repo,
      config,
    })
    : await createRepoController({
      repoDirectory: options.repo,
      config,
      limit: options.limit,
      all: options.all,
      sessionStore,
    });

  const handler = createWebHandler({ controller, assets });
  const server = Deno.serve({
    port: options.port,
    hostname: options.hostname,
    handler,
  });
  const url = `http://${options.hostname}:${server.addr.port}/`;
  console.log(`HeurAMS Web Demo: ${url}`);
  console.log(`Lite 调试前端: ${url}lite`);
  console.log(`仓库: ${options.repo}`);
  console.log(
    `配置: algorithm=${config.algorithm} scheduledNew=${config.scheduledNew}`,
  );
  if (sessionStore !== undefined) {
    console.log(`Session 持久化: ${options.sessionDir}`);
  }
  console.log(
    options.showcase
      ? "模式: showcase（recognition/cloze/mcq）"
      : "模式: 真实复习",
  );
  await server.finished;
  return 0;
}

function parseArgs(argv: readonly string[]): CliOptions {
  const options: CliOptions = {
    port: 8787,
    hostname: "127.0.0.1",
    repo: DEFAULT_REPO,
    assets: DEFAULT_ASSETS,
    limit: undefined,
    all: false,
    showcase: false,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    switch (arg) {
      case "--":
        // deno task 会把 `--` 原样传进来；忽略它
        break;
      case "--port":
      case "-p": {
        const value = Number(requireValue(argv, ++index, arg));
        if (!Number.isInteger(value) || value < 1 || value > 65535) {
          throw new Error("--port 必须是 1–65535 的整数");
        }
        options.port = value;
        break;
      }
      case "--host":
        options.hostname = requireValue(argv, ++index, arg);
        break;
      case "--repo":
        options.repo = requireValue(argv, ++index, arg);
        break;
      case "--assets":
        options.assets = requireValue(argv, ++index, arg);
        break;
      case "--limit": {
        const value = Number(requireValue(argv, ++index, arg));
        if (!Number.isInteger(value) || value < 1) {
          throw new Error("--limit 必须是正整数");
        }
        options.limit = value;
        break;
      }
      case "--all":
        options.limit = undefined;
        options.all = true;
        break;
      case "--config":
        options.config = requireValue(argv, ++index, arg);
        break;
      case "--algorithm":
        options.algorithm = requireValue(argv, ++index, arg);
        break;
      case "--session-dir":
        options.sessionDir = requireValue(argv, ++index, arg);
        break;
      case "--showcase":
        options.showcase = true;
        break;
      case "--help":
      case "-h":
        options.help = true;
        break;
      default:
        throw new Error(`未知参数: ${arg}`);
    }
  }
  return options;
}

function requireValue(
  argv: readonly string[],
  index: number,
  flag: string,
): string {
  const value = argv[index];
  if (value === undefined) throw new Error(`${flag} 缺少值`);
  return value;
}

function helpText(): string {
  return `HeurAMS Web Demo

用法: deno task web:demo [-- 选项]

选项:
  --port/-p <n>    端口（默认 8787）
  --host <addr>    监听地址（默认 127.0.0.1）
  --repo <dir>     v2 源仓库或分发内容包目录（默认 build/repo-cngk）
  --limit <n>      覆盖本次新原子配额（默认取 LearningConfig；--all 表示全部）
  --all            复习全部原子（含未到期）
  --config <file>  LearningConfig（JSON/TOML）
  --algorithm <n>  覆盖算法（SM-2/NSP-0/SM-15M/FSRS）
  --session-dir <dir>  启用 SessionStore，服务器重启后恢复会话
  --showcase       展示 recognition/cloze/mcq 三种 legacy 题型
  -h, --help       显示帮助`;
}

if (import.meta.main) {
  try {
    Deno.exit(await main(Deno.args));
  } catch (error) {
    console.error(
      `Web Demo 启动失败: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    Deno.exit(1);
  }
}
