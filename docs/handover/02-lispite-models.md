# 02 · Lispite + Models 深读与接手报告


> ⚠️ 历史快照（2026-11-14 前后）：本文的 HEAD/测试数/行为可能已变化；当前状态以 README.md、AGENTS.md 与 tools/features.toml 为准。

> 范围：`src/heurams/lispite/`（解释器 / budget / REPL / 行编辑）与
> `src/heurams/models/`（particles 内容展开、algorithms 四种算法 + registry）。
> 基线：git HEAD `4ae4d87`（"cloze 词库只保留答案并暴露阶段进度"）；工作区读取时 `git status --short` 为空。
> 阅读方式：逐文件全读（含全部测试），行号均以 HEAD 为准；结论尽量给出 `file:line` 证据。
> 额外验证：`deno 2.9.8` 下 `deno test --allow-read --allow-write models/ lispite/` = **141 passed / 0 failed**；
> `deno check`、`deno lint` 对本范围通过。文中带"探针"的结论是用 `/tmp` 临时脚本实跑得到（未改动仓库）。

---

## 0. 模块职责（一句话）

- **lispite**：HeurAMS 自用的类 Scheme Lisp 解释器（带 TCO、步数/墙钟预算、CLI REPL 与 raw 模式行编辑器），主要作为内容模板 `lisp:`、谜题 DSL、迁移验证与移动端调试 REPL 的宿主侧执行引擎。
- **models**：把"内容 + 算法状态 + 策略"组装成纯数据驱动的运行时粒子（Nucleon / Electron / Atom）与四种间隔重复算法（SM-2 / NSP-0 / SM-15M / FSRS）+ 可注入算法 registry；运行时对象只做薄包装与写穿，导出走 `snapshot()` 零映射。

---

## 1. Git 历史：本范围最近在做什么、有没有半成品

`git log --oneline -20` 显示产品线最近在 bridge / puzzles / machine 上迭代（4ae4d87、6b2c94f、799e651、574ff3e、1945180、844135f、01619eb、4d1a93c…），**都不触及本范围文件**。本范围只有 3 个相关提交：

| 提交 | 内容 |
| --- | --- |
| `1c316f2` chore: 初始化 | lispite 全部 + particles 全部 + sm2 一次性加入 |
| `8c39c49` feat(core): 补齐…四种算法 | 新增 `fsrs.ts / nsp0.ts / sm15m.ts / registry.ts` 及各自测试（+3990 行） |
| `394af6e` feat(bridge) | 只改了 `lispite_intro.ipynb`（文档） |

结论：**本范围没有未提交的改动，也没有明显的半成品函数**；但有几个"显式未收口"的线索：

1. `models/algorithms/fsrs.ts:75-77` 自己写着"deno.json 的 import map 由 Lead 统一收口，本模块先直接使用 `npm:` 说明符"——`src/heurams/deno.json` 至今没有 `ts-fsrs` 的 imports 条目，属于待收口项。
2. `lispite/README.md:98-104` "尚未实现的原语（规划）"：commonlisp / repo-* / deck-* / alist-plist-hashtable / import / service-provider。
3. barrel 导出不一致（见 5.4 / A4）：`SM15MData` 等类型、NSP-0/SM-15M 常量没有从 `algorithms/mod.ts` 导出。
4. 效率层改造（844135f）后，`bridge/main.ts` 的 `overview()` 仍走全量 `assemble()`（见 6.3 B-2），内容展开热点仍在。

当前真正在消费本范围的是：`bridge/main.ts`（移动端）、`repo/assemble.ts / efficiency/mod.ts`（组装/摘要）、`machine/router.ts`（收尾 revise）、`puzzles/lisp.ts`（谜题 DSL）与 `puzzles/tui/`（复用行编辑按键/宽度）。

---

## 2. 文件清单与作用（行数）

### 2.1 `src/heurams/lispite/`（源码 4830 行 + notebook）

| 文件 | 行数 | 作用 |
| --- | ---: | --- |
| `errors.ts` | 27 | `LispiteError`（求值期）、`LispiteSyntaxError`（读入期，带 line/column） |
| `values.ts` | 221 | 值模型：表=数组、字典=对象、符号=`LispiteSymbol`；`Closure`/`NativeProcedure`/`InterpreterContext`、`NIL`、真假/相等/渲染/keyName |
| `environment.ts` | 103 | 词法作用域链：`define`/`lookup`/`assign`/`has`/`names` |
| `reader.ts` | 294 | 词法+语法：行列号、`'`/`反引号`/`,`/`,@` 语法糖、注释、数字/字符串/布尔 |
| `evaluator.ts` | 561 | 求值主循环 + TCO + 16 个特殊形式 + 闭包绑定/arity |
| `builtins.ts` | 713 | 标准库：约 65 个内建过程 + `true/false/nil/pi` 常量；`createNativeProcedure` 供宿主注册 |
| `budget.ts` | 124 | 模块级同步预算帧：`withBudget`/`chargeStep`/`DEFAULT_BUDGET`/`LispiteBudgetError` |
| `index.ts` | 188 | `Lispite` 实例门面 + `runLispite`；统一 re-export |
| `repl.ts` | 759 | `ReplSession`（无 I/O 的会话语义）+ CLI 参数解析 + `runRepl` I/O 驱动 |
| `line_editor.ts` | 811 | raw 模式行编辑：显示宽度、按键解析、行缓冲、折行布局、`LineEditor`/`StdinKeyReader` |
| `lispite_test.ts` | 377 | 16 个测试 |
| `repl_test.ts` | 285 | 20 个测试 |
| `line_editor_test.ts` | 367 | 22 个测试 |
| `README.md` | 104 | 使用说明、文件表、命令表、未实现原语清单 |
| `lispite_intro.ipynb` | (16 cells) | Jupyter 交互文档，394af6e 更新过 |

### 2.2 `src/heurams/models/particles/`（1790 行源码 + 834 行测试）

| 文件 | 行数 | 作用 |
| --- | ---: | --- |
| `types.ts` | 87 | `Rating`/`Timestamp`/`Daystamp`/`Clock`/`Orbital`/`AtomRuntime`/`SchedulableAtom`/`ParticleError` |
| `nucleon.ts` | 180 | 内容粒子：`payload` 与 `common` 合并 + 两阶段 `ContentExpander` 展开；`puzzles` 访问、snapshot/fromSnapshot |
| `electron.ts` | 227 | 算法状态粒子：包装 `algodata[algorithm]` 写穿、`Algorithm` 端口定义、激活/到期/revise/snapshot |
| `atom.ts` | 228 | 组装体：Nucleon+Electron+Orbital + 会话瞬态 runtime（locked/minRate/newActivation）、`assembleAtom` |
| `lispite_expander.ts` | 244 | `ContentExpander` 的 Lispite 实现：`lisp:` 模板递归展开、求值预算、JSON 双向转换 |
| `mod.ts` | 13 | 汇总导出 |
| `particles_test.ts` | 552 | 19 个测试 |
| `lispite_expander_test.ts` | 282 | 11 个测试 |

### 2.3 `src/heurams/models/algorithms/`（2128 行源码 + 2570 行测试）

| 文件 | 行数 | 作用 |
| --- | ---: | --- |
| `sm2.ts` | 219 | SM-2（1987），经典 Python 字段/公式忠实移植 |
| `nsp0.ts` | 233 | NSP-0 快速筛选：低分每日、高分 `interval=Infinity` |
| `fsrs.ts` | 399 | FSRS-5（`npm:ts-fsrs@4`，lock 到 4.7.1），经典字段兼容映射 |
| `sm15m.ts` | 1184 | SM-15M：回归/遗忘曲线/FI-G/RFM/OFM 完整移植 + 单卡模型历史序列化 |
| `registry.ts` | 69 | 可注入"名字→算法"索引；`createDefaultAlgorithmRegistry` |
| `mod.ts` | 27 | 显式导出算法对象/名字/数据类型（有意避免 helper 重名） |
| `sm2_test.ts` | 469 | 14 个测试 |
| `nsp0_test.ts` | 430 | 11 个测试 |
| `fsrs_test.ts` | 784 | 15 个测试 |
| `sm15m_test.ts` | 872 | 13 个测试 |

---


## 3. lispite 深入

### 3.1 分层与调用关系

```
宿主
 ├─ new Lispite(bindings) ──> createGlobalEnvironment (evaluator.ts:57)
 │                              └─ installBuiltins (builtins.ts:112) + 宿主绑定
 ├─ .run(source) ─> parseProgram (reader.ts:226)
 │                 └─ evaluateBody (evaluator.ts:102) ─> evaluate 主循环 (evaluator.ts:120)
 │                        ├─ chargeStep() (budget.ts:105)
 │                        ├─ SPECIAL_FORMS 分派 (evaluator.ts:141-152, 表 544-561)
 │                        ├─ 闭包体尾表达式交回主循环 (evaluator.ts:157-168)
 │                        └─ NativeProcedure 调 implementation (evaluator.ts:83-91)
 ├─ REPL: ReplSession.submit (repl.ts:257) ─> parse + withBudget(#evaluateForms)
 └─ CLI: runRepl (repl.ts:623) ─> stdinLines / LineEditor / writeOutcome
```

关键点：
- `evaluate` 是 while 主循环（evaluator.ts:127-171），闭包的最后一个表达式通过 `TailCall`（evaluator.ts:35-40, 145-149, 165-167）交回循环，因此尾递归/互递归不涨 JS 栈；测试 `lispite_test.ts:182-206` 验证 20 万次尾递归。
- `applyProcedure` 对闭包仍走递归 `evaluateBody`（evaluator.ts:92），所以**从宿主/内建过程进入 Lisp 的调用（apply/map/filter）不是尾调用**；深递归回调仍可能爆栈。
- 内建过程通过 `InterpreterContext.apply`（values.ts:72-75；evaluator.ts:47-49）回调，避免 builtins 反向 import evaluator。

### 3.2 值模型 / 关键签名（精简）

```ts
type LispiteValue = boolean | number | string | LispiteSymbol
                  | LispiteValue[] | { [key: string]: LispiteValue } | Procedure;
const NIL: LispiteValue[]             // Object.freeze([]) (values.ts:91)
interface Closure { kind:"closure"; name:string|null; params:string[];
                    restParam:string|null; body:readonly LispiteValue[]; env:Environment }
interface NativeProcedure { kind:"native"; name:string; minArgs:number;
                            maxArgs:number; implementation:NativeFunction }
interface Clock { timestamp():number; daystamp():number }     // particles/types.ts:28
```

特殊形式（evaluator.ts:544-561）：`quote quasiquote unquote unquote-splicing if cond when unless define set! lambda let let* begin and or`。
`cond` 只支持 `else`，不支持 Scheme 的 `=>`；`let` 并行绑定、`let*` 顺序绑定（evaluator.ts:429-456；测试 lispite_test.ts:140-151）。

### 3.3 数据流（输入→处理→输出）

**库用法**：宿主绑定（JS 数组/对象直接当表/字典）→ `Lispite.run` → `parseProgram` → `evaluateBody` → 最后一个表达式的值；空程序返回 `NIL`（index.ts:158-162）。

**REPL**：一行文本 → `submit`：
1. 主提示符下 `:` 开头 → `#command`（repl.ts:311-336）；
2. 否则拼接续行缓存 `#pending` 后 `parseProgram`；
3. 若错误是"缺少右括号/字符串缺少闭合引号"（按**错误消息前缀**判断，repl.ts:121-125）→ 进入 continuation；若"源码为空"→ 忽略；其他→错误；
4. 成功 → `withBudget(budget, evaluateBody)` → `formatValue` 单行输出（repl.ts:291-309）；
5. 命令：`:help/:load/:env/:budget/:reset/:quit`（repl.ts:311-409）。

**CLI**：`parseArgs`（repl.ts:470-557）→ `runRepl`（repl.ts:623-736）：先 `--load`，有 `--eval` 则批量求值退出；否则按 TTY 判断交互；交互且双 TTY 时 `setRaw(true)` + `LineEditor`，否则 `stdinLines`（repl.ts:601-615）。

**模板（由 models 调）**：`createLispiteExpander`（lispite_expander.ts:78-93）持有**一个复用**的 `Lispite` → 每个以 `lisp:` 开头的字符串 `withBudget` 求值 → `toJsonValue`（lispite_expander.ts:133-203）。

### 3.4 预算语义

- 模块级 `active` 帧（budget.ts:55）：**同步、非并发**；`withBudget` 进入时覆盖、`finally` 恢复（budget.ts:82-97）。嵌套调用是"内层覆盖外层"，外层步数在内层期间不累计。
- `chargeStep` 只在**求值主循环**每步调用（evaluator.ts:128）；墙钟每 1024 步检查一次（budget.ts:46, 116-122）。
- 默认 1,000,000 步 / 10,000 ms（budget.ts:24-28）；expander 默认 100,000 步 / 1,000 ms（lispite_expander.ts:53-55）；bridge REPL 用 `DEFAULT_BUDGET`（bridge/main.ts:182-184）。

### 3.5 不变量/约定

1. **假值只有 `#f` 与空表**（values.ts:136-140）；0、""、{} 都是真（测试 lispite_test.ts:373-376）。
2. 表=数组、字典=普通对象、符号=`LispiteSymbol`；Lisp 过程返回新值（builtins.ts:4-6 文档），Lisp 里没有 set-car/set-cdr，因此 Lisp 自身不可变；但宿主绑定对象是**引用共享**的（values.ts 文档 + dictArg/get 都直接读原对象）。
3. `NIL` 是冻结空数组，同时表示"空表/无值/假"（values.ts:90-93）。
4. 数字用 JS number；`parseNumber` 接受 `1e400` 这类溢出为 `Infinity`（reader.ts:63-66），未做有限性校验。
5. Reader 的列号按 UTF-16 code unit 计（reader.ts:82-91 每 code unit 递增），符号/字符串内容按 code unit 拼接（astral 字符最终正确，但列号不是显示列）。
6. 预算依赖"求值同步且无并发"（budget.ts:9-11）。任何异步化/可重入都会破坏该假设。
7. `Environment.tryLookup` 以 `undefined` 作为"未绑定"哨兵（environment.ts:56-68）：宿主绑定 `undefined` 会被当成未绑定。

### 3.6 lispite 已知缺陷/坑（编号 L）

**L1（中高）预算只覆盖解释器步数，不覆盖内建过程内部工作。**
`range` 在 JS 里一次分配整个数组（builtins.ts:488-505），`map/filter/reduce/string-split/append` 同理；这些不 `chargeStep`。探针：`withBudget({steps:50, ms:5000}, () => runLispite('(length (range 0 2000000))'))` 正常返回 2000000（约 45–64ms），步数预算完全没拦住。恶意/错误模板可借此制造大内存分配。建议：给 `range/append/string-split/map` 等加 `chargeStep` 或结果长度上限；或增加"内建调用次数"预算。

**L2（高，安全/稳定性）expander 复用的单例解释器会跨模板泄漏全局状态，且与文档矛盾。**
lispite_expander.ts:88-89 明确"复用一个 Lispite 实例"，只在每次求值前重绑 `payload/nucleon/default`（lispite_expander.ts:225-233）。因此模板里的 `(define helper ...)`、`(set! car 1)` 会永久污染后续所有模板。探针：

```
expander('lisp:(begin (define helper 41) (+ helper 1))') -> 42
expander('lisp:helper')                                  -> 41        # 泄漏
expander('lisp:(set! car 1)')
expander('lisp:(procedure? car)')                        -> false
expander('lisp:(car (list 1 2))')                        -> 报错：不是过程，无法调用: 1
```

文档 lispite_expander.ts:17-18 声称"避免上一次模板的 define/set! 污染下一次求值"，实际只对 3 个变量成立。内容模板来自外部内容包，属于不可信输入，这是**沙箱逃逸面**（虽未暴露 fs/net）。对照：`puzzles/lisp.ts:90,285-331` 对谜题物化是"每次新建 Lispite"，说明作者知道该风险。建议：每次求值新建解释器（成本可接受？），或提供"快照/回滚全局环境"机制并补测试。

**L3（中）剩余参数重名被静默接受。**
evaluator.ts:228 的重复检查 `params.includes(form.name) || form.name === restParam` 中 `restParam` 在循环期恒为 `null`，且事后未再校验"rest 名与已有参数重名"。探针：`((lambda (a . a) a) 1 2 3)` → `(2 3)`（参数 a 先绑 1，再被 rest 覆盖）。应在 parseParameters 结束后检查 `restParam` 是否已在 params 中。

**L4（中）字符串过程混用 UTF-16 code unit 与 code point。**
`string-length/substring/string-replace` 用 JS 的 UTF-16 语义（builtins.ts:518-597），`string-split ""` 却用 `[...text]` 按 code point 拆（builtins.ts:546-551）。探针：`(string-length "😀")` = 2，而 `(string-split "😀" "")` = `("😀")`。行编辑器则统一按 code point 存储（line_editor.ts:369-404, 511-552）。接手时需先定语义再改，否则会同时影响模板输出与 TUI 宽度。

**L5（中低）REPL 续行/空输入判断依赖错误消息文本前缀。**
repl.ts:121-131 用 `error.message.startsWith("缺少右括号")` 等判断；reader 的报错文案（reader.ts:183-188, 237-240, 284）一旦改字，续行功能会静默失效。属于隐性耦合，建议改为结构化错误码/附加字段。

**L6（中低）`(get list idx)` 不支持列表索引。**
`get` 只接受字典（builtins.ts:639-645），探针 `(get (list 10 20) 0)` 报"应为字典"。模板想按下标取只能 `list-ref`；文档/示例未强调，容易踩。

**L7（低）`define` 不允许零体函数；`parse` 位置信息退化。**
`(define (f))` 报"define 需要至少 2 个参数"（evaluator.ts:385-386；lambda 同样至少 1 个 body，evaluator.ts:425）；`parse` 对多表达式/空源码固定报 (1,1)（reader.ts:281-293），诊断价值低。

**L8（低）raw 模式恢复存在极窄的失败窗口。**
repl.ts:663-674 中 `Deno.stdin.setRaw(true)` 成功后，若 `new LineEditor(...)` 抛错（当前构造函数只是赋字段，实际几乎不会），`catch` 只把局部 `rawMode=false`，**没有 `setRaw(false)`**，终端会留在 raw 模式；真正的恢复只在 `finally`（repl.ts:724-731）且依赖 `rawMode` 标志。建议 catch 里直接 `try { Deno.stdin.setRaw(false) } catch {}`。

**L9（低）`KeyParser` 对"落单 ESC / 半截转义 + EOF"没有 flush。**
line_editor.ts:241-325：`#pending.length === 1` 时返回 `null` 等后续字节；`StdinKeyReader.next` 在 `done` 时直接返回 `null`（line_editor.ts:346-354），残留转义字节被丢弃。仅影响罕见按键序列，无安全影响。

**L10（低）行编辑宽度边界是近似处理。**
line_editor.ts:544-550 在光标列 `>= width` 时强制夹到 `width-1`，用于处理终端"待折行"状态；宽字符恰好填满一行时视觉光标可能差 1 列（测试 line_editor_test.ts:206-211 只覆盖 ASCII 恰好填满）。属已知终端折行歧义，改动需在真实终端验证。

---


## 4. models/particles 深入

### 4.1 结构

```
Nucleon(ident, payload, common, {expander, puzzleDefaults})
  data = expandContent(...)            // nucleon.ts:79-89, 127-180
Electron(ident, algodata, {clock, algorithm})
  algodata[algorithm.name] 写穿        // electron.ts:98-117
Atom(nucleon, electron, orbital)       // atom.ts:81-96
  runtime = {locked, minRate:Infinity, newActivation:!isActivated}
assembleAtom(source, deps)             // atom.ts:204-219
```

端口：`Clock`（types.ts:28-33）、`ContentExpander`（nucleon.ts:45-48）、`Algorithm`（electron.ts:35-55，7 个方法：defaults/checkIntegrity/revise/isDue/nextDate/getRating + name）、`SchedulableAtom`（types.ts:64-79）。

### 4.2 数据流：内容两阶段展开

1. `Nucleon` 构造：`structuredClone({...payload, ...common})`（common 覆盖同名顶层字段，深拷贝保护源数据，nucleon.ts:136-145）。
2. 取出 `merged.puzzles` 存为 `rawPuzzles`，把 `merged.puzzles` 先置 `{}` 占位（nucleon.ts:147-149）。
3. **第一阶段**：`expander(merged, {payload:merged, nucleon:merged, default:defaults})`，puzzles 暂不可见（nucleon.ts:151-160）。
4. **第二阶段**：`expander(rawPuzzles, {payload:expanded, ...})`，puzzles 能看到展开后的主数据（nucleon.ts:161-170）。
5. 结果 `merged.puzzles = expandedPuzzles`；任何错误包成 `ParticleError`，不静默降级（nucleon.ts:172-179；测试 particles_test.ts:137-214）。

`lispite_expander` 是端口实现：只对以 `lisp:`（可配置前缀）开头的字符串求值；数组/对象递归；对象用 `Object.fromEntries` 防 `__proto__` 改写（lispite_expander.ts:100-126）；结果只做 JSON 转换、不二次展开（lispite_expander.ts:156-203）。

### 4.3 数据流：算法状态写穿与快照

1. `Electron` 构造时若 `algodata[algorithm.name]` 缺失 → **原地写入** `algorithm.defaults(clock)`（electron.ts:104-108）；已存在但结构不合法 → 抛 `ParticleError`，不重置（electron.ts:109-116）。
2. `Electron.activate()` 写 `is_activated=1` 与 `last_modify=clock.timestamp()`（electron.ts:141-145）。
3. `Electron.isDue()` = 已激活 且 算法认为到期（electron.ts:148-150）。
4. `Electron.revise(rating, isNewActivation)`：`algorithm.revise(...)` 返回**新记录**，然后 `algodata[algorithm.name] = next`（electron.ts:191-204）——替换记录不替换容器对象，这是持久化共享引用能生效的关键不变量。
5. `Atom.revise()`：仅当 `runtime.locked` 且 `minRate` 有限时，把 `round(clamp(minRate,0,5))` 连同 `newActivation` 交给 Electron，然后清零 `newActivation`（atom.ts:146-155）。
6. `Atom.snapshot()` 返回 `{ident, nucleon:{payload,common}, electron:{algorithm,algodata}, orbital, runtime}`，全部引用/浅拷贝（atom.ts:158-166）；`Atom.fromSnapshot` 重新展开内容、重建 Electron 并恢复 runtime（atom.ts:169-195）。

会话侧的实际驱动（跨模块，供理解上下文）：machine 的 `#finishAtom` 对新原子做 `activate(); lock(true); minimize(5)`，已激活原子 `minimize(quality)`（machine/machine.ts:374-386）；`Router.#finalize` 在队列收尾时对全部原子 `lock(true); revise()`，且用 `#finalized` 保证幂等（machine/router.ts:141-151）。

### 4.4 不变量/约定

1. **数据是纯 JsonValue**；运行时对象只是薄包装，导出走 snapshot（types.ts:1-12；particles/mod.ts:1-7）。
2. **内容/策略只读，`algodata` 是唯一可变状态**（atom.ts:7-11；README.md:12）。
3. `Nucleon.data` 是派生数据、不导出；导入时重新展开（nucleon.ts:17-18, 107-110）。
4. 算法/时钟/模板引擎全部注入，particles 不读全局/文件系统（types.ts:6-8）。
5. 旧数据字段名保持 snake_case，可直接读写经典 algodata（types.ts:9-10）。
6. 算法 `revise` 必须是纯函数（不修改入参、返回新记录），Electron 负责写穿（electron.ts:42-48, 191-204）。
7. `Atom` 构造要求 nucleon/electron ident 一致（atom.ts:82-86）。
8. 找不到注入算法直接报错，不猜默认算法（atom.ts:221-227）。

### 4.5 particles 已知缺陷/坑（编号 P）

**P1（中）`Electron` 构造函数有写副作用，`summarizeRepo` 号称"只读摘要"实际上会改写 `repo.algodata` 中已存在条目的对象。**
electron.ts:104-108 写入 defaults；`efficiency/mod.ts:34-49` 直接 `new Electron(unit.ident, algodata, ...)`。表现：调用 `plan()/overview()` 也会给已存在的算法记录补字段/写 `last_modify`。大多数情况是幂等补默认值，但"只读"语义名不副实；如果后续给 Electron 加更多初始化写入，会让只读接口产生状态副作用。

**P2（中）`AtomRuntime.minRate` 的 `Infinity` 不是普通 JSON 值。**
atom.ts:91-95 初始化 `minRate: Number.POSITIVE_INFINITY`；而 `AtomSnapshot` 注释称"纯 JsonValue"（atom.ts:36-49）。普通 `JSON.stringify` 会把它写成 `null`，恢复后 `minRate` 变 `null`（`Number.isFinite(null)` 为 false，revise 会静默不生效）。仓库内靠 `core/json_codec` 的 `$num` 标签保真（core/json_codec.ts:12-13,137-138；测试 particles_test.ts:478-501）。**任何新持久化/调试输出若走裸 JSON.stringify 都会丢这个值。**

**P3（中）`Atom.fromSnapshot` 不做结构校验，直接信任 `snapshot.runtime`。**
atom.ts:191-193 直接读 `snapshot.runtime.locked/minRate/newActivation`；旧版本/被篡改快照缺 `runtime` 时会抛 `TypeError` 而不是带上下文的 `ParticleError`。当前快照格式由 machine/session_store 的 `assertStoredSession` 只校验到结构（machine/session_store.ts:85-98），未校验 runtime 字段类型（属跨模块，建议 Lead 确认恢复路径）。

**P4（中）`Atom.revise()` 不是幂等的。**
atom.ts:146-155 没有"已 revise"标志：locked 且 minRate 有限时，连续调用两次会向算法提交两次评分。`Router.#finalize` 用 `#finalized` 保护（router.ts:141-151），但任何宿主直接调用必须自行保证一次。若未来加"手动保存/收尾"按钮，这是最容易重复扣分的点。

**P5（中）`Atom.activate()` 立即写 `is_activated=1`，但不清 `newActivation`；会话中断时可能出现"已激活但未评分"的 algodata。**
atom.ts:113-121 注释明确这是有意设计（`newActivation` 留给 `revise()` 消费）；但如果会话没有走到最终 revise 就持久化，`is_activated=1` 已经写入共享 algodata，而 `newActivation` 只在内存 runtime 中，恢复后 `newActivation` 由 `Electron.isActivated()` 重算（atom.ts:94），语义会变成"普通复习"而非"首次激活"。这条依赖"中断不保存"的隐含前提，值得在持久化路径上核对（同 P3，未验证）。

**P6（中）`Nucleon.puzzles` 在字段缺失时每次返回新的 `{}`。**
nucleon.ts:92-95；`Atom.puzzlesConfig` 直接返回它（atom.ts:99-101）。若上层缓存引用并期望稳定身份会踩坑（当前代码都是即取即用，未发现问题）。

**P7（低中）两阶段展开的"第一阶段看不到 puzzles"是硬约定。**
nucleon.ts:147-149 先置空；主数据里任何 `(get payload "puzzles")` 模板在第一阶段都得到 `{}`。内容包若把 puzzle 期望写进主数据模板，会得到空值且不报错。建议在内容规范里写清。

**P8（低）`prefix: ""` 是灾难性配置，未校验。**
lispite_expander.ts:81,108：空前缀会让**所有**字符串（包括 `""`）都被当模板；空源码 `run("")` 返回 `NIL` → 整个内容的所有字符串变成 `[]`。没有任何 `prefix.length > 0` 校验。

---


## 5. models/algorithms 深入

### 5.1 端口与 registry

```ts
interface Algorithm {                       // electron.ts:35-55
  readonly name: string;                    // 同时是 algodata 键（"SM-2"/"NSP-0"/"SM-15M"/"FSRS"）
  defaults(clock): AlgorithmData;
  checkIntegrity(data): boolean;
  revise(data, rating, clock, isNewActivation): AlgorithmData;  // 纯函数
  isDue(data, clock): boolean;              // 只看日期，不看激活
  nextDate(data): Daystamp;
  getRating(data): string;
}
createAlgorithmRegistry(list): AlgorithmRegistry   // registry.ts:28-59
createDefaultAlgorithmRegistry()                   // registry.ts:62-69，默认顺序 SM-2/NSP-0/SM-15M/FSRS
```

registry 只做 Map 索引、重名报错、`require` 未知算法时给出可用列表（registry.ts:38-55）；**不是全局单例**，每次调用返回新对象。注入点：`repo/assemble.ts:43-45`、`efficiency/mod.ts:76-79`、`bridge/main.ts:310,353`、`web/*`、`repo/review_demo.ts`。

### 5.2 四种算法语义对比

| 维度 | SM-2 | NSP-0 | SM-15M | FSRS |
| --- | --- | --- | --- | --- |
| 名字/键 | `SM-2` | `NSP-0` | `SM-15M` | `FSRS` |
| 核心字段 | efactor/real_rept/rept/interval/last_date/next_date | real_rept/rept/interval/important/... | lapse/repetition/of_val/optimum_interval_days/afs/af/last_date_ms/next_date_ms + 新增 fi_g_points/forgetting_curve_points | fsrs_state/fsrs_step/fsrs_stability/fsrs_difficulty + 公共字段 |
| 失败判定 | rating<3：rept=0, interval 随后=1 | rating<=3：interval=1 且 important 只升不降 | rating<3：lapse+1、repetition=-1、optimum=base、previous=null | rating<=2 -> Again（短期间隔重试，同天可能 due） |
| 成功间隔 | rept=0->1, 1->6, 否则 round(interval*EF) | rating>3：interval=Infinity（掌握） | 回归模型动态算（首次约 1 天，6 次 5 分后 100 天） | ts-fsrs 调度（首次 Easy=16 天等） |
| 到期精度 | 天（daystamp） | 天（Infinity 永不到期） | **毫秒优先**，否则天 | 天 |
| isNewActivation | 重置 rept/efactor | 忽略 | 重置为默认 Item（保留累计计数） | 从空卡开始（计数保留） |
| 纯函数 | 是（sm2.ts:145-205） | 是（nsp0.ts:182-217） | 是（sm15m.ts:1142-1163） | 是（fsrs.ts:334-384） |
| 展示 | `EF: 2.50` | `Important`/`Mastered` | Python 风格浮点字符串（如 `0.0`/`2.4`） | `String(difficulty)`（未计算时 `"0"`） |

### 5.3 实现要点

- **SM-2**（sm2.ts）：公式 `EF' = EF + 0.1 - (5-q)*(0.08+(5-q)*0.02)`（163-166），下限 1.3；先算 EF，再按失败/成功更新 rept，最后按更新后的 rept 给 interval（182-189）；`is_activated` 原样保留并由 Electron 维护（201-202）。测试与经典序列逐步对齐（sm2_test.ts:99-132）。
- **NSP-0**（nsp0.ts）：低分 `interval=1` 且 important=1（只升不降），高分 `interval=Infinity`（199-202）；`real_rept` 递增是**移植偏离经典 Python** 的约定（文件头 27-32 注明）。`next_date = today + Infinity = Infinity`（212）——必须依赖 core/json_codec 与 repo/tolerant_json 才能持久化（见 A2）。
- **FSRS**（fsrs.ts）：`feedbackToGrade`（199-204）；`dataToCard` 对 `stability==0 && difficulty==0` 的经典记录按空卡处理（215-238）；`fsrs_step` 在 ts-fsrs 4.7.1 中无对应字段，只是兼容占位（Review 写 -1，其余 0；371-374）；`interval=max(0,next-last)`（377）。模块头 55-69 详细列了 5 条与经典的差异，是**修改前必读**。
- **SM-15M**（sm15m.ts）：最复杂。数学 helper（exponential/linear/power-law/fixed-point power-law，400-485，`pythonRound` 379-385 复刻 Python 银行家舍入）；遗忘曲线/FI-G/RFM/OFM 模型（498-807）；`ItemState` 从 algodata 重建（834-876）、失败/成功状态机（978-1002）、A-Factor 加权平均（930-958）、写回 algodata 并序列化模型历史（1051-1095）。`revise` 顺序严格是"`updateModel`（登记曲线/更新 OFM/FI-G）-> `itemAnswer`"（1157-1161），与经典 `SM.answer` 对齐；测试 sm15m_test.ts 的期望值来自经典 Python 实跑（文件头 9-14）——**这些测试就是事实规格**。

### 5.4 algorithms 已知缺陷/坑（编号 A）

**A1（中）FSRS 依赖 `npm:ts-fsrs@4` 且测试数值钉死在 4.7.1。**
fsrs.ts:77；deno.lock 解析为 `4.7.1`（src/heurams/deno.lock:18,82-84）；fsrs_test.ts:9-12 明确"升级依赖后数值变化需同步更新模块文档与回归断言"。`@4` 是允许小版本漂移的 semver range，`deno update / deno cache --reload` 可能悄悄改变数值并导致测试失败——属于可接受的"测试即锁"，但需要 CI 明确锁定策略。`fsrs.ts:75-77` 的 import-map TODO 仍未收口。

**A2（中高，数据边界）NSP-0 的 `Infinity` 只能走 `json_codec`/`tolerant_json`，裸 JSON 会变 `null`。**
nsp0.ts:201-212 产生 `interval/next_date = Infinity`；`checkIntegrity` 接受它（133-154）。仓库内三处保真：`core/json_codec`（`$num:"Infinity"`）、`repo/tolerant_json`（解析经典裸 `Infinity`）、`repo/content_hash`（63-64 专门做哈希归一化）。**新加任何 `JSON.stringify` 通道（日志、调试导出、第三方存储）都会把掌握项写坏，回读时 `checkIntegrity` 直接 false -> Electron 抛错。** 已在 bridge 里确认走 jsonCodec（bridge/main.ts:735-741）。跨端（Flutter/Dart）宿主必须原样存文本、不能二次 JSON 解析（KiriMemo 确实按文本存，core_state_store.dart:56-70）。

**A3（中）SM-15M `checkIntegrity` 未限制移植新增历史字段的规模/键合法性。**
sm15m.ts:350-357 只校验 `fi_g_points` 是点数组、`forgetting_curve_points` 是"值都是点数组的对象"；而写入侧有上限 `MAX_FI_GRADE_POINTS=5000` / `MAX_CURVE_POINTS=500`（sm15m.ts:99-103）与固定单元格键 `"r,a"`（569-572）。`isCurvePoints`（204-209）不校验键、不校验数组长度；恶意/脏 algodata 可以塞任意多/任意键的数据，`readCurvePoints` 会原样带进 `SM15MCurvePoints` 并在下一次 `itemToData` 原样写回，造成 algodata 膨胀。

**A4（中）`SM15MData` 与 NSP-0/SM-15M 常量没有从 barrel 导出。**
sm15m.ts:131 定义 `SM15MData`，algorithms/mod.ts:22 只导出 `SM15M_NAME`/`sm15mAlgorithm`；`NSP0_FAILURE_THRESHOLD`/`NSP0_DAILY_INTERVAL`/`NSP0_MASTERED_INTERVAL`（nsp0.ts:56-62）与 `SM15M_*` 常量（sm15m.ts:66-94）同理。测试只能从子模块 import（nsp0_test.ts:24-30；sm15m_test.ts:33-45）。对外 API 不一致，接手的 UI/统计代码若想复用常量会找不到。

**A5（中低）`checkIntegrity` 导出策略不一致。**
`nsp0.ts:133`、`sm15m.ts:281` 导出独立 `checkIntegrity` 函数；`sm2.ts:105`、`fsrs.ts:246` 是私有函数、只通过算法对象暴露。命名可能冲突，这也是 mod.ts 不敢 `export *` 的原因（mod.ts:7）。

**A6（低）展示文案不统一，且 NSP-0 的"新项目"显示为 Mastered。**
nsp0.ts:229-232：`important===1 ? "Important" : "Mastered"`，默认记录 `important=0` 因此显示 `Mastered`（测试 nsp0_test.ts:212 将其固化）；FSRS 未计算时 `getRating` 为 `"0"`（fsrs.ts:395-397），SM-15M 为 `"0.0"`（sm15m.ts:1097-1100,1180-1182）。如果 UI 用该字符串判断"已掌握"，会把新卡当掌握项。

**A7（低）`DEFAULT_SCHEDULER` 是模块级 ts-fsrs 实例。**
fsrs.ts:124 `const DEFAULT_SCHEDULER = tsFsrs.fsrs()`；当前 ts-fsrs 的 `next()` 应是纯函数（fuzz 关闭），但这是跨库约定，升级时需重新确认（未验证）。

**A8（低中）SM-15M 每次 revise 都重建 400 格遗忘曲线矩阵 + OFM 回归，性能需在 QuickJS 上验证。**
代码路径：`buildState`（1017-1023）-> `ForgettingCurvesModel` 构造 20×20 个 cell（586-611）-> `OfmModel.update` 做 20 次定点幂律回归 + 1 次指数回归（718-771）。桌面 V8 探针（50 次连续 revise）平均约 **4.1ms/次**（首次约 18ms）；QuickJS（移动端 flutter_js）通常显著更慢，一次收尾多个 SM-15M 原子可能造成可感卡顿（**未在真机验证**）。若担心，可缓存"上一 algodata 的模型对象"，但这会破坏纯函数/可序列化约定，需谨慎设计。

---


## 6. 与其它模块的依赖边界

### 6.1 谁依赖本范围（下游，改动影响面）

| 消费方 | 用到什么 | 证据 |
| --- | --- | --- |
| `repo/assemble.ts` | `assembleAtom`/Atom/Electron/ContentExpander/Clock/Algorithm | assemble.ts:12-66 |
| `efficiency/mod.ts` | `Electron`（摘要）/`materializeAtoms` | efficiency/mod.ts:19-110 |
| `machine/*` | `SchedulableAtom`/AtomRuntime/Atom；收尾 `lock+revise` | machine/types.ts:11, router.ts:142-143, machine.ts:374-386 |
| `bridge/main.ts` | Lispite REPL、`withBudget/DEFAULT_BUDGET`、expander、算法 registry、Atom/Efficiency | bridge/main.ts:50-70,152-206,306-315,775-785 |
| `puzzles/lisp.ts` | `Lispite`/budget/values 判定；每次物化新建解释器并注入宿主原语 | puzzles/lisp.ts:90,102-118,285-331 |
| `puzzles/tui/*` | `KeyEvent/StdinKeyReader/charWidth/stringWidth`（行编辑器被 TUI 复用） | tui/terminal.ts:12, render.ts:17, controller.ts:24 |
| `repo/review_demo.ts` | `createLispiteExpander`/registry/KeyEvent | review_demo.ts:19,25-26,175-182 |
| `repo/migrate_templates*.ts` | 用 Lispite 真实求值验证迁移结果 | migrate_templates_test.ts:22-26,236-241 |
| 各 `web/*` | registry `require(config.algorithm)` | web/repo_controller.ts:61, showcase_controller.ts:137 |
| `bridge/build.ts` | `deno bundle --platform browser --packages bundle` 打 QuickJS 产物 | bridge/build.ts:53-70 |

### 6.2 本范围依赖谁（上游）

- particles 只依赖 `core/`（`isJsonObject`/`JsonObject`/`JsonValue`/`json_codec`）与注入端口；不 import 全局单例/文件系统（types.ts:6-8）。
- algorithms 依赖 `particles/electron.ts` 的 `Algorithm` 端口 + `particles/types.ts`；FSRS 额外依赖 npm 包。
- lispite 只依赖自身文件；`repl.ts` 依赖 Deno 全局（stdin/stdout/readTextFile）。
- expander 依赖 lispite + core JSON 类型。

### 6.3 边界观察（超出本报告归属，但由本范围的语义暴露，建议 Lead 转给对应负责人）

**B-1（疑似 P0，bridge/efficiency 的 algodata 持久化）**：`materializeAtoms` / `atomsFromRepo` 对"快照里没有 algodata 条目"的 ident 使用 `?? {}` 新建对象（efficiency/mod.ts:83-90；assemble.ts:48），Electron 的写穿只落在这个**游离对象**上；而 bridge 的 `submit/snapshot` 返回的是 `running.repo.algodata`（bridge/main.ts:706-710,722-723,735-736），从不调用 `collectAlgodata`（全仓库仅 repo/session.ts:122 与测试使用）。后果：**全新用户（内容包 algodata 为空）复习完整一轮后 `snapshot.algodata` 仍是 `[]`（文本 "[]"），进度不落盘**。探针（复刻 bridge_test 的合成 repo，空 algodata 跑完整 2 题会话）：

```
finished after 2 submits
final snapshot algodata: []
```

KiriMemo 现有测试只断言 `snap.algodata` 是**非空字符串**（`"[]"` 也算非空），因此测不出来（KiriMemo/test/core_bridge_native_test.dart:54）。真实资产 `assets/core/repo.snapshot.json` 的 `algodata` 也是 0 条。**注意这是跨模块结论，我只做了只读验证，未改任何代码；请 Lead 决定是否作为 P0 修复（修法之一：bridge 在 submit/snapshot 前用 `collectAlgodata(atoms)` 重建 `repo.algodata`，并补"空 algodata 起一轮 -> 快照非空"的回归测试）。**

**B-2（性能线索，bridge）**：`overview()` 仍调 `assemble()` -> `atomsFromRepo` 展开**全部** payload（bridge/main.ts:550；assemble.ts:47-65），而 844135f 的效率改造只覆盖 plan/createSession/restore/reset（bridge/main.ts:330-342,395-400,430-435,448）。因此调用 overview 时 expander 会被执行 950 次。是否刻意（overview 需要条目文本？）待确认；如果与"启动不再展开全部内容"的承诺不一致，可改为 `summarizeRepo` + 按需 materialize。

---


## 7. 测试覆盖情况

### 7.1 覆盖矩阵

| 测试文件 | 测试数 | 覆盖内容 |
| --- | ---: | --- |
| `lispite/lispite_test.ts` | 16 | 读取器/数字/引用糖/错误位置、算术、比较、条件、作用域、闭包/rest、TCO（10 万/20 万）、表/HOF、字符串、字典互操作、quasiquote、错误诊断、实例/宿主调用、渲染与真假 |
| `lispite/repl_test.ts` | 20 | 提示符、求值、跨行定义、续行（括号/字符串）、续行错误丢弃、discardPending、`:help/:quit/:env/:reset/:budget/:load`、预算刹车后会话可继续、`runSource`、`parseArgs` |
| `lispite/line_editor_test.ts` | 22 | 显示宽度（ASCII/中文/emoji/组合）、KeyParser（方向/编辑/切块/CRLF/未知 CSI/Alt）、LineBuffer（编辑/词移动/Unicode）、折行布局（含宽字符/恰好填满）、编辑器（左右键/Home-End/历史/去重/Ctrl-C/Ctrl-D/Ctrl-L/提示符着色） |
| `particles/particles_test.ts` | 19 | Nucleon 合并/两阶段/缺 puzzles/错误包装/snapshot、Electron 默认值写入/损坏报错/激活/到期/写穿/snapshot、Atom 标识校验/runtime/revise 裁决/快照 codec 往返（含 Infinity）/引用零拷贝/契约/未注入算法 |
| `particles/lispite_expander_test.ts` | 11 | 算术递归展开、payload/nucleon/default 绑定、null 穿过、自定义前缀、list/dict 转 JSON、符号转字符串、Nucleon 两阶段组合、错误包装、不可序列化、预算刹车、实例复用与 `payload` 重绑 |
| `algorithms/sm2_test.ts` | 14 | 默认值、5 分序列 1/6/16/45/131、失败重置、0-5 边界、EF 下限、新激活、纯函数、完整性、isDue/nextDate/getRating、Electron 集成 |
| `algorithms/nsp0_test.ts` | 11 | 默认值、低分/高分、important 只升不降、Infinity/boolean 兼容、isDue、getRating、完整性、纯函数/激活参数忽略、Electron 集成 |
| `algorithms/fsrs_test.ts` | 15 | 默认值、0-5 -> Again/Hard/Good/Easy、连续 Good/Easy、Again -> Relearning、新激活/经典兼容、UTC 日戳、完整性、纯函数、Electron 集成 |
| `algorithms/sm15m_test.ts` | 13 | 默认值/常量、经典 6 连 5 分逐字段、失败重学混合序列、新激活重置、阈值 3、isDue 毫秒/天、getRating、完整性、纯函数+模型历史序列化、错误、Electron 集成 |
| **合计（本范围）** | **141** | 实跑全部通过（见文首） |

相关但不在本范围的集成测试：`machine/machine_test.ts:620`（Lispite 模板 + SM-2 + machine 端到端）、`repo/repo_test.ts`（`createLispiteExpander` + 经典 algodata 裸 Infinity）、`repo/migrate_templates_test.ts`（翻译结果用 Lispite 真实求值）、`bridge/bridge_test.ts:466`（Lispite REPL 接口）。

### 7.2 明显没测到的地方

- **budget 没有独立测试文件**：只有 repl_test 的 TCO 刹车与 expander_test 的预算用例；没有测 `withBudget` 的嵌套覆盖/异常恢复、时间预算（ms 分支）、`validateBudget` 边界、`chargeStep` 无预算空操作。**也没有测"内建过程不受步数预算约束"这一事实（L1）。**
- **expander 的全局状态泄漏（L2）没测**：lispite_expander_test.ts:269-282 只测了重绑 `payload`，没有测 `(define other ...)`/`(set! car ...)` 的跨模板污染，也没有测 `prefix: ""`。
- **line_editor 的 `StdinKeyReader` 没测**（真实 ReadableStream/TextDecoder 分块）；`defaultColumns/defaultWrite` 没测；落单 ESC/EOF flush、Ctrl-D 在行尾（当前是无操作）、历史超过 `maxHistory` 的淘汰、多行折行时 `#moveToEnd` 的光标移动都没有断言（只断言输出含子串）。
- **`runRepl` 的 I/O 层没测**：stdin 管道/退出码/ANSI 着色/raw 模式/EOF 续行（repl_test 只测 `ReplSession` + `parseArgs`）。
- **lispite 求值边角没测**：`(lambda (a . a))` 重名（L3）、嵌套 quasiquote 深度、`cond` 空 clause/`=>`、`1e400` 溢出、`define` 零体、非尾递归爆栈的错误文案。
- **particles**：`Atom.fromSnapshot` 对缺 `runtime`/算法不匹配/非法快照没有测试；Electron 在 algodata 已有"别的算法键"时补默认值的行为没测；`Nucleon.puzzles` 引用稳定性没测。
- **algorithms**：**`registry.ts` 完全没有测试文件**（createAlgorithmRegistry 的重名/require/list/names、默认注册表顺序）；算法间共用 algodata 容器（既有 SM-2 又有 FSRS 键）没测；SM-15M 没有 machine 端到端（machine_test 用 SM-2）；FSRS 的 `dataToCard` 部分非法组合（stability=0 但 difficulty!=0）没测；`DEFAULT_SCHEDULER` 复用安全没测。
- **跨语言/持久化契约**：NSP-0 Infinity 经 bridge/Dart 文本往返没有 Dart 侧断言；B-1 的空 algodata 持久化没有测试。

---


## 8. 已知缺陷/技术债汇总（按严重度）

| ID | 严重度 | 位置 | 问题 | 证据 |
| --- | --- | --- | --- | --- |
| B-1 | **P0（跨模块）** | bridge + efficiency/assemble | 空 algodata 起会话，进度不落盘 | 探针 + bridge/main.ts:706-736 + efficiency/mod.ts:83-90 |
| L2 | **高** | lispite_expander.ts:88-89,225-233 | 单例解释器全局状态跨模板泄漏，文档与实现矛盾；外部内容可污染内置过程 | 探针（3.6） |
| L1 | 高 | evaluator.ts:128; budget.ts:105 | 预算不覆盖内建过程 work，`range` 等可绕过大步数上限 | 探针（3.6） |
| A2 | 中高 | nsp0.ts:201-212 | Infinity 只被 json_codec/tolerant_json 保真；裸 JSON 通道会损坏数据 | 代码 + core/json_codec.ts:12-13 |
| P4 | 中 | atom.ts:146-155 | `Atom.revise` 非幂等，重复调用会重复评分 | 代码 |
| P2 | 中 | atom.ts:91-95 | `minRate=Infinity` 不是普通 JSON 值 | 代码 + particles_test.ts:478-501 |
| A3 | 中 | sm15m.ts:350-357 | 模型历史字段无规模/键校验，algodata 可被塞膨胀 | 代码 |
| L3 | 中 | evaluator.ts:206-234 | rest 参数与普通参数重名被静默接受 | 探针 |
| A1 | 中 | fsrs.ts:75-77; deno.lock:18 | npm 依赖 + 测试数值钉版本，import map 待收口 | 代码/锁 |
| P1 | 中 | electron.ts:104-116 | 构造写副作用，"只读摘要"实际改状态 | 代码 |
| P3 | 中 | atom.ts:191-193 | fromSnapshot 不校验 runtime 结构 | 代码 |
| L4 | 中 | builtins.ts:518-597 vs 546-551 | 字符串 UTF-16 / code point 语义不一致 | 探针 |
| A8 | 中低 | sm15m.ts:1017-1095 | 每次 revise 重建 400 格模型，QuickJS 性能未知 | 桌面探针约 4ms/次 |
| L5 | 低 | repl.ts:121-131 | 续行判断耦合 reader 错误文案 | 代码 |
| L6 | 低 | builtins.ts:639-645 | `get` 不支持列表索引 | 探针 |
| P5 | 中低 | atom.ts:113-121,146-155 | 中断时"已激活未评分"的持久化语义依赖前提 | 代码（未验证持久化路径） |
| P8 | 低 | lispite_expander.ts:81,108 | `prefix: ""` 未校验，破坏全部内容字符串 | 代码 |
| A4/A5/A6 | 低 | algorithms/mod.ts:11-25; nsp0.ts:229 | 公共导出/展示文案不一致 | 代码 |
| L7/L8/L9/L10/P6/P7 | 低 | 见 3.6 / 4.5 | 诊断/边界/健壮性小问题 | 代码 |

---

## 9. 下一步可继续的工作线索（建议优先级）

### P0（先决策/先修）
1. **B-1 空 algodata 持久化**：属 bridge/efficiency，建议 Lead 立刻指派；修完补"空 algodata 完整会话 -> snapshot.algodata 非空且可 restore 继续累加"的回归测试。若确认是真实 bug，会直接解释"移动端学习进度不保存"的现象。
2. **L2 expander 隔离**：二选一——(a) 每次模板求值新建 `Lispite`（正确性优先；950 个模板 × 解释器初始化成本需测）；(b) 给 `Lispite` 增加"只读全局环境"或求值后回滚（要在 Environment 上加快照/恢复能力）。无论哪种，先补"define/set! 不泄漏"的回归测试，并修订文档。

### P1（健壮性/安全）
3. **L1 预算加固**：在 `range/append/string-split/repeat` 等"按输出规模工作"的内建里 `chargeStep` 或检查结果长度；增加 budget 单元测试；评估是否需要"最大列表长度"硬上限。
4. **A2 Infinity 契约文档化 + 跨端测试**：在 README/接口注释里明确"algodata 必须走 jsonCodec 文本"；给 bridge 增加 NSP-0 掌握项往返测试。
5. **A3 SM-15M 历史字段校验**：`isCurvePoints` 校验键格式 `^\d+,\d+$` 与每格上限；`checkIntegrity` 限制 `fi_g_points.length`。

### P2（API/维护性/性能）
6. **A4/A5 导出统一**：`algorithms/mod.ts` 导出 `SM15MData` 与各算法常量/`checkIntegrity`（或统一不导出）；给 `registry.ts` 补一个 `registry_test.ts`（重名/未知/顺序）。
7. **A1 依赖收口**：把 `ts-fsrs` 纳入 deno.json import map 或改为 lock 驱动；决定是否固定精确版本（如 `npm:ts-fsrs@4.7.1`）以避免数值漂移。
8. **A8 性能**：在 QuickJS（flutter_js）里压测 SM-15M `revise`；若慢，考虑"仅每次会话收尾一次"的批处理/缓存策略（注意不要破坏纯函数/快照语义）。
9. **测试补洞**：line_editor 的 StdinKeyReader/EOF、runRepl I/O、atom.fromSnapshot 非法快照、L3 重名参数、L4 Unicode 语义决策、`prefix: ""`。

### P3（文档）
10. 更新 `lispite/README.md`：补 `get` 不支持列表、Unicode 语义、预算只覆盖求值步数、`cond` 不支持 `=>`、`define` 需至少一个 body。
11. notebook 已 1 个月未随代码更新，核对示例是否仍与内置过程一致（本次只做了 cell 结构浏览，未逐行执行 notebook）。

---


## 10. 修改时最容易踩的坑（checklist）

1. **改任何 lispite 错误文案**：REPL 续行/空输入靠 `error.message.startsWith(...)` 判断（repl.ts:121-131）——改 reader 文案必须同步改这里，或改成结构化判断。
2. **改 `formatValue/render`**：会同时影响 REPL 输出、bridge `lispiteEval` 返回值、notebook 示例以及大量测试断言（如 lispite_test.ts:286）。
3. **改 `LispiteValue`/字典表示**：会破坏与宿主 JSON 的零映射互操作、`toJsonValue`、`json_codec`、puzzles DSL 的宿主原语；这是全仓最"牵一发动全身"的类型。
4. **改 `Algorithm` 端口**：必须同步 4 个算法、`particles_test.ts:47-92` 的 fake、`machine_test.ts:64` 的 fake、registry 与所有注入点。
5. **改 algodata 字段名/形状**：会破坏经典 Python 数据兼容、`repo/tolerant_json`、bridge/Dart 持久化文本、sm15m 的模型历史序列化；测试大量硬编码字段名。
6. **改 `Electron.revise`**：必须保持"替换记录、保持 `algodata` 容器对象身份"（electron.ts:203；assemble.ts:7-8 的共享引用承诺）。若改成 `this.algodata = {...}` 或深拷贝，会话回写会静默失效（这正是 B-1 的同类风险）。
7. **改 `Atom.revise`**：先确认幂等语义；`Router.#finalize` 依赖"一次"（router.ts:141-151），新增调用点必须自己防重。
8. **改 `runtime.minRate/newActivation`**：minRate 用 Infinity 表示"未评分"，`revise` 靠 `Number.isFinite` 判空（atom.ts:148）；改成 `null/0` 会让"未评分"与"评 0 分"混淆。
9. **给 expander 注入新的宿主原语**：当前 Lispite 无 fs/net 原语，但模板可调 `println/error`；新增能力（尤其读写/命令）会变成内容包的可执行面，必须先想沙箱。
10. **改 line_editor 的 `KeyEvent`/宽度函数**：TUI 也在用（puzzles/tui/terminal.ts:12, render.ts:17, controller.ts:24），不要按 REPL 假设改语义。
11. **改 SM-15M 的数值路径**：先把 `sm15m_test.ts` 当作经典 Python 的黄金向量；任何改动先解释为什么经典向量会变。特别注意 Python `round()` 是银行家舍入，已用 `pythonRound` 复刻（sm15m.ts:379-385），别换成 `Math.round`。
12. **改 NSP-0 的 Infinity**：别用 `JSON.stringify` 校验/传输；若决定改哨兵值（如 -1/大数），要同时迁移经典数据、tolerant_json、content_hash 与所有 UI 判断。
13. **升级 ts-fsrs**：同步更新 `fsrs_test.ts` 数值、`fsrs.ts` 模块头文档（参数/权重/差异）、`deno.lock`，并重跑 bridge 构建（`deno task bridge:build`，当前产物 `build/kiri/heurams-core.js` 270065 B，已含 ts-fsrs）。
14. **改 `Nucleon` 两阶段顺序**：puzzles 依赖"第二阶段能看到展开后的主数据"（nucleon.ts:161-170；测试 particles_test.ts:137-185）；反过来主数据模板不能依赖 puzzles（第一阶段是 `{}`）。

---

## 附录 A：关键符号速查

| 需要找 | 位置 |
| --- | --- |
| 解释器门面 / run | lispite/index.ts:88-174 |
| 求值主循环 / TCO / 特殊形式表 | lispite/evaluator.ts:120-172, 544-561 |
| 闭包参数绑定/rest | lispite/evaluator.ts:190-257 |
| 内建过程安装 | lispite/builtins.ts:112-695 |
| 预算 | lispite/budget.ts:24-124 |
| REPL 会话语义 | lispite/repl.ts:156-410 |
| REPL CLI/I-O | lispite/repl.ts:470-736 |
| 行编辑器 | lispite/line_editor.ts:128-811 |
| 两阶段展开 | models/particles/nucleon.ts:127-180 |
| Lispite 模板展开 | models/particles/lispite_expander.ts:78-244 |
| Algorithm 端口 | models/particles/electron.ts:35-55 |
| Electron 写穿 | models/particles/electron.ts:98-204 |
| Atom runtime/revise/snapshot | models/particles/atom.ts:81-196 |
| 组装入口 | models/particles/atom.ts:204-227; repo/assemble.ts:33-73 |
| 算法 registry | models/algorithms/registry.ts:28-69 |
| SM-2 revise | models/algorithms/sm2.ts:145-205 |
| NSP-0 revise | models/algorithms/nsp0.ts:182-217 |
| FSRS revise / 映射 | models/algorithms/fsrs.ts:199-238, 334-384 |
| SM-15M revise / 模型 | models/algorithms/sm15m.ts:1017-1095, 1113-1183 |

## 附录 B：未验证清单（接手时建议实测）

1. B-1 在真实 KiriMemo/QuickJS 上是否确实丢进度（本次只在 Deno 里用合成 repo 复现）。
2. L2 的污染在 bridge 的 expander 上是否有额外防护（bridge 每次 `assemblyOptions` 新建 expander，见 bridge/main.ts:306-315；但单次 assembly 内仍共享）。
3. L8 的 raw 模式恢复窗口在真实终端是否可触发。
4. A7：ts-fsrs `Scheduler.next` 是否确实无内部可变状态（决定 `DEFAULT_SCHEDULER` 能否继续复用）。
5. A8 在 QuickJS/移动端的实际耗时（桌面 V8 探针不代表 flutter_js）。
6. FSRS `dataToCard` 对"stability=0 但 difficulty!=0"等脏数据的容错（当前 checkIntegrity 允许，调度器行为未测）。
7. 旧快照缺 `runtime` 时 `Atom.fromSnapshot` 的实际恢复路径（P3）。
8. notebook 内所有代码单元在当前 HEAD 下是否仍可执行（本次只看了 cell 结构）。

