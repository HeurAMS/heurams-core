# Lispite

HeurAMS 自用的类 Scheme Lisp 方言解释器 + 交互式 CLI
REPL。用于书写可读、可组合的 数据模板与策略表达式，替代经典实现里风险较高的
Python `eval:` 模板。

## 文件

| 文件                                                       | 职责                                                              |
| ---------------------------------------------------------- | ----------------------------------------------------------------- |
| `reader.ts`                                                | 词法 + S 表达式解析，带行列号、结构化语法错误码、引用语法糖、注释 |
| `evaluator.ts`                                             | 求值核心：特殊形式 + 尾调用优化（TCO）                            |
| `builtins.ts`                                              | 内置过程（表 / 字符串 / 数值 / 字典，约 65 个，全部只读）         |
| `values.ts`                                                | 值模型：表 = 数组，字典 = 普通对象，符号 = `LispiteSymbol`        |
| `environment.ts`                                           | 词法作用域链 + 只读绑定                                           |
| `errors.ts`                                                | 求值错误 / 带结构化 code 的语法错误                               |
| `index.ts`                                                 | `Lispite` 类与 `runLispite` 门面                                  |
| `budget.ts`                                                | 栈式执行预算：步数 / 墙钟 / 分配字节，给 TCO 死循环与大分配刹车   |
| `line_editor.ts`                                           | raw 模式行编辑器（光标、历史、折行、宽字符）                      |
| `repl.ts`                                                  | CLI REPL（交互循环、续行、命令、非交互模式）                      |
| `lispite_intro.ipynb`                                      | Jupyter 入门 notebook（Deno kernel，可直接运行）                  |
| `lispite_test.ts` / `repl_test.ts` / `line_editor_test.ts` | 单元测试                                                          |

特殊形式：`quote` `quasiquote` `unquote` `unquote-splicing` `if` `cond` `when`
`unless` `define` `set!` `lambda` `let` `let*` `begin` `and` `or`；尾位置的
自递归 / 互递归走主循环，不会耗尽 JS 调用栈。

## 沙箱 v2：求值不可信内容

内容包里的 `lisp:` 模板属于**不可信输入**，宿主必须用一次性环境求值：

```ts
const lispite = new Lispite();
// 每次调用新建独立环境；define / set! 只影响本次求值
lispite.runIsolated("(begin (define x 1) (+ x 1))", { payload }); // 2
lispite.run("x"); // 抛 LispiteError: 未绑定的变量（一次性环境已丢弃）
```

`runIsolated(source, bindings?)` 的语义：

- 一次性环境 = 内置过程 + 常量 + 构造时的宿主绑定 + 本次 `bindings`（同名时本次
  优先）；求值结束即丢弃，**不读写**实例的持久全局环境；
- 源码里的 `define` / `set!` 不会泄漏到下一次求值，也看不到宿主后来在持久环境里
  加的定义（隔离是双向的）；
- `createLispiteExpander` 每次模板求值都用它（见
  `models/particles/lispite_expander.ts`）；`puzzles/lisp.ts` 每次物化也新建
  独立解释器，等价隔离；
- REPL / bridge 的持久 `run` / `define` 语义不变（逐行共享全局环境）。

### 内建过程只读

`installBuiltins` 安装的内建过程与常量（`car` / `pi` / `true`
...）是**只读绑定**：

- `(set! car 1)` 抛 `LispiteError: 不能修改只读绑定: car ...`；
- 同作用域的 `(define car 1)` 同样被拒（否则等于变相改写内建）；
- **局部遮蔽仍然允许**：`(let ((car 42)) car)`、`((lambda (car) car) 7)`、
  过程体内的 `define` 都定义在子作用域，只影响该作用域，不污染外层与内建；
- 宿主若想注册自己的名字，用 `lispite.define(...)`（非只读）；与内建同名会抛错。

## 库用法

```ts
import { Lispite, runLispite } from "./index.ts";

const lispite = new Lispite({ payload: { content: "临安/春雨/初霁/" } });
lispite.run(`(string-replace (get payload "content") "/" "")`); // "临安春雨初霁"
```

## 交互式入门（Jupyter）

[lispite_intro.ipynb](lispite_intro.ipynb) 是一个可直接运行的 Jupyter
notebook（Deno kernel），演示：宿主绑定与模板展开、定义 /
尾递归、值模型与真假、错误处理、执行预算、 注册宿主原语。

```sh
deno jupyter --install   # 注册 Deno 内核，只需一次（本机已装过）
```

然后用 JupyterLab 或 VS Code 打开 notebook，选择 **Deno** kernel 即可；notebook
里已保存 一份执行输出，不运行也能直接看。

## REPL

```sh
cd src/heurams

# 交互式
deno task lispite:repl

# 等价于
deno run --allow-read lispite/repl.ts

# 非交互：直接求值 / 从管道读
deno run --allow-read lispite/repl.ts -e '(+ 1 2)'
echo '(+ 1 2)' | deno run --allow-read lispite/repl.ts

# 跑测试
deno task lispite:test
```

交互模式命令：

| 命令                      | 说明                                          |
| ------------------------- | --------------------------------------------- |
| `:help` / `:h` / `:?`     | 显示命令帮助                                  |
| `:quit` / `:q` / `Ctrl-D` | 退出                                          |
| `:load <文件>`            | 载入并依次求值文件（需要 `--allow-read`）     |
| `:env [前缀]`             | 列出全局绑定，可按前缀过滤                    |
| `:budget [步数 [毫秒]]`   | 查看 / 设置单次求值预算（分配字节保持默认值） |
| `:reset`                  | 重置解释器，清空用户定义                      |

- 续行判断依据 `LispiteSyntaxError.code`（`unexpected-eof` /
  `unterminated-string`），不解析错误消息文本；`unexpected-close` 等结构错误
  不会误进续行；
- 交互模式接管 raw 行编辑：左右键移动光标、上下键翻历史，中文 / emoji 按 2 列宽
  计算并正确折行。快捷键：

| 按键                                           | 作用                             |
| ---------------------------------------------- | -------------------------------- |
| `←` / `→`、`Home` / `End`、`Ctrl-A` / `Ctrl-E` | 移动光标                         |
| `↑` / `↓`                                      | 翻命令历史（回到行尾可恢复草稿） |
| `Backspace` / `Delete`                         | 删除光标前 / 后的字符            |
| `Ctrl-W`                                       | 删除光标前一个词                 |
| `Ctrl-U` / `Ctrl-K`                            | 删除到行首 / 行尾                |
| `Ctrl-C`                                       | 取消当前行（续行时丢弃半截输入） |
| `Ctrl-D`                                       | 退出（有内容时删除光标处字符）   |
| `Ctrl-L`                                       | 清屏并重绘当前行                 |

- 结果按 write 风格渲染（字符串带引号），字典渲染为 `{key: value}`。

## 执行预算（步数 / 墙钟 / 分配字节）

Lispite 带 TCO，死循环是合法程序；外部模板还可能一次分配巨量内存。`budget.ts`
提供三类硬上限，任何一项超限都抛 `LispiteBudgetError`（`kind` = `"steps"` /
`"time"` / `"bytes"`）：

| 调用方                            | 步数      | 墙钟      | 分配字节（估算） |
| --------------------------------- | --------- | --------- | ---------------- |
| `DEFAULT_BUDGET`（REPL / bridge） | 1,000,000 | 10,000 ms | 64 MiB           |
| 内容模板 expander                 | 100,000   | 1,000 ms  | 4 MiB            |
| Lisp 谜题物化                     | 200,000   | 2,000 ms  | 8 MiB            |

- 求值主循环每步 `chargeStep()`；循环型内建过程（`range` / `map` / `filter` /
  `reduce` / `append` / `string-split` / `string-replace`
  等）内部也按元素数计步， 不能靠一次内建调用绕过步数上限；
- 可能一次大分配的内建过程（`string-append` / `string-join` / `string-split` /
  `string-replace` / `string-upcase` / `string-downcase` / `substring` / `range`
  / `append` / `map` / `filter` / `reverse` / `keys` / `values` 等）都会 调用
  `chargeBytes()` 计费（能提前估算规模的都在分配前拦住，大小写转换等结果
  长度依赖映射的则在生成结果后立刻计费）；字节数是估算值（表每个元素 8 字节、
  字符串每个 UTF-16 code unit 2 字节），不是精确堆内存计量；
- 墙钟时间每 1024 步检查一次，长循环内建过程也能被打断；
- 预算帧是**栈式**的：嵌套求值（宿主原语里再调 `withBudget` 求值）每一步 /
  每字节 都同时计入并检查所有外层预算帧，重入无法绕过外层上限；
- 未给出的字段取 `DEFAULT_BUDGET`；`validateBudget` 拒绝非正整数的 steps / ms /
  bytes；`:budget` 只调整步数与毫秒，分配字节保持默认。

## 字符串：Unicode code point 语义

字符串 API 统一按 **Unicode code point** 计数与索引，而不是 JS 的 UTF-16 code
unit（astral 字符如 emoji / 音乐符号不会被拆成半个代理对）：

- `string-length` 数 code point：`(string-length "🎉")` → 1；
- `substring` 的 start / end 是 code point 下标，越界错误消息里的长度也按 code
  point 报告；
- `string-split` 空分隔符按 code point 拆：`(string-split "a🎉b" "")` →
  `("a" "🎉" "b")`；非空分隔符按分隔串匹配，不受影响；
- `string-upcase` / `string-downcase` 用 JS 的大小写映射，**可能改变 code point
  数**（如 `"ß"` → `"SS"`、`"ẞ"` → `"ß"`），依赖长度的代码要自己处理这种 size
  变化；
- `string-append` / `string-join` / `string-replace` / `string-trim`
  等只做串操作， 不索引字符；目前没有 `string-ref` 原语，需要单字符时用
  `(substring s i (+ i 1))`。

## 错误码

`LispiteSyntaxError`（读入期，带 `line` / `column` / `code`）：

| code                   | 含义                             | REPL 行为 |
| ---------------------- | -------------------------------- | --------- |
| `unexpected-eof`       | 表达式未闭合（缺少右括号）       | 续行      |
| `unterminated-string`  | 字符串未闭合                     | 续行      |
| `unexpected-close`     | 多余的右括号                     | 报错      |
| `empty-source`         | 源码为空 / 只有空白与注释        | 忽略      |
| `multiple-expressions` | `parse` 期望单个表达式却收到多个 | 报错      |
| `invalid-escape`       | 字符串里的非法转义               | 报错      |

`LispiteBudgetError` 的 `kind`：`steps` / `time` / `bytes`（见上节）。
`LispiteError` 是求值期通用错误（未绑定变量、类型不匹配、只读绑定被改写等）。

## 尚未实现的原语（规划）

- commonlisp
- repo-*
- deck-*
- alist/plist/hashtable
- import / service-provider
