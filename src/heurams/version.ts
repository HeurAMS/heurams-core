/**
 * 内核展示版本（`HeurAMS.version` / 关于页「内核版本」）的唯一来源。
 *
 * calver：`YY.MM.DD`。改这里即可；bridge 直接 import，不要写字符串字面量。
 * 协议/格式版本仍用整数（bridge protocolVersion、内容包 formatVersion），
 * 与产品版本独立演进。
 */
export const CORE_VERSION = "26.11.28";
