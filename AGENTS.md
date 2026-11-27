# heurams-core · Agent 工作指南

> 本仓是 HeurAMS 的确定性学习内核（Deno + TypeScript）：内容包 / 配置 / 选材 / 算法 / 会话机 / 谜题 IR / 判分 / 持久化 / 分发；编译为无 ES module 导出的单文件 JS 嵌入宿主。
> 本文件只写不变量、命令、红线与真相源路由，不写测试数 / HEAD / 完成度等瞬时事实；当前状态看 [README.md](README.md)、[tools/FEATURES.md](../tools/FEATURES.md) 与 `heur verify` 清单。
> 工作区约定与角色协议见 [根 AGENTS.md](../AGENTS.md)；heur 工具用法见 [tools/AGENTS.md](../tools/AGENTS.md)。

## 1. 三仓关系与产物

- **core（本仓）**：纯领域逻辑 + 参考前端；不依赖宿主运行时（Deno FS / DOM / Flutter 适配器都在边缘模块或宿主侧）。
- **KiriMemo（Flutter 客户端）**：`deno task bridge:build -- --release` → `build/kiri/heurams-core.js` → `KiriMemo/assets/core/heurams-core.js`；`build/packages/*/repo.snapshot.json` → `KiriMemo/assets/core/repo.snapshot.json`。
  **改内核 / 内容后必须**在工作区根跑 `./tools/heur repo sync-core`（内部调 `KiriMemo/tool/sync_core.sh`，会重建桥），跨仓资产必须 sha256 一致，否则 `heur doctor` 报不一致。
- **HeurCloud（Deno 服务）**：经 `heurcloud/vendor/heurams-core` 符号链接直接 import 本仓 `repo/` 数据层做信封 / 快照 / 材料解码（只当数据层，不跑学习状态）。
- **内容包**：`deno task repo:pack` → `build/packages/<package>-<version>-<hash>/`；单文件 `.heur`（gzip + 可选 Ed25519 签名）用于分享 / 离线导入。
- **`build/` 全是可再生产物**（已 gitignore）：不要手改、不要提交；新克隆先按第 2 节重新生成，否则 demo 缺静态资源。

## 2. 命令（cwd = `src/heurams`）

| 命令 | 用途 |
| --- | --- |
| `deno task test` | 全量测试（自带 `--allow-read --allow-write`；裸 `deno test` 会 skip 存储用例） |
| `deno task check` / `lint` / `fmt:check` | deno check / lint / fmt --check（CI 同此四项） |
| `deno task bridge:build [-- --release]` | 构建 `build/kiri/heurams-core.js`；release 默认不挂调试 API |
| `deno run -A bridge/verify_release.ts` | 断言调试 API 三种状态（release 关闭 / 显式开启 / dev 默认开启），即 verify 的 `bridge-release` |
| `deno task repo:pack [-- --envelope]` | 内容包目录 / 单文件 `.heur`；可 `--keygen` / `--sign-key` |
| `deno task repo -- <init\|lint\|inspect\|pack\|preview>` | 作者 CLI（见 [repo/AUTHORING.md](src/heurams/repo/AUTHORING.md)） |
| `deno task repo:review` | TUI 参考前端真实复习（`--auto` 为 smoke，`--all`、`--algorithm`） |
| `deno task web:demo` | 构建并启动 Web demo（`--showcase` 三型 showcase；`/lite` 为调试前端） |
| `deno task lispite:repl` / `repo:convert` / `web:build` | Lispite REPL / 经典仓库→v2 / 只构建 `build/web/*` |

工作区门禁：`./tools/heur verify --changed --json`（含 docs check、boundaries、codegen、`bridge-release`、test）；`./tools/heur check boundaries --json`；文档一致性 `./tools/heur docs check --scope core --json`。

## 3. 分层与边界

依赖方向（内 → 外）：`core`（JsonValue + 唯一 jsonCodec）← `models`（particles / algorithms）← `machine`（会话机）← `repo`；`puzzles` 建立在 `core` + `models` 之上，产出纯 JSON 的 Puzzle IR v1；`config` 是契约 / 校验层；`efficiency`、`web`、`bridge` 是 repo / 宿主边缘。

- `heur check boundaries` 的 core 规则（[tools/workspace.toml](../tools/workspace.toml)）：`machine ↛ repo/efficiency`、`models ↛ repo/machine`、`puzzles ↛ repo`、`core ↛ repo/machine`。
- 内核模块不得 import 宿主（Deno API / DOM / Flutter / dart）；时钟、随机、存储、模板引擎、算法 registry 全部注入。
- `repo` 是唯一碰文件 / OPFS / HTTP 的层；`web` / `bridge` / `puzzles/tui` 是参考前端与桥（宿主边缘）；`conformance/` 是跨前端集成测试层，不属于生产代码。
- **Lispite 沙箱**（内容模板 / Lisp 谜题都是不可信输入）：每次求值用一次性环境 `Lispite.runIsolated`，`define` / `set!` 不跨模板泄漏；内建过程与常量只读；预算是步数 / 墙钟 / 分配字节三类栈式硬上限；字符串 API 按 Unicode code point 计。Lisp 内没有 fs / net / eval 宿主能力，只能访问注入绑定。

## 4. 确定性与协议红线

- **JSON 只走 `core/json_codec`**：Infinity / NaN / -0 保真、`__proto__` 安全；仓库快照、algodata、会话快照、桥参数一律用它，禁止裸 `JSON.parse` / `JSON.stringify` 重编码。`algodata` 是唯一可变学习状态，内容与策略只读；contentHash 覆盖 manifest / typedef / schedule / payload / puzzles（不含 algodata），是仓库身份与存档命名空间。
- **桥产物必须字节确定**：同源码同参数重复构建 sha256 应一致；产物不得含 `export {`（无 ES module 导出，挂 `globalThis.HeurAMS`）；方法同步，参数与返回值都是 JSON 字符串。
- **协议唯一源是 [bridge/protocol_schema.ts](src/heurams/bridge/protocol_schema.ts)**：改方法 / 字段 / 错误码 / 描述都只改这里，再 `./tools/heur codegen` 同步 KiriMemo 的 `core_bridge_protocol.g.dart` 与 `docs/PROTOCOL.md`；破坏性变更必须升 `protocolVersion`，宿主不匹配必须拒绝加载。
- **sealRepo 契约**：宿主生成的内容（如日记条目集）只能调内核 `sealRepo(repoContentJson)` 校验并盖 contentHash，返回 `{snapshot, contentHash}`；algodata 与 contentHash 输入被忽略。禁止在客户端复制指纹规范化编码或 SHA-256。
- **prng / seed 确定性**：谜题随机从 `(seed, 题 id)` 派生（xmur3 + mulberry32），不依赖 `Math.random`；快照冻结当前题面 + seed，恢复 / 重建不换题、不重新随机。
- **题面语义版本**：`PuzzleInstance.materializerVersion` 表示同一 IR 形状下的物化语义；语义变化才 +1，旧冻结题面由 core 按 `(seed, 题 id)` 确定性重建——宿主不得自造本地 bank 版本号。
- **conformance fixture**：[conformance/README.md](src/heurams/conformance/README.md) 的 `fixtures/*.json` 由真实物化管线生成、测试每次重生成比对；TUI / Web / KiriMemo 用同一批 fixture 断言 interaction + outcome。当前只覆盖 cloze（含 materials），不要宣称覆盖 recognition / mcq。

## 5. 真相在哪

| 想知道 | 看 |
| --- | --- |
| 能力状态（verified / experimental / gap） | [tools/FEATURES.md](../tools/FEATURES.md)（由 `heur docs generate` 从 `features.toml` 生成，别手改） |
| 未决问题 / 待决设计 | [tools/issues.json](../tools/issues.json) 与 `./tools/heur issues list` |
| 已接受的决策 | [tools/docs/decisions/README.md](../tools/docs/decisions/README.md)（ADR） |
| 内核模块契约 | `src/heurams/*/README.md`；仓库格式 [repo/FORMAT.md](src/heurams/repo/FORMAT.md)；作者 CLI [repo/AUTHORING.md](src/heurams/repo/AUTHORING.md) |
| 历史交接 / 深读 | [docs/handover/2026-11-14-handover.md](docs/handover/2026-11-14-handover.md)（历史快照，原交接文档）与 `docs/handover/01…05` 模块报告 |
| 当前实现状态 | [README.md](README.md) 的「当前能力 / 已知边界」+ `./tools/heur verify --changed` |

## 6. 常见坑

- **cwd 是 `src/heurams`**：`deno task` 只在 `src/heurams/deno.json` 定义，仓库根没有 task。
- **中文路径 + shell 引号**：工作区路径含中文；脚本参数逐层加引号，不要手拼 URL；file URL 用 `fromFileUrl`，不要裸 `decodeURIComponent(new URL(...).pathname)`（Windows 会坏）。
- **build/ 与 assets 同步**：先 `repo:pack` → `bridge:build` → `heur repo sync-core`；只构建不 pack 会让快照缺失或不一致。CI 跑 check / lint / fmt / test，并构建 bridge / web 产物上传 artifact（自建 Gitea runner）；产物校验仍靠 `heur verify` 的 `bridge-release` 与 `heur doctor`。
- **测试约定**：测试与被测模块同目录、命名 `*_test.ts`；存储 / 会话用例需要 `--allow-read --allow-write`；确定性用例不能依赖 `Math.random` 或当前时间。
- **JSON 混用**：持久化 / 跨端通道直接用 `JSON.parse` 会丢 Infinity / NaN / -0 并改键序；统一走 codec。
- **TODO 格式**：`TODO(owner, YYYY-MM-DD, issue)`；裸 TODO / FIXME 被 `heur check shape` 与 pre-commit 拦。
- **新增 IR 原语**：同步 `ir.ts` 联合类型 + `VIEW_NODE_TYPES` + `assertViewNode` + capabilities 收集 + TUI + Web（含 lite）+ KiriMemo 渲染器 + README，漏一处 capabilities 断言就失败。
- **调试 API**：`debugEval` / `lispiteEval` / `lispiteReset` 是攻击面，release 默认不挂载；只在宿主显式门控时开启，不要暴露给不可信内容或远端输入。
- **快照兼容**：新增快照字段要么可选且兼容旧快照，要么升 `formatVersion`；恢复路径要覆盖旧快照缺字段。

## 7. 阅读顺序

本文件 → [README.md](README.md) → [Lispite](src/heurams/lispite/README.md) / [puzzles](src/heurams/puzzles/README.md) / [conformance](src/heurams/conformance/README.md) / [bridge](src/heurams/bridge/README.md) / [web](src/heurams/web/README.md) → `machine/`、`puzzles/`、`repo/` 源码 → [docs/handover/2026-11-14-handover.md](docs/handover/2026-11-14-handover.md)（历史，注意日期）→ `docs/handover/01…05`（历史深读）。
