# Flutter / QuickJS 内核桥

`bridge/main.ts` 把 heurams-core 编译成一个**无 ES module
导出**的浏览器脚本，挂到 `globalThis.HeurAMS`，供 Flutter 的
QuickJS（`flutter_js`）或 Web 前端直接调用。
桥只做协议适配，不包含任何学习策略；UI 不 import TypeScript、不执行 Lisp。

```sh
cd src/heurams
deno task bridge:build
# 默认产物: heurams-core/build/kiri/heurams-core.js
# 自定义: deno task bridge:build -- --out /path/to/heurams-core.js
```

## 协议 v1

> 协议版本 / 方法 / 错误码 / state 字段的唯一源是
> [`protocol_schema.ts`](./protocol_schema.ts)；
> 本节的表格便于阅读，但可能过期。改协议后运行 `./tools/heur codegen` 同步
> `KiriMemo/lib/core/core_bridge_protocol.g.dart` 与
> `KiriMemo/docs/PROTOCOL.md`， 再用 `./tools/heur codegen --check`
> 校验（`heur verify` 已包含该步骤）。

所有方法同步，参数/返回值都是 JSON 字符串；统一 envelope：

```json
{ "ok": true, "data": ... }
{ "ok": false, "error": { "code": "BAD_CONFIG", "message": "..." } }
```

桥对象还暴露三个标识字段（不是方法）：

| 字段              | 值                  | 说明                                                   |
| ----------------- | ------------------- | ------------------------------------------------------ |
| `protocolVersion` | `1`                 | 桥协议版本；不匹配时宿主必须拒绝加载                   |
| `version`         | `"26.11.28-g<sha>"` | 内核展示版本（calver + 短 commit，与协议版本独立演进） |
| `core`            | `"heurams-core"`    | 内核标识，便于宿主日志/诊断                            |

| 方法            | 参数                                                        | 返回 data                                                                                                                         |
| --------------- | ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `plan`          | `repoJson, configJson?, algodataJson?`                      | 选材统计                                                                                                                          |
| `overview`      | `repoJson, configJson?, algodataJson?, limit?`              | `{plan, stats, algorithms, entries, load}`；entries 默认 500                                                                      |
| `inspectRepo`   | `repoJson`                                                  | 只读校验：`{contentHash, formatVersion, package, version, title, author, desc, entryCount, puzzleCount, materialCount, refCount}` |
| `materialIndex` | `repoJson`                                                  | 材料库 + 单元 ref 索引：`{materials, units, warnings}`（见下）                                                                    |
| `materialText`  | `repoJson, name`                                            | `{name, mime, text, meta?}`；材料不存在/非法 → `BAD_REPO`                                                                         |
| `createSession` | `repoJson, configJson?, sessionJson?, algodataJson?, seed?` | `{handle, protocolVersion, state, plan}`                                                                                          |
| `state`         | `handle`                                                    | `state`                                                                                                                           |
| `submit`        | `handle, interactionJson`                                   | `{outcome, state, algodata}`                                                                                                      |
| `debugRate`     | `handle, rating`                                            | `{rating, state, algodata}`                                                                                                       |
| `snapshot`      | `handle`                                                    | `{session, algodata}`（jsonCodec 文本）                                                                                           |
| `resetSession`  | `handle`                                                    | `{handle, state, plan}`                                                                                                           |
| `dispose`       | `handle`                                                    | `{disposed:true}`                                                                                                                 |
| `encodeRepo`    | `snapshotJson`                                              | `{snapshot}`：解码后按 codec 重新规范化（**调试/迁移用**）                                                                        |
| `lispiteEval`   | `source`                                                    | `{output}`：在持久 Lispite REPL 环境求值（**调试接口**）                                                                          |
| `lispiteReset`  | -                                                           | 重置 Lispite REPL 全局环境                                                                                                        |
| `debugEval`     | `source`                                                    | `{value, type}`：间接 eval 任意 JS（**调试接口**）                                                                                |

> `debugEval` / `lispiteEval` 是调试接口，属于攻击面：前者可执行任意 JS，
> 后者可执行任意 Lisp。生产宿主必须门控（仅调试菜单/受信构建）或直接删除，
> 不要暴露给不可信内容/远端输入。

`state` 形状：

```ts
{
  instance: PuzzleInstance | null,
  finished: boolean,
  atom: string | null,
  phase: string,
  stage: string,
  stageName: string | null,
  stagePosition: number,
  stageTotal: number,
  puzzleIndex: number,
  puzzleCount: number,
  plan: CorePlan,
  materials: CoreMaterialRefs[], // 当前原子引用的材料区间（无则 []）
}
```

`CoreMaterialRefs` / 区间结构见下文“附带资料（materials）”。

`CorePlan`：

```ts
{
  algorithm: string,
  scheduledNew: number,
  totalItems: number,
  activatedItems: number,
  freshItems: number,
  dueItems: number,
  newItems: number,
  selectedItems: number,
}
```

`session` / `algodata` 用 `core/json_codec` 编码（Infinity/NaN
可保真），宿主只需把 字符串原样存起来，下次 `createSession` 原位传回。

## overview

`overview` 是 KiriMemo 管理/统计/账户页的唯一真实数据源：

```ts
{
  plan: CorePlan,
  stats: { totalItems, activatedItems, dueItems, freshItems, learnedItems, reviewCount },
  algorithms: string[],
  entries: Array<{ ident, text, state: "due"|"fresh"|"learned", nextDate: number|null,
                   intervalDays: number|null, note, translation }>,
  load: Array<{ dayOffset, due, newItems }>, // 14 天
}
```

- `stats` / `load` 永远基于全量 atoms，`entries` 只受可选 `limit`（默认
  500）限制；
- fresh 条目的 `nextDate` 可能是 `0`（算法默认值），UI 应按 `state` 判断而不是把
  0 当日期；
- Infinity/NaN/-1 的 nextDate 统一转 null，保证 JSON 可序列化。

## inspectRepo（内容包安装校验）

`inspectRepo` 是**只读校验接口**，用于宿主安装外部内容包（单文件 `.heur`
解包后的 `repo.snapshot.json`，或裸快照 JSON）前确认结构与指纹：

- 走 `decodeRepoSnapshotText(repoJson, { verifyContentHash: true })` 的严格
  校验路径，并**强制重算 contentHash**（与快照内 `contentHash` 不一致即
  `BAD_REPO`）；
- `manifest.package` 必须是非空字符串，否则 `BAD_REPO`；
- 严格校验 materials（材料名/mime/大小）与所有 payload 的 `ref`（材料存在、
  区间不越界），任一非法即 `BAD_REPO`；
- 不创建会话、不读 algodata、不修改任何状态，也不影响 `plan` / `overview` /
  `createSession` 的校验策略（那几条路径仍按设计不重算全量指纹）。

```ts
{
  contentHash: string,      // sha256:...
  formatVersion: number,
  package: string,
  version: string | null,   // manifest.version（缺失/非字符串 → null）
  title: string | null,
  author: string | null,
  desc: string | null,
  entryCount: number,       // payload.length
  puzzleCount: number,      // puzzles.length
  materialCount: number,    // materials 数量
  refCount: number,         // 可解析的 ref 条目数（每个 unit.ref 计 1）
}
```

## 附带资料（materials）

内容包可以携带只读材料文件（`.md` / `.txt`，格式见 `../repo/FORMAT.md`）， 单元
payload 用保留键 `ref` 引用材料区间。桥只做纯数据解析/索引，不读文件、 不渲染
Markdown。

### materialIndex(repoJson)

返回当前内容包的材料索引（材料按名称排序；unit 顺序 = payload 顺序；只列出
有有效 refs 的 unit）：

```ts
{
  materials: Array<{ name, mime: "text/markdown"|"text/plain", size, meta? }>,
  units: Array<{
    ident: string,
    refs: Array<{
      material: string,
      ranges: Array<{
        start: { line, column },
        end: { line, column },
        startOffset,  // UTF-16 偏移，可直接 text.slice(startOffset, endOffset)
        endOffset,
      }>,
      meta?,
    }>,
  }>,
  warnings: string[],
}
```

- 行/列都是 1-based，区间半开 `[start, end)`，列按 UTF-16 code unit 计 （与 Dart
  String 下标一致，emoji 占 2 列）；
- 损坏 ref（材料缺失/区间越界/形状非法）会被跳过并写进 `warnings` （例如
  `unit u/001: 材料不存在: 教材.txt`），不报错、不崩会话；
- 没有 materials 的老内容包返回 `{ materials: [], units: [], warnings: [] }`。

### materialText(repoJson, name)

返回单条材料全文：`{ name, mime, text, meta? }`；材料不存在、名字非法或
快照非法一律 `BAD_REPO`。

### state.materials

`state` 的 data 增加当前原子的 refs（结构与 `materialIndex.units[].refs`
相同）；没有 ref 或 ref 损坏时返回 `[]`。

## 宿主契约

- **内容**：宿主提供 `repo.snapshot.json`（内容包快照，algodata
  可为空）；桥不读文件/网络。
- **用户状态**：宿主持久化 `snapshot.session` 与 `snapshot.algodata`；algodata
  不含 contentHash， 但换内容后必须按 `repo.contentHash` 隔离/失效。
- **错误码**（代码里实际会抛出的）：`BAD_CONFIG`（配置 JSON/字段非法）、
  `BAD_REPO`（快照非法）、`BAD_SESSION`（存储的会话损坏/版本不兼容）、
  `BAD_ALGODATA`（algodata JSON 非法）、`BAD_INTERACTION`（交互 JSON 非法）、
  `BAD_RATING`（debugRate 评分不是 0–5 整数）、`NO_SESSION`（未知 handle）、
  `LISP_ERROR` / `LISP_REPL_COMMAND`（Lispite 求值/REPL 命令错误）、
  `JS_EVAL_ERROR`（debugEval 执行失败）、`CORE_ERROR`（其余内核错误的兜底）。
  注意：没有 `SESSION_ATOM_MISSING`——会话引用的原子缺失由 repo/machine 层 在
  `createSession` 恢复路径里直接以 `CORE_ERROR` 返回。
- **生命周期**：`createSession` 后使用 handle；页面退出可
  `dispose`；应用退出前先 `snapshot` 持久化。同一 handle 不可跨宿主进程复用。
- **版本**：`protocolVersion` 不匹配时宿主必须拒绝加载；`formatVersion`/IR
  版本由内容快照校验。

## 安全边界

- 桥在隔离 JS 运行时（QuickJS 或浏览器主线程）里执行，不暴露 fs/network；
- 内容/配置/session/algodata 只当 JSON 数据解析，不 eval 用户内容；
- 例外是调试接口：`debugEval`（任意 JS）与 `lispiteEval`（任意 Lisp）能执行
  宿主进程内的任意代码，必须门控/删除（见上文说明）；
- 快照/algodata 来自本地可信存储；换内容包以 contentHash
  失效旧会话，不静默混用；
- `plan` / `overview` 注入 algodata 时不重算全量 contentHash（与
  `decodeSnapshot` 一致，内容包来自随包资产）；因此这两条路径不校验指纹，
  需要校验请在打包/加载链路里做（`pack` / `decodeRepoSnapshot` 默认会验）。
