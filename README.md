# HeurAMS Core - 扩展透明的辅助学习调度核心

## 概述

HeurAMS Core 是一个扩展透明的辅助学习调度核心, 它能:
 - 解释 Lisp DSL, 提供谜题与调度算法领域原语
 - 提供若干种内置间隔重复算法
 - 提供学习内容编排格式及对应的对象模型 (单元集)
 - 创建学习进程并管理其状态
 - 生成供前端使用的通用用户界面 IR

HeurAMS Core 使用 deno 进行开发, 由 TypeScript 写成, 可被打包到单文件 JavaScript (ESM/ES6), 并支持多种 JavaScript 运行时.

对于间隔重复相关的辅助学习记忆应用, HeurAMS Core 是一个易于开发, 随处运行, 性能优秀的核心.

<p align="left">
<a href="https://github.com/pluvium27/HeurAMS" target="_blank" rel="noopener noreferrer"><img src="https://img.shields.io/badge/GitHub-fafafa?style=for-the-badge&logo=github&logoColor=181717" alt="GitHub" /></a><a href="https://invent.kde.org/pluv/HeurAMS" target="_blank" rel="noopener noreferrer"><img src="https://img.shields.io/badge/KDE_Invent-1D99F3?style=for-the-badge&logo=kde&logoColor=white" alt="KDE Invent" /></a><a href="https://gitee.com/pluv/HeurAMS" target="_blank" rel="noopener noreferrer"><img src="https://img.shields.io/badge/Gitee-C71D23?style=for-the-badge&logo=gitee&logoColor=white" alt="Gitee" /></a><a href="https://git.saltworks.cn/pluv/HeurAMS" target="_blank" rel="noopener noreferrer"><img src="https://img.shields.io/badge/git.saltworks.cn-609926?style=for-the-badge&logo=gitea&logoColor=white" alt="git.saltworks.cn" /></a>
</p>

## 开发协作

开始之前, 确保补齐工具链, 并通过 `just doctor` 的环境检查.  

设置项目所需 Git 偏好:

```bash
just setupgit
```

Git 分支划分:

- `feat, fix, docs, test, chore / *`: 开发分支, 从 `main` 创建
- `main`: 主线分支, 开发分支(及补丁, 合并请求)在此分支合并

`deno` 使 heurams-core 的开发约定变得简单, 因此不再在此赘述.

## 平台支持

使用 `just bundle` 将 heurams-core 打包为单文件 core.js.

已测试过的平台:
- 现代浏览器
- Node.JS
- Deno
- JSVM (HarmonyOS 的 ArkTS JavaScript 运行时)
- QuickJS

## 许可证

项目基于 `AGPL-3.0-or-later` 许可证开放源代码.

详见 [COPYING](COPYING) 文件.
