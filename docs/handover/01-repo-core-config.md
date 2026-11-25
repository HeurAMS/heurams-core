# HeurAMS Core 接手深读报告 01：repo / core / config / infra / efficiency


> ⚠️ 历史快照（2026-11-14 前后）：本文的 HEAD/测试数/行为可能已变化；当前状态以 README.md、AGENTS.md 与 tools/features.toml 为准。

- 阅读时点：2026-11-14 22:45（Asia/Shanghai），HEAD = 4ae4d87 "cloze 词库只保留答案并暴露阶段进度"，git status 干净。
- 阅读范围：src/heurams/repo/（29 个非测试 .ts + FORMAT.md）、src/heurams/core/、src/heurams/config/、src/heurams/infra/、src/heurams/efficiency/；测试文件用于评估覆盖，必要时读了跨边界调用方（bridge/web/machine/models/puzzles）以确认调用关系。
- 阅读方式：逐个 read 全文（长文件分段），未修改任何源码/测试；本报告是唯一写入文件。
- 现状验证（本次实际运行）：
  - 范围测试：cd src/heurams && deno test --allow-read --allow-write repo/ core/ config/ infra/ efficiency/ → 221 passed, 0 failed。
  - 全仓测试：deno test --allow-read --allow-write . → 545 passed, 0 failed（README:175 写的 539 已过时）。
  - deno lint 与 deno fmt --check（本范围 58/59 个文件）均通过。
- 第 0 节给结论速览；第 7 节是缺陷清单；第 8 节给接手优先级；第 9 节是修改检查清单。所有判断都标注了 file:line；推断与未验证项在正文中标明。

## 0. 一句话职责与结论速览

| 模块 | 一句话职责 |
| --- | --- |
| repo/ | 定义仓库内容格式 v2（TOML 源 + RepoSnapshot + algodata）、内容指纹、classic 迁移、Deno/OPFS/远端/单文件四种加载与分发、以及 repo→运行时原子/完整会话的粘合。 |
| core/ | 内核唯一的数据形状 JsonValue 与唯一 JSON codec（NaN/±Infinity/-0 保真、标签冲突可逆转义）。 |
| config/ | LearningConfig 契约、默认值、严格解析/构造/深合并、JSON/TOML 文件加载。 |
| infra/ | 早期移植工具（fsm/timer/md5/xxh32），当前主线没有任何模块 import 它们（README:39、README:188 也承认"独立于学习主线"）。 |
| efficiency/ | 把整包内容压缩成只读算法状态的 AtomSummary 做选材，再按 ident 惰性实例化 Atom；目前只有 bridge/main.ts 使用。 |

最重要的 5 个接手结论：

1. **P0 隐藏缺陷：首次学习的 algodata 不会进入 RepoSnapshot.algodata，导致 bridge 在"内容包 algodata 为空"时提交后仍返回空 algodata。** repo/assemble.ts:48 对没有既有条目的 ident 用新对象 {}，Electron 把默认状态写进这个游离对象（models/particles/electron.ts:105-108），而 repo/session.ts:131 与 bridge/main.ts:709/723/736 只保存/返回 repo.algodata。KiriMemo 随包快照正是 algodata 为 0 条的形态，跨重启进度会丢。已用最小脚本复现（见 7.1）。
2. **P1：OPFS source 布局完全不支持 puzzles/。** opfs_store.ts:150-165 读布局时不读 puzzles，writeOpfsSource 也不写 puzzles（opfs_store.ts:257-269）。对含 Lisp 谜题的仓库会静默丢题型，并按缺失 puzzles 重新计算 contentHash，导致跨 store 恢复被拒。已复现。
3. **内容指纹计算在热点路径重复。** sealRepoSnapshot 算两次哈希（snapshot.ts:142-146），encodeRepoSnapshot 再校验一次（snapshot.ts:150-152），pack 流程合计 3 次；Deno 下对 cngk 950 条实测：不验指纹解码 17.6ms、验指纹 35.7ms；只有 bridge 传了 verifyContentHash:false（bridge/main.ts:259、637），snapshot_store/opfs/envelope_deno 都没有暴露该选项（snapshot_store.ts:81-83、107；opfs_store.ts:168-182；envelope_deno.ts:148、169）。
4. **效率层只接了 bridge 的 plan/createSession；overview 仍全量展开，repo/session 与 web/review 也仍走 atomsFromRepo 全量组装。** efficiency 的引入目的（844135f）没有贯穿到 repo/session.ts:62-65、web/repo_controller.ts:127-129、repo/review_demo.ts:214-232。下一步接手的自然主线之一。
5. **文档/测试债集中且可低风险收口：** FORMAT.md:68-79 说 contentHash 只覆盖 manifest/typedef/schedule/payload，实际还包含 puzzles（content_hash.ts:30-37）；README 测试数 539 实际 545；infra/hasher.ts:1 的 TODO 已过时（MD5/XXH32 流式类已存在但未导出）；xxh32 无任何测试（本次已用参考实现抽查 0..40 字节与 Unicode，一次性 API 正确，流式类未验证）。

## 1. 文件清单与作用（含行数与最近提交）

### 1.1 src/heurams/repo/（非测试 29 个 .ts，共 7051 行；另有 FORMAT.md 243 行）

| 文件 | 行数 | 最近提交 | 作用 |
| --- | --- | --- | --- |
| types.ts | 81 | 1c316f2 | Repo v2 契约：RepoSnapshot/RepoUnit/AlgodataEntry/RepoContent/RepoStore/RepoError/REPO_FORMAT_VERSION=2。 |
| paths.ts | 25 | 1c316f2 | v2 与 classic 的固定文件名常量，供所有适配器共用。 |
| snapshot.ts | 235 | 844135f | RepoSnapshot 运行时校验、封指纹 seal、编解码（bytes/text）、algodata 文件编解码；844135f 新增 verifyContentHash 开关与 decodeRepoSnapshotText。 |
| content_hash.ts | 243 | 1c316f2 | 规范化编码 + 纯 TS 同步 SHA-256，生成 sha256:... 内容指纹。 |
| assemble.ts | 133 | 1c316f2 | RepoSnapshot→Atom（组装胶水）、collectAlgodata、schedule→Orbital。 |
| session.ts | 213 | 8c39c49 | repo 快照 + LearningMachine 的完整会话：开始/恢复/身份校验/algodata+SessionStore 持久化。 |
| from_v2.ts | 119 | 1c316f2 | v2 源文本（4 TOML + algodata 字节 + puzzles）→ RepoSnapshot。 |
| to_v2.ts | 81 | 1c316f2 | RepoSnapshot→v2 源文本 + algodata/snapshot 字节 + puzzles 文件映射。 |
| from_classic.ts | 278 | 1c316f2 | 经典五件套→v2 快照：payload 保序、eval:→lisp: 迁移、宽容 algodata。 |
| legacy_guard.ts | 44 | 1c316f2 | 扫描任意 JSON 值里的 eval: 遗留并抛错。 |
| migrate_templates.ts | 561 | 1c316f2 | 受限 Python eval: 子集→Lispite lisp: 的递归下降翻译器。 |
| tolerant_json.ts | 455 | 1c316f2 | Python json.dump 风格宽容 JSON（裸 Infinity/NaN）解析器。 |
| toml_util.ts | 75 | 1c316f2 | TOML.parse 结果正规化成 JsonValue；拒绝日期；stringify 统一格式。 |
| deno_store.ts | 321 | 1c316f2 | DenoRepoStore（v2 目录读写）+ classic 读取/转换 + 编译产物加载。 |
| demo_config.ts | 45 | 386af2a | cngk demo 的 puzzleDefaults 与 demo 配置加载/合并。 |
| review_demo.ts | 487 | 70a855d | cngk 真实复习 TUI CLI（装配 repo/config/machine/puzzles/TUI/session）。 |
| convert_cli.ts | 71 | 1c316f2 | classic→v2 转换 CLI（参数/统计输出）。 |
| pack.ts | 301 | 688eb52 | 纯函数打包：剥离 algodata、生成确定性 package meta、包目录名。 |
| pack_cli.ts | 447 | 44e82d9 | 打包 CLI：目录包、seed、Ed25519 签名、.heur envelope、keygen。 |
| signature.ts | 362 | 70a855d | Ed25519（WebCrypto）密钥生成/签名/验签，签名对象线格式与 base64url 约定。 |
| envelope.ts | 430 | 44e82d9 | 单文件 .heur：magic+版本头 + gzip(canonical JSON)，流式解压 64MiB 上限；纯函数。 |
| envelope_deno.ts | 271 | 44e82d9 | .heur 的 Deno 读写 + DenoEnvelopeRepoStore（内容只读、用户状态 sidecar）。 |
| snapshot_store.ts | 293 | 70a855d | DenoSnapshotRepoStore：内容包目录（repo.snapshot.json + package.json + 可选 signature/algodata）读写与验签。 |
| remote.ts | 507 | 44e82d9 | 远端目录式内容包与远端 .heur 加载（可注入 fetch/timeout/验签三态）。 |
| remote_store.ts | 37 | 70a855d | RemoteSnapshotRepoStore：只读 RepoStore，saveAlgodata 直接拒绝。 |
| opfs_store.ts | 437 | 1c316f2 | 浏览器 OPFS RepoStore（source/snapshot/auto 三种布局）与导入函数；只依赖最小句柄接口。 |
| session_store_deno.ts | 187 | 8c39c49 | DenoSessionStore：session.json 的 codec 编码 + mkdir + tmp/rename 原子写。 |
| session_store_opfs.ts | 286 | 8c39c49 | OpfsSessionStore：同语义的 OPFS 实现；无 removeEntry 时写 0 字节标记。 |
| mod.ts | 26 | 44e82d9 | repo 层 barrel：导出纯数据契约/转换/组装/打包/远端/session/toml 工具等。 |
| FORMAT.md | 243 | 44e82d9 | repo v2 格式、内容指纹、存储适配器、分发（目录包/.heur/签名/远端）、加载与已知边界。 |

注：deno_store.ts:4-5 的模块注释说"这里是整个 repo 层唯一碰 Deno.* 文件 API 的地方"，该说法已过时——snapshot_store.ts、envelope_deno.ts、session_store_deno.ts 也都直接使用 Deno fs。

### 1.2 src/heurams/core/（3 个 .ts，278 行）

| 文件 | 行数 | 作用 |
| --- | --- | --- |
| mod.ts（10） | 10 | 导出 json.ts + json_codec.ts。 |
| json.ts（33） | 33 | JsonValue/JsonObject/Entry 类型与 isJsonObject；约定有序映射用 Entry[]。 |
| json_codec.ts（235） | 235 | 唯一 codec：JSON 文本/字节互转；NaN/±Infinity/-0 用 $num 标签；用户数据撞标签时 $obj 转义；__proto__ 安全写入；decodeText 快速路径。 |

### 1.3 src/heurams/config/（5 个 .ts，689 行）

| 文件 | 行数 | 作用 |
| --- | --- | --- |
| types.ts（76） | 76 | LearningConfig/LearningConfigOverrides/ConfigError/版本常量。 |
| defaults.ts（68） | 68 | 冻结的默认配置与 DEFAULT_SELECTION_OPTIONS、resolveSelectionOptions。 |
| parse.ts（482） | 482 | createLearningConfig/parseLearningConfig/mergeLearningConfig 及全部严格校验、深拷贝、JSON 深合并。 |
| deno.ts（41） | 41 | 按扩展名 .json/TOML 加载文件并走 parseLearningConfig。 |
| mod.ts（22） | 22 | barrel（types/defaults/parse），不含 deno.ts。 |

### 1.4 src/heurams/infra/（5 个 .ts，718 行）

| 文件 | 行数 | 作用 |
| --- | --- | --- |
| fsm.ts（153） | 153 | 通用状态机 Machine（enter/exit 钩子、start/trigger/reenter/reset）。全仓无 import，未接入主线。 |
| timer.ts（105） | 105 | Python 版时间服务的移植（daystamp/timestamp 覆盖、时区偏移、全局配置）。全仓无 import。 |
| hasher.ts（4） | 4 | barrel：导出 xxh32*/md5* 函数（不导出 MD5/XXH32 类）；首行 TODO 已过时。 |
| hasher/md5.ts（241） | 241 | RFC1321 MD5 纯 TS 实现 + 流式 MD5 类 + canonical 转换。 |
| hasher/xxh32.ts（215） | 215 | XXH32 纯 TS 实现 + 流式 XXH32 类 + canonical 转换。 |

### 1.5 src/heurams/efficiency/（1 个 .ts，113 行）

| 文件 | 行数 | 作用 |
| --- | --- | --- |
| mod.ts（113） | 113 | AtomSummary + summarizeRepo（只建 Electron，不展开内容）+ materializeAtoms（只按 ident 实例化）。 |

### 1.6 测试文件清单（范围相关的 14 个测试文件，共 6100+ 行）

| 测试文件 | 用例数 | 主要被测对象 |
| --- | --- | --- |
| repo/repo_test.ts | 12 | classic→snapshot、保序、v2 往返、assemble+machine、session 身份校验、puzzles 往返、Deno 适配器/转换/恢复集成 |
| repo/content_hash_test.ts | 6 | SHA-256 向量/交叉验证、指纹稳定性/篡改检测、codec 往返 |
| repo/tolerant_json_test.ts | 13 | 标准/宽容 JSON、字符串感知、错误定位、__proto__ |
| repo/migrate_templates_test.ts | 23 | cngk 13 处真实模板 + 转义/不支持语法 + Lispite 求值对拍 |
| repo/envelope_test.ts | 23 | .heur 常量/构造/校验/编码/解码/gzip bomb/签名/远端 envelope |
| repo/envelope_deno_test.ts | 11 | .heur 文件读写/验签/sidecar store/原子性（需 fs 权限） |
| repo/pack_test.ts | 25 | 打包纯函数/元数据/确定性/目录名 + snapshot_store + CLI（含签名/envelope/force） |
| repo/remote_test.ts | 27 | 远端目录包成功/错误/超时/验签三态/algodata 合并 |
| repo/signature_test.ts | 17 | Ed25519 密钥/签名/验签契约（不 throw）/结构校验 |
| repo/opfs_store_test.ts | 9 | OPFS 三布局/回写/同步句柄回退/篡改（内存假目录） |
| core/json_codec_test.ts | 15 | 特殊数字/标签转义/__proto__/错误/幂等/性能路径 |
| config/config_test.ts | 29 | 默认值/冻结/create/parse/merge/深拷贝/各类非法输入/端到端选材 |
| config/deno_test.ts | 3 | JSON/TOML/坏文件加载 |
| infra/hasher/md5_test.ts | 6 | RFC 向量/node:crypto 对拍/流式/reset/canonical |
| efficiency/mod_test.ts | 2 | summarize 不展开内容、materialize 只实例化请求 ident |

注：范围测试实际统计为 221 个（repo 166 + core 15 + config 32 + md5 6 + efficiency 2）；全仓 545。

## 2. 关键类型 / 接口 / 函数签名与调用关系

### 2.1 repo 契约（types.ts）

~~~ts
export const REPO_FORMAT_VERSION = 2 as const;
export type RepoUnit = { ident: string; data: JsonObject };
export type AlgodataEntry = [string, JsonObject];
export type RepoSnapshot = {
  formatVersion: RepoFormatVersion;
  manifest: JsonObject; typedef: JsonObject; schedule: JsonObject;
  payload: RepoUnit[];              // 顺序 = 内容顺序，有语义
  puzzles: PuzzleSource[];          // repo/puzzles/*.lisp 源码
  algodata: AlgodataEntry[];        // 唯一可变用户状态，不参与 contentHash
  contentHash: string;              // sha256:...
};
export type RepoSnapshotContent = Omit<RepoSnapshot, "contentHash">;
export type RepoContent = Pick<RepoSnapshot, "formatVersion"|"manifest"|"typedef"|"schedule"|"payload"|"puzzles">;
export interface RepoStore {
  load(): Promise<RepoSnapshot>;
  saveAlgodata(entries: readonly AlgodataEntry[]): Promise<void>;
}
export class RepoError extends Error {}
~~~

证据：types.ts:24、30-33、36、39-53、56-62、70-73、76-80。

### 2.2 快照/指纹/装配/会话（snapshot.ts / content_hash.ts / assemble.ts / session.ts）

~~~ts
// snapshot.ts
interface SnapshotValidationOptions { verifyContentHash?: boolean }
function assertRepoSnapshot(value: unknown, options?: SnapshotValidationOptions): asserts value is RepoSnapshot
function sealRepoSnapshot(base: RepoSnapshotContent): RepoSnapshot
function encodeRepoSnapshot(snapshot: RepoSnapshot): Uint8Array
function decodeRepoSnapshot(bytes: Uint8Array, options?): RepoSnapshot
function decodeRepoSnapshotText(text: string, options?): RepoSnapshot
function encodeAlgodataFile(entries: readonly AlgodataEntry[]): Uint8Array
function decodeAlgodataFile(bytes: Uint8Array): AlgodataEntry[]

// content_hash.ts
function computeRepoContentHash(content: RepoContent): string
function isContentHash(value: unknown): value is string
function sha256Hex(data: Uint8Array): string

// assemble.ts
interface RepoAssemblyOptions { algorithm: Algorithm; clock: Clock; expander?: ContentExpander; puzzleDefaults?: JsonObject }
function atomsFromRepo(snapshot: RepoSnapshot, options: RepoAssemblyOptions): Atom[]
function collectAlgodata(atoms: readonly Atom[]): AlgodataEntry[]
function orbitalFromSchedule(schedule: JsonObject): Orbital

// session.ts
interface RepoSessionOptions extends RepoAssemblyOptions { random?: () => number; seed?: string; selection?: SelectionOptions }
interface RepoSession { readonly repo: RepoSnapshot; readonly atoms: Atom[]; readonly machine: LearningMachine }
function startRepoSession(repo, options): RepoSession
function resumeRepoSession(repo, machineSnapshot, options): RepoSession
function assertRepoIdentity(machineSnapshot, repo): void
function collectSessionAlgodata(session): AlgodataEntry[]
function saveRepoSession(store, session): Promise<void>
function storedSessionFrom(session): StoredSession
function saveRepoSessionState(store, sessionStore, session): Promise<void>
function restoreRepoSessionState(store, sessionStore, options): Promise<RepoSession | null>
function startRepoSessionFromStore(store, options): Promise<RepoSession>
function resumeRepoSessionFromStore(store, machineSnapshot, options): Promise<RepoSession>
~~~

调用关系（主干）：
- DenoRepoStore.load → readV2RepoTexts → snapshotFromV2Texts → parseTomlObject / decodeAlgodataFile / assertNoLegacyTemplates / sealRepoSnapshot（deno_store.ts:35-37、63-79；from_v2.ts:34-76）。
- startRepoSessionFromStore → startRepoSession → atomsFromRepo + selectAtoms + LearningMachine.create（session.ts:58-74、199-204）。
- saveRepoSessionState → store.saveAlgodata(session.repo.algodata) + sessionStore.save(storedSessionFrom(session))（session.ts:148-155）。
- restoreRepoSessionState → sessionStore.load → store.load → assertRepoIdentity → atomsFromRepo → 按 stored.atomIdents 取 atom → LearningMachine.fromSnapshot（session.ts:163-196）。
- Web/TUI 都通过 saveRepoSessionState 持久化（web/repo_controller.ts:103-114、repo/review_demo.ts:156/161）。

### 2.3 加载/分发（deno_store / snapshot_store / envelope* / remote* / pack* / signature）

~~~ts
class DenoRepoStore implements RepoStore { constructor(directory: string); load(); saveAlgodata(entries) }
function readV2RepoTexts(directory): Promise<V2RepoTexts>
function loadClassicRepoFromDir(directory): Promise<RepoSnapshot>
function loadSnapshotFile(path): Promise<RepoSnapshot>
function convertClassicRepoDir(source, destination, options?): Promise<ConvertClassicResult>

class DenoSnapshotRepoStore implements RepoStore { constructor(directory, options?: {verifyPublicKey?, requireSignature?}); load(); saveAlgodata(entries) }
class DenoEnvelopeRepoStore implements RepoStore { constructor(envelopePath, options?: {verifyPublicKey?, requireSignature?, maxUncompressedBytes?, statePath?}) }
class RemoteSnapshotRepoStore implements RepoStore { constructor(baseUrl, options?: RemoteFetchOptions) }
class OpfsRepoStore implements RepoStore { constructor(directory, options?: {layout?: "auto"|"source"|"snapshot"}) }
function openOpfsRepoStore(options?): Promise<OpfsRepoStore>
function writeOpfsSnapshot(directory, snapshot): Promise<void>
function writeOpfsSource(directory, files: V2RepoFiles): Promise<void>

interface PackageMeta { formatVersion: 2; package: string; version: string; contentHash: string; title?; author?; desc? }
function packRepoSnapshot(source, options?): PackedContentPackage
function packageDirectoryName(meta): string
interface ContentEnvelope { format: "heurams-package"; formatVersion: 1; meta; snapshot; signature? }
function createContentEnvelope(meta, snapshot, signature?): ContentEnvelope
function encodeContentEnvelopeFile(envelope, options?): Promise<Uint8Array>
function decodeContentEnvelopeFile(bytes, options?): Promise<ContentEnvelope>
async function fetchRemotePackage(baseUrl, options?): Promise<RemotePackage>
async function fetchRemoteEnvelope(url, options?): Promise<ContentEnvelope>

function generatePackageKeyPair(): Promise<PackageKeyPair>
function signPackage(contentHash, privateKey): Promise<PackageSignature>
function verifyPackage(contentHash, signature): Promise<boolean>   // 契约：绝不 throw
~~~

### 2.4 efficiency / config

~~~ts
// efficiency/mod.ts
interface AtomSummary extends SelectableAtom { readonly ident: string; readonly electron: Electron }
function summarizeRepo(snapshot: RepoSnapshot, options: {algorithm; clock}): AtomSummary[]
function materializeAtoms(snapshot: RepoSnapshot, options: {algorithm; clock; expander?; puzzleDefaults?}, idents: readonly string[]): Atom[]

// config
interface LearningConfig { version: 1; algorithm: string; scheduledNew: number; selection: SelectionOptions; puzzleDefaults: JsonObject }
function createLearningConfig(overrides?): LearningConfig
function parseLearningConfig(value: unknown): LearningConfig
function mergeLearningConfig(base, overrides?): LearningConfig
function resolveSelectionOptions(config): ResolvedSelectionOptions
function loadLearningConfigFile(path): Promise<LearningConfig>
~~~

## 3. 数据流与状态变化

### 3.1 内容 → RepoSnapshot

- v2 目录（DenoRepoStore）：读 4 个 TOML + 可选 algodata.json 字节 + puzzles/*.lisp（按文件名排序）→ from_v2.snapshotFromV2Texts。校验 manifest.format_version=2、payload [[unit]] 结构、ident 非空唯一、algodata 版本、puzzles 名唯一，然后 sealRepoSnapshot 计算 contentHash（deno_store.ts:63-79、from_v2.ts:34-99、snapshot.ts:142-147）。
- classic 目录：读五件套文本 → snapshotFromClassicTexts：manifest 强制改 format_version=2（from_classic.ts:52-55）；typedef/schedule/payload 深度迁移 eval:→lisp:（from_classic.ts:56-77、105-111）；payload 顺序用"扫描顶层表头"恢复（from_classic.ts:66-69、132-150、268-278）；algodata 用宽容 JSON 解析（from_classic.ts:114-125、tolerant_json.ts:84-86）；puzzles 固定 []（from_classic.ts:99）。
- 字节/文本：jsonCodec（JSON，特殊数字 $num 标签）编码；decode 时默认重算 contentHash；bridge 为了 QuickJS 启动性能传 verifyContentHash:false（bridge/main.ts:252-267）。
- 所有入口最后都 sealRepoSnapshot，保证 RepoSnapshot 一定带 contentHash。

### 3.2 RepoSnapshot → 运行时 Atom → 会话

- atomsFromRepo：typedef.common（必需对象）+ orbitalFromSchedule（schedule.schedule 字符串数组 + routes 二元组）+ algodata Map + 注入的 Algorithm/Clock/Expander/puzzleDefaults → 逐个 assembleAtom（assemble.ts:33-66、80-122）。
- selectAtoms 只用 ident/isActivated()/isDue() 三个能力，返回 due/fresh/notDue/selected 四组（machine/selection.ts:31-71、99+）。
- startRepoSession：全量 atomsFromRepo（若给 selection 再做一次子集筛选）→ LearningMachine.create（带 contentHash/seed/PuzzleLibrary/puzzleDefaults）（session.ts:58-74）。
- efficiency 路径（仅 bridge）：prepareSummary → summarizeRepo 只构造 Electron（会写入算法默认值）→ selectAtoms → materializeAtoms 只对选中 ident 再构造一次 Electron+Atom（bridge/main.ts:347-408；efficiency/mod.ts:40-113）。
- 会话恢复：机器快照记录 repoContentHash，assertRepoIdentity 先比对当前仓库 contentHash，再按 stored.atomIdents 重建 atoms 并 LearningMachine.fromSnapshot（session.ts:86、101-116、163-196）。

### 3.3 状态回写（algodata 的唯一可变性）

- Electron 构造时把算法 defaults 写进传入的 algodata 对象（electron.ts:104-117）；revise 时把新记录写回同一个对象（electron.ts:185-204）。
- Atom 通过 lock/minimize/revise 在会话层决定最终 rating 再落盘（models/particles/atom.ts:129-155）。
- repo 层要求调用方回写"整张 algodata"：DenoRepoStore.saveAlgodata → encodeAlgodataFile → tmp+rename（deno_store.ts:39-45、301-321）；DenoSnapshotRepoStore/Envelope/OPFS 等同理（各自实现原子替换）。
- SessionStore 存 machine 快照 + atomIdents（json_codec 编码；Deno 用 tmp+rename，OPFS 用 writable close；session_store_deno.ts:73-84、107-147；session_store_opfs.ts:78-101）。
- 恢复后把 atomIdents 重新映射到当前仓库；缺 ident 直接 RepoError（session.ts:174-184）。

### 3.4 分发链路（只读内容 + 本地用户状态）

1. packRepoSnapshot 校验源快照、读 manifest.package/version/title/author/desc，生成 PackageMeta，剥离 algodata（snapshot.algodata=[]），contentHash 不变（pack.ts:98-136）。
2. 目录包：repo.snapshot.json + package.json（+ 可选 algodata.seed.json、signature.json）；字节确定性（meta 字段顺序固定、无时间戳）（pack.ts:143-155、pack_cli.ts:101-160）。
3. 签名：Ed25519 签 contentHash 的 UTF-8 字节，signature.json 结构固定；verifyPackage 永不 throw（signature.ts:134-189、201-229、239-263）。
4. 单文件 .heur：8 字节 magic "HEURAMS\0" + 1 字节版本 + gzip(canonical JSON envelope)；解码流式累计解压输出，超过 64MiB 立即取消（envelope.ts:56-65、234-247、356-398）；envelope 要求 snapshot.algodata 为空（envelope.ts:178-182）。
5. 远端：目录包按固定文件名顺序 fetch，meta/snapshot 互校验（contentHash、package），可选 algodata.json 合并，可选 signature.json 按三态 verify 策略处理（remote.ts:120-201）；远端 .heur 直接解码+可选验签（remote.ts:473-507）。
6. 内容/状态分离：DenoSnapshotRepoStore 与 DenoEnvelopeRepoStore 都把 algodata 写在本地（algodata.json / <x.heur>.algodata.json），内容包保持只读（snapshot_store.ts:76-109、envelope_deno.ts:147-191）。

### 3.5 配置流

- 外部 JSON/TOML → parseLearningConfig（严格：未知字段报错、缺省回落默认、puzzleDefaults 深拷贝并且只允许 JSON 值）→ LearningConfig（config/parse.ts:97-99、169-200）。
- demo 路径：loadDemoConfig 无配置文件用 DEFAULT_DEMO_CONFIG（SM-2、scheduledNew=5、cngk puzzleDefaults），有配置文件则 mergeLearningConfig(DEFAULT_DEMO_CONFIG, parsed)（demo_config.ts:26-45）。
- 消费：resolveSelectionOptions 以顶层 scheduledNew 为唯一真源，补 include* 默认后喂 selectAtoms（defaults.ts:56-68）；algorithm 名交给算法 registry（bridge/web/review 各自）。

## 4. 重要不变量 / 约定（接手必须知道）

1. RepoSnapshot 必须整体是纯 JsonValue；含 NaN/±Infinity/-0 时**只能**走 jsonCodec/encodeRepoSnapshot，禁止 JSON.stringify/JSON.parse（否则特殊数字变 null）。core/json_codec.ts:12-21、106-140。
2. payload 顺序有语义（就是内容顺序）；algodata 顺序无语义；对象键序不承诺（types.ts:5-11、FORMAT.md:31-32、242-243）。
3. contentHash 覆盖 formatVersion + manifest + typedef + schedule + payload + puzzles，不覆盖 algodata 与 contentHash 自身（content_hash.ts:29-41）；规范化编码键排序、数组保序、每值类型前缀（content_hash.ts:57-76）；纯同步 TS SHA-256（content_hash.ts:163-238）。
4. 内容指纹即仓库身份：机器快照 repoContentHash 必须与当前仓库一致才允许恢复；旧快照 null 一律拒绝（session.ts:101-116）。**因此改 typedef/payload/puzzles 的任何内容都会让旧会话无法恢复**（这是设计，不是 bug）。
5. v2 内容禁止 eval: 模板；加载/转换全链路用 legacy_guard 扫描 typedef/schedule/payload/algodata（from_v2.ts:59-66、from_classic.ts:85-92、legacy_guard.ts:13-44）。
6. payload ident 非空唯一、algodata ident 非空唯一、puzzle name 非空唯一且 source 非空；manifest.format_version=2；algodata 文件 format_version=2（snapshot.ts:37-135、198-217、from_v2.ts:36-42）。
7. Electron 对"已有但完整性校验失败"的算法数据抛错而不是静默重置；缺失算法键才补 defaults（electron.ts:104-117）。
8. 包与签名的一致性链：meta.contentHash==snapshot.contentHash、meta.package==manifest.package.trim()（snapshot_store.ts:177-196、remote.ts:424-443、envelope.ts:161-176）；algodata 永不进内容包。
9. 确定性分发：package meta 字段顺序固定、无时间戳（pack.ts:143-155）；同一输入目录包/envelope 字节可复现（测试覆盖）。
10. 写盘原子性：Deno 一律同目录 tmp-<uuid> + rename；OPFS 用 writable.close 提交，只有同步句柄环境才 truncate+write+flush 回退（deno_store.ts:301-321、session_store_deno.ts:166-182、opfs_store.ts:353-426、envelope_deno.ts:254-271）。
11. 内容/用户状态分离：内容包 algodata 空；用户状态写 sidecar/本地 algodata.json；远端 store 只读（envelope.ts:178-182、remote_store.ts:32-36）。
12. 配置默认值常量冻结；create/parse/merge 都返回全新对象（深拷贝 puzzleDefaults/selection）；selection.scheduledNew 是派生字段，单独改它不生效（defaults.ts:36-42、parse.ts:259-304）。
13. 所有 JSON 递归写入对 __proto__ 走 defineProperty（codec/tolerant/config/migrate 各自实现），新增遍历器要保持这个约定（json_codec.ts:220-235、tolerant_json.ts:444-455、config/parse.ts:457-469、migrate_templates.ts:100-104）。
14. 文件名常量集中在 paths.ts；远端另加 signature.json；不要在适配器里手写文件名（paths.ts:9-25）。
15. classic 兼容是只读入口：写入统一走 v2（FORMAT.md:234-235）。

## 5. 依赖边界

### 5.1 分层（按 import 阅读，未用图工具验证）

~~~text
core（无依赖）
  ↑
config ──→ machine/selection（只 import 类型）
  ↑
models/particles ←── repo/assemble（Electron/Atom）
puzzles/ir（type）←── repo/types
  ↑
repo/纯数据：types paths snapshot content_hash toml_util legacy_guard tolerant_json from_classic from_v2 to_v2 migrate_templates pack signature envelope remote pack_cli/convert_cli（后两者碰 Deno）
repo/平台适配：deno_store（Deno fs）、opfs_store（OPFS 句柄）、snapshot_store/envelope_deno（Deno fs）
repo/会话粘合：session（依赖 machine）、session_store_deno/opfs（依赖 machine/session_store）
  ↑
efficiency ──→ repo/assemble（orbitalFromSchedule）+ machine/selection（类型）+ models/particles
  ↑
bridge / web / repo/review_demo / main.ts（消费者）
~~~

- **repo 层并非完全"平台无关"**：repo/mod.ts 虽然注释说"纯数据"，但它同时导出 session.ts（依赖 machine）、from_classic/assemble（依赖 models/particles）、opfs_store（浏览器 API）、remote（fetch）。真正平台无关的是 types/paths/snapshot/content_hash/toml_util/legacy_guard/tolerant_json/migrate_templates/from_classic/from_v2/to_v2/assemble/pack/signature/envelope。若要在纯内核里复用"纯数据子集"，请直接 import 具体文件，不要 import barrel。
- **repo/mod.ts 内部无人使用**（grep 无任何 import），它是给外部宿主/未来包用的公共门面；但漏了 deno_store.ts、demo_config.ts、session_store_*.ts、envelope_deno.ts、remote_store.ts、pack_cli.ts、convert_cli.ts、review_demo.ts。新增模块若希望公开，需要手动加导出（repo/mod.ts:9-26）。
- efficiency 目前只被 bridge/main.ts 使用（grep 唯一非测试消费者）；它不是 repo 的子模块，但 import 了 repo/assemble，是"repo 的轻量替代入口"。改动 assemble 的 Orbital/AtomSource 语义时要同步 efficiency。
- config 反向依赖 machine/selection 的类型（config/types.ts:18），虽然只是类型，但会让"配置层"在包依赖上先于 machine；如果未来做独立 config 包要拆掉这层。
- infra 完全孤立：全仓没有任何 import 指向 infra/*（本次 grep 确认；仅 md5_test 直接 import md5.ts）。README:39、188 明确将其定位为早期工具。
- bridge/web/main/review_demo 是主要消费者；bridge 只用 repo 的 snapshot/session/types/assemble，不用任何 store/打包/远端模块。

### 5.2 运行时/环境边界

- Deno 专属：deno_store.ts、snapshot_store.ts、envelope_deno.ts、session_store_deno.ts、pack_cli/convert_cli/review_demo（Deno.*、Deno.args、import.meta.main）。
- 浏览器/宿主中立：opfs_store.ts、session_store_opfs.ts（只用结构句柄接口，不 import DOM 类型）。
- 标准 Web API：signature.ts（crypto.subtle + btoa/atob）、envelope.ts（CompressionStream/DecompressionStream/ReadableStream）、remote.ts（fetch、AbortSignal.timeout）。
- QuickJS/bridge 只用 core/repo 的纯部分 + assemble + efficiency；不加载 store/签名/envelope，所以那些模块的运行时兼容性不影响移动端，但也不要在 bridge 里间接 import（会引入 WebCrypto/CompressionStream 依赖）。

## 6. 测试覆盖情况

### 6.1 已覆盖且质量较好

- v2/classic 往返与保序、eval: 迁移的 13 处 cngk 真实模板（migrate_templates_test.ts）、宽容 JSON 错误定位、contentHash 篡改/顺序/特殊数字、快照 codec 往返。
- 分发链路覆盖很全：打包确定性/目录名/meta、snapshot_store 验签与状态覆盖、envelope 的 magic/gzip bomb/确定性/验签、remote 的超时/404/500/验签三态/algodata 合并、CLI 的主要参数路径。
- 会话与 store 集成：repo_test 覆盖 classic→v2→DenoRepoStore→machine→回写→恢复；contentHash 不匹配拒绝恢复；puzzles/*.lisp 的 v2 往返与会话进入。
- OPFS 三布局 + 同步句柄回退；md5 与 node:crypto 对拍；json_codec 的错误与幂等。
- 文件系统测试用 Deno.permissions 探测自动 ignore（repo_test.ts:329-335），所以裸 deno test 会跳过一批；CI 用 deno task test 带 --allow-read/write（deno.json:7）。

### 6.2 明显没测/覆盖不足（按风险排序）

1. **algodata 从空开始的学习持久化**：所有涉及完整会话的测试夹具都预置了 algodata（repo_test.ts:94-110 两个 ident 都有条目；OPFS/content_hash 夹具要么有 algodata 要么不跑会话）。没有测试"空 algodata → 学习 → 保存 → 重载能看到新条目"。
2. **OPFS source 布局的 puzzles**：opfs_store_test.ts:198-211 的夹具 puzzles: []，所以 10.2 的丢 puzzles 缺陷完全没被测试暴露。
3. **bridge 的 algodata 语义**：bridge_test.ts:126-170 只断言 submit/snapshot 里的 algodata 是 string，不断言内容非空；没有"空 algodata 起步"的测试。
4. **demo_config 的合并语义**：没有测试 loadDemoConfig（项目里也没有 demo_config_test.ts）；CNGK_PUZZLE_DEFAULTS 里 " 2" 这种字符串默认值只有 puzzle legacy 测试间接覆盖。
5. **xxh32 完全无测试**（没有 xxh32_test.ts）；流式 MD5/XXH32 中只有 MD5 流式有测试（md5_test.ts:44-70），XXH32 流式类未被任何测试覆盖。本次用 Python 参考实现抽查了 xxh32 一次性 API（长度 0..40、Unicode 字符串）全部一致，但这是临时验证，不是仓库测试。
6. **infra/fsm.ts 与 infra/timer.ts 零测试、零调用**。
7. **puzzle 源参与 contentHash** 没有专门测试：content_hash_test.ts:71-88 的 minimalContent puzzles 固定 []，只测了 payload/typedef 改动。
8. **CLI 边界**：convert_cli.main 的参数/输出未测（只测了 convertClassicRepoDir）；pack_cli 的签名失败回滚、envelope 覆盖已有文件、--force 清理旧文件、Windows 路径未测；review_demo 没有测试文件（CLI/迁移 legacy session/auto 模式都未测）。
9. **repo/session 的 selection 语义**：resumeRepoSession/restoreRepoSessionState 忽略 options.selection（session.ts:81-98、163-196 不应用 selection），没有测试固定这个不对称行为。
10. **远端目录包无响应体大小上限**（remote.ts:331-338 直接 arrayBuffer），没有对应防护测试（envelope 有）。
11. **错误回滚/崩溃窗口**：saveRepoSessionState 先写 algodata 再写 session（session.ts:148-155），崩溃窗口只能在代码注释里看到，无法用现有测试覆盖。

## 7. 已知缺陷 / 技术债 / 隐藏问题（按严重度）

### 7.1 P0：空 algodata 起步时新学状态不会进入 RepoSnapshot（直接影响移动端）

证据链：
- repo/assemble.ts:42-48：algodataById 来自 snapshot.algodata；没有条目的 ident 用新对象 {}，**不会回填**到 snapshot.algodata。
- models/particles/electron.ts:104-108：构造函数把算法 defaults 写进传入对象；revise 写回同一对象（electron.ts:191-204）。因此对新 ident，写的是一个游离对象。
- repo/session.ts:126-132：saveRepoSession 调 store.saveAlgodata(session.repo.algodata)，不是 collectAlgodata(session.atoms)。
- repo/session.ts:148-155：saveRepoSessionState 同样只写 repo.algodata。
- bridge/main.ts:708-710、722-724、735-737：submit/debugRate/snapshot 返回的 algodata 都是 running.repo.algodata。

最小复现（本次实际运行，非测试代码写入）：
~~~text
before: repo.algodata.length = 0
atom algodata exists in repo? false
after revise atom algodata = {"SM-2":{"efactor":2.5,"real_rept":1,...}}
repo.algodata written by saveRepoSession = []
collectAlgodata length = 1
~~~

bridge 端到端复现（用 bridge_test.ts 同款 typing 谜题、空 algodata 快照）：
~~~text
submit ok: true
submit algodata: []
snapshot algodata: []
~~~

影响面（静态证据）：
- KiriMemo 随包内容 mobile/assets/core/repo.snapshot.json 是 payload 950、algodata 0、puzzles 0（本次直接解析确认）；core_controller.dart:331-338 首次启动传 algodataJson=null，:963-975 把 bridge.snapshot 的 algodata 原样持久化。按代码推断：首次学习后的 algodata 仍是空数组，重启后进度回到"全新"。这解释了为什么内容包剥离 algodata（44e82d9）后这条路径没有被测试/演示发现——Deno review_demo 用的 build/repo-cngk 带 950 条 algodata，恰好掩盖了缺陷。
- 影响范围不限于 bridge：任何用 repo/session 的 saveRepoSession/saveRepoSessionState 且仓库没有预置 algodata 的宿主都会丢进度。
- 未验证：KiriMemo 真机行为（未运行 Flutter）；但 bridge 层已用真实代码复现。

建议修法（详见第 8 节 P0）：在 atomsFromRepo/summarizeRepo/materializeAtoms 中把"新建的 algodata 对象"按 ident 回填到 snapshot.algodata；或在 repo/session 保存前做一次 upsert（保留未选中/孤儿条目）。不要简单改成 collectSessionAlgodata(session.atoms)，那会丢掉未参与会话的条目。

### 7.2 P1：OPFS source 布局静默丢 puzzles

- 读：opfs_store.ts:150-165 只读 manifest/typedef/schedule/payload/algodata，然后 snapshotFromV2Texts({...}) 不传 puzzles → 默认 []。
- 写：writeOpfsSource（opfs_store.ts:257-269）只写 4 TOML + algodata + snapshot，不写 puzzles/；而 to_v2.V2RepoFiles.puzzles 是有的（to_v2.ts:30-31、73-76）。
- 本次复现：3 条内容、1 个 Lisp 谜题 → writeOpfsSource 后文件只有 manifest.toml/typedef.toml/schedule.toml/payload.toml/algodata.json/repo.snapshot.json，load 回来 repo.puzzles.length 从 1 变 0。
- 危害：typedef 里引用了 repo/puzzles/<name>.lisp 的仓库，浏览器 source 布局会因 PuzzleLibrary 为空在物化时失败；同时 contentHash 按缺失 puzzles 重算，和 Deno 源仓库指纹不同，跨 store 恢复会话会被 assertRepoIdentity 拒绝。
- 测试没覆盖：opfs_store_test.ts:198-211 夹具 puzzles 为空。另外 writeOpfsSource 还额外写 repo.snapshot.json（opfs_store.ts:267），与"source 布局"语义重复，容易让 snapshot 变成陈旧副本；auto 布局又优先 source（opfs_store.ts:139-140），行为上暂时没事，但容易误判。

### 7.3 P1：内容指纹校验成本与重复计算

- sealRepoSnapshot：先 computeRepoContentHash，再 assertRepoSnapshot（默认再算一遍）（snapshot.ts:142-147）。
- encodeRepoSnapshot：再 assert（默认再算）（snapshot.ts:150-153）。
- 于是 packRepoSnapshot 一轮至少 3 次全量哈希：assertRepoSnapshot(source)（pack.ts:103）、assertRepoSnapshot(去 algodata 的快照)（pack.ts:127）、encodeRepoSnapshot(snapshot)（pack.ts:132）。
- store 加载器都没有暴露 verifyContentHash 开关：DenoSnapshotRepoStore.load 先 decodeRepoSnapshot（验一次），合并 algodata 后再 assertRepoSnapshot(merged)（再验一次）（snapshot_store.ts:81-107）；opfs_store.#loadSnapshot 同样两次（opfs_store.ts:168-182）；DenoEnvelopeRepoStore 合并 sidecar 后 assert（envelope_deno.ts:148、169）。
- 只有 bridge 用了 844135f 的开关：decodeRepoSnapshotText(repoJson,{verifyContentHash:false})（bridge/main.ts:259）与 assertRepoSnapshot(repo,{verifyContentHash:false})（bridge/main.ts:637）。
- 本机实测（Deno，cngk 950 条）：verifyContentHash=false 解码 17.6ms，=true 35.7ms，即每次多约 18ms；QuickJS 下会显著放大（未实测）。建议：给 store 构造参数加 verifyContentHash 透传 + 单次 hash 结果复用；不要对不可信远端源默认关校验。

### 7.4 P2：demo 配置合并会静默把 scheduledNew 从 5 变 35

- DEFAULT_DEMO_CONFIG scheduledNew=5（demo_config.ts:26-30）。
- loadDemoConfig 有配置文件时：loadLearningConfigFile → parseLearningConfig，parse 会把缺省字段填默认值（config/parse.ts:97-99、181-197；DEFAULT_SCHEDULED_NEW=35，machine/selection.ts:82）。
- mergeLearningConfig(DEFAULT_DEMO_CONFIG, parsed) 时 parsed.scheduledNew 永远是 35（文件里没写也会被默认值填满），于是 demo 的 5 被覆盖（demo_config.ts:39-45）。
- 结论：repo:review --config my.toml（只写 algorithm）会把单次新卡预算从 5 变成 35；注释只承诺了 puzzleDefaults 不丢（那部分确实成立，因为空对象深合并）。修复需要区分"字段缺省"与"解析后默认值"，例如先对原始 JSON 做 merge 再 parse，或给 parse 增加"保留缺省"模式。

### 7.5 P2：TOML 序列化对 null 静默丢数据

- FORMAT.md:34-35 明确 payload 不能有 null；但代码没有在写入前校验。
- toml_util.stringifyTomlObject 直接 @std/toml stringify（toml_util.ts:34-37），to_v2.v2FilesFromSnapshot 用它写 4 个 TOML（to_v2.ts:67-72）；review_demo.ensureSessionRepo 也会调用（review_demo.ts:289）。
- 实测行为：stringify({a:null}) 输出 "[a]"（null 被静默丢掉，变成空表）；stringify({a:{b:null}}) 输出 "[a.b]"（空表）。RepoSnapshot 类型允许 JsonValue 里出现 null，因此从 JSON 快照转 TOML 可能静默变形。
- 建议在 stringifyTomlObject 里先深度校验"可 TOML 表示"（拒绝 null 以及 Date/非有限数字），抛 RepoError；补往返测试。

### 7.6 P2：远端目录包没有响应体大小上限

- remote.requestBytes 直接 response.arrayBuffer()（remote.ts:295-339），没有 maxBytes；而 .heur envelope 有 64MiB 解压上限（envelope.ts:64-65、356-398）。
- 对不可信远端 URL 这是内存 DoS 面；建议给 RemoteFetchOptions 加 maxBytes（或至少 content-length 预检 + 流式累计上限），目录式与 .heur 共用。

### 7.7 P3：jsonCodec.decodeText 快速路径对"Unicode 转义标签"失效

- decodeText 用 text.includes('"$num"') / '"$obj"' 判断是否需要 fromWire（json_codec.ts:89-100）。
- 若外部 JSON 把 $ 写成 \u0024（如 {"\u0024num":"Infinity"}），字符串里没有字面量 "$num"，会走快路径，特殊数字标签不会被还原（实测：解析结果是普通对象 {$num:"Infinity"}，而不是 Infinity）。
- 影响：jsonCodec.encode 不会产生这种转义，所以仓内往返安全；只有外部生成/手写/其他工具输出的 JSON 可能踩到。低风险，但修复便宜：检测到反斜杠 u 时也走慢路径，或直接检查 \u0024。

### 7.8 P3：文档与注释漂移

- FORMAT.md:68-79 说 contentHash 覆盖 manifest/typedef/schedule/payload，漏掉 puzzles；实际 content_hash.ts:30-37 包含 puzzles（README:154 反而是对的）。
- README:175 说 539 个测试，当前 545。
- FORMAT.md:94-121 OPFS source 布局没提 puzzles 目录，也没声明"source 布局不支持 puzzles"这个限制（见 7.2）。
- infra/hasher.ts:1 "TODO: 暂未提供流式 API 接口" 已过时：MD5/XXH32 类都已实现（md5.ts:179-241、xxh32.ts:147-215），只是 barrel 没导出类。
- repo/mod.ts 顶部注释说"这里只导出与平台无关的契约"（repo/mod.ts:1-7），但实际导出了 session（依赖 machine）、assemble（依赖 models）、opfs/remote（环境相关）。
- deno_store.ts:4-5 的"repo 层唯一碰 Deno fs"注释已过时（见 1.1 表注）。

### 7.9 P3：infra 死代码 / hasher 覆盖缺口

- fsm.ts、timer.ts 全仓无 import（本次 grep）；timer 还带模块级可变全局配置（timer.ts:32-54），如果未来接入需要注意测试隔离。README:39/188 承认其定位。
- xxh32.ts 无测试文件；MD5/XXH32 的 streaming 类只在 md5_test 里测过 MD5。本次临时用 Python 参考实现交叉验证了 xxh32 一次性 API（长度 0..40、Unicode 均一致），但流式类与边界（跨 buffer 拼接、种子）未验证。
- hasher barrel 不导出 MD5/XXH32 类（hasher.ts:3-4），外部要用流式只能直接 import 文件路径。

### 7.10 P3：pack_cli 的边界行为

- --envelope 目标文件存在时直接覆盖，不受 --force 约束（pack_cli.ts:223-236 直接 writeContentEnvelopeFile）；而目录包已存在会拒绝（pack_cli.ts:106-111）。语义不一致。
- 签名在目录包写完后才写 signature.json，非原子（pack_cli.ts:206-221）；签名失败会留下"内容目录已存在但无签名"的状态（退出码 1）。--force 的清理（pack_cli.ts:128-142）发生在写入前，若后续失败，旧包已被删。
- 建议统一：先在临时目录组装、最后整体 rename；或在文档里明确这些失败语义。

### 7.11 P3：Windows 路径兼容

- review_demo 多处用字符串 "/" 拼路径（review_demo.ts:242、285-320），而不是 joinPath；Deno 在 Windows 上通常能接受斜杠，但盘符/临时目录/URL pathname 解码仍有风险。
- pack_cli/deno_store/review_demo 的默认目录都由 new URL(..., import.meta.url).pathname + decodeURIComponent 推导（pack_cli.ts:47-54、review_demo.ts:50-56、main.ts:22-27）；在 Windows 上 pathname 形如 /C:/...，直接交给 Deno API 容易出问题。移动端/服务器 Linux 不受影响，但桌面 Windows 移植前要修。

### 7.12 P4：efficiency 与 assemble 的重复实现与轻微行为差

- atomsFromRepo（assemble.ts:43-64）与 materializeAtoms（efficiency/mod.ts:76-111）几乎是同一段组装逻辑；后续改 algodata 回填/Orbital/puzzleDefaults 时必须两处同步，否则会漂移。
- summarizeRepo 不校验 typedef.common（efficiency/mod.ts:40-58），materialize 才校验（efficiency/mod.ts:77-80）；所以 bridge.plan 可能成功而 createSession 失败，错误出现得比"选材阶段"晚。
- summarizeRepo 同样会通过 Electron 构造函数向 repo.algodata 写入当前算法默认值（对已有条目的算法缺失键）；它并非严格只读——注释说"只读算法状态"容易让人误会。plan/overview 每次调用都会产生这些默认值（由于 repo 是新建的，不会外泄，但会增加返回/持久化体积）。

### 7.13 P4：其他观察

- repo/session.resumeRepoSession 不使用 options.selection（session.ts:81-98），restoreRepoSessionState 也不使用；只有 startRepoSession 应用。若宿主期望"恢复时也按当前选材筛选"，需要显式改。
- collectAlgodata 只返回传入 atoms 的条目（assemble.ts:69-73）；如果误用它替代整表保存会丢未选中的进度/孤儿条目（当前实现没这么用，但这是最容易踩的 API 陷阱）。
- 内容包 package.json 的未知字段：assertPackageMeta 不拒绝未知键（pack.ts:182-207），parsePackageMeta 会把它们丢掉（pack.ts:164-179）；envelope 顶层反而严格白名单（envelope.ts:82-88、135-139）。两处策略不一致，未来扩展字段要留意。
- snapshot.assertRepoSnapshot 不校验 algodata ident 是否必须存在于 payload，也不校验 puzzles 与 typedef.common.puzzles 的引用关系；孤儿 algodata 会在整表保存时保留，但不会报错。
- DenoRepoStore.load 永远读 TOML 源，不读 repo.snapshot.json；只有 DenoSnapshotRepoStore/OPFS snapshot 布局读编译产物。混用两种目录时容易误判"我改了 snapshot 为什么没生效"。
- OPFS 的 opens 入口 openOpfsRepoStore 依赖 navigator.storage（opfs_store.ts:279-284），非浏览器宿主调用会抛清晰 RepoError；测试用内存目录绕开。

## 8. 下一步可继续的工作线索（建议优先级）

### P0（先止血，1 天内可做）
1. 修 7.1：让新 ident 的 algodata 对象进入 RepoSnapshot.algodata。
   - 建议实现：在 assemble.ts 的 atomsFromRepo 与 efficiency 的 summarizeRepo/materializeAtoms 内，新建条目时 push 到 snapshot.algodata（或返回"新建条目"并由 RepoSession 合并）；再在 repo/session.saveRepoSession/saveRepoSessionState 里对 session.atoms 做一次 upsert（按 ident 覆盖/追加），保留未选中与孤儿条目。
   - 回归测试：空 algodata 快照 → 学习 → save → 重新 load 能看到新条目；bridge 空 algodata → submit → snapshot.algodata 非空；Deno review_demo/Web 的既有 950 条路径不回归。
2. 在 KiriMemo 侧做一次真机/模拟器 smoke（未在本报告验证）：首次安装 → 学习 1 题 → 杀进程 → 重启 → 进度仍在。

### P1（本周）
3. 修 7.2：OPFS source 布局支持 puzzles/（读写 getDirectoryHandle("puzzles") + .lisp），或显式把 source 布局标记为"不支持 puzzles"并在 API/文档/类型上限制；补 puzzles 非空的 OPFS 测试；顺便决定 writeOpfsSource 是否还写 snapshot。
4. 7.3：把 verifyContentHash 透传到 DenoSnapshotRepoStore/DenoEnvelopeRepoStore/OpfsRepoStore（默认为 true，pack/远端可信源可关），并把 seal/encode 的重复哈希合并为"算一次、传结果"的内部函数；给 950 条基准测试。
5. 7.4：修 demo 配置合并语义（原始层 merge 再 parse，或 parse 保留缺省），补 loadDemoConfig 测试；确认 cngk puzzleDefaults 的 " 2" 字符串是刻意兼容 legacy（puzzles/legacy.ts:577 附近 integerLike 会 trim），不是笔误。

### P2（迭代内）
6. 7.5：TOML 写入前的可表示性校验（null 等），补往返/报错测试；更新 FORMAT.md。
7. 7.6：远端 body 大小上限 + 可选 content-length 预检。
8. 7.9：决定 infra 处置：删除 fsm/timer，或把 timer 用于可复现时钟并补测试；给 xxh32 补测试（可把本次参考向量固化）；修正 hasher barrel TODO 并导出流式类。
9. 7.8/7.12：更新 FORMAT.md（contentHash 含 puzzles、OPFS 限制、null 限制）与 README 测试数；消除 efficiency/assemble 重复逻辑（让 atomsFromRepo 基于 materializeAtoms 实现，或抽共享 buildAtom）。
10. 7.10：pack_cli 统一覆盖/回滚语义（临时目录 + rename），补签名失败/ envelope 覆盖测试。

### P3（清理）
11. 7.7：codec 慢路径判定加 Unicode 转义兼容；加一个外部转义 JSON 的测试。
12. 7.11：Windows 路径收口（统一 joinPath/fromFileUrl）。
13. repo/mod.ts 导出面整理（补/删），并考虑给"纯数据子集"单独的 barrel。
14. 补 review_demo/convert_cli 的最小 CLI 测试（参数、--reset、legacy session 迁移）。
15. 评估 efficiency 接入 repo/session 与 web/review 的收益（844135f 的目标目前只完成 bridge 的 plan/createSession；bridge overview 仍 assemble 全量，见 bridge/main.ts:545-550）。

## 9. 修改时最容易踩的坑（检查清单）

1. 不要用 JSON.stringify/JSON.parse 处理 RepoSnapshot/algodata/session：Infinity/NaN/-0 会丢；用 core/json_codec / encodeAlgodataFile / encodeRepoSnapshot。
2. 不要改 contentHash 覆盖范围或规范化编码而不升 formatVersion：所有历史 contentHash/包目录名/签名/进行中会话的身份校验都会变；改完要重新打包并让旧会话按预期拒绝恢复。
3. 不要以为 atomsFromRepo 会同步 algodata：当前新 ident 是游离对象；保存前必须确认目标条目的对象确实在 repo.algodata 里（7.1）。
4. 不要用 collectAlgodata(atoms) 直接整体保存：会丢未选中条目；正确做法是 upsert 进现有 algodata。
5. 新增 RepoSnapshot 字段/改变必填项：assertRepoSnapshot 会拒绝旧快照；加载器没有迁移层，需要 formatVersion bump 或兼容分支。
6. 改 puzzles 相关（读取顺序/命名/内容）会改 contentHash：puzzles 按文件名排序参与哈希（deno_store.ts:99-115），改排序/改名/内容都会让旧 session 失效。
7. 改 OPFS 适配器时注意两种布局的语义差异与 writeOpfsSource 的额外 snapshot 写入；浏览器里没有 Deno.stat，别引入 fs API。
8. 改 store 加载器时注意 Double verify：合并 algodata 后又 assert 一遍；若要传 verifyContentHash:false，必须确认数据源可信（远端不可信源不能关）。
9. config 的 scheduledNew 真源是顶层字段；selection.scheduledNew 只做类型校验不生效（parse.ts:281-284）。改 merge 语义时注意"缺省 vs 显式 undefined"的区别。
10. Electron 会改写传入的 algodata 对象（补 defaults），因此"读取快照"的代码也可能改内存中的快照；不要假设 assemble/summarize 是纯函数。
11. legacy_guard 扫描包括 payload 的所有字符串：内容文本本身以 "eval:" 开头会被当作遗留模板拒绝（这是 v2 的刻意约定，不是误报）。
12. 新增 TOML 字段/类型：TOML 无法表达 null、Date 会被 parseTomlObject 拒绝；写回前要校验，否则 @std/toml stringify 会静默丢 null。
13. 文件哈希/签名相关改动注意 base64url 无填充与长度契约（signature.ts:50-51、310-330）；verifyPackage 的"绝不 throw"契约不要破坏（调用方依赖 false 分流）。
14. 改 envelope 格式要同时改 magic/版本字节/formatVersion/ALLOWED_TOP_LEVEL_KEYS，并保留 gzip 流式上限；不要先解压到内存再量大小。
15. 测试要带 --allow-read --allow-write（deno task test），否则 fs 集成测试被 ignore；新增 fs 测试照现有 ignore: !fsPermissions 模式写。
16. 注意 import 边界：给 bridge 加代码不要间接 import 依赖 WebCrypto/CompressionStream/Deno 的模块；QuickJS 没有这些能力。
17. 不要在 repo 纯模块里 import Deno 全局；需要平台能力时放 *_deno.ts / opfs_store.ts，并保持 RepoStore 接口不变。
18. 写完跑 deno lint / deno fmt --check；CI 三步都会跑（ci.yml:15-22）。

## 10. 未验证 / 无法从本次阅读确认

- KiriMemo 真机/模拟器行为：仅基于其 Dart 源码静态阅读（core_controller.dart:331-338、963-975）与随包快照内容（algodata 0）推断，未运行 Flutter。
- QuickJS 下哈希/组装的具体耗时：只在 Deno 下测了 17.6/35.7ms；移动端数量级未测。
- 真实浏览器 OPFS 行为（createWritable 原子性、worker 限制、隐私模式）：测试用内存假目录，未在浏览器验证。
- CompressionStream gzip 在不同引擎的字节级确定性：测试只验证同一运行时两次编码相同，未跨运行时对拍。
- xxh32/MD5 流式类跨 buffer 拼接与种子边界：只抽查了 xxh32 一次性 API；流式未验证。
- remote 真实 HTTP 服务器/TLS/重定向/超时中断行为：测试用 mock fetch。
- Windows 路径与桌面端打包流程：未在 Windows 验证。
- 未用静态分析工具验证"无循环依赖"；结论来自逐个 import 的人工阅读。

## 11. 附录：本次验证命令与关键证据索引

~~~text
# 状态
git log --oneline -20
git status --porcelain
git log -1 --format='%ad %h %s' -- <file>        # 逐文件最近提交

# 测试/lint/格式
cd src/heurams
deno test --allow-read --allow-write repo/ core/ config/ infra/ efficiency/   # 221 passed
deno test --allow-read --allow-write .                                       # 545 passed
deno lint repo/ core/ config/ infra/ efficiency/                             # clean
deno fmt --check repo/ core/ config/ infra/ efficiency/                      # clean

# 指纹成本（cngk 950 条，Deno）
decodeRepoSnapshotText(text,{verifyContentHash:false})  # 17.6ms
decodeRepoSnapshotText(text,{verifyContentHash:true})   # 35.7ms

# 复现 7.1（脚本内联，不落盘）：空 algodata → atomsFromRepo → activate/revise
# 输出：repo.algodata = []，atom 内有完整 SM-2 状态，collectAlgodata 长度 1

# 复现 bridge 7.1：空 algodata 内容包 → createSession → submit
# 输出：submit ok: true，submit/snapshot algodata 均为 []

# 复现 7.2：writeOpfsSource + OpfsRepoStore.load（内存目录）
# 输出：文件列表无 puzzles；puzzles 1 → 0

# 复现 7.5：@std/toml stringify({a:null}) → "[a]"（值丢失）

# 复现 7.7：decodeText('{"x":{"\u0024num":"Infinity"}}') → 普通对象，非 Infinity
~~~

关键证据索引（按主题）：
- 格式与指纹：types.ts:39-53；content_hash.ts:29-41、57-76；snapshot.ts:37-135、142-153；FORMAT.md:68-79。
- 加载：deno_store.ts:35-45、63-116；from_v2.ts:34-99；from_classic.ts:49-102、132-150；tolerant_json.ts:84-111。
- 装配/会话：assemble.ts:33-73；session.ts:58-196；electron.ts:104-117、191-204；atom.ts:141-155。
- 持久化：session_store_deno.ts:54-100；session_store_opfs.ts:64-102；snapshot_store.ts:76-163；envelope_deno.ts:147-191。
- 打包/签名/远端：pack.ts:98-231；pack_cli.ts:101-248；signature.ts:134-263；envelope.ts:101-264、356-398；remote.ts:120-201、295-348。
- 配置：config/parse.ts:75-157、169-437；config/defaults.ts:18-42、56-68；config/deno.ts:14-41；repo/demo_config.ts:20-45。
- 效率层：efficiency/mod.ts:29-113；唯一消费者 bridge/main.ts:347-408、545-550。
- 测试：repo_test.ts:140-657；content_hash_test.ts:90-169；pack_test.ts:120-1010；remote_test.ts:196-642；opfs_store_test.ts:198-343；bridge_test.ts:62-170。
- 文档：README.md:33-39、130-175、188；FORMAT.md:225-243；deno.json:2-16；ci.yml:15-22。
