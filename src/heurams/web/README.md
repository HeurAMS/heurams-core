# Web Puzzle IR 渲染器

`src/heurams/web/` 是 Puzzle IR 的浏览器参考实现：**只解析
IR、收集交互、展示反馈**， 不执行 Lisp、不读取 repo/payload、不 import Deno
API。

## 结构

| 文件                                            | 职责                                                                                |
| ----------------------------------------------- | ----------------------------------------------------------------------------------- |
| `app.ts`                                        | 浏览器入口：`/api/state` → 作答 → `POST /api/interaction` → 反馈 → 下一题/完成/重置 |
| `renderer.ts`                                   | IR `ViewNode` → DOM（16 种原语），收集 `PuzzleInteraction`，反馈卡片，键盘/IME 处理 |
| `model.ts`                                      | 纯逻辑：控件遍历、`buildInteraction`、`buildFeedback`、服务端 JSON 校验（无 DOM）   |
| `styles.css`                                    | 现代响应式 UI、深色模式、`prefers-reduced-motion`、CJK 友好                         |
| `index.html`                                    | 页面骨架                                                                            |
| `renderer_test.ts`                              | 23 个纯逻辑测试（`@std/assert`，不依赖 DOM 库）                                     |
| `protocol.ts`                                   | 与 Deno 服务端的协议类型（浏览器/服务端共用）                                       |
| `server.ts` / `main.ts`                         | Deno 侧 HTTP 层 + 入口（Lead 维护）                                                 |
| `repo_controller.ts` / `showcase_controller.ts` | 真实复习 / 三型 showcase 的会话 controller                                          |
| `repo_store.ts`                                 | 自动识别 v2 源目录或内容包目录                                                      |

## 运行

```sh
cd src/heurams

deno task web:demo
# → http://127.0.0.1:8787/
# 默认 build/repo-cngk，复习 2 个原子

deno task web:demo -- --showcase
# → recognition / cloze / mcq 三型 showcase（每个展示一次，便于验证渲染器）

deno task web:demo -- --repo /path/to/repo --limit 5
deno task web:demo -- --repo /path/to/packages/cngk-t-0.1.0-xxxxx  # 内容包目录也可
deno task web:demo -- --config my-config.toml --algorithm NSP-0 --limit 3
deno task web:demo -- --session-dir build/web-session  # 启用 SessionStore，重启恢复
```

`web:demo` 会先运行 `deno task web:build`：用 `deno bundle --platform browser`
把 `web/app.ts` 打成 `build/web/app.js`，并把 HTML/CSS 复制到 `build/web/` （已
gitignore）。生产/部署时可只分发这三个静态文件 + 服务端。

## API

| 方法 | 路径               | 说明                                                        |
| ---- | ------------------ | ----------------------------------------------------------- |
| GET  | `/api/state`       | 当前 `WebPuzzleState`（`instance: PuzzleInstance \| null`） |
| POST | `/api/interaction` | body 直接是 `PuzzleInteraction`；返回 `{ outcome, state }`  |
| POST | `/api/reset`       | 重置当前轮，返回新 `WebPuzzleState`                         |
| POST | `/api/debug/rate`  | 调试：绕过题面直接上报 rating（0-5）；生产部署应关闭/删除   |

浏览器端不会看到 algodata/仓库内容，只拿 IR 与权威 `PuzzleOutcome`；rating 由
core 的 `gradePuzzle` 决定（open question 的 IR
里答案可见——学习应用场景下的有意选择）。

## Lite 调试前端

`web/lite.html` 是**无构建步骤的单文件**前端：纯 HTML/CSS/JS，直接由服务端在
`/lite` 提供（`web:build` 只负责复制文件）。适合快速看一题、排查 IR 或调试 API。

- 左侧是极简 IR 渲染（text/heading/cloze/choices/input/self-rate/reveal/tags
  等）；
- 右侧是调试侧栏：状态摘要、完整 Puzzle IR（可复制）、提交前交互预览、 最近
  `outcome`、事件日志；
- **调试按钮**（参考经典 HeurAMS `quick_pass` / `quick_fail`）： `快速失败 (3)`
  / `快速通过 (5)` 绕过当前题直接上报 rating； `填充正确答案` 把
  expected/self-rate 写进表单；`复制当前交互` 复制将发送的 `PuzzleInteraction`；
- 底部统一「提交 / 下一题」，自评题选择 0–5 后提交；`刷新`/`重置整轮` 直调 API；
- 支持 `?` 无参数，和主前端共用同一个 `/api/*` 会话。

打开：`deno task web:demo` 后访问 `http://127.0.0.1:8787/lite`。

## 交互约定

- `input` / `cloze.blank`：文本槽 → `values[slot] = string`；
- **多空 cloze 的 `bank`**：点词填入最左空位（占用按值的使用次数，重复答案
  可分别使用），点已填的空位清空；提交时仍写 `values[slot] = "词"`。单空 / 无
  bank 的 cloze 渲染成文本输入，**不会**把唯一候选做成点选；
- `choices`：单选 → option id 字符串，多选 → `string[]`；
- `self-rate`：点击 0–5 即提交 `{ mode: "self", rating }`（若视图自带 submit
  则为选择→提交两步）；
- 键盘：input/选择上 Enter 提交；textarea 中 Enter 换行；IME 组词中不提交；
- `reveal(open=after-submit)` 在判分后自动展开；IR 的 `reset`
  只清空当前题，不重置整轮。

## 已验证

- `deno test .` 覆盖 `renderer_test.ts`（23 个纯逻辑测试，只测 `model.ts`）；
- 多空 cloze 词库点选与单空回退由 `puzzles/bank.ts` 共享语义单点定义，
  [`conformance/`](../conformance/README.md) 对 TUI/Web 跑同一批 真实 IR fixture
  断言（交互与判分一致）；
- 人工验证：真实 cngk `--repo build/repo-cngk --limit 3` 跑过真实
  cloze/recognition；从分发内容包启动时 showcase 可跑完 recognition → cloze →
  mcq → 完成页 → 重置。
- **注意**：仓库里没有浏览器自动化脚本；历史记录中的 Chromium（headless + CDP）
  验证是人工执行的，改动 `renderer.ts` / `app.ts` 后没有回归测试兜底。
  `main_test.ts` 只覆盖 `server.ts` 的 HTTP 层（6 个测试）。

## 已知边界

- recognition 的 IR 没有 submit 按钮，因此 Web 端"点 0–5 即提交"；TUI 同样语义。
- cngk 的 cloze 当前 demo 默认 `min_denominator = " 2"`（至少保留约一半词
  作为上下文）；若配置成经典旧值 `" 1"`，所有词都可能被挖空，页面会只剩一排
  空输入。
- 主渲染器（`renderer.ts`）已实现 `cloze.bank` 点选；`lite.html` 调试前端仍把
  所有 cloze 渲染成文本输入（调试/填充答案够用，不作为 conformance 参考实现）。
- 浏览器 DOM 渲染器没有自动化测试（仓库不引入 DOM 库）：`renderer.ts` 的点选
  逻辑与 `model.ts`/`bank.ts` 共用同一份纯逻辑，`renderer_test.ts` +
  `conformance/` 覆盖行为；DOM 层只做 type-check 与人工 `heur ui probe`。
- 仅参考实现：生产前端（WebKit/移动端）应共享 Protocol + IR conformance 测试集，
  再各自实现 platform-native 组件。
