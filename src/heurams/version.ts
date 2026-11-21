/**
 * 内核展示版本（`HeurAMS.version` / 关于页「内核版本」）的唯一来源。
 *
 * 只改这一处；bridge 直接 import，不要在 main.ts 里再写字符串字面量。
 * 发版流程：改动行为/协议后在此升 MINOR（破坏性变更升 MAJOR），并同步
 * `tools/FEATURES.md` 与交接文档里的能力说明。
 */
export const CORE_VERSION = "0.2.0";
