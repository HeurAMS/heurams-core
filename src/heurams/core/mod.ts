/**
 * 内核基础模块
 *
 * 这里放跟平台无关、所有宿主共用的小东西；目前只有 JSON 值模型和唯一的纯 codec。
 * 快照层（RepoSnapshot / SessionSnapshot）会在这个形状之上定义。
 * @module
 */

export * from "./json.ts";
export * from "./json_codec.ts";
