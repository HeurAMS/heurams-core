# 04 · 接口与 Web 层交接报告（bridge / web / main / 构建 / CI）


> ⚠️ 历史快照（2026-11-14 前后）：本文的 HEAD/测试数/行为可能已变化；当前状态以 README.md、AGENTS.md 与 tools/features.toml 为准。

> 读者：接手 HeurAMS Core 的 Lead 与后续开发者。
> 范围：`src/heurams/bridge/`、`src/heurams/web/`、`src/heurams/main.ts`、`src/heurams/main_test.ts`、`build/web` 与 `build/kiri/heurams-core.js` 的生成方式、CI、各 README。
> 方法：逐个 read 全部文件（长文件不分段跳过），交叉 grep 引用；用临时探针 `/tmp/probe*.ts` 验证过桥的运行时行为（未修改仓库，git status 干净）。
> 证据格式：`file:line`。真正未实测的内容标注「未验证」。

---

## 0. 一句话职责

**bridge/ 把整个内核编译成挂到 `globalThis.HeurAMS` 的同步 JSON 协议单文件 JS，供 Flutter/QuickJS 宿主（KiriMemo）使用；web/ 是同一套 Puzzle IR 的浏览器参考前端 + Deno HTTP demo 服务端；main.ts 是 Web demo 的 CLI 入口；构建脚本分别产出 `build/kiri/heurams-core.js` 与 `build/web/*`。**

---

## 1. 当前状态快照

- 最新提交：`4ae4d87 feat(core): cloze 词库只保留答案并暴露阶段进度`（2026-11-14 21:28）。
- 工作树：干净；`build/` 全部被 `.gitignore:3` 忽略，产物不入库。
- 工具链实测：Deno 2.9.8；`deno task check` / `lint` / `fmt:check` 均 exit 0（2026-11-14 实测）。
- 全量测试实测：`deno task test` → `ok | 545 passed | 0 failed (4s)`；注意根 `README.md:175` 仍写「539 个测试」，已过期。
- 构建产物时间戳：
  - `build/kiri/heurams-core.js` 270065 B，2026-11-14 21:25:48，晚于 `src/heurams/bridge/main.ts` 的 21:25:19，且包含最新 `stageName/stagePosition/stageTotal`，**当前是新的**。
  - `build/web/app.js` 52058 B，2026-11-12 23:37，晚于 `app.ts/model.ts/renderer.ts`（01:24）；`index/styles/lite` 与源码逐字节相同（cmp 实测 SAME）。
- 跨仓同步：`KiriMemo/assets/core/{heurams-core.js,repo.snapshot.json,config.json}` 同为 2026-11-14 21:25，与桥产物一致；KiriMemo 已读取新的 `stage*` 字段（`KiriMemo/lib/core/core_models.dart:93-124`、`lib/pages/core_study_page.dart:579-587`）。

---

## 2. 文件清单与作用

### 2.1 `src/heurams/bridge/`（合计约 1843 行）

| 文件 | 行数 | 作用 |
| --- | ---: | --- |
| `bridge/main.ts` | 839 | QuickJS/Flutter 内核桥入口。把同步 API 挂到 `globalThis.HeurAMS`，不导出任何 ES module 符号（`bridge/main.ts:762-839`）。含 plan/overview 只读路径、createSession/state/submit/debugRate/snapshot/resetSession/dispose 会话路径、lispiteEval/lispiteReset/debugEval 调试路径。 |
| `bridge/polyfills.ts` | 289 | QuickJS 缺口的 Web/ES 标准 polyfill：TextEncoder/TextDecoder/structuredClone、String.replaceAll/padStart/padEnd、Array.at/flat/flatMap/findLast、Object.fromEntries/hasOwn。只在原生缺失时安装（`bridge/polyfills.ts:17,58,142,175-288`）。 |
| `bridge/build.ts` | 88 | 构建脚本：deno bundle --platform browser --packages bundle 打包 main.ts → 默认 `build/kiri/heurams-core.js`；构建后检查产物不含 `export {`（`bridge/build.ts:47-73`）。 |
| `bridge/bridge_test.ts` | 513 | 桥集成测试：直接 import main.ts 的副作用，用合成 v2 快照测 11 个场景。 |
| `bridge/README.md` | 114 | 协议 v1 文档、宿主契约、错误码、安全边界。**已部分过期**（见 §8）。 |

### 2.2 `src/heurams/web/`（合计约 5550 行，含 CSS/HTML）

| 文件 | 行数 | 作用 |
| --- | ---: | --- |
| `web/protocol.ts` | 74 | 浏览器与 Deno 服务端共享的纯类型/常量：WebProgress、WebPuzzleState、WebInteractionResponse、WebSessionController、WEB_API 路径、debug rate 请求/响应类型。 |
| `web/server.ts` | 176 | HTTP 层：createWebHandler({controller, assets}) 路由 /api/state、/api/interaction、/api/reset、/api/debug/rate 与静态资源；loadWebAssets(dir) 从目录读 6 个已知资源；assertWebAssets 存在但**无调用方**。 |
| `web/repo_controller.ts` | 187 | 真实复习 controller：打开 v2 源目录/内容包 → atomsFromRepo → selectAtoms → LearningMachine；可选 SessionStore 跨进程恢复；实现 state/submit/reset/debugRate。 |
| `web/showcase_controller.ts` | 145 | 三种 legacy 题（Recognition/FillBlank/SelectMeaning）一次性 showcase；直接 materializePuzzle + gradePuzzle，不走 machine。 |
| `web/repo_store.ts` | 35 | 按目录内容自动选 DenoRepoStore（有 manifest.toml）或 DenoSnapshotRepoStore（有 repo.snapshot.json），两者都没有时报清晰错误。 |
| `web/build.ts` | 77 | 浏览器产物构建：deno bundle app.ts → `build/web/app.js`，并复制 index.html/styles.css/lite.html。 |
| `web/app.ts` | 471 | 浏览器入口/状态机：加载 state → 渲染题 → 提交 → 反馈 → 下一题/完成 → 重置；只依赖 fetch + IR。 |
| `web/renderer.ts` | 778 | IR ViewNode → DOM 渲染器（16 种原语、未知节点降级）、交互收集、反馈卡片、键盘/IME、busy/禁用。 |
| `web/model.ts` | 609 | 纯逻辑层：控件遍历、buildInteraction、buildFeedback、进度/完成文案、服务端 JSON 运行期校验；无 DOM。 |
| `web/renderer_test.ts` | 736 | model.ts 的 21 个纯逻辑测试（无 DOM）。 |
| `web/index.html` | 92 | 完整前端骨架（模块脚本 ./app.js）。 |
| `web/lite.html` | 987 | 无构建步骤的单文件调试前端：左侧精简 IR 渲染，右侧调试侧栏 + quick pass/fail/填充答案/复制 IR。 |
| `web/styles.css` | 1228 | 纯 CSS：深色模式、响应式、CJK 字体、减少动效、全部 hw-* 语义类。 |
| `web/README.md` | 97 | Web 渲染器结构/运行/API/交互约定/已验证/已知边界。**API 表缺 debug rate，E2E 声明无脚本可复现**（见 §8）。 |

### 2.3 根入口 / 构建 / CI

| 文件 | 行数 | 作用 |
| --- | ---: | --- |
| `src/heurams/main.ts` | 220 | Web demo CLI：解析 --port/--host/--repo/--assets/--limit/--all/--config/--algorithm/--session-dir/--showcase；loadDemoConfig + controller + createWebHandler + Deno.serve。 |
| `src/heurams/main_test.ts` | 193 | HTTP 层测试：fake controller + 内存 assets，6 个测试（路由、协议形状、static）。不启动 server、不依赖浏览器。 |
| `src/heurams/deno.json` | 31 | tasks：test/check/lint/fmt:check/web:build/web:demo/bridge:build/repo:*。web:demo = web:build && deno run main.ts（`deno.json:9-10`）。 |
| `.github/workflows/ci.yml` | 22 | CI 仅 check/lint/fmt:check/test（`ci.yml:15-22`）；**不构建 web/bridge 产物，也不跑浏览器测试**。 |
| `README.md`（根） | 188 | 项目总览/数据流/命令/能力/已知边界。 |
| `build/web/*` | — | app.js 52058 B、index.html 3283 B、lite.html 30356 B、styles.css 24285 B；由 deno task web:build 生成，gitignore。 |
| `build/kiri/heurams-core.js` | — | 270065 B，由 deno task bridge:build 生成，gitignore；KiriMemo 通过 tool/sync_core.sh 同步为 assets/core/heurams-core.js。 |

---

## 3. 关键类型 / 接口 / 函数与调用关系

### 3.1 桥协议 v1（`bridge/main.ts`）

所有方法**同步**，参数/返回值都是 JSON **字符串**，统一 envelope（`bridge/main.ts:10-12,205-229`）：

```text
// 成功
'{"ok":true,"data":...}'
// 失败
'{"ok":false,"error":{"code":"...","message":"..."}}'
```

挂在 `globalThis.HeurAMS` 的成员（`bridge/main.ts:762-837`）：

```ts
interface HeurAMS {
  protocolVersion: 1;
  version: string;            // 当前 "0.1.0"（bridge/main.ts:84,764）
  core: "heurams-core";
  plan(repoJson, configJson?, algodataJson?): string;
  overview(repoJson, configJson?, algodataJson?, limit?): string;
  lispiteEval(source): string; // {output} 或 error；持久 Lispite REPL
  lispiteReset(): string;      // {reset:true}
  debugEval(source): string;   // {value,type}；间接 eval
  createSession(repoJson, configJson?, sessionJson?, algodataJson?, seed?): string;
  state(handle): string;
  submit(handle, interactionJson): string;
  debugRate(handle, rating): string;
  snapshot(handle): string;
  resetSession(handle): string;
  dispose(handle): string;
  encodeRepo(snapshotJson): string; // 重新规范化快照；README/测试均未覆盖
}
```

返回 data 形状：

```ts
// createSession（bridge/main.ts:654-659）
{ handle, protocolVersion, state, plan }
// state（bridge/main.ts:596-611）
{
  instance: PuzzleInstance|null, finished: boolean, atom: string|null,
  phase: string,                 // processionName ?? machine.state
  stage: string,                 // router 原始状态（recognition/final_review/...）
  stageName: string|null,        // 当前 procession 显示名
  stagePosition: number,         // procession.cursor（0 起）
  stageTotal: number,            // procession.totalLength（回忆失败会增长）
  puzzleIndex: number, puzzleCount: number,
  plan: CorePlan
}
// plan（bridge/main.ts:364-379）
{ algorithm, scheduledNew, totalItems, activatedItems, freshItems,
  dueItems, newItems, selectedItems }
// overview（bridge/main.ts:580-593）
{ plan, stats:{totalItems,activatedItems,dueItems,freshItems,learnedItems,reviewCount},
  algorithms: string[], entries: Array<{ident,text,state,nextDate,intervalDays,note,translation}>,
  load: Array<{dayOffset,due,newItems}> /* 固定 14 天 */ }
// submit（bridge/main.ts:705-711）
{ outcome, state, algodata: string /* jsonCodec 文本 */ }
// debugRate（bridge/main.ts:719-725）
{ rating, state, algodata }
// snapshot（bridge/main.ts:738-742）
{ session: string /* jsonCodec 文本 */, algodata: string }
// resetSession（bridge/main.ts:754-758）
{ handle, state, plan }
// dispose → { disposed:true }
```

错误码实际出现在代码里的：BAD_CONFIG（`main.ts:239,244`）、BAD_REPO（`261`）、BAD_SESSION（`422`）、BAD_ALGODATA（`284`）、BAD_INTERACTION（`697`）、NO_SESSION（`620`）、BAD_RATING（`686`）、JS_EVAL_ERROR（`131`）、LISP_ERROR（`191`）、LISP_REPL_COMMAND（`176`）、兜底 CORE_ERROR（`219`）。**SESSION_ATOM_MISSING 只在 `bridge/README.md:103` 里出现，代码从不抛出**（见 §8）。

### 3.2 桥内部调用图（同步）

```text
plan ──► loadRepoInputs ──► parseConfig(231) + decodeSnapshot(252, verify=false)
       └► prepareSummary(348) ──► summarizeRepo(40) + selectAtoms + planFromSelection
overview ─► loadRepoInputs ─► assemble(330) [atomsFromRepo 全量展开 + selectAtoms + plan]
          └► reviewCountOf/overviewEntryOf + load 14 天 + entries.slice(0, limit)

createSession(625)
  ├ parseConfig + decodeSnapshot(verify=false)
  ├ algodata 非空时注入 repo.algodata 并 assertRepoSnapshot(repo)（默认会重算 contentHash，303）
  ├ prepareSummary（轻量摘要，640）
  ├ startSession(389)：materializeAtoms(selected idents) + LearningMachine.create
  │   或 restoreSession(410)：jsonCodec.decode → assertStoredSession → assertRepoIdentity
  │                            → materializeAtoms(stored.atomIdents) → LearningMachine.fromSnapshot
  └ sessions.set(handle) + stateOf(597)

state ─► requireSession + stateOf
submit ─► requireSession + jsonCodec.decode(interaction) + machine.reportInteraction
         + planFromSummaries(381) + stateOf + jsonCodec.encode(repo.algodata)
debugRate ─► validateRating(681) + machine.report + planFromSummaries + stateOf + algodata
snapshot ─► machine.snapshot + createStoredSession + jsonCodec.encode(session/algodata)
resetSession ─► prepareSummary + startSession + plan
```

LearningMachine.reportInteraction 内部：gradePuzzle 权威判分 → report(outcome.rating) → rating ≥ 4 前进否则重做（`machine/machine.ts:15,56,298-348`）。

### 3.3 Web 协议 / 服务端 / controller

```ts
// web/protocol.ts
interface WebProgress { atom: string|null; phase: string; puzzleIndex: number; puzzleCount: number }
interface WebPuzzleState { instance: PuzzleInstance|null; title: string; finished: boolean; progress: WebProgress }
interface WebInteractionResponse { outcome: PuzzleOutcome; state: WebPuzzleState }
interface WebSessionController {
  state(): WebPuzzleState;
  submit(interaction: PuzzleInteraction): Promise<WebInteractionResponse>;
  reset(): Promise<WebPuzzleState>;
  debugRate?(rating: Rating): Promise<WebPuzzleState>; // 可选，未实现 → 501
}
const WEB_API = { state:"/api/state", interaction:"/api/interaction",
                  reset:"/api/reset", debugRate:"/api/debug/rate" };
```

createWebHandler（`web/server.ts:34-101`）的分发顺序：四个 API 路径 → GET 静态资源 → catch 全部异常转 500 → 404。loadWebAssets 读取 /、/index.html、/app.js、/styles.css、/lite、/lite.html（`server.ts:110-132`）。

createRepoController（`web/repo_controller.ts:57-118`）：
- 组装参数 assembly（algorithm/clock/expander/puzzleDefaults/random）；
- 有 sessionStore 时先 restoreRepoSessionState，失败/无存档则 startFresh；
- submit → machine.reportInteraction → saveRepoSessionState（**用 collectAlgodata(atoms) 回写，路径正确**，`repo/session.ts:148-161`）；
- reset 清 SessionStore 后重开；debugRate 直接 machine.report。

createShowcaseController（`web/showcase_controller.ts:50-125`）：取第一个 atom、物化三题；submit 逐题 gradePuzzle 并 index++；debugRate(rating) 仅 rating ≥ ADVANCE_RATING（=4）才前进（`showcase_controller.ts:117-123`, `machine/machine.ts:56`）。

### 3.4 浏览器前端（model / renderer / app）

```ts
// web/model.ts
collectWidgets(view, {phase?, revealOverride?}): WidgetSpec[]
resolveRevealOpen(node, options): boolean     // override > after-submit > auto > manual
buildInteraction(instance, draft): {ok:true, interaction} | {ok:false, error}
hasSubmitButton(view): boolean
buildFeedback(instance, interaction, outcome): FeedbackModel
buildProgressText(progress): string
buildFinishedMessage(progress): string
parseWebPuzzleState(value): WebPuzzleState    // 运行期校验（含 assertPuzzleInstance）
parseInteractionResponse(value): WebInteractionResponse

// web/renderer.ts
renderPuzzle(container, instance, {onSubmit, onReset?}): PuzzleRenderer
interface PuzzleRenderer { getInteraction; showOutcome; clearFeedback; showWarning;
                           clearWarning; setBusy; focusFirst; destroy }

// web/app.ts
class WebApp { start(); #loadState(); #applyState(); #renderInstance();
               #submit(); #goNext(); #resetCurrentPuzzle(); #resetSession(); ... }
```

前端状态机（`web/app.ts:10-16,171-449`）：
加载 → 作答中 →(提交)→ 已反馈 →(下一题)→ 下一题；最后一题后「查看完成情况」进入完成页；完成页「重新开始」→ POST /api/reset；IR 的 reset 只重渲染当前题（不重置整轮）。

### 3.5 main.ts CLI

parseArgs（`main.ts:111-179`）→ loadDemoConfig → 可选 DenoSessionStore → loadWebAssets（失败给出 deno task web:build 提示，`main.ts:58-71`）→ createShowcaseController 或 createRepoController → createWebHandler → Deno.serve → 打印 URL/仓库/配置/模式（`main.ts:87-107`）。

默认值：port=8787、hostname=127.0.0.1、repo=build/repo-cngk、assets=build/web（`main.ts:22-27,112-121`）。

### 3.6 构建与产物生成

```text
deno task web:build  (deno run --allow-read --allow-write --allow-run web/build.ts)
  └ deno bundle --platform browser --packages bundle -o build/web/app.js web/app.ts
  └ copy index.html / styles.css / lite.html → build/web/

deno task bridge:build (deno run --allow-read --allow-write --allow-run bridge/build.ts)
  └ deno bundle --platform browser --packages bundle -o build/kiri/heurams-core.js bridge/main.ts
  └ 检查产物无 /^\s*export\s*\{/m，否则失败

deno task web:demo = web:build && deno run --allow-read --allow-write --allow-net main.ts
```

KiriMemo 侧 tool/sync_core.sh 调 bridge:build -- --out assets/core/heurams-core.js，并把最新 build/packages/*/repo.snapshot.json 与生成的 config.json 复制到 assets（外部文件，不在本仓）。

---

## 4. 数据流与状态变化

### 4.1 桥：建会话

输入：repoJson（内容快照文本）、可选 config JSON、可选 session JSON、可选 algodata JSON、可选 seed。
处理：
1. parseConfig 严格校验配置（`bridge/main.ts:231-250`）；
2. decodeRepoSnapshotText(repoJson, {verifyContentHash:false})（`252-267`）——移动端信任随包资产，**跳过全量 SHA-256**；
3. 有 algodata 时覆盖 repo.algodata 并 assertRepoSnapshot(repo)（`292-306` 与 `635-638`）；
4. prepareSummary：summarizeRepo 只建 Electron 摘要（不展开内容），再 selectAtoms，得到 plan（`347-362`, `efficiency/mod.ts:40-58`）；
5. startSession：只对选中的 ident materializeAtoms，然后 LearningMachine.create（`389-408`, `efficiency/mod.ts:72-112`）；
6. 存档句柄：sessions.set("hN", running)，返回 state 与 plan（`646-659`）。

### 4.2 桥：提交 / 调试评分 / 快照 / 恢复

- submit(handle, interactionJson)：JSON 解码 interaction → machine.reportInteraction（判分 + 推进/重做 + 必要时切下一原子）→ 用 planFromSummaries 重算 plan → 返回 outcome/state/algodata（`691-712`）。
- debugRate(handle, 0..5)：绕过题面直接 machine.report(rating) → 重算 plan → 返回（`714-726`）。
- snapshot：machine.snapshot() + atomIdents 组成 StoredSession，用 jsonCodec 编码成文本；algodata 同样用 jsonCodec 编码（`728-743`）。**Infinity/NaN 可保真，宿主必须原样存取字符串**（`bridge/README.md:71-72`）。
- restore（`410-445`）：jsonCodec.decode → assertStoredSession → assertRepoIdentity（校验 machine.repoContentHash === repo.contentHash）→ 只物化存档里的 atomIdents → LearningMachine.fromSnapshot。
- resetSession：保留 repo/config，重新 prepareSummary + startSession（`745-759`）。

### 4.3 桥：plan / overview 只读路径

- plan：prepareSummary(...).plan，不展开内容（`447-449`, `347-362`）。
- overview：loadRepoInputs → assemble → **全量 atomsFromRepo** 后生成 stats/entries/load（`545-594`）。
  - stats/load 永远基于全部 atoms；entries 只受 limit 截断，默认 500（`451-452,489-501,575-578`）；
  - nextDate 的 Infinity/NaN/负数统一转 null，intervalDays=clamp(nextDate-today,0..)（`484-487,521-527`）；
  - 负荷图固定 14 天，nextDate 落在过去的全部计入 day 0（`557-573`）；
  - reviewCount 依次尝试 real_rept → reps → rept，缺失兜底 0（`456-482`）。

### 4.4 Web：HTTP + 前端

```text
浏览器 GET /api/state
  → server.ts json(controller.state())
  → app.ts parseWebPuzzleState（IR 校验）→ #applyState → renderPuzzle
用户作答 → renderer.getInteraction → model.buildInteraction → POST /api/interaction
  → controller.submit → machine.reportInteraction（服务端权威判分）
  → {outcome, state} → app 存 pendingState + renderer.showOutcome（禁用控件、展开 after-submit）
点「下一题」→ #applyState(pendingState) → 下一题或完成页
完成页「重新开始」→ POST /api/reset → controller.reset() → 新 WebPuzzleState
```

Web 端只传 IR 与 PuzzleInteraction；浏览器不执行 Lisp、不拿 repo/algodata（`web/protocol.ts:1-6`, `web/README.md:52-54`）。

repo_controller 持久化路径：submit/debugRate/reset 后调 saveRepoSessionState(store, sessionStore, session)（`web/repo_controller.ts:90-116`），该函数先 store.saveAlgodata 再 sessionStore.save（`repo/session.ts:148-155`），algodata 来自 collectSessionAlgodata/collectAlgodata(atoms)（`repo/session.ts:119-121`, `repo/assemble.ts:68-73`）——**这是正确写法，可作为修桥 bug 的参考**。

### 4.5 构建产物数据流

- web/app.ts + model.ts + renderer.ts + protocol.ts → build/web/app.js；index.html/styles.css/lite.html 原样复制。
- bridge/main.ts + polyfills.ts + core 模块 → build/kiri/heurams-core.js；KiriMemo assets/core 是它的副本。
- 二者均被 `.gitignore:3` 忽略；新克隆必须自己 deno task web:build / bridge:build，否则 main.ts 启动会报「加载 Web 静态资源失败」（`main.ts:58-71`）。

---

## 5. 重要不变量 / 约定 / 坑

1. **桥不能有 ES module export**：bridge/main.ts 只通过副作用挂全局；`bridge/build.ts:69-72` 会拒绝含 export { 的产物。加任何顶层 export 都会让 QuickJS eval 路径失效。
2. **polyfills 必须最先 import**：`bridge/main.ts:25` 是第一行 import；模块顶层 new TextEncoder()（`main.ts:91-92`）依赖它已安装。
3. **桥 API 必须保持同步**：KiriMemo native 用 _evaluate('HeurAMS.xxx(...)') 同步拿字符串（`KiriMemo/lib/core/core_bridge_native.dart:165-281`）；若改成 async/Promise，宿主协议直接破。
4. **所有跨语言数据是 JSON 字符串**，不是对象；session/algodata 用 core/json_codec 文本（可保真 Infinity/NaN），**宿主不得 JSON.parse 后重编码**（`bridge/README.md:71-72`, `KiriMemo/.../CORE_INTEGRATION.md:156` 附近）。
5. **会话对象只在同一 JS 运行时有效**：sessions 是进程内 Map，handle 形如 h1，不跨进程/重启（`bridge/main.ts:107,613-623`）；宿主重启必须 createSession(..., sessionJson, algodataJson)。
6. **仓库身份 = contentHash**：machine 快照记录 repoContentHash，恢复时 assertRepoIdentity 做全等比较（`repo/session.ts:101-117`）；algodata 不含 contentHash，宿主必须按 contentHash 分命名空间（KiriMemo 已这么做）。
7. **IR 校验是双边的**：服务端生成 PuzzleInstance，浏览器 parseWebPuzzleState 会 assertPuzzleInstance（`web/model.ts:502-510`, `puzzles/ir.ts:324-377`），IR 版本升级会直接报错；序列化前 capabilities 必须与 view 完全一致。
8. **puzzleIndex 是 0-based**；buildProgressText/app 顶部都会 +1 并 clamp（`web/model.ts:459-464`, `web/app.ts:349-360`）。stagePosition 是 procession.cursor（已处理到第几个，0 起），stageTotal 会因回忆失败 append 增长（`machine/machine.ts:79-90,280-290`）。
9. **reveal 语义**：manual 默认折叠、auto 默认展开、after-submit 只在反馈阶段展开；buildInteraction 用 revealOverride:true 收集折叠区控件，hasSubmitButton 也搜索折叠区（`web/model.ts:91-104,235-302`）。
10. **自评题的特殊约定**：视图没有 submit 按钮时（legacy recognition），点击 0–5 立即提交（`renderer.ts:182-186,374-383`）；有 self-rate 控件但未选择时给中文提示而不是倒底 rating（`web/model.ts:244-251`）；无 self-rate 控件时倒底 rating 0（`web/model.ts:247-250`）。
11. **布局容器顺序 = DOM 焦点顺序**：collectWidgets 的遍历顺序即控件/焦点顺序（`web/model.ts:5-7,112-187`）；slot 在视图内应唯一——renderer 用 Map<slot, control>，重复 slot 会静默覆盖，widgetsBySlot 以首次为准（`web/renderer.ts:169-177`, `web/model.ts:383-393`）。
12. **浏览器 bundle 不能 import Deno API**：web/app.ts/renderer.ts/model.ts/protocol.ts 都没有 Deno 依赖；web/build.ts 只打包 app.ts。往这些文件加 Deno.* 会打包失败或运行时报错。
13. **web:demo 每次都先构建**：改前端后直接刷新页面不会生效，需重跑 web:build（或整个 demo）；浏览器可能缓存 app.js（未加 cache header，必要时硬刷新）。
14. **build/ 全产物 gitignore**：评测/交接环境若没有 build，README 的 web:demo 才可一步构建；单独跑 main.ts 会因 assets 缺失退出（`main.ts:58-71`）。
15. **debug 接口是真实存在的攻击面**：/api/debug/rate 可绕过题面直接上报 rating（`web/server.ts:65-84`）；桥的 debugEval 可 eval 任意 JS、lispiteEval 可执行任意 Lisp。二者仅供调试，生产宿主必须门控/删除。
16. **plan 与 overview.plan 的数据源不同**：plan 走摘要层（不展开内容），overview 走全量 assemble。改选材/统计逻辑时两处要同步，否则数字会对不上（`bridge/main.ts:348-362` vs `545-594`）。
17. **overview.entries 顺序 = payload 顺序**，不是 due-first；limit 只截断 entries，不影响 stats/load（`bridge/main.ts:575-578`, `bridge/README.md:89-93`）。
18. **api/* 的错误状态码约定不严格**：空 body/坏 JSON 会走 catch 返回 500（`web/server.ts:94-97,158-162`），测试也把 500 固化了（`main_test.ts:172-178`）；只有形状校验失败才 400。改错误码会影响现有测试。

---

## 6. 与其它模块的依赖边界

### 6.1 bridge 依赖（全部只读调用 core）

| 依赖 | 用途 | 证据 |
| --- | --- | --- |
| core/mod.ts（jsonCodec, decodeText, isJsonObject） | JSON 编解码、algodata/session 保真 | `bridge/main.ts:26-32` |
| config/mod.ts | LearningConfig/默认值/严格解析/选材派生 | `bridge/main.ts:33-38,231-250,318-320` |
| machine/mod.ts + machine/selection.ts + machine/session_store.ts | LearningMachine、selectAtoms、StoredSession 校验 | `bridge/main.ts:39-49` |
| models/particles/mod.ts | Atom/Clock/Rating/createLispiteExpander | `bridge/main.ts:51-56` |
| models/algorithms/mod.ts | 默认算法 registry | `bridge/main.ts:50,310,590` |
| puzzles/library.ts / puzzles/rng.ts | 谜题库、seed | `bridge/main.ts:57,65` |
| lispite/* | lispiteEval 持久 REPL、budget | `bridge/main.ts:58-64,111-193` |
| efficiency/mod.ts | summarizeRepo/materializeAtoms 轻量路径 | `bridge/main.ts:67-71,347-408` |
| repo/assemble.ts | atomsFromRepo（overview 全量） | `bridge/main.ts:66` |
| repo/snapshot.ts | decodeRepoSnapshotText/encodeRepoSnapshot/assertRepoSnapshot | `bridge/main.ts:72-78` |
| repo/session.ts | assertRepoIdentity | `bridge/main.ts:76` |

反向边界：bridge **不依赖 Deno API、fs、network**（`bridge/main.ts:21`）；main.ts 不 import bridge。

### 6.2 web 依赖

- 服务端 controller 复用 repo/*、machine/*、puzzles/*、config/*；浏览器侧只 import puzzles/ir.ts 类型 + models/particles/types.ts 的 Rating + 本地 protocol.ts。
- main.ts 依赖 repo/demo_config.ts、repo/session_store_deno.ts、web/{server,repo_controller,showcase_controller}.ts（`main.ts:16-20`）。
- 测试：main_test.ts 只依赖 web/server.ts、web/protocol.ts、puzzles/ir.ts（不碰 repo/Deno.serve）。

### 6.3 下游

- **KiriMemo/Flutter**：assets/core/heurams-core.js + repo.snapshot.json + config.json；Dart 侧 CoreBridge 抽象，native 走 flutter_js、web 走 dart:js_interop；协议版本必须 ==1，HeurAMS.version 作为展示版本（`KiriMemo/lib/core/core_bridge_native.dart:109-125`, `core_bridge_web.dart:25-42,99-118`）。
- **CI**：ci.yml 只验证 TS/测试；构建产物与浏览器行为靠人工（`web/README.md:83-88`）。
- **其它消费方**：repo:review TUI、repo:pack/envelope 等不直接依赖 web/bridge，但共享 repo/session 与 machines。

---

## 7. 测试覆盖情况

### 7.1 已有测试（实测全绿）

| 测试文件 | 数量 | 覆盖内容 |
| --- | ---: | --- |
| `src/heurams/bridge/bridge_test.ts` | 11 | version；plan 选材统计；create→submit→snapshot→restore；错误 envelope（BAD_CONFIG/BAD_REPO）；reset 保持 handle；overview plan/stats/load；entries 顺序/字段/limit 不影响 stats；Infinity→null 且输出 JSON 可序列化；无效 config/repo/algodata 错误码；Lispite REPL 持久环境+reset+LISP_ERROR；debugEval 读 HeurAMS+JS_EVAL_ERROR。 |
| `src/heurams/web/renderer_test.ts` | 21 | collectWidgets 顺序/中文空位名；reveal 四态；resolveRevealOpen；auto/self buildInteraction（文本/填空/单选/多选/空值/折叠 reveal）；hasSubmitButton；buildFeedback（auto 全对/有错/选择题、self）；格式化函数；进度/完成文案；parseWebPuzzleState 合法/坏数据/IR 版本；parseInteractionResponse 非法 outcome；describeError。 |
| `src/heurams/main_test.ts` | 6 | 用 FakeController + 内存 assets 测 /api/state、/api/interaction、/api/debug/rate（含 400）、/api/reset、400/405/404/500、静态 content-type。 |
| 全量 | 545 | deno task test 实测 545 passed / 0 failed（4s）；check/lint/fmt CI 等价命令均通过。 |

### 7.2 明显没测的

- **桥的 algodata 写回**：`bridge_test.ts:145-152` 只断言 typeof algodata === "string"，不断言内容非空/含评分；因此 §8.1 的 P0 缺陷在测试下完全隐身。
- 桥：encodeRepo（无测试、README 无文档）、debugEval 的对象/undefined/循环引用渲染、lispiteEval :env/:reset、BAD_SESSION restore、SESSION_ATOM_MISSING、BAD_RATING、NO_SESSION、未知 handle 的 dispose、restore 后 plan 一致性、overview limit 为负数/NaN/Infinity。
- Web 服务端：loadWebAssets/assertWebAssets 无测试；/api/debug/rate 的 501 分支无测试；controller 抛异常→500 无测试；405 的 allow header 无测试；无 OPTIONS/HEAD/CORS。
- **浏览器 DOM 层完全无自动化测试**：web/renderer.ts、web/app.ts、lite.html 没有单测；renderer_test.ts 只测 model.ts。`main_test.ts:5` 与 `web/README.md:83-88` 声称有 Chromium E2E/手动验证，但仓库里没有 E2E 脚本（grep -rni 'chromium|e2e|playwright|puppeteer' 只命中注释/README），**该声明未验证**。
- web/repo_controller.ts / showcase_controller.ts / repo_store.ts 无测试；main.ts CLI 解析、错误路径、--session-dir 恢复/失效无测试。
- 构建脚本无测试：bridge/build.ts 的 export 守卫、web/build.ts 的产物完整性、产物是否含 Deno API 均无 CI 检查。

---

## 8. 已知缺陷 / 技术债 / 隐藏问题（按优先级）

### 8.1 【P0·数据丢失】桥的 algodata 回写漏掉“内容包里原本没有记录”的新原子

证据链：

1. 内容包按规定**剥离全部 algodata**：`repo/pack.ts:8-10,125-126`（algodata: []）。KiriMemo 的资产实测 payload=950, algodata=0。
2. 轻量物化对缺失 ident 用**临时空对象**：`efficiency/mod.ts:85-96`（const algodata = algodataById.get(ident) ?? {};）——该对象没有插回 snapshot.algodata 数组；全量路径同样：`repo/assemble.ts:42-48`。
3. Electron 的写穿语义只改这个共享对象：`models/particles/electron.ts:92-108,186-203`。
4. 桥返回/快照时却读 running.repo.algodata：`bridge/main.ts:708-710`（submit）、`722-724`（debugRate）、`735-737`（snapshot）。由于新原子从未进入 repo.algodata，这些评分被丢弃。
5. 正确写法在 repo 层已有：`repo/session.ts:119-121,148-155`（collectAlgodata(atoms)）与 `repo/assemble.ts:68-73`；Web controller 用的是正确路径（`web/repo_controller.ts:90-116`）。桥没有用 collectAlgodata，是唯一漏点。

实测（临时探针，未改仓库）：

```text
# /tmp/probe3.ts：读 KiriMemo/assets/core/repo.snapshot.json + config.json
asset payload/algodata: 950 0
create ms: 23 ok: true instance: cloze
submit ok: true algodata len: 0        ← 第一题答对后仍为空
snapshot algodata len: 0               ← 持久化结果仍为空
```

影响：全新安装/内容包路径下，**首次学习的评分不会写回 algodata**；宿主重启后 overview/stats/plan 仍当新卡，学习进度丢失。开发用的 build/repo-cngk 有 950 条 algodata（实测 missing=0），所以 Web demo 看不出来；KiriMemo 用的是剥离后的包，必然踩中。KiriMemo 的 native 集成测试 expect(snap.algodata, isNotEmpty) 实际检查的是**字符串** "[]" 非空，因此也测不出来（`KiriMemo/test/core_bridge_native_test.dart:52-54`）。

### 8.2 【P1·计划数字过期】state.plan 在提交后仍按旧摘要计算

- prepareSummary 生成的 AtomSummary[] 与 startSession/materializeAtoms 生成的 Atom[] 是**两批 Electron 对象**（`bridge/main.ts:640-652,347-362,389-408`；`efficiency/mod.ts:40-58` vs `72-112`）。对已有 algodata 的 ident，两者共享同一个 algodata 对象；对缺失 ident（新卡），各自持有各自的 {}（`efficiency/mod.ts:46` 与 `95` 分别创建）。
- submit/debugRate 后用 planFromSummaries(running.session.summaries, ...) 重算（`bridge/main.ts:704,718,381-387`），因此新卡激活后 plan 仍是旧值。

实测（`/tmp/probe4.ts`，1 条 fresh）：

```text
plan before: {"activatedItems":0,"freshItems":1,"newItems":1,...}
submit 0 ok true plan: {"activatedItems":0,"freshItems":1,"newItems":1,...} algodata: []
submit 1 ok true plan: {"activatedItems":0,"freshItems":1,"newItems":1,...} algodata: []
finished at submit 2
```

影响：KiriMemo 首页/统计的今日 due/new 数字在“学完新卡后”不更新；与 8.1 叠加时更明显。修复 8.1 时需让摘要与 atom 共享同一 algodata 对象，或提交后从 atoms 重新收集摘要/重算。

### 8.3 【P1·性能回退】plan/overview 注入 algodata 后会重算全量 contentHash

- decodeSnapshot 已刻意关闭指纹（`bridge/main.ts:255-259`，配合 844135f 的启动优化），但 loadRepoInputs 在注入 algodata 后又调 assertRepoSnapshot(repo)，**默认 verifyContentHash 为 true**（`bridge/main.ts:301-304` + `repo/snapshot.ts:125-135`）。createSessionInternal 则正确传了 {verifyContentHash:false}（`bridge/main.ts:635-638`）。
- 因此 KiriMemo 的 plan(repo, config, snapshot.algodata) / overview(..., algodata)（每次刷新统计/设置页都会带 algodata）会在 QuickJS 里对 950 条内容重算 SHA-256，违背 844135f 的初衷。
- Deno 下粗测（`/tmp/probe5.ts`，单次、含 JIT 冷启动，**仅作量级参考**）：plan(no algodata)=11ms vs plan(algodata=[])=32ms；overview=66-85ms。QuickJS 下的真实开销**未验证**，但代码路径确定会触发全量 hash。

### 8.4 【P1·文档/契约不一致】

- `bridge/README.md:24-36` 协议表缺 debugEval、version、core、encodeRepo（state 形状已在 4ae4d87 同步 stage*，见 `bridge/README.md:38-58`，与代码 `bridge/main.ts:596-611` 一致）。
- `bridge/README.md:101-103` 列出 SESSION_ATOM_MISSING，但代码不存在该错误；恢复时 materializeAtoms 抛 RepoError 会被 wrap/fail 映射成 CORE_ERROR（`bridge/main.ts:209-221,410-445`），assertRepoIdentity 的仓库指纹不匹配同样是 CORE_ERROR，不是 BAD_SESSION。
- `bridge/README.md:111-112` 声称「不 eval 用户内容」，但新增的 debugEval 就是间接 eval（`bridge/main.ts:124-150,776-778`），lispiteEval 也执行用户 Lisp（`152-193`）。安全边界描述需重写并明确门控策略。
- `web/README.md:44-54` 的 API 表缺 /api/debug/rate；`web/README.md:83-88` 的 Chromium E2E 无脚本可复现。
- 根 `README.md:175` 的「539 个测试」已过期（实测 545）。
- `main.ts:191-207` 的 help 文本缺 --assets（解析器支持，`main.ts:143-145`）。
- KiriMemo `docs/CORE_INTEGRATION.md:156` 的 state 形状仍是旧 6 字段（不含 stage*），而 Dart 模型已支持（`core_models.dart:93-124`），外部文档滞后。

### 8.5 【P2·代码质量/死代码】

- `web/server.ts:103-107,135-139` 的 requireAsset/assertWebAssets **没有任何调用方**（main.ts 只调 loadWebAssets）；要么接上启动校验，要么删除。
- 桥的 encodeRepo（`bridge/main.ts:831-836`）无测试、无 README、KiriMemo 未使用（KiriMemo 源码 grep 无 encodeRepo），属于未收口 API。
- `bridge/main.ts:84` 的 CORE_VERSION = "0.1.0" 与仓库/包版本无关联，需手动维护；`bridge_test.ts:58-60` 把它写死为断言。
- web/server.ts 对坏 JSON/空 body 返回 500（`94-97`, `158-162`），语义上应是 400；`main_test.ts:172-178` 已把 500 固化为测试预期，修改需同步测试。
- overview 为了 entries 会全量 atomsFromRepo（`bridge/main.ts:550`），与 844135f 的「启动不展开全部内容」目标只对 plan/createSession 生效；若 QuickJS 统计页卡顿，这是首要优化点（未在 QuickJS 验证）。
- web/build.ts 依赖 deno bundle（`web/build.ts:39-53`）；Deno 2.9 下可用（已有产物），未来若移除/改行为需迁移（未验证长期兼容性）。
- 桥 sessions Map 无上限、无空闲回收，完全依赖宿主 dispose（`bridge/main.ts:107,825-830`）；异常宿主可能泄漏。

### 8.6 【P2·边界/未验证】

- 桥关闭 contentHash 校验（`bridge/main.ts:255-259`）意味着宿主传入被篡改的 repo 文本不会被发现；文档说「来自本地可信存储」，但这是信任假设，不是校验。
- web/repo_controller 在 --session-dir 恢复时若 contentHash 变化会直接抛错导致 demo 启动失败（`repo/session.ts:163-196`），没有自动丢弃旧会话的兜底；用户体验上不如 KiriMemo 的命名空间失效策略。
- showcase_controller 只适用于 typedef 里确实有 Recognition/FillBlank/SelectMeaning 的 legacy 仓库；内容包/纯 Lisp 仓库启动会抛 RepoError（`showcase_controller.ts:57-68`）。
- main.ts 的 --port 只允许 1–65535（不能传 0 自动分配，`main.ts:128-135`），不利于自动化启动；--host 无校验。
- web 的 HTTP 层无认证/CORS/限流，debug 路由在生产会打开评分后门（本地 demo 定位，见 §5.15）。

---

## 9. git 历史与“半成品/未收口”判断

范围内最近提交（git log --oneline -- src/heurams/bridge src/heurams/web src/heurams/main.ts src/heurams/main_test.ts）：

```text
4ae4d87 feat(core): cloze 词库只保留答案并暴露阶段进度      # machine 加 progress 字段；bridge 暴露 stage*；README 同步
574ff3e feat(bridge): 暴露内核展示版本                      # version + 测试
1945180 feat(bridge): 增加 JS 调试控制台求值接口            # debugEval（未写 README）
844135f feat(core): efficiency 摘要层按整包选材，启动不再展开全部内容
01619eb perf(bridge): 复用原子组装与排程结果，减少启动重复计算
4d1a93c feat(bridge): 增加持久 Lispite REPL 求值接口
0355fb4 feat(bridge): overview 提供真实条目/统计/14 天负荷
394af6e feat(bridge): 增加 Flutter/QuickJS 内核桥与构建产线
993e9d7 feat(web): lite 调试侧栏增加 quick pass/fail 调试按钮
a1a6610 feat(web): 增加单文件 lite 前端与调试侧栏
688eb52 feat: 收口项目、实现仓库分发与 Web IR 渲染器
```

判断：

1. **最近的主线是桥**（overview → REPL → JS 控制台 → version → stage 进度），且每次都在 bridge_test.ts 补测试；debugEval 是唯一只补实现/测试、没补 README 的接口，属于小尾巴。
2. **844135f/01619eb 的摘要层优化是最大的「半收口」**：启动/plan 变轻了，但 plan 重算仍挂在旧摘要上（§8.2），algodata 回写仍走 repo.algodata（§8.1），说明“摘要对象与物化对象的关系”没有被统一建模。这很可能是本次交接最值得先修的设计缺口。
3. Web 侧自 2026-11-12 晚以后基本没动（只有服务端 controller 的后续小改），build/web 产物仍对应 11-12 的浏览器源码；lite.html/styles.css/index.html 均无待提交改动。
4. build/kiri/heurams-core.js 是最新源码重新构建的；KiriMemo 侧同日有 e14193e feat(review): 阶段进度与调试菜单聚合，说明跨仓功能已联动，**但 KiriMemo 的资产来自剥离 algodata 的内容包，恰好暴露 §8.1**。
5. 工作树干净，无未提交半成品；主要“未收口”体现在文档、测试盲区与摘要层设计，而不是未完成的代码分支。

---

## 10. 下一步可继续的工作线索（建议优先级）

1. **P0 修桥 algodata 写回**（§8.1）
   - 在 submit/debugRate/snapshot/reset 后用 collectAlgodata(atoms)（或把 materialize 出来的 atom algodata 合并回 repo.algodata）再返回/编码；
   - 注意 restore 路径也要覆盖：存档里的 atomIdents 中可能有仓库里没有 algodata 的 ident；
   - 加回归测试：用**algodata=[] 的内容包式快照**创建会话、提交一题，断言 JSON.parse(snapshot.algodata) 非空且包含评分字段；同时断言 submit 返回的 algodata 非空。
2. **P0/P1 统一摘要层与物化层的 algodata 引用**（§8.2）
   - 让 AtomSummary 与 Atom 共享同一 algodata 对象（例如 summarize 时把 {} 插入 snapshot.algodata），或提交后从 atom 重新生成摘要；
   - 加测试：fresh atom 提交后 state.plan.freshItems/activatedItems 必须变化。
3. **P1 修 contentHash 重算**（§8.3）：loadRepoInputs 注入 algodata 后调用 assertRepoSnapshot(repo, { verifyContentHash: false })（algodata 不参与 hash，安全）；若想保留校验，给“宿主已验过”的入口显式传参。实测 QuickJS 下 plan/overview 耗时后再决定是否缓存。
4. **P1 文档收口**（§8.4）：bridge README 的 API 表、state 形状、错误码（删 SESSION_ATOM_MISSING 或实现它）、安全边界；web README 补 debug rate、E2E 声明改成可复现命令；根 README 测试数；main help 补 --assets；KiriMemo CORE_INTEGRATION.md:156 补 stage*。
5. **P2 Web 健壮性**：坏 JSON/空 body 改 400 并同步 main_test；接上或删除 assertWebAssets；给 loadWebAssets 补测试；补 /api/debug/rate 501 分支测试；考虑去掉 debug 路由或加显式 --debug 开关。
6. **P2 补浏览器层测试**：至少用 jsdom/Deno DOM 跑 renderer.ts+app.ts 的关键路径（渲染 16 种原语、self-rate 自动提交、Enter/IME、反馈禁用、finished→reset），或把 README 声称的 Chromium CDP 脚本纳入仓库/CI。
7. **P2 安全决策**：debugEval/lispiteEval 是否对最终用户可见；若保留，在 README 明确“调试专用、生产必须门控”，并考虑在桥初始化参数中关闭。
8. **P3 清理**：删除/文档化 encodeRepo；CORE_VERSION 改为构建注入；sessions 加空闲淘汰；bridge:build/web:build 纳入 CI 冒烟（构建 + 产物无 export + 大小上限）。
9. **P3 性能**：若 QuickJS 下统计页慢，给 overview 做“摘要 + payload 轻量 entries”路径，避免全量 atomsFromRepo；保持 stats/load 基于全量。

---

## 11. 修改时最容易踩的坑（Checklist）

- [ ] 改 bridge/main.ts 别加 export；bridge/build.ts:69-72 会直接拒绝产物。
- [ ] 不要给桥 API 加 async/Promise；KiriMemo native 是同步 _evaluate。
- [ ] 不要在桥返回 data 里放对象；所有跨语言值必须是已 JSON.stringify 的字符串（ok/fail/wrap）。
- [ ] session/algodata 必须走 jsonCodec，不要用裸 JSON.stringify（Infinity/NaN 会变 null）。
- [ ] 修 algodata 时同时检查三处：submitInternal、debugRateInternal、snapshotInternal，以及 resetSession 后的 plan；不要只改一处。
- [ ] 注意 assertRepoSnapshot 默认**重算 contentHash**；在移动端热路径上显式传 verifyContentHash:false。
- [ ] 改 stateOf 字段会直接破坏 KiriMemo 的 CoreState.fromJson（Dart 侧要求 state.plan 对象、stage* 可为 null/int）；协议破坏性变更必须升 protocolVersion 并同步 KiriMemo。
- [ ] 改 machine.progress 字段时同步 machine/machine.ts:79-90 的注释/语义（processionPosition 是 cursor，不是 1-based）。
- [ ] 改 Web 协议/前端后必须重跑 deno task web:build；build/web 是 gitignore 产物，别手改。
- [ ] 浏览器侧（web/app.ts、renderer.ts、model.ts、protocol.ts）禁止 import Deno API；服务端代码不要被打进 app.js。
- [ ] 改 web/server.ts 状态码/错误体要同步 main_test.ts（当前坏 JSON 预期 500）。
- [ ] IR 能力变化要同步 puzzles/ir.ts 的 capabilities；parseWebPuzzleState 会校验 capabilities 与 view 完全一致。
- [ ] slot 必须唯一；重复 slot 在 renderer 会静默覆盖，反馈以首个为准。
- [ ] 自评题没有 submit 按钮时点击 rating 会立即提交（renderer.ts:215-216,374-383）；加按钮/改布局会改变交互语义，需同步改 model 测试与 README。
- [ ] 改 shell 构建脚本/路径时注意 decodeURIComponent(new URL(...).pathname) 的中文路径与 Windows 差异（当前 Linux 实测可用；Windows 未验证）。
- [ ] 改 KiriMemo 资产相关逻辑时记住：内容包 algodata 恒为 []，任何依赖 repo.algodata 的桥路径都必须能处理“新原子没有条目”的情况。

---

## 附录 A：快速核对命令

```sh
cd src/heurams

# 1) CI 等价
deno task check && deno task lint && deno task fmt:check && deno task test

# 2) 构建产物
deno task web:build
deno task bridge:build

# 3) 观察桥的 algodata 写回（用 KiriMemo 的包式快照）
deno run --allow-read /tmp/probe3.ts   # 本次交接用的临时探针，不属于仓库

# 4) 确认产物是最新的
grep -c 'stageName' ../../build/kiri/heurams-core.js
cmp src/heurams/web/index.html ../../build/web/index.html
```

---

## 附录 B：本次交接的证据边界

- 已实测：全量测试 545 通过；CI 三项通过；build/web 与源码 HTML/CSS 逐字节一致；桥产物包含最新 stage 字段；内容包 algodata=[]；submit 后 algodata 仍为 []；fresh 原子提交后 plan 不变。
- 未验证：QuickJS 下的真实性能/内存；Chromium E2E 的手动结论（无脚本）；Windows 路径；deno bundle 的长期兼容性；KiriMemo 真机上的表现（仅静态阅读 + 资产探针）。
