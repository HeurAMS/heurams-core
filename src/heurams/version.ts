/**
 * 内核展示版本（`HeurAMS.version` / 关于页「内核版本」）的唯一来源。
 *
 * calver：`YY.MM.DD`。改这里即可；bridge 直接 import，不要写字符串字面量。
 * 协议/格式版本仍用整数（bridge protocolVersion、内容包 formatVersion），
 * 与产品版本独立演进。
 */
export const CORE_VERSION = "26.11.28";

/** 构建时由 bridge/build.ts 替换为短 commit；源码/测试里保持占位符。 */
export const CORE_COMMIT = "__HEURAMS_CORE_COMMIT__";

/** 展示版本：源码态 `26.11.28`，构建产物 `26.11.28-g<短sha>`。 */
export const CORE_VERSION_FULL = CORE_COMMIT.startsWith("__")
  ? CORE_VERSION
  : `${CORE_VERSION}-g${CORE_COMMIT}`;
