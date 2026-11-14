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

所有方法同步，参数/返回值都是 JSON 字符串；统一 envelope：

```json
{ "ok": true, "data": ... }
{ "ok": false, "error": { "code": "BAD_CONFIG", "message": "..." } }
```

| 方法            | 参数                                                        | 返回 data                                                    |
| --------------- | ----------------------------------------------------------- | ------------------------------------------------------------ |
| `plan`          | `repoJson, configJson?, algodataJson?`                      | 选材统计                                                     |
| `overview`      | `repoJson, configJson?, algodataJson?, limit?`              | `{plan, stats, algorithms, entries, load}`；entries 默认 500 |
| `lispiteEval`   | `source`                                                    | `{output}`：在持久 Lispite REPL 环境求值                     |
| `lispiteReset`  | -                                                           | 重置 Lispite REPL 全局环境                                   |
| `createSession` | `repoJson, configJson?, sessionJson?, algodataJson?, seed?` | `{handle, protocolVersion, state, plan}`                     |
| `state`         | `handle`                                                    | `state`                                                      |
| `submit`        | `handle, interactionJson`                                   | `{outcome, state, algodata}`                                 |
| `debugRate`     | `handle, rating`                                            | `{rating, state, algodata}`                                  |
| `snapshot`      | `handle`                                                    | `{session, algodata}`（jsonCodec 文本）                      |
| `resetSession`  | `handle`                                                    | `{handle, state, plan}`                                      |
| `dispose`       | `handle`                                                    | `{disposed:true}`                                            |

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
}
```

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

## 宿主契约

- **内容**：宿主提供 `repo.snapshot.json`（内容包快照，algodata
  可为空）；桥不读文件/网络。
- **用户状态**：宿主持久化 `snapshot.session` 与 `snapshot.algodata`；algodata
  不含 contentHash， 但换内容后必须按 `repo.contentHash` 隔离/失效。
- **错误码**：`BAD_CONFIG`（配置 JSON/字段非法）、`BAD_REPO`（快照非法）、
  `BAD_SESSION`（存储的会话损坏/版本不兼容）、`BAD_ALGODATA`、`BAD_INTERACTION`、
  `NO_SESSION`、`SESSION_ATOM_MISSING`、`CORE_ERROR`（其余内核错误）。
- **生命周期**：`createSession` 后使用 handle；页面退出可
  `dispose`；应用退出前先 `snapshot` 持久化。同一 handle 不可跨宿主进程复用。
- **版本**：`protocolVersion` 不匹配时宿主必须拒绝加载；`formatVersion`/IR
  版本由内容快照校验。

## 安全边界

- 桥在隔离 JS 运行时（QuickJS 或浏览器主线程）里执行，不暴露 fs/network；
- 输入只当 JSON 数据解析，不 eval 用户内容；
- 快照/algodata 来自本地可信存储；换内容包以 contentHash
  失效旧会话，不静默混用。
