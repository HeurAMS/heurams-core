# KiriMemo（Flutter 移动端）深读交接报告


> ⚠️ 历史快照（2026-11-14 前后）：本文的 HEAD/测试数/行为可能已变化；当前状态以 README.md、AGENTS.md 与 tools/features.toml 为准。

> 读者：接手 HeurAMS 项目的 Lead / 后续开发者
> 范围：`KiriMemo/` 全部 Dart 代码、`test/`、`docs/CORE_INTEGRATION.md`、`tool/sync_core.sh`、`pubspec.yaml`、`README.md`、`assets/core/` 资产边界
> 只读阅读，未修改任何源码/测试；本文件是唯一写入。
> HEAD：`6eecba1 fix(debug): 调试菜单只留可点击操作`（2026-11-14 21:31，作者 Wang Zhiyu），工作树干净（`git status --porcelain` 为空）。
> 注意：KiriMemo 是**独立 git 仓库**，仓库根就是 `KiriMemo/`（2026-11-19 从 `KiriMemo/mobile/` 上移，现为 HeurAMS 通用跨平台客户端）。它不在 heurams-core 仓库里，路径关系是 `KiriMemo/.. = 工作区根`，`tool/sync_core.sh` 正是按这个相对路径找核心。

## 0. 本次我实际做过的验证（可复现）

| 验证 | 命令 | 结果 |
| --- | --- | --- |
| 单元/组件测试 | `cd mobile && flutter test` | **All tests passed! 131 passed，2 skipped**（skip 的是 `test/core_bridge_native_test.dart` 的两个真实 QuickJS 集成用例，需 `KIRI_NATIVE_BRIDGE_TEST=1`） |
| 静态分析 | `dart analyze lib test` | **No issues found!**（README 已提示本机路径含中文时 `flutter analyze` 会崩，见 README:54-56） |
| 内核资产一致性 | `sha256sum assets/core/heurams-core.js heurams-core/build/kiri/heurams-core.js` | 相同 `95b5d8a5…b104` |
| 内容包一致性 | `sha256sum assets/core/repo.snapshot.json build/packages/cngk-t-0.1.0-6eda5a6c69e8/repo.snapshot.json` | 相同 `f2e7e77a…b776`；contentHash=`sha256:6eda5a6c69e83e6cc1ff3b47bdead1943b59bba1a821860d52cb3e84b7b9fcc0`，manifest=`高考必背古诗文-筛选` / `cngk-t`，950 条 |
| 真实 IR 只读探测 | 用 node 直接 load `assets/core/heurams-core.js` + 真实 repo/config，跑 150 个会话/1200 道 cloze + 一整轮 140 题 | 见 §4、§8 的实测结论（未改任何文件） |

最近提交在做的事（`git log --oneline -20`）：2026-11-14 晚上连续 6 个提交集中在**复习界面重做**：
`6cf6812` 答完自动提交、正确直接跳题 → `360a337` 简化选词样式/跳题动画 → `2b13639` 去调试信息、简化填空框、顶栏收敛 + 存档加 `puzzleBankVersion` → `e14193e` 阶段进度 + 调试菜单聚合 + 词库只显示答案 → `6eecba1` 调试菜单只留可点击项。对应 core 侧 `4ae4d87 feat(core): cloze 词库只保留答案并暴露阶段进度`。**这条线基本收口（测试全绿），但文档没跟上，且有一处潜在 UX 缺陷（见 §8-A3/A4）。**

---

## 1. 模块职责（一句话）

KiriMemo 是 HeurAMS 内核的 Flutter 客户端：**所有学习/排程/判分/选材逻辑都在编译后的 `assets/core/heurams-core.js`（QuickJS）里**，Dart 侧只负责「桥接内核 + 持有唯一会话 + 本地持久化 + 把 Puzzle IR 渲染成 UI + 客户端设置」。

---

## 2. 文件清单与作用（行数以 `wc -l` 计）

### 2.1 入口与外壳

| 文件 | 行数 | 作用 |
| --- | --- | --- |
| `lib/main.dart` | 122 | 应用入口：先加载客户端外观（避免闪主题）→ 读外部内核覆盖 → 创建唯一 `CoreController` → **不 await** 初始化（`unawaited`，失败只写 error），`runApp`；注册 LICENSE；根组件监听 `appThemeSettings` 并用 `CoreScope` 注入 controller（main.dart:23-73,84-122） |
| `lib/app_shell.dart` | 63 | 底部四导航（学习/管理/统计/账户），`IndexedStack` 保留各页状态（app_shell.dart:8-32） |
| `lib/app_startup.dart` | 9 | `ValueNotifier<Duration?>` 启动耗时，关于页只读 |
| `lib/app_info.dart` | 28 | 应用名/版本/`GIT_COMMIT` dart-define/官网常量 |
| `lib/app_theme.dart` | 223 | `AppSeed`/`AppFont`/`AppThemeSettings`（seed/font/scale/oledBlack/customFontLabel）、全局 `appThemeSettings`（:154）、自定义字体注册（:158-162）、`buildAppTheme`（:165-223，OLED 纯黑 + 页面转场覆盖） |
| `lib/app_spacing.dart` | 33 | 间距 token |
| `lib/system_info*.dart` | 9/131/28/4 | 关于页系统信息：条件导入，native 读 `/proc`+getprop，web 占位 |

### 2.2 `lib/core/`（内核桥与状态，最重要）

| 文件 | 行数 | 作用 |
| --- | --- | --- |
| `core_bridge.dart` | 239 | 抽象桥接口 + `CoreBridgeException`（含 `isStaleSession`）+ envelope 解析 `decodeCoreEnvelope` + 错误码→中文 `coreErrorText`；条件导入 native/web（:3-5） |
| `core_bridge_native.dart` | 353 | 生产实现：`flutter_js` 的 `IsolateQjs`（独立 isolate）。外部脚本优先、失败回退内置（:65-97）；`_boot` 校验 `HeurAMS.protocolVersion`（:99-145）；所有参数经 `_jsString` 安全转义（:342-349） |
| `core_bridge_web.dart` | 265 | web 实现：`dart:js_interop` 直接调 `globalThis.HeurAMS`（:14-63）；只在 Flutter web 编译 |
| `core_controller.dart` | 1058 | **应用级唯一会话持有者**（`ChangeNotifier`，`implements CoreSession`）：初始化/恢复、submit/debugRate/reset、配置校验与重建、存档写盘、overview 缓存、错误态 |
| `core_session.dart` | 47 | UI 与控制器之间的最小契约（收藏/调试/复习页只依赖它；`stage*` 是最近新增的默认 getter） |
| `core_scope.dart` | 29 | `InheritedNotifier<CoreController>` 注入（`of`/`maybeOf`） |
| `core_models.dart` | 672 | bridge JSON → 强类型（`CorePlan/CoreState/CoreOutcome/CoreSessionSnapshot/CoreCreateSessionResult/CoreSubmitResult/CoreDebugRateResult/CoreResetResult/CoreStats/CoreEntry/CoreLoadDay/CoreOverview/CoreRepoMeta/CoreLispiteEvalResult`）；当前 state 契约见 §4 |
| `core_state_store.dart` | 277 | 会话存档：`StoredCoreSession`（session/algodata/plan/configFingerprint/**puzzleBankVersion**）、`kCorePuzzleBankVersion=2`（:18）、键含 contentHash（:129-135）、单 blob 原子写、版本迁移即清空、损坏自愈、`InMemorySessionStore` |
| `core_config_store.dart` | 94 | 内核配置持久化 `kiri.core.config`（单字符串键）+ 内存实现 |
| `core_settings.dart` | 63 | 内核 config 的类型化只读视图（调试页展示用），`clozeMinDenominator` 兼容 `" 2"` 字符串 |
| `client_settings_store.dart` | 257 | 客户端设置文档：`ClientSettings{formatVersion,appearance,review,sync}`、`ReviewSettings{showDebugActions,showHintButton,showFavoriteButton}`、全局 `appClientSettings`（:132）；带旧扁平格式兼容（:106-128） |
| `settings_schema.dart` | 280 | 设置页数据结构：section/field/category 定义与搜索元数据（:87-280），**UI 不硬编码设置项** |
| `puzzle_renderer.dart` | 1586 | **Puzzle IR v1 通用渲染器 + 交互构造 + 反馈模型**：`collectPuzzleWidgets` 遍历（:250-326）、`buildPuzzleInteraction`（:437-498）、`buildPuzzleFeedback`（:508-572）、`PuzzleRenderer` 16 种原语渲染（:666-1436）、**词库选词填空**（:1019-1169） |
| `favorite_store.dart` | 92 | 本地收藏（按 contentHash 隔离，`kiri.client.favorites`），不进内核 |
| `account_profile_store.dart` | 93 | 本地账户资料（昵称/阶段/头像色），`kiri.client.profile` |
| `kernel_override_store.dart` / `_io.dart` | 58 / 91 | 外部内核 JS 覆盖：web 内存版、native 文件版（`kernel-override.js` + `.failed` 标记） |

### 2.3 `lib/pages/`

| 文件 | 行数 | 作用 |
| --- | --- | --- |
| `core_study_page.dart` | 1025 | **复习页（最近改版核心）**：只依赖 `CoreSession`；顶部返回 + 阶段进度 + 调试菜单，中部 `PuzzleRenderer`，底部提示/收藏/重填，**自动提交 + 答对直接跳题 + 答错反馈卡**；完成页可重开一轮 |
| `study_page.dart` | 556 | 学习首页：真实 plan 驱动；无内核/加载中/错误三态；「开始学习」→ `controller.startSession()` → `CoreStudyPage`（:529-551）；未接入口点会提示「尚未接入内核」（:554-556） |
| `settings_page.dart` | 1164 | 设置：分类首页 + 搜索 + 分类详情（真正 push 路由）；内核设置走 `applyCoreSettings`、危险操作二次确认；客户端外观即时生效并落盘 |
| `core_debug_page.dart` | 502 | 内核调试页：当前会话 JSON/IR/结构化设置/快速通过/失败/重置/清空/复制 IR/OOBE 入口/外部脚本导入移除 |
| `manage_page.dart` | 135 | 管理页：无限 PageView + TabBar 的「单元集/计划/算法」 |
| `manage_tabs.dart` | 760 | `DeckTab/PlanTab/AlgorithmTab`（都基于 overview/plan，含三态：错误/加载/空） |
| `deck_detail_page.dart` | 520 | 单元集详情：`overview.entries` 懒加载列表（上限 500，超限有提示），条目状态/间隔/下次日期 |
| `algorithm_detail_page.dart` | 240 | 算法详情 + 设为当前算法（走 `applyCoreSettings`，二次确认） |
| `stats_page.dart` | 1070 | 统计：条目总览 + 14 天负荷 + 时间/正确率/趋势（无事件日志 → 全部「暂无记录」）+ 分享 |
| `account_page.dart` | 288 | 账户页：资料卡 + 真实已学/已掌握 + 功能入口 |
| `account_profile_page.dart` | 332 | 资料编辑（昵称/阶段/头像色/登出）、在线数据未接入提示 |
| `oobe_page.dart` | 900 | OOBE 五步设置引导（仅调试入口，不参与正式首启）；会真实写客户端设置/本地资料 |
| `about_page.dart` | 319 | 关于：版本/协议/运行时/启动耗时/系统信息，可复制，打开官网 |
| `docs_page.dart` | 308 | 文档页（内容留空）+ 底部助手 sheet，发送直接提示「助手尚未接入模型」（:118-120） |
| `feedback_page.dart` | 77 | 反馈表单，提交提示「示例，尚未接入后端」（:23-26） |
| `qr_scan_page.dart` | 246 | 扫码界面**仅视觉骨架**（取景框/扫描线），相机/识别未接（:6-10） |
| `js_console_page.dart` | 448 | 开发者 JS 控制台（`controller.evalJs`） |
| `lispite_repl_page.dart` | 617 | Lispite REPL（持久解释器、辅助键长按连发、物理键盘历史） |
| `developer_tools_page.dart` | 69 | 开发者工具聚合入口（REPL / JS / 调试 / 页面索引） |
| `debug_page.dart` | 164 | 手写页面索引（**新增页面要在这里补一条**，debug_page.dart:27-32） |
| `discover_tab.dart` | 44 | 发现页空态（明确不做在线资源） |

### 2.4 `lib/models/` / `lib/widgets/`

- `models/study_plan.dart`(101)：`CorePlan → StudyPlan` 展示映射，`secondsPerItem=13` 经验常量（:44）。
- `models/catalog.dart`(213)：`DeckInfo/PlanInfo/AlgorithmInfo`（管理页展示 + 算法静态说明）。
- `models/deck_entry.dart`(106)：`CoreEntry → DeckEntry`，fresh 的 daystamp=0 显示「—」（:71-88）。
- `models/study_stats.dart`(197)：`CoreOverview → StudyStats`，无事件日志字段恒 0/空。
- `models/app_status.dart`(72)：顶部状态条（streak 恒 0、sync=unknown，不伪装）。
- `models/account_profile.dart`(75)：资料模型 + **`AccountProfile.sample` 假样本（:66-74）**。
- `widgets/`：`app_notice.dart`(80) 统一浮动提示；`stat_block`(61)、`grouped_list_section`(123)、`lisp_code_view`(158，**已无生产引用**)、`batch_selection_bar`(77，**完全无引用**)。

### 2.5 资产 / 文档 / 工具 / 配置

| 路径 | 作用 |
| --- | --- |
| `assets/core/heurams-core.js` (8273 行，270 KB) | 核心编译产物（**生成物，不要手改**）：`globalThis.HeurAMS`，协议 v1 |
| `assets/core/repo.snapshot.json` (335 KB) | cngk-t 内容包快照（950 条 + algodata 模板 + puzzles + contentHash） |
| `assets/core/config.json` (9 行) | 默认 `NSP-0 / scheduledNew 35 / cloze.min_denominator " 2" / mcq.max_riddles_num "2"` |
| `docs/CORE_INTEGRATION.md` (458 行) | 官方边界/资产/存档/错误码/调试约定（**部分已过期，见 §8-A2**） |
| `README.md` (102 行) | 定位、开发/打包/web 命令、目录、许可（**复习界面描述已过期**，README:30-32） |
| `tool/sync_core.sh` (43 行) | 唯一同步入口：`deno task bridge:build -- --out assets/core/heurams-core.js`（:20）→ 从 `build/packages` 取 snapshot（:23）→ 生成 config.json（:30-40） |
| `tool/test_native_bridge.sh` (27 行) | 真实 QuickJS 桥集成测试包装器（设置 `KIRI_NATIVE_BRIDGE_TEST=1` + `LD_LIBRARY_PATH`） |
| `pubspec.yaml` (100 行) | 依赖：`flutter_js ^0.8.7`、`shared_preferences`、`file_selector`、`path_provider`、`url_launcher`、`flutter_svg`；资产：LICENSE + `assets/branding/logo.svg` + `assets/core/` |
| `web/index.html` | **必须在 flutter_bootstrap.js 之前**加载 `assets/assets/core/heurams-core.js`（web 下多一层 assets，:43） |

### 2.6 `test/`（18 个文件，3600+ 行）

`core_controller_test.dart`(1154)、`puzzle_renderer_test.dart`(674)、`manage_pages_test.dart`(649)、`settings_page_test.dart`(542)、`widget_test.dart`(420)、`core_study_page_test.dart`(388)、`stats_page_test.dart`(346)、`lispite_repl_page_test.dart`(173)、`review_debug_buttons_test.dart`(158)、`core_bridge_native_test.dart`(75)、`lisp_highlight_test.dart`(72)、`oobe_page_test.dart`(64)、`study_plan_test.dart`(57)、`js_console_page_test.dart`(46)、`kernel_override_store_test.dart`(46)、`app_theme_test.dart`(44)、`account_profile_store_test.dart`(32)、`qr_scan_page_test.dart`(19)。

---

## 3. 关键类型 / 接口 / 调用关系

### 3.1 分层（硬边界）

~~~
UI pages (CoreStudyPage / StudyPage / SettingsPage ...)
   │ 只读 CoreScope.of(context) 或显式传入
   ▼
CoreController (ChangeNotifier, implements CoreSession, 单例语义)
   │ 只依赖 CoreBridge 抽象 + SessionStateStore/CoreConfigStore
   ▼
CoreBridge (core_bridge.dart)
   ├─ NativeCoreBridge  (flutter_js IsolateQjs, 独立 isolate → Future)
   └─ WebCoreBridge     (dart:js_interop, 同步调用)
   │ 字符串参数 + JSON envelope
   ▼
assets/core/heurams-core.js  →  globalThis.HeurAMS (protocolVersion=1)
~~~

### 3.2 核心签名（精简）

~~~dart
// core_session.dart —— 复习页只认这个
abstract class CoreSession extends ChangeNotifier {
  Map<String, dynamic>? get instance;   // 当前 Puzzle IR；完成/未就绪为 null
  bool get finished;
  String? get atom => null;
  String? get repoContentHash => null;  // 新增：收藏命名空间
  String? get stage => null;            // 新增：路由值 recognition/...
  String? get stageName => null;        // 新增：中文名「新记忆」
  int? get stagePosition => null;       // 新增：阶段内第几个 atom（0 起）
  int? get stageTotal => null;          // 新增：阶段队列长度
  bool get busy;
  String? get error;
  Future<Map<String, dynamic>> submitInteraction(Map<String, dynamic> interaction);
  Future<void> debugRate(int rating);
  Future<void> resetSession();
}

// core_bridge.dart —— 平台差异只在这里
abstract class CoreBridge {
  Future<void> initialize(); bool get isReady; int get protocolVersion;
  String get kernelVersion; String get runtimeName;
  Future<CorePlan> plan({required String repoJson, String? configJson, String? algodataJson});
  Future<CoreOverview> overview({required String repoJson, String? configJson, String? algodataJson, int? limit});
  Future<CoreCreateSessionResult> createSession({required String repoJson, String? configJson, String? sessionJson, String? algodataJson, String? seed});
  Future<CoreState> fetchState(String handle);
  Future<CoreSubmitResult> submit(String handle, Map<String, dynamic> interaction);
  Future<CoreDebugRateResult> debugRate(String handle, int rating);
  Future<CoreSessionSnapshot> snapshot(String handle);
  Future<CoreResetResult> resetSession(String handle);
  Future<void> disposeSession(String handle);
  Future<String> evalJs(String source);        // 默认 NOT_SUPPORTED
  Future<CoreLispiteEvalResult> lispiteEval(String source);
  Future<void> lispiteReset();
  void dispose();
}

// core_controller.dart —— 应用级能力
Future<bool> initialize(); Future<bool> retryInitialize();
Future<bool> startSession();                 // 首页入口；finished 时自动 reset
Future<void> refreshPlan(); Future<bool> refreshOverview();
Future<Map<String,dynamic>> submitInteraction(Map<String,dynamic>);
Future<void> debugRate(int); Future<void> resetSession();
Future<bool> applyCoreSettings({String? algorithm, int? scheduledNew, int? clozeMinDenominator});
Future<bool> resetLearningProgress(); Future<bool> resetCurrentSession();
// 只读视图：plan/corePlan/state/overview/stats/entries/algorithms/deckName/repoContentHash/
//          configJson/configAlgorithm/scheduledNew/clozeMinDenominator/configFingerprint/
//          puzzleIndex/puzzleCount/storageWarning/lastErrorCode/overviewError/sessionHandle
~~~

### 3.3 关键调用链

- 复习页提交：`CoreStudyPage._submit` → `CoreSession.submitInteraction` → `CoreController.submitInteraction`（core_controller.dart:537-556）→ `bridge.submit` → `_applyState` → `_persist`（snapshot→store）→ `unawaited(_fetchOverview())`。
- 自动提交：`PuzzleRenderer.onChanged`（输入/点选/点词/选评分）→ `_CoreStudyPageState._onRendererChanged` → `_interactionComplete` 为真 → `_submit()`（core_study_page.dart:372-383）。
- 配置变更：`SettingsPage` 二次确认 → `applyCoreSettings` → snapshot 拿 algodata → `bridge.plan` 校验 → `createSession(algodata + 新 config)` → 清旧存档/释放旧句柄 → 保存 config → 刷新（core_controller.dart:627-750）。
- 启动：`main` 创建 controller → `initialize` → 读 repo/config 资产 → 解析 meta/contentHash → `bridge.initialize`（eval JS）→ 决定 config（store 优先）→ `store.migrate` → 读存档（**先按 puzzleBankVersion 判旧题面，再按 configFingerprint 判 stale**）→ `createSession`（BAD_CONFIG/stale 时自动清档重建）→ `_applyState` → `_persist` → `unawaited(_fetchOverview)`（core_controller.dart:285-411）。
- 反馈/跳题：`_submit` 中 `correct==true || correct==null` 直接切下一题（不展示反馈卡）；`correct==false` 才存 `_outcome/_interaction/_pendingInstance` 展示反馈，底部按钮变「下一题」（core_study_page.dart:298-336,731-773）。

---

## 4. 数据流与状态变化

### 4.1 内核 state 的真实形状（实测，node 只读探测）

~~~jsonc
// HeurAMS.state(handle) 的 data（= CoreState）
{
  "instance": { "irVersion":1, "id":"临安春雨初霁:0:0", "kind":"cloze",
    "seed":"seed-0", "needs":[...], "data":{...},
    "view": { "type":"column", "gap":"md", "children":[
      { "type":"cloze", "tokens":[
          {"type":"text","text":"临安"},
          {"type":"blank","id":"blank-0","width":2},
          {"type":"text","text":"初霁"}],
        "bank":["春雨"], "size":"md" },
      { "type":"actions", "children":[
          {"type":"button","action":"submit","label":"提交","tone":"primary"},
          {"type":"button","action":"reset","label":"重置","tone":"neutral"}]}]},
    "grading": { "mode":"auto", "expected":{"blank-0":"春雨"},
                 "normalize":["trim"], "rating":{"correct":4,"wrong":2} },
    "capabilities":["actions","button","cloze","column"] },
  "finished": false,
  "atom": "临安春雨初霁",
  "phase": "新记忆",              // = processionName ?? router.state（中文展示名）
  "stage": "recognition",         // = 路由状态枚举
  "stageName": "新记忆",
  "stagePosition": 0,             // 阶段内 atom 序号（0 起）
  "stageTotal": 35,
  "puzzleIndex": 0, "puzzleCount": 1,
  "plan": { ... }
}
~~~
- 生成处：`assets/core/heurams-core.js:8104`（state 映射）、`:620`（RouterState 枚举：`unsure/quick_review/recognition/final_review/finished`）、`:4576`（machine.progress getter；无 procession 时 `processionName=null, stagePosition=0, stageTotal=0`）。
- cloze 词库生成：`assets/core/heurams-core.js:1536` `const bank = shuffleInPlace([...Object.values(expected)], random)`——**词库只含答案且去重**，没有干扰项；`:1542` 的 cloze 节点不再带 label（与「去掉冗余标题」一致）。

### 4.2 一轮完整会话的阶段流转（实测 1 个 seed）

`recognition`（35 个 atom × 1 道 cloze，stagePosition 0→34）→ `final_review`（35 个 atom × **2 道题**：cloze(auto) + recognition(self-rate)，stagePosition 0→34）→ `finished`（instance=null，position=0,total=0）。有到期项时还会出现 `quick_review`（本轮新内容未出现）。关键点：**stagePosition/stageTotal 以 atom 计，不是以谜题计**，所以 final_review 里「总复习阶段 1/35」会停留两道题。

### 4.3 本地存档

~~~jsonc
// shared_preferences key: kiri.core.state.session.<sanitized contentHash>
{ "session":"<jsonCodec 文本字符串>", "algodata":"<jsonCodec 文本字符串>",
  "plan":{...}, "configFingerprint":"8 位 hex", "puzzleBankVersion":2 }
~~~
- 读取顺序：`migrate()`（版本不同→全清）→ 读存档 → **`puzzleBankVersion < 2` 时丢弃 sessionJson、保留 algodata 重建**（core_controller.dart:316-322）→ 再判 `configFingerprint`（:323-329）。
- 写入时机：初始化成功后、每次 submit/debugRate/reset、applyCoreSettings 后（core_controller.dart:378,546,568,606,706,785）。
- 失败语义：写失败只设 `storageWarning`，不中断学习（core_controller.dart:963-988）。

### 4.4 两份设置（严格分开，不要混）

| | 内核配置 | 客户端设置 |
| --- | --- | --- |
| key | `kiri.core.config` | `kiri.client.settings` + `kiri.client.profile` + `kiri.client.favorites` |
| 存储 | `CoreConfigStore` | `ClientSettingsStore` / `AccountProfileStore` / `FavoriteStore` |
| 内容 | algorithm / scheduledNew / puzzleDefaults | seed/font/scale/oledBlack + review 开关 + 资料/收藏 |
| 生效 | 经内核校验 → **重建会话** | 立即 setState/ValueNotifier |

---

## 5. 重要不变量 / 约定 / 坑（接手必读）

1. **UI 不得绕过 CoreBridge 写业务规则**；排程/判分/选材/词库全在内核（docs/CORE_INTEGRATION.md:33-46, README:52）。Dart 只能做展示映射（`StudyPlan.fromCore`、`DeckEntry.fromCore`、`StudyStats.fromOverview`）。
2. **不手改 `assets/core/` 三件套**：改核心后跑 `tool/sync_core.sh`；当前资产与 core build 输出 sha 完全一致（§0）。
3. **contentHash 是存档命名空间**：内容包一变，旧存档自然失效；`write()` 会清掉其它 hash 的 key（core_state_store.dart:204-220）。
4. **configFingerprint = 规范化 JSON 的 FNV-1a**：任何配置文本变化（包括空白）都会让存档失效（core_state_store.dart:115-126, core_controller.dart:904-914）。写 `min_denominator` 必须保持字符串 `" 3"`（core_controller.dart:893），否则和内核 demo 配置形态不一致。
5. **会话存档结构变更策略**：当前是「版本不同就全清，不迁移」（core_state_store.dart:160-179）；`puzzleBankVersion` 是**字段级**失效（缺省=0），与 `kCoreStateStoreVersion` 是两套机制——加字段可以走缺省迁移，但文档要求「结构变更升版本」（docs:212）。
6. **`_configMap` 深合并要 `Map.of` 复制**：`Map.cast` 是视图，直接写会反向污染缓存（core_controller.dart:884-891）。
7. **auto-submit 的前置条件**：`_autoSubmitEnabled` 为真时底部不渲染「提交」按钮；因此凡是能进入自动提交路径的题面，必须保证 `_interactionComplete` 一定能被用户操作填满（见 §8-A3 的反例）。
8. **渲染器两处必须同步**：新增 IR 原语要同时改 `_renderNode`（视觉）和 `collectPuzzleWidgets`（交互收集）；只改前者会让该 slot 不参与提交（puzzle_renderer.dart:250-326, 870-893）。
9. **换题用 `_revision` 递增 + ValueKey**：否则 `PuzzleRendererState` 会复用上一题输入（core_study_page.dart:497-512, 385-397）。
10. **`AppNotice`（浮动提示）会遮挡底部按钮**：测试里要 `pump(Duration(seconds:4))` 等它消失（review_debug_buttons_test.dart:135-137）。
11. **中文路径**：用 `dart analyze`，不要 `flutter analyze`（README:54-56）；测试/构建命令都在 `mobile/` 下执行。
12. **web 资产路径多一层**（`assets/assets/core/heurams-core.js`，web/index.html:43）；native 用 `rootBundle` 读同路径资产（core_bridge_native.dart:29）。
13. **native 真桥测试默认跳过**：`tool/test_native_bridge.sh`（需 `flutter_js` 的 linux/shared .so）。
14. **`sync_core.sh` 选 snapshot 用 `sort | tail -1`**（tool/sync_core.sh:23）：将来 `build/packages` 下出现多个内容包时可能挑错包；当前只有 cngk-t 一个。
15. **调试页是手写页面索引**：新增页面要在 `debug_page.dart:32-114` 补一条（注释已强调）。

---

## 6. 与其它模块的依赖边界

- **heurams-core（Deno/TS）**：拥有调度算法、谜题实例化（含 cloze 词库/阶段进度）、内容包打包、bridge JS 生成。KiriMemo 只消费 `build/kiri/heurams-core.js` 与 `build/packages/**/repo.snapshot.json`。**接口变更（如 e14193e/4ae4d87 的 stage*/bank）必须双向同步：core 改 state 字段 → mobile 改 `CoreState`/文档；mobile 需要新能力 → 先改 core 再 sync。**
- **cngk 内容包**：由 core 仓库 `repo:pack` 产出；mobile 只随包分发。内容侧问题（如单词语条只有一个空）不能靠 UI 伪造题面（docs:380-392 已知限制）。
- **本地平台**：`shared_preferences`（所有持久化）、`flutter_js`（iOS 用 JavaScriptCore、Android/Linux 用 QuickJS，见 core_bridge_native.dart:51-53 注释）、`file_selector`（导入字体/内核脚本）、`path_provider`（内核覆盖文件）、`url_launcher`（官网）。
- **不依赖**：无网络/后端/账号服务（离线版）；无 CI 配置（只有本地命令验证）。
- **文档边界**：`docs/CORE_INTEGRATION.md` 是跨仓库契约文档，归属 mobile 仓库，但描述的是 core 的 bridge 协议；core 侧也有 `src/heurams/bridge/README.md`（4ae4d87 更新过），两边容易不同步。

---

## 7. 测试覆盖情况

### 7.1 覆盖了什么（按文件）

- `core_controller_test.dart`：初始化/存档恢复/配置指纹失效/旧题面(puzzleBankVersion=0)迁移/BAD_CONFIG 回落/stale 清档/重试；submit/debugRate/reset/startSession；错误码文案；SessionStateStore（含 SharedPreferences roundtrip 与版本清空、损坏自愈）；overview 解析/缓存/失败保留旧值/自动刷新；applyCoreSettings（先 plan 校验、保留 algodata 重建、失败不落盘、越界拒绝）；resetLearningProgress/resetCurrentSession；CoreConfigStore。**这是最扎实的一层。**
- `puzzle_renderer_test.dart`：cloze/choices/input 收集；**词库点选/退回（:142-190）**；多选顺序；self-rate 收集与无按钮自动提交；IR actions 回调；16 原语渲染/未知降级；after-submit reveal；折叠 reveal 仍参与提交；纯逻辑（collect/进度/反馈）。
- `core_study_page_test.dart`：cloze 填完自动提交并跳题；选择题答错展示作答/正确答案/rating 并出现「下一题」；self-rate 自动提交/未选择不提交；完成页重开；**顶栏阶段进度文案**（:344-355）；不显示假进度/ident；未知原语降级。
- `review_debug_buttons_test.dart`：关闭调试开关后不显示菜单；提示（IR reveal）/收藏（落 store）/重填/调试菜单快速通过→完成页。
- `settings_page_test.dart`：分类/搜索/内核字段（含 min_denominator dialog 写入）/危险操作二次确认（取消不调用）/清空进度重建/调试开关写结构化客户端设置/外观持久化（seed/scale/oled）。
- `widget_test.dart`：四导航、首页真实 plan 与进入复习页、管理三 tab、条目详情、统计空指标、账户页、设置分类、开发者工具聚合、关于/文档可打开（复用一份内联 Fake bridge，widget_test.dart:56-208）。
- `core_bridge_native_test.dart`：真实 QuickJS 全链路（init→plan(950)→overview(≤500,4 算法,14 天)→lispite→createSession→submit→snapshot）+ 坏覆盖回退（默认 skip）。
- 其它：`manage_pages_test`、`stats_page_test`、`lispite_repl_page_test`、`js_console_page_test`、`oobe_page_test`、`qr_scan_page_test`、`kernel_override_store_test`、`account_profile_store_test`、`app_theme_test`、`study_plan_test`、`lisp_highlight_test`。

### 7.2 明显没测 / 测得不真实

1. **`CoreState.stage*` 的 JSON 解析没有单测**：`FakeCoreBridge` 构造 state 时没有 stage 字段（core_controller_test.dart:148-156），`CoreState.fromJson` 的新分支（core_models.dart:148-153）无覆盖；controller 的 stage getter（core_controller.dart:225-238）也无覆盖。
2. **页面级测试用的是「假 IR」**：core_study_page_test 的 cloze 没有 `bank`、却带 `progress` 节点（:36-58），与当前生产 IR（有 bank、无 progress）不一致 → **词库选词 + 自动提交 + 真实阶段进度的组合路径没有端到端测试**；「第 1/3 题」这条断言（:250）只走 IR progress 兜底分支，生产上不会出现。
3. `_autoSubmitEnabled` / `_interactionComplete` / `_stageLabel` 没有直接单测，只被少量 widget test 间接覆盖。
4. `core_bridge_web.dart` 完全无自动化测试（VM 测试不编译 web 分支；docs:41 明确）。web 端只能手测。
5. final_review 的两种题型（cloze auto + recognition self-rate）没有页面测试；quick_review 阶段没有测试。
6. 死代码被测试「续命」：`LispCodeView` 只被 `lisp_highlight_test.dart` 引用（生产已无引用）；`BatchSelectionBar` 完全无引用也无人测。

---

## 8. 已知缺陷 / 技术债 / 隐藏问题（按优先级）

### A. 应该尽快处理

**A1. 账户页在无本地资料时展示假用户（与「不伪造数据」原则冲突）**
`AccountPage` 初始值直接是 `AccountProfile.sample`（account_page.dart:35）；`SharedPreferencesAccountProfileStore.load()` 在没有存档时也返回 `AccountProfile.sample.copyWith(...)`（account_profile_store.dart:40-48）。结果是新装用户会看到「zhiyu / ID KM-1024 / 大一」（account_profile.dart:66-74 的 sample）。学习统计本身来自内核（account_page.dart:100-101,204-233），不带假数字，但**身份信息是假的**。
建议：引入 `AccountProfile.empty`（空昵称→显示「未设置」、无 ID、stage 空），`load()` 无存档时返回 null，由页面决定空态。

**A2. 文档与真实契约/UI 已脱节（交接最大隐患）**
- `docs/CORE_INTEGRATION.md:156` 的 `data.state` 字段列表**缺 stage/stageName/stagePosition/stageTotal**（真实见 §4.1 与 assets/core/heurams-core.js:8104）。
- `docs/CORE_INTEGRATION.md:190` 的存档 blob 列出 session/algodata/plan/configFingerprint，**缺 `puzzleBankVersion`**；:196 键规则正确，:212「结构变更升版本」与本次实现（未升 version，改用字段缺省=0）不一致。
- `docs/CORE_INTEGRATION.md:394-406`「复习界面与调试设施」仍写「条目行 `条目：xxx · 已收藏`」「底部 提交/下一题/退出」「调试菜单：快速通过/失败、复制 IR、打开内核调试页」——这些在 2b13639/6eecba1 后已变：条目行已删（只有调试菜单里「复制条目 ident」）、cloze/选择/自评题**没有提交按钮**（自动提交）、调试菜单还有「复制调试信息 / 开发者工具」。
- `docs/CORE_INTEGRATION.md` 第 8 节只讲 `min_denominator` 挖空比例，**没写 cloze 的 `bank` 词库/只含答案/点词填空**；第 3 节没写 `kCorePuzzleBankVersion`。
- `README.md:30-32` 同样把复习页描述成「收藏、提示、重填、退出」+ 旧调试菜单，未提自动提交与阶段进度。
影响：接手者若按文档改代码，会写出与真实 IR/state 不一致的 UI（尤其「给自动提交题补提交按钮」或「解析 phase 当路由值」）。

**A3. 无词库 cloze 会在输入第一个字符时自动提交（潜在致命 UX）**
`_autoSubmitEnabled`（core_study_page.dart:338-349）只把 `PuzzleInputWidget` 和多选视为「不能自动提交」，**cloze 的 TextField 不算**；`_interactionComplete`（:351-370）只判断 slot 值非空。于是「没有 bank 的 cloze」：用户输入第一个字符 → `onChanged` → 值非空 → 立即提交（错误答案），且自动提交模式下底部没有提交按钮。
当前 cngk 内容所有 cloze 都带 bank（实测 1200 题 0 例外），旧存档也会被 `puzzleBankVersion` 清掉，**所以线上暂不触发**；但这是渲染器同时支持「有/无 bank 两条路径」（puzzle_renderer.dart:1028,1043-1067）留下的雷。若内容侧回退或手工构造 IR，会立即炸。
建议：自动提交只对「cloze 且有 bank」「单选」「self-rate」开启；文本输入型 cloze 保留提交按钮（或失焦提交）。

**A4. 词库去重假设：重复答案会让题面无解**
core 的 bank 来自 `[...Object.values(expected)]`（assets/core/heurams-core.js:1536），**答案重复时 bank 只有一个副本**；UI 用「bank 下标」判占用（puzzle_renderer.dart:1105,1137-1147），同一词只能用一次 → 两个相同答案的空永远填不满 → 自动提交永远不触发且没有提交按钮 = 卡死。
实测：150 个会话 / 1200 道 cloze 未出现重复答案（cngk 数据恰好没有），属于**数据依赖的潜在缺陷**。修复需与 core 协商（bank 允许重复副本，或 UI 改按「值的使用次数」而非下标去重）；在 core 未保证前，UI 侧应至少兜底（例如全部空填满但仍有重复值时显示提交按钮）。

### B. 中等

**B1. `CoreState.phase` 注释已过期**：core_models.dart:111-112 写「如 quick_review/recognition/final_review」，但实测 `phase` 现在是中文展示名（`processionName ?? router.state`，assets/core/heurams-core.js:8104），路由枚举在 `stage`。UI 目前不使用 `phase`，但调试页/未来代码容易误用。

**B2. 顶栏没有进度条（只有文字阶段进度）**：`_buildTopBar` 只有在 IR 里有 `progress` 节点时才画 LinearProgressIndicator（core_study_page.dart:463,692-703），而真实内核 IR 已不含 `progress` 节点（实测各类题面只有 column/cloze/actions/button/reveal/text/heading/tags/divider/self-rate，无 progress）→ 生产上顶栏只有「识记阶段 12 / 35」文字。测试之所以「通过」是因为假 IR 带 progress。建议：stage 有 position/total 时也画条（用 stage 值），IR progress 作为兜底。

**B3. `unsure` 阶段无中文映射**：`_stageLabel`（core_study_page.dart:578-590）只映射 quick_review/recognition/final_review；`RouterState` 还有 `unsure`（assets/core/heurams-core.js:620）。若 `stage='unsure'` 且 `stageName==null`，顶栏会显示英文 `unsure阶段 …`。本次探测未触发（新内容直接 recognition），**未验证**触发条件；建议补一个中文名 + 兜底。

**B4. 阶段进度与题目数量口径不一致**：stagePosition/stageTotal 以 atom 计；final_review 每个 atom 有 2 道题（cloze + self-rate），用户看到「1 / 35」却要做 2 题；完成页统计的是「谜题数」（`_completed`），两个口径并存。不算 bug，但产品上容易困惑（是否要在 UI 上区分「条目进度/题目进度」需产品决策）。

**B5. 控制器 busy 是布尔而非引用计数**：`_beginOperation/_endOperation`（core_controller.dart:1005-1015）配合 `unawaited(_fetchOverview())` 与 `refreshOverview()` 复用同一 `_overviewTask`（:484-500）时，理论上可能出现「本次操作先结束、把 busy 置 false，但内核还有别的操作在跑」。native 侧 IsolateQjs 串行执行，实际风险低；但后续若加并发操作（预取、同步）要改成计数/互斥。

**B6. 存档 schema 演进策略双轨**：`kCoreStateStoreVersion`（整档清空）与 `puzzleBankVersion`（字段级）并存，且新增字段未升 version；后续再加字段时容易选错机制，导致用户进度被意外清空或旧数据喂给内核。

### C. 低优先级 / 已知未接入（都是诚实的占位提示，不是假开关）

- `QrScanPage` 只有视觉骨架（qr_scan_page.dart:6-10）；`DocsPage` 助手发送即提示「尚未接入模型」（docs_page.dart:118-120）；`FeedbackPage` 提交是「示例，尚未接入后端」（feedback_page.dart:23-26），但第 59-64 行文案声称「提交时会附带应用版本与设备信息」，**与实现不符**（什么都没附带），建议改文案。
- OOBE 只在调试页入口（docs:300-303），不参与正式首启；会真实写本地资料/客户端设置（oobe_page.dart:59-121）。
- `study_page.dart` 的搜索/日志/收藏夹/自我测试/附带资料/计划设置入口都是「尚未接入内核」提示（:152-163,232,422,554-556）——符合「不放假按钮」原则，但属于待做功能。
- 死代码：`lib/widgets/batch_selection_bar.dart`（全项目无引用）、`lib/widgets/lisp_code_view.dart`（仅测试引用）。
- 自评题「答对直接跳题」意味着用户看不到任何「已记录自评」反馈（feedback 卡只有答错才出现）；这是 6cf6812 的明确设计，但没有任何「答对了」的正向反馈，连续答题时可能显得突兀（产品取舍，非 bug）。

---

## 9. 下一步可继续的工作线索（按建议优先级）

1. **先补「真实 IR」测试基线（最高优先，防止改坏）**：
   - 给 `CoreState.fromJson` 加 stage 字段 fixture 单测（core_controller_test 的 `_sampleOverview/_state` 补上 stage*）。
   - 把 §4.1 的真实 cloze IR（带 bank、无 progress、带 actions）和 final_review 的 self-rate IR 固化成 fixture，用于 `core_study_page_test`；覆盖：词库点选→自动提交→答对跳题、答错反馈、重复答案兜底、无 bank 时不自动提交。
2. **修 A3（无 bank 不自动提交）+ B2（stage 进度条）+ B3（unsure 映射）**：都在 core_study_page 小范围，改完补测试。
3. **修 A1（账户页假资料）**：加 empty profile + 空态文案，更新 account_profile_store_test。
4. **文档收口（A2）**：一次性更新 `docs/CORE_INTEGRATION.md`（state 字段、词库存档版本、复习页行为、调试菜单、自动提交）与 `README.md` 第 30-32 段；同时在设置/调试页说明「复制调试信息」。
5. **A4 与 core 侧对齐**：确认 bank 是否允许重复答案；若 core 保证唯一，则在 mobile 侧加一条断言/降级；若允许重复，UI 改为按值计占用。
6. **清理死代码**（batch_selection_bar、lisp_code_view 及其测试），减少接手噪音。
7. 可选：把 `FakeCoreBridge` 从两个测试文件抽到 `test/support/`（现在 core_controller_test 与 widget_test 各有一份，字段不一致，容易漂移）；给 web bridge 加最小 smoke（或用 integration_test）。
8. 产品向：final_review 的双题型体验（B4）、自评/答对的正向反馈、单词语条缺上下文的内容侧过滤（docs:385-392 已列已知限制）。

---

## 10. 修改时最容易踩的坑（Checklist）

- [ ] 改任何「学习行为」（判分/选材/词库/阶段）→ 先改 heurams-core，再 `tool/sync_core.sh`，**不要**在 Dart 里复制逻辑（docs:35-38）。
- [ ] 改存档结构 → 同时想清楚走 `kCoreStateStoreVersion`（整档清空）还是字段缺省（如 `puzzleBankVersion`），并更新 docs:184-213 + core_controller_test 的迁移用例。
- [ ] 改 config 合并 → 保持 `min_denominator` 字符串形态 `" 3"`；用 `Map.of` 深拷贝；注意 configFingerprint 变化会丢「当前题面」（进度保留）。
- [ ] 加 IR 原语 → `_renderNode` + `collectPuzzleWidgets` + 16 原语测试 + `buildPuzzleFeedback` 的 slot 展示（若可作答）。
- [ ] 动 auto-submit → 必须同时检查「无 bank cloze」「多选」「input」「self-rate 无按钮」「折叠 reveal 里的 slot」五种情况；UI 没有提交按钮时任何「填不满的 expected」都是死锁。
- [ ] 动换题/重置 → 记得 `_revision += 1` 并清 `_pendingInstance/_outcome/_interaction`，否则渲染器复用旧输入或停留在反馈态。
- [ ] 写 widget test → 用 400×800 手机尺寸（widget_test.dart:14-18 的 `usePhoneSurface`）、等 AppNotice 4 秒、用 ValueKey（`core-next/core-submit/core-hint/core-favorite-action/core-refill/core-debug-menu/puzzle-*`）。
- [ ] 跑测试 → `flutter test`（131 通过/2 跳过是正常）；真桥用 `tool/test_native_bridge.sh`；静态检查用 `dart analyze`（不要 flutter analyze）。
- [ ] 提 core 相关改动 → 同步检查 `assets/core/*` 是否与 core build 一致（sha256），避免「代码改了但资产没更新」；反向也要检查 core 是否已重新 build。
- [ ] 新增页面 → 在 `debug_page.dart` 页面索引补一条（便于人工验收）。
- [ ] 需要内核新字段 → 先在 core `src/heurams/bridge/main.ts` 的 state 里加、更新 core `bridge/README.md`，再在 `core_models.dart` + `core_session.dart` + `core_controller.dart` 三层同步（本次 stage* 就是这三层 + 页面）。

---

## 11. 未验证 / 存疑（明确标注，不要让接手者当事实）

1. **`unsure` 阶段的实际触发条件与 UI 表现未验证**：只在 RouterState 枚举里看到（assets/core/heurams-core.js:620），实测新内容直接进 recognition。若 stageName=null，文案会是英文路由值（推断，未跑通）。
2. **quick_review 阶段的真实 IR 形态未验证**（需要先有到期条目再开新会话；本次只做新内容会话，未构造 due 数据）。
3. **无 bank 的 cloze 是否还会由内核产生，未验证**（旧版本/未来内容策略可能产生）；A3 的风险结论基于代码路径 + 实测当前内容全带 bank。
4. **A4 重复答案死锁未在真实内容上复现**（1200 题无重复）；结论来自 core 的去重实现 + UI 的下标占用逻辑，属代码推演 + 数据探测。
5. **web 端完整链路未验证**（没有跑 flutter web + 真实 JS）；仅确认 index.html 加载顺序与桥代码形状。
6. **本报告未逐行读完的页面**：`stats_page.dart`(1070)、`oobe_page.dart`(900)、`manage_tabs.dart`(760)、`deck_detail_page.dart`(520)、`lispite_repl_page.dart`(617)、`js_console_page.dart`(448)、`account_profile_page.dart`(332)、`about_page.dart`(319)、`docs_page.dart`(308)、`qr_scan_page.dart`(246)、`algorithm_detail_page.dart`(240)、`debug_page.dart`(164)、其余 test 文件（除 §0/§7 明确读过的）——这些是**结构级阅读**（imports/类/方法/文档注释 + 交叉 grep），足以描述职责与边界，但细节实现（图表绘制、OOBE 动画、REPL 按键等）未逐行核对。核心链路（`lib/core/*`、`core_study_page`、`study_page`、`settings_page`、`core_debug_page`、`models/*`、`app_theme`、`main`/`app_shell`、docs、tool、pubspec、README、核心测试）均为全文阅读。
7. **KiriMemo 无 CI 配置**（仓库根无 .github 等），「测试全绿」仅是本地结果；换机器/换 Flutter SDK 后需重跑。

---

## 12. 交接速查

- 关键命令：`cd KiriMemo && flutter pub get && flutter test && dart analyze lib test`；`tool/sync_core.sh`；`tool/test_native_bridge.sh`。
- 关键常量：`kCoreBridgeProtocolVersion=1`（core_models.dart:574）、`kCoreOverviewDefaultEntryLimit=500`（:532）、`kCoreStateStoreVersion=1` / `kCorePuzzleBankVersion=2`（core_state_store.dart:11,18）、`kCoreScheduledNew 1–500` / `kCoreClozeMinDenominator 1–10`（core_controller.dart:21-29）。
- 关键 key：`kiri.core.config`、`kiri.core.state.version`、`kiri.core.state.session.<hash>`、`kiri.client.settings`、`kiri.client.favorites`、`kiri.client.profile`。
- 最近提交链：`6eecba1 → e14193e → 2b13639 → 360a337 → 6cf6812`（复习界面重做，已收口；文档未跟上）；对应 core `4ae4d87`（词库只留答案 + stage 暴露）。
