# Repo v2 格式

内容与策略用 **TOML**（作者友好：注释、多行文本、经典仓库零迁移）；
运行时与跨端只认 **RepoSnapshot**（纯 `JsonValue`）；用户状态 `algodata` 用
JSON/codec 字节。

```
repo-v2/
  manifest.toml        format_version = 2 + title/package/author/desc
  typedef.toml         annotation / common（含 common.puzzles）
  schedule.toml        schedule = [...] + [routes]
  payload.toml         每条内容一个 [[unit]]，顺序即文件顺序
  puzzles/             可选：Lisp 谜题定义（<name>.lisp，见 ../puzzles/README.md）
  algodata.json        唯一可变状态（core/json_codec 编码）
  repo.snapshot.json   编译产物：整个 RepoSnapshot（浏览器 OPFS / RPC 可直接读）
```

## payload

```toml
[[unit]]
ident = "临安春雨初霁"

[unit.data]
note = ["陆游〔宋代〕"]
content = "临安/春雨/初霁/"
translation = "临安春雨初霁"
keyword_note = { "临安" = "南宋都城, 今杭州", "霁" = "雨后或雪后转晴" }
```

- 顺序就是 `[[unit]]` 出现顺序（数组天然保序，不依赖 JS 对象键序，整数样 ident
  也不会重排）；
- `ident` 全局唯一；内容字段放在 `[unit.data]` 下，避免与 `ident` 冲突；
- payload 必须是 TOML 能表达的数据：不能有 `null`；日期请写字符串（TOML
  日期类型会被拒绝）。

## 模板

- 只允许 `lisp:` 前缀（Lispite），例如：
  `tts_text = "lisp:(string-replace (get payload \"content\") \"/\" \"\")"`
- `eval:`（经典 Python 表达式）必须在转换期迁移；加载时发现 `eval:` 会直接报错，
  不允许运行时把它当普通字符串静默跳过。

## algodata

- 形状：`{ format_version: 2, algodata: [[ident, { "算法名": {...} }], ...] }`
- 用 core/json_codec 编码：`Infinity`/`NaN`/`-0` 用 `{"$num": ...}`
  标签保真，往返无损；
- 经典 `algodata.json`（Python `json.dump`，含裸 `Infinity`）由 tolerant parser
  读入， 转换时写成 v2 字节文件。

## 转换（经典 → v2）

```sh
cd src/heurams
deno run --allow-read --allow-write repo/convert_cli.ts <经典仓库目录> <v2输出目录>
```

转换做的事：

1. 解析经典五件套；payload 用"扫描 TOML 顶层表头"恢复源文件顺序（整数样 ident
   也不会丢序）；
2. `eval:` → `lisp:`（只支持可迁移子集；不支持就抛错，不静默保留）；
3. 宽容解析经典 algodata（裸 Infinity/NaN）；
4. 写出 v2 源文件 + `algodata.json` + `repo.snapshot.json`；
5. 目标目录已存在默认报错，`--force` 覆盖；`--no-snapshot` 跳过编译产物。

## contentHash（仓库身份）

- `RepoSnapshot.contentHash` 形如 `sha256:...`，覆盖 **manifest / typedef /
  schedule / payload**；
- **不覆盖 algodata**：它是唯一可变用户状态，学习过程中会变；
- 规范化编码：对象键排序、数组保序、每个值带类型前缀，保证同一份数据不受
  TOML/JSON 序列化顺序影响；SHA-256 是纯 TypeScript 同步实现（不依赖
  `crypto.subtle` 的 Promise）；
- `decodeRepoSnapshot` / `encodeRepoSnapshot` 会校验指纹；内容被改过会直接报错；
- 机器快照里记录 `repoContentHash`，恢复会话时用 `assertRepoIdentity`
  校验"仓库没变"；
  旧机器快照（`repoContentHash: null`）会被拒绝恢复，避免误套进度。

```ts
import {
  resumeRepoSessionFromStore,
  saveRepoSession,
  startRepoSessionFromStore,
} from "./repo/session.ts";

const session = await startRepoSessionFromStore(store, options); // machine 带 contentHash
const bytes = jsonCodec.encode(session.machine.snapshot()); // 中断快照
await saveRepoSession(store, session); // 持久化 algodata
const resumed = await resumeRepoSessionFromStore(store, snapshot, options); // 先校验 contentHash
```

## OPFS（现代浏览器，`opfs_store.ts`）

`OpfsRepoStore` 用 File System Access API 的最小结构接口，不依赖 DOM
类型；支持两种布局：

- `source`：`manifest.toml` / `typedef.toml` / `schedule.toml` /
  `payload.toml` + `algodata.json` （可编辑，适合开发）；
- `snapshot`：`repo.snapshot.json`（编译产物）+
  `algodata.json`（只分发内容，浏览器不解析 TOML）；
- `auto`（默认）：有 `manifest.toml` 走 source，否则有 `repo.snapshot.json` 走
  snapshot。

```ts
import { openOpfsRepoStore, writeOpfsSnapshot } from "./repo/opfs_store.ts";

const store = await openOpfsRepoStore({ directoryName: "cngk", create: true });
// 首次导入编译产物：
await writeOpfsSnapshot(store.directory, snapshot);
// 之后：
const repo = await store.load();
await store.saveAlgodata(entries);
```

写文件优先用 `createWritable()`（`close()` 时 OPFS 原子提交）；在只有
`createSyncAccessHandle()` 的 worker 环境会自动回退到同步访问句柄（该回退路径
不保证原子替换，只用于兼容）。代码只用标准 OPFS
子集并做特征检测，不针对特定引擎； 不同浏览器的 OPFS 可用性/上下文限制（window
vs worker、隐私模式等）仍需在目标宿主验证。

## 分发（Content Package）

内容包是**只读**的，和用户状态分离：

```sh
cd src/heurams
deno task repo:pack
# → heurams-core/build/packages/cngk-t-0.1.0-<contentHash前12位>/
#   repo.snapshot.json   （内容+策略+puzzles，algodata 被剥离为空）
#   package.json         （formatVersion/package/version/contentHash/title/...）
#   algodata.seed.json   （仅 --include-state 时生成，属于迁移种子，不是内容）
#   signature.json       （仅 --sign-key 时生成，Ed25519 内容签名）
```

- `RepoSnapshot.contentHash` 不覆盖 algodata，所以剥离状态后 hash 不变；
- 相同输入打出的 package 字节确定（meta 无时间戳/字段顺序固定），可用于按 hash
  缓存；
- 使用 `DenoSnapshotRepoStore` 加载内容包：

```ts
import { DenoSnapshotRepoStore } from "./repo/snapshot_store.ts";
const store = new DenoSnapshotRepoStore(
  "build/packages/cngk-t-0.1.0-6eda5a6c69e8",
);
const repo = await store.load(); // 内容包 + 可选 algodata.json 用户状态
await store.saveAlgodata(updatedAlgodata); // 用户状态单独写回
```

- 浏览器：读取包里的 `repo.snapshot.json`，用 `writeOpfsSnapshot` 导入 OPFS
  snapshot 布局； `opfs_store.ts` 的 snapshot 布局正是对应这种分发形态；
- Web demo 的 `--repo` 也接受内容包目录（`repo_store.ts` 自动识别）。

### 单文件 `.heur`（推荐分发形态）

目录包仍保留给本地开发/工具；分享/离线导入用**单文件 envelope**：

```text
HEURAMS\0 | version(1B) | gzip(canonical JSON envelope)
```

envelope 的 JSON 主体：

```json
{
  "format": "heurams-package",
  "formatVersion": 1,
  "meta": { ... },       // package.json 内容
  "snapshot": { ... },   // repo.snapshot.json；algodata 必须为空
  "signature": { ... }   // 可选，语义同 signature.json
}
```

```sh
deno task repo:pack -- --envelope
# → build/packages/<package>-<version>-<hash>.heur
```

- 没有 zip 的成员路径/中央目录/重复成员问题，也不 extract 到文件系统；
- 解析端 `decodeContentEnvelopeFile` 通过 `DecompressionStream("gzip")`
  流式解压、 默认 64 MiB 上限（gzip bomb 防护）；
- 读取端可直接
  `new DenoEnvelopeRepoStore("x.heur", { verifyPublicKey }).load()`；
  `saveAlgodata` 写 sidecar（`x.heur.algodata.json`），内容文件保持只读；
- 远端单文件：`fetchRemoteEnvelope(url, { verify: true })`（直接 fetch `.heur`，
  流式解压 + 上限 + 可选验签）。

### 签名与远端加载

```sh
# 生成密钥对（打印 privateKey/publicKey；私钥请安全保存）
deno task repo:pack -- --keygen

# 打包并签名（私钥文件内容为一行 base64url(PKCS#8)）
deno task repo:pack -- --sign-key /path/to/ed25519.key
```

- `signature.json` 用 Ed25519 签 `contentHash` 的 UTF-8
  字节，签名不改变内容包字节；
- 本地校验：

```ts
const store = new DenoSnapshotRepoStore(packageDir, {
  verifyPublicKey: "base64url(raw-32B-public-key)",
  requireSignature: true,
});
```

- 远端目录式内容包（HTTP(S)）：

```ts
import { fetchRemotePackage } from "./repo/remote.ts";
const pkg = await fetchRemotePackage(
  "https://example.com/packages/cngk-t/0.1.0/",
  {
    verify: true, // 有签名必须验过；true 时缺签名也报错
  },
);
```

`RemoteSnapshotRepoStore` 提供只读 `RepoStore` 包装；`algodata`
仍是本地用户状态。 签名/内容哈希只防篡改，不提供私钥托管或自动更新。

## 加载与组装

- 纯数据：`snapshotFromV2Texts(...)`（文本/字节 → RepoSnapshot）；
- 编解码：`encodeRepoSnapshot` / `decodeRepoSnapshot`（走 core/json_codec）；
- 文件系统：`DenoRepoStore`（Deno）、未来 OPFS/RPC adapter 各自实现
  `RepoStore`；
- 运行时：`atomsFromRepo(snapshot, { algorithm, clock, expander, puzzleDefaults })`；
- 会话结束：`collectAlgodata(atoms)` → `store.saveAlgodata(entries)`（原子写）。

## 已知边界

- 经典仓库只读兼容（`loadClassicRepoFromDir`），写回统一走 v2；
- `typedef.common.puzzles` 里的模板可能需要注入谜题默认值（`puzzleDefaults`），
  与经典 config 的 `interface.puzzles` 对应；
- puzzle 的 IR / Lisp DSL / 前端契约见 `../puzzles/README.md`；typedef
  里字符串值 （如 `Recognition = "recognition"`）表示引用
  `repo/puzzles/<name>.lisp`。
- 排序语义只由 `payload`
  数组保证；字典类数据（typedef/schedule/algodata）不承诺键序。
