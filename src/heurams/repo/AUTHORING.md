# 作者工具 CLI（repo v2 内容包）

`repo` 是 heurams-core 的**统一作者入口**（uv 风格：一个命令 + 子命令）， 负责
repo v2 内容包从初始化到分发预览的整条链路：

```text
repo init  →  repo lint  →  repo inspect  →  repo pack  →  repo preview
```

旧的 `deno task repo:pack / repo:convert / repo:review` 保持不变；`repo pack`
的产物布局与 `repo:pack` 完全一致。

所有命令都在 `src/heurams/` 下执行：

```sh
cd src/heurams
deno task repo -- --help
```

`deno task repo --` 后面的参数会原样传给 CLI（`--` 会被忽略）。

## 全局选项

| 选项                    | 说明                                                              |
| ----------------------- | ----------------------------------------------------------------- |
| `-C, --directory <dir>` | 以该目录为基准解析其它相对路径（类似 `uv -C`）                    |
| `-q, --quiet`           | 只输出错误（隐藏 warning、提示与摘要，类似 `uv -q`）              |
| `-v, --verbose`         | 输出更详细的过程信息                                              |
| `--json`                | 以 JSON 输出结果（脚本 / CI 用；错误也是 `{ "ok": false, ... }`） |
| `--no-color`            | 关闭 ANSI 颜色（也遵守 `NO_COLOR`；非 TTY 自动关闭）              |
| `-h, --help`            | 显示帮助；放在子命令后显示该命令帮助                              |
| `-V, --version`         | 显示 CLI 版本                                                     |

全局选项可以放在子命令前或后。两个例外：

- `pack --version <ver>` 是**内容包版本**（与 `repo:pack` 一致）， CLI 版本请用
  `-V`；
- `lint --help` / `pack --help` 等显示的是**子命令帮助**。

退出码：`0` 成功、`1` 校验或运行失败、`2` 用法错误（未知命令/选项、缺参数）。

## 命令

### `repo init <dir>`

初始化最小 repo v2 源目录，生成：

```text
<dir>/
  manifest.toml      title/package/version/author/desc + format_version = 2
  typedef.toml       annotation + common（lisp: 模板）
  schedule.toml      schedule + routes
  payload.toml       一条 [[unit]] 示例
  README.md          下一步说明
  materials/         空目录（放 .md / .txt 资料）
```

安全性：**不覆盖非空目录**（退出码 1）；确需覆盖模板文件时加 `--force`
（只覆盖模板文件，不删除其它文件）。`--template blank` 是目前唯一模板。

`deno task repo -- init my-pack`

生成物保证 `repo lint` 0 error 0 warning，并且能直接 `repo pack`。

### `repo lint [dir]`

校验源目录，把能发现的问题一次列全，每条诊断尽量带**文件名与行号**：

```text
error [PAYLOAD_DUPLICATE_IDENT] payload.toml:11 重复的 ident: 示例单元（首次出现于第 4 行）
warning [MATERIAL_UNUSED] materials/笔记.md 材料没有被任何单元 ref 引用: 笔记.md
校验失败: 2 个单元 / 1 个材料 / 0 个引用；1 error, 1 warning
contentHash: sha256:...
```

- 有 error 时退出码 `1`；`--strict` 把 warning 也当失败；
- `--json` 输出结构化结果（见下）；
- `dir` 省略时校验当前目录（配合 `-C` 可切换基准目录）。

检查项：

- 必需的 `manifest/typedef/schedule/payload.toml` 是否可解析（TOML
  语法、日期类型拒绝）；
- `manifest.format_version = 2`、`manifest.package` 非空（打包必需）；
- payload 结构：`[[unit]]` 数组、非空 `ident`、`[unit.data]` 表、`ident` 唯一；
- 遗留 `eval:` 模板（v2 只支持 `lisp:`，会拒绝加载）；
- materials：只认 `.md` / `.txt`、文件名合法、单文件 ≤ 2 MiB、总大小 ≤ 16 MiB；
- 每个单元 `ref` 的语法、材料存在、区间行列非 0 且不越界、区间非空；
- `algodata.json`（存在时）可解析；
- 最终能否生成 `RepoSnapshot` / `contentHash`。

诊断码：

| 诊断码                                                              | 级别    | 含义                                             |
| ------------------------------------------------------------------- | ------- | ------------------------------------------------ |
| `MISSING_FILE`                                                      | error   | 缺少必需的 TOML 文件                             |
| `FILE_READ` / `MATERIAL_READ` / `PUZZLE_READ`                       | error   | 读取失败（含非 UTF-8 文本）                      |
| `TOML_PARSE`                                                        | error   | TOML 不可解析（带行列）                          |
| `MANIFEST_FORMAT_VERSION`                                           | error   | `format_version ≠ 2`                             |
| `MANIFEST_PACKAGE_MISSING`                                          | error   | `manifest.package` 缺失/为空                     |
| `MANIFEST_VERSION_MISSING`                                          | warning | 缺 `manifest.version`，打包回退默认版本          |
| `MANIFEST_TITLE_MISSING`                                            | warning | 缺 `manifest.title`                              |
| `LEGACY_TEMPLATE`                                                   | error   | 遗留 `eval:` 模板                                |
| `PAYLOAD_SHAPE` / `PAYLOAD_UNIT` / `PAYLOAD_IDENT` / `PAYLOAD_DATA` | error   | payload 结构错误                                 |
| `PAYLOAD_DUPLICATE_IDENT`                                           | error   | `ident` 重复（带首次出现行号）                   |
| `PAYLOAD_EMPTY`                                                     | warning | payload 为空                                     |
| `PAYLOAD_EMPTY_DATA`                                                | warning | `unit.data` 是空表                               |
| `MATERIAL_NAME`                                                     | error   | 材料文件名非法                                   |
| `MATERIAL_SIZE` / `MATERIAL_TOTAL_SIZE`                             | error   | 超过单文件 / 总大小上限                          |
| `MATERIAL_IGNORED`                                                  | warning | materials/ 下被忽略的条目（非 .md/.txt、子目录） |
| `MATERIAL_UNUSED`                                                   | warning | 材料没被任何 ref 引用                            |
| `REF_INVALID`                                                       | error   | ref 语法非法 / 区间越界、为空                    |
| `REF_MATERIAL_MISSING`                                              | error   | ref 引用的材料不存在                             |
| `ALGODATA_INVALID`                                                  | error   | `algodata.json` 无法解析                         |
| `REPO_INVALID`                                                      | error   | 兜底：无法生成快照/contentHash                   |
| `PUZZLE_NAME`                                                       | error   | puzzle 文件名非法                                |

### `repo inspect [dir]`

输出单元数、材料数、引用数、谜题数、`formatVersion`、`contentHash` 与
**预计包大小**（`repo.snapshot.json` + `package.json` 字节数）：

```text
目录: /path/to/my-pack
内容包: my-pack v0.1.0（示例单元集）
单元: 1   材料: 0   引用: 0   谜题: 0
formatVersion: 2
contentHash: sha256:...
预计包大小: 953 B（repo.snapshot.json 714 B + package.json 239 B）
用户状态: algodata 0 条（首次学习为空）
```

inspect 要求仓库能完整加载并严格通过 ref 校验；坏仓库退出码 1。

### `repo pack [dir]`

打包内容包，复用与 `repo:pack` 相同的库逻辑：

```text
<out>/<package>-<version>-<contentHash 前 12 位>/
  repo.snapshot.json   内容快照（algodata 被剥离为空）
  package.json         包元数据（确定性 JSON，无时间戳）
  algodata.seed.json   仅 --include-state（初始状态，不属于内容）
  signature.json       仅 --sign-key
<out>/<同名>.heur       仅 --envelope（gzip 单文件）
```

| 选项                | 说明                                                  |
| ------------------- | ----------------------------------------------------- |
| `-o, --out <dir>`   | 输出目录，默认 `build/packages`                       |
| `--version <ver>`   | 内容包版本（默认 `manifest.version`，再回退 `0.1.0`） |
| `--envelope`        | 额外生成单文件 `.heur`（推荐分发形态）                |
| `--include-state`   | 额外写 `algodata.seed.json`                           |
| `--sign-key <file>` | 用 Ed25519 私钥（base64url PKCS#8）签名               |
| `-f, --force`       | 目标包目录已存在时覆盖                                |

`deno task repo -- pack my-pack -o build/packages --envelope`

### `repo preview [dir]`

**默认（无 `--port`）生成单文件 HTML 报告**并打印路径：

```sh
deno task repo -- preview my-pack
# 预览报告: <cwd>/build/preview/my-pack-0.1.0-<hash>.html
```

页面包含：内容包摘要（package/version/contentHash/统计）、每个单元的 payload
JSON、 引用列表、材料全文；所有 ref 区间用 `<mark>`
高亮，点击单元里的引用会闪对应
高亮，点击高亮会跳回引用它的单元。单文件、零外部依赖、不依赖前端构建。

`--port` 改为启动只读本地 HTTP 服务：

```sh
deno task repo -- preview my-pack --port 8787
# 预览服务: http://127.0.0.1:8787/（只读；Ctrl-C 停止）
```

服务只响应 `/`、`/index.html`、`/report.html`（404 / 405 其它请求），
不读文件系统、不代理。`--out <file>` 指定报告路径（仅报告模式）。

## 推荐工作流

```sh
cd src/heurams

# 1. 新建内容包
deno task repo -- init my-pack
cd my-pack

# 2. 编辑 manifest.toml / typedef.toml / schedule.toml / payload.toml，
#    把资料放进 materials/，在单元里写 ref。

# 3. 校验（开发时反复跑；CI 用 --strict）
deno task repo -- lint . --strict
deno task repo -- lint . --json

# 4. 看看统计与 contentHash
deno task repo -- inspect .

# 5. 本地预览（报告或服务）
deno task repo -- preview .
deno task repo -- preview . --port 8787

# 6. 打包分发
deno task repo -- pack . -o build/packages --envelope
```

上面的命令假定当前目录是 `src/heurams`；如果不在，可以用 `-C`：

```sh
deno task repo -- -C /path/to/my-pack lint --strict
```

## repo v2 源目录

```text
my-pack/
  manifest.toml        format_version = 2 + title/package/author/desc
  typedef.toml         annotation / common（含 common.puzzles）
  schedule.toml        schedule = [...] + [routes]
  payload.toml         每条内容一个 [[unit]]，顺序即文件顺序
  materials/           可选：附带资料（<材料名>.md / .txt）
  puzzles/             可选：Lisp 谜题定义（<name>.lisp）
  algodata.json        可选：唯一可变用户状态（学习进度）
```

格式细节（payload/ref/contentHash/分发）见 [FORMAT.md](./FORMAT.md)。

### payload 与 ref 写法

```toml
[[unit]]
ident = "临安春雨初霁"

[unit.data]
content = "临安/春雨/初霁/"
translation = "临安春雨初霁"
# ref 引用 materials/ 里的区间（可选）
ref = "[1:1~2:3]@教材.txt"
```

ref 的三种写法（详见 FORMAT.md）：

```jsonc
"[133:35~135:39,155:22~156:99]@教材.txt"
["[1:1~2:3]@教材.txt", "[10:1~10:5]@笔记.md"]
{ "material": "教材.txt", "ranges": ["133:35~135:39"], "meta": { "label": "重点" } }
```

要点：

- 行/列都是 **1-based**；行按 `\n` 切分（兼容 `\r\n`），列按 **UTF-16 code
  unit** 计（emoji 占 2 列）；
- 区间半开 `[start, end)`，可跨行、多区间、多材料；`@` 也可写全角 `＠`；
- 材料名不能包含 `@ ＠ , ~ [ ] / \`，也不能有首尾空白；
- 单文件 ≤ 2 MiB、总大小 ≤ 16 MiB；只支持 `.md`（`text/markdown`）与
  `.txt`（`text/plain`）。

## JSON 输出

所有命令都支持 `--json`（stdout 只有 JSON；错误也走 stdout，退出码不变）。

```jsonc
// lint
{
  "command": "lint",
  "directory": "/abs/my-pack",
  "ok": true,
  "errors": 0,
  "warnings": 1,
  "diagnostics": [
    {
      "severity": "warning",
      "code": "MATERIAL_UNUSED",
      "message": "...",
      "file": "materials/笔记.md"
    }
  ],
  "contentHash": "sha256:...",
  "stats": {
    "units": 1,
    "materials": 1,
    "refs": 0,
    "puzzles": 0,
    "materialBytes": 12
  }
}
```

`init` / `inspect` / `pack` / `preview` 各自输出一个对象（含 `command` 字段与
绝对路径）；失败时输出
`{ "ok": false, "command": "...", "error": { "code": ..., "message": ... } }`。

## CI 示例

```yaml
- name: 校验内容包
  run: cd src/heurams && deno task repo -- lint ../../../content/my-pack --strict --json
```

## 与旧 task 的关系

| 旧                                                | 新（等价/推荐）                         |
| ------------------------------------------------- | --------------------------------------- |
| `deno task repo:pack -- --repo <dir> --out <dir>` | `deno task repo -- pack <dir> -o <dir>` |
| `deno task repo:pack -- --keygen`                 | 生成 Ed25519 密钥（`pack_cli.ts` 保留） |
| `deno task repo:convert`                          | 不变（经典仓库转换有独立 CLI）          |
| `deno task repo:review`                           | 不变（TUI 复习 demo）                   |

## 已知边界

- `preview` 是单文件静态页面：不做增量刷新/搜索/分页，超大材料（MB 级）
  浏览器打开会稍慢；
- `preview --port` 只服务一份内存里的 HTML，不支持目录浏览或热更新
  （重新运行命令即可）；
- `init` 只生成 `blank` 模板；经典仓库迁移继续用 `repo:convert`；
- 仓库实现面向 POSIX 路径（当前 CI/开发环境）；Windows 盘符路径未适配；
- CLI 复用 `pack_cli.ts` / `pack.ts` 的现有逻辑，未改变内容包字节格式。
