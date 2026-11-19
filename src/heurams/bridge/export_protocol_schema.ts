/**
 * 把桥协议 schema 以 canonical JSON 打到 stdout（`heur codegen` 的数据源）
 *
 * 用法（cwd 任意）：
 *   deno run -A src/heurams/bridge/export_protocol_schema.ts
 *
 * 输出稳定（canonical JSON：递归 key 排序）；tools 侧对这段字节做 sha256 作为
 * 生成文件的 schema hash，因此它也是 hash 的唯一定义。
 *
 * @module
 */

import {
  BRIDGE_PROTOCOL_SCHEMA,
  canonicalBridgeProtocolSchemaJson,
  validateBridgeProtocolSchema,
} from "./protocol_schema.ts";

// 导出前自检：schema 写坏时以非零退出码失败，而不是悄悄生成错误文件。
validateBridgeProtocolSchema(BRIDGE_PROTOCOL_SCHEMA);
console.log(canonicalBridgeProtocolSchemaJson());
