# Lispite

HeurAMS 自用的类 Scheme Lisp 方言解释器 + 交互式 CLI
REPL。用于书写可读、可组合的 数据模板与策略表达式，替代经典实现里风险较高的
Python `eval:` 模板。

## 文件

| 文件                                                       | 职责                                                       |
| ---------------------------------------------------------- | ---------------------------------------------------------- |
| `reader.ts`                                                | 词法 + S 表达式解析，带行列号、引用语法糖、注释            |
| `evaluator.ts`                                             | 求值核心：特殊形式 + 尾调用优化（TCO）                     |
| `builtins.ts`                                              | 内置过程（表 / 字符串 / 数值 / 字典，约 65 个）            |
| `values.ts`                                                | 值模型：表 = 数组，字典 = 普通对象，符号 = `LispiteSymbol` |
| `environment.ts`                                           | 词法作用域链                                               |
| `index.ts`                                                 | `Lispite` 类与 `runLispite` 门面                           |
| `budget.ts`                                                | 单次求值的步数 / 时间预算，给 TCO 死循环刹车               |
| `line_editor.ts`                                           | raw 模式行编辑器（光标、历史、折行、宽字符）               |
| `repl.ts`                                                  | CLI REPL（交互循环、续行、命令、非交互模式）               |
| `lispite_intro.ipynb`                                      | Jupyter 入门 notebook（Deno kernel，可直接运行）           |
| `lispite_test.ts` / `repl_test.ts` / `line_editor_test.ts` | 单元测试                                                   |

特殊形式：`quote` `quasiquote` `unquote` `unquote-splicing` `if` `cond` `when`
`unless` `define` `set!` `lambda` `let` `let*` `begin` `and` `or`；尾位置的
自递归 / 互递归走主循环，不会耗尽 JS 调用栈。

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

| 命令                      | 说明                                      |
| ------------------------- | ----------------------------------------- |
| `:help` / `:h` / `:?`     | 显示命令帮助                              |
| `:quit` / `:q` / `Ctrl-D` | 退出                                      |
| `:load <文件>`            | 载入并依次求值文件（需要 `--allow-read`） |
| `:env [前缀]`             | 列出全局绑定，可按前缀过滤                |
| `:budget [步数 [毫秒]]`   | 查看 / 设置单次求值预算                   |
| `:reset`                  | 重置解释器，清空用户定义                  |

- 括号或字符串未闭合时自动续行；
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

- 单次求值默认 1,000,000 步 / 10,000 ms 预算：TCO 让死循环合法存在，
  没有预算会直接卡死终端；循环型内建过程（`range` / `map` / `filter` / `reduce`
  / `append` / `string-split` / `string-replace` 等）内部也按 元素数调用
  `chargeStep`，不能靠一次内建调用绕过步数上限；
- 结果按 write 风格渲染（字符串带引号），字典渲染为 `{key: value}`。

## 尚未实现的原语（规划）

- commonlisp
- repo-*
- deck-*
- alist/plist/hashtable
- import / service-provider
