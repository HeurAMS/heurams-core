/**
 * 仓库分发打包 CLI
 *
 * 从 v2 源仓库目录（manifest/typedef/schedule/payload.toml + algodata.json +
 * puzzles/*.lisp）打包出可分发的内容包：
 *
 * ```
 * <out>/<package>-<version>-<contentHash 十六进制前 12 位>/
 *   repo.snapshot.json   内容快照（algodata 为空）
 *   package.json         包元数据（确定性 JSON）
 *   algodata.seed.json   可选初始状态（--include-state；不属于内容）
 * ```
 *
 * 用法（在 src/heurams 下）：
 *   deno run --allow-read --allow-write repo/pack_cli.ts
 *   deno run --allow-read --allow-write repo/pack_cli.ts --repo <v2目录> --out <输出目录> \
 *     [--version 0.1.0] [--force] [--include-state] [--sign-key <私钥文件>] [--keygen]
 *
 * 默认源仓库 `build/repo-cngk`、输出目录 `build/packages`（与 review_demo 一致，
 * 从本文件位置推导 heurams-core 路径）。
 * @module
 */

import { DenoRepoStore } from "./deno_store.ts";
import {
  DEFAULT_PACKAGE_VERSION,
  PACKAGE_FILE_NAMES,
  packageDirectoryName,
  type PackedContentPackage,
  packRepoSnapshot,
} from "./pack.ts";
import {
  CONTENT_ENVELOPE_EXTENSION,
  createContentEnvelope,
} from "./envelope.ts";
import { writeContentEnvelopeFile } from "./envelope_deno.ts";
import { encodeAlgodataFile } from "./snapshot.ts";
import {
  generatePackageKeyPair,
  type PackageSignature,
  SIGNATURE_FILE_NAME,
  signPackage,
} from "./signature.ts";
import { RepoError } from "./types.ts";

/** 默认 v2 源仓库目录（heurams-core/build/repo-cngk） */
export const DEFAULT_REPO_DIR = decodeURIComponent(
  new URL("../../../build/repo-cngk", import.meta.url).pathname,
);

/** 默认输出目录（heurams-core/build/packages） */
export const DEFAULT_OUT_DIR = decodeURIComponent(
  new URL("../../../build/packages", import.meta.url).pathname,
);

/** CLI 参数 */
export interface PackCliArgs {
  repo: string;
  out: string;
  /** 未指定时回退 manifest.version / {@link DEFAULT_PACKAGE_VERSION} */
  version?: string;
  force: boolean;
  includeState: boolean;
  /** Ed25519 私钥文件（base64url PKCS#8）；提供时写 signature.json */
  signKey?: string;
  /** 生成密钥对并打印，不打包 */
  keygen: boolean;
  /** 额外生成单文件 .heur envelope */
  envelope: boolean;
  help: boolean;
}

/** 写出的内容包文件 */
export interface WrittenPackageFile {
  name: string;
  bytes: number;
}

/** 参数错误（退出码 2，与运行时失败 1 区分） */
export class PackCliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PackCliUsageError";
  }
}

/** 写内容包选项 */
export interface WritePackageOptions {
  /** 目标目录已存在时是否覆盖（默认拒绝） */
  force?: boolean;
  /** 是否额外写 `algodata.seed.json`（可选初始状态，不属于内容） */
  includeState?: boolean;
}

/**
 * 把打包结果写到目标目录
 *
 * 目标目录已存在且未指定 `force` 时拒绝；写入是逐文件原子的；
 * 若本次新建了目录但写入中途失败，会尽量清掉新建目录，避免留下半个包。
 */
export async function writePackageDirectory(
  targetDirectory: string,
  packed: PackedContentPackage,
  options: WritePackageOptions = {},
): Promise<WrittenPackageFile[]> {
  const existed = await pathExists(targetDirectory);
  if (existed && options.force !== true) {
    throw new RepoError(
      `目标目录已存在: ${targetDirectory}（用 --force 覆盖）`,
    );
  }
  const created = !existed;

  const files: Array<{ name: string; bytes: Uint8Array }> = [
    { name: PACKAGE_FILE_NAMES.snapshot, bytes: packed.snapshotBytes },
    { name: PACKAGE_FILE_NAMES.meta, bytes: packed.metaBytes },
  ];
  if (options.includeState === true) {
    files.push({
      name: PACKAGE_FILE_NAMES.seed,
      bytes: encodeAlgodataFile(packed.sourceAlgodata),
    });
  }
  const plannedNames = new Set(files.map((file) => file.name));

  await Deno.mkdir(targetDirectory, { recursive: true });
  const written: WrittenPackageFile[] = [];
  try {
    // --force 覆盖时清掉本次不写的旧包文件（例如上次 --include-state 留下的 seed），
    // 保证目录内容与本次请求一致
    if (existed && options.force === true) {
      // 旧 signature.json 也清掉：签名由调用方在写完后按需补写
      for (
        const name of [
          ...Object.values(PACKAGE_FILE_NAMES),
          SIGNATURE_FILE_NAME,
        ]
      ) {
        if (plannedNames.has(name)) continue;
        await removeIfExists(joinPath(targetDirectory, name));
      }
    }
    for (const file of files) {
      await writeFileAtomic(joinPath(targetDirectory, file.name), file.bytes);
      written.push({ name: file.name, bytes: file.bytes.byteLength });
    }
    return written;
  } catch (error) {
    if (created) {
      try {
        await Deno.remove(targetDirectory, { recursive: true });
      } catch {
        // 清理失败不影响主错误
      }
    }
    throw error instanceof RepoError
      ? error
      : new RepoError(`写入内容包失败: ${targetDirectory}`, { cause: error });
  }
}

/**
 * CLI 主流程
 *
 * @returns 进程退出码：0 成功，1 打包失败，2 参数错误
 */
export async function main(argv: readonly string[]): Promise<number> {
  let args: PackCliArgs;
  try {
    args = parsePackArgs(argv);
  } catch (error) {
    if (error instanceof PackCliUsageError) {
      console.error(error.message);
      console.error("");
      console.error(usageText());
      return 2;
    }
    throw error;
  }

  if (args.help) {
    console.log(usageText());
    return 0;
  }

  if (args.keygen) {
    const keyPair = await generatePackageKeyPair();
    console.log("Ed25519 内容包密钥（请安全保存，私钥不要提交到仓库）：");
    console.log(`privateKey=${keyPair.privateKey}`);
    console.log(`publicKey=${keyPair.publicKey}`);
    return 0;
  }

  try {
    // 源仓库必须是 v2：DenoRepoStore.load 会按 v2 契约解析并校验内容指纹
    const snapshot = await new DenoRepoStore(args.repo).load();
    const packed = packRepoSnapshot(snapshot, { version: args.version });
    const targetDirectory = joinPath(
      args.out,
      packageDirectoryName(packed.meta),
    );
    const written = await writePackageDirectory(targetDirectory, packed, {
      force: args.force,
      includeState: args.includeState,
    });
    let signature: PackageSignature | undefined;
    if (args.signKey !== undefined) {
      const privateKey = (await Deno.readTextFile(args.signKey)).trim();
      signature = await signPackage(packed.meta.contentHash, privateKey);
      const signatureBytes = new TextEncoder().encode(
        `${JSON.stringify(signature, null, 2)}\n`,
      );
      await Deno.writeFile(
        joinPath(targetDirectory, SIGNATURE_FILE_NAME),
        signatureBytes,
      );
      written.push({
        name: SIGNATURE_FILE_NAME,
        bytes: signatureBytes.byteLength,
      });
    }

    let envelopePath: string | undefined;
    let envelopeBytes = 0;
    if (args.envelope) {
      const envelope = createContentEnvelope(
        packed.meta,
        packed.snapshot,
        signature,
      );
      envelopePath = joinPath(
        args.out,
        `${packageDirectoryName(packed.meta)}${CONTENT_ENVELOPE_EXTENSION}`,
      );
      envelopeBytes = await writeContentEnvelopeFile(envelopePath, envelope);
    }
    printReport(args, packed, targetDirectory, written, {
      path: envelopePath,
      bytes: envelopeBytes,
    });
    return 0;
  } catch (error) {
    console.error(
      `打包失败: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 1;
  }
}

/** 解析命令行参数（未知参数/缺值抛 {@link PackCliUsageError}） */
export function parsePackArgs(argv: readonly string[]): PackCliArgs {
  const args: PackCliArgs = {
    repo: DEFAULT_REPO_DIR,
    out: DEFAULT_OUT_DIR,
    force: false,
    includeState: false,
    keygen: false,
    envelope: false,
    help: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    switch (arg) {
      case "--repo":
        args.repo = requireValue(argv, ++index, arg);
        break;
      case "--out":
        args.out = requireValue(argv, ++index, arg);
        break;
      case "--version": {
        const version = requireValue(argv, ++index, arg);
        if (version.trim().length === 0) {
          throw new PackCliUsageError("--version 不能为空");
        }
        args.version = version;
        break;
      }
      case "--force":
        args.force = true;
        break;
      case "--include-state":
        args.includeState = true;
        break;
      case "--sign-key":
        args.signKey = requireValue(argv, ++index, arg);
        break;
      case "--keygen":
        args.keygen = true;
        break;
      case "--envelope":
        args.envelope = true;
        break;
      case "--help":
      case "-h":
        args.help = true;
        break;
      case "--":
        // `deno task repo:pack -- --out ...` 会把分隔符原样传给脚本，这里直接忽略
        break;
      default:
        throw new PackCliUsageError(`未知参数: ${arg}`);
    }
  }

  if (args.repo.trim().length === 0) {
    throw new PackCliUsageError("--repo 不能为空");
  }
  if (args.out.trim().length === 0) {
    throw new PackCliUsageError("--out 不能为空");
  }
  return args;
}

// ============================================================================
// 输出
// ============================================================================

/** 打印打包报告与下一步加载方式 */
function printReport(
  args: PackCliArgs,
  packed: PackedContentPackage,
  targetDirectory: string,
  written: readonly WrittenPackageFile[],
  envelope: { path?: string; bytes: number },
): void {
  const meta = packed.meta;
  console.log(`源仓库: ${args.repo}`);
  console.log(`内容包: ${targetDirectory}`);
  console.log(`  package: ${meta.package}`);
  console.log(`  version: ${meta.version}`);
  console.log(`  contentHash: ${meta.contentHash}`);
  console.log(`  formatVersion: ${meta.formatVersion}`);
  console.log("文件:");
  for (const file of written) {
    console.log(`  ${file.name}  ${file.bytes} B`);
  }
  if (envelope.path !== undefined) {
    console.log(`单文件内容包: ${envelope.path}`);
    console.log(`  ${envelope.bytes} B（${CONTENT_ENVELOPE_EXTENSION}，gzip）`);
  }
  if (args.includeState) {
    console.log(
      `  注意: ${PACKAGE_FILE_NAMES.seed} 是可选的初始用户状态，不属于内容包；只想分发内容时删掉它。`,
    );
  }
  console.log("");
  console.log("下一步:");
  console.log(
    `  - Deno: new DenoSnapshotRepoStore(${
      JSON.stringify(targetDirectory)
    }).load()`,
  );
  if (envelope.path !== undefined) {
    console.log(
      `  - 单文件: new DenoEnvelopeRepoStore(${
        JSON.stringify(envelope.path)
      }).load()`,
    );
  }
  console.log(
    "  - 浏览器: 读取 repo.snapshot.json 放进 OPFS snapshot 布局；algodata.json 作为用户状态",
  );
}

/** 帮助文本 */
function usageText(): string {
  return `仓库分发打包（内容包）

用法: deno run --allow-read --allow-write repo/pack_cli.ts [选项]

选项:
  --repo <dir>       v2 源仓库目录（默认 ${DEFAULT_REPO_DIR}）
  --out <dir>        输出目录（默认 ${DEFAULT_OUT_DIR}）
  --version <ver>    内容包版本（默认 manifest.version 或 ${DEFAULT_PACKAGE_VERSION}）
  --force            目标目录已存在时覆盖
  --include-state    额外写 ${PACKAGE_FILE_NAMES.seed}（可选初始状态，不属于内容包）
  --sign-key <文件>  用 Ed25519 私钥签名，写 signature.json
  --keygen           生成 Ed25519 密钥对并打印（不打包）
  --envelope         额外生成单文件 .heur envelope（gzip + 可选签名）
  -h, --help         显示帮助`;
}

// ============================================================================
// 参数 / 文件工具
// ============================================================================

function requireValue(
  argv: readonly string[],
  index: number,
  flag: string,
): string {
  const value = argv[index];
  if (value === undefined) {
    throw new PackCliUsageError(`${flag} 缺少值`);
  }
  return value;
}

function joinPath(directory: string, name: string): string {
  return directory.endsWith("/")
    ? `${directory}${name}`
    : `${directory}/${name}`;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw new RepoError(`无法检查目标路径: ${path}`, { cause: error });
  }
}

/** 删除文件（不存在则忽略；其他错误补上路径上下文） */
async function removeIfExists(path: string): Promise<void> {
  try {
    await Deno.remove(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return;
    throw new RepoError(`清理旧包文件失败: ${path}`, { cause: error });
  }
}

/** 同目录临时文件 + rename，单文件原子替换 */
async function writeFileAtomic(
  path: string,
  data: Uint8Array,
): Promise<void> {
  const temp = `${path}.tmp-${crypto.randomUUID()}`;
  try {
    await Deno.writeFile(temp, data);
    await Deno.rename(temp, path);
  } catch (error) {
    try {
      await Deno.remove(temp);
    } catch {
      // 清理失败不影响主错误
    }
    throw new RepoError(`写入文件失败: ${path}`, { cause: error });
  }
}

if (import.meta.main) {
  Deno.exit(await main(Deno.args));
}
