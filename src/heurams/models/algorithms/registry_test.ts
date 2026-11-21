/**
 * 算法注册表测试
 *
 * registry 是"名字 → 纯策略对象"的薄索引 (不是全局单例): 重名 / 空名直接报错,
 * require 对未知名字给出可用名单, list / names 保持注册顺序; 默认注册表覆盖
 * SM-2 / NSP-0 / SM-15M / FSRS 四种算法。生产入口 (web / bridge / conformance /
 * bench) 经 models/algorithms/mod.ts 使用它, 这里直接对 registry.ts 补单测。
 * @module
 */

import { assertEquals, assertThrows } from "@std/assert";

import { type Algorithm } from "../particles/electron.ts";
import { ParticleError } from "../particles/types.ts";
import { FSRS_NAME, fsrsAlgorithm } from "./fsrs.ts";
import { NSP0_NAME, nsp0Algorithm } from "./nsp0.ts";
import {
  type AlgorithmRegistry,
  createAlgorithmRegistry,
  createDefaultAlgorithmRegistry,
} from "./registry.ts";
import { SM15M_NAME, sm15mAlgorithm } from "./sm15m.ts";
import { SM2_NAME, sm2Algorithm } from "./sm2.ts";

/** 构造只带名字的假算法 (registry 只读取 name, 其余字段不参与索引) */
function fake(name: string): Algorithm {
  return { name } as unknown as Algorithm;
}

/** 断言注册表内容与注册顺序一致 */
function assertRegistry(
  registry: AlgorithmRegistry,
  expected: readonly Algorithm[],
): void {
  assertEquals(registry.list(), [...expected]);
  assertEquals(registry.names(), expected.map((algorithm) => algorithm.name));
  expected.forEach((algorithm) => {
    assertEquals(registry.get(algorithm.name), algorithm);
    assertEquals(registry.require(algorithm.name), algorithm);
  });
}

Deno.test("算法注册表: 空列表可用, 查询均落空", () => {
  const registry = createAlgorithmRegistry([]);
  assertEquals(registry.list(), []);
  assertEquals(registry.names(), []);
  assertEquals(registry.get("SM-2"), undefined);
});

Deno.test("算法注册表: get/require/list/names 与注册顺序一致", () => {
  const first = fake("First");
  const second = fake("Second");
  const registry = createAlgorithmRegistry([first, second]);

  assertRegistry(registry, [first, second]);
  assertEquals(registry.get("missing"), undefined);

  // list 返回副本: 外部修改不影响注册表内部顺序
  registry.list().pop();
  assertEquals(registry.names(), ["First", "Second"]);
});

Deno.test("算法注册表: 注册表互相独立 (不是全局单例)", () => {
  const registryA = createAlgorithmRegistry([fake("A")]);
  const registryB = createAlgorithmRegistry([fake("B")]);
  assertEquals(registryA.names(), ["A"]);
  assertEquals(registryB.names(), ["B"]);
  assertEquals(registryA.get("B"), undefined);
});

Deno.test("算法注册表: require 未知名字抛 ParticleError 并列出可用名单", () => {
  const registry = createAlgorithmRegistry([fake("A"), fake("B")]);
  const error = assertThrows(() => registry.require("C"), ParticleError);
  assertEquals(error.message.includes("未知算法: C"), true);
  assertEquals(error.message.includes("A, B"), true);
});

Deno.test("算法注册表: 空名与重名在创建时报错", () => {
  assertThrows(
    () => createAlgorithmRegistry([fake("")]),
    ParticleError,
    "算法名字不能为空",
  );
  assertThrows(
    () => createAlgorithmRegistry([fake("A"), fake("A")]),
    ParticleError,
    "重复的算法名: A",
  );
  // 空名检查优先于重名检查: 两个空名也先报空名
  assertThrows(
    () => createAlgorithmRegistry([fake(""), fake("")]),
    ParticleError,
    "算法名字不能为空",
  );
});

Deno.test("算法注册表: 默认注册表包含四种算法且顺序稳定", () => {
  const registry = createDefaultAlgorithmRegistry();
  const expected: readonly Algorithm[] = [
    sm2Algorithm,
    nsp0Algorithm,
    sm15mAlgorithm,
    fsrsAlgorithm,
  ];
  assertRegistry(registry, expected);
  assertEquals(registry.names(), [SM2_NAME, NSP0_NAME, SM15M_NAME, FSRS_NAME]);

  // 每个名字都能 require 到对应算法实例 (bridge/web 的用法)
  assertEquals(registry.require(SM2_NAME), sm2Algorithm);
  assertEquals(registry.require(NSP0_NAME), nsp0Algorithm);
  assertEquals(registry.require(SM15M_NAME), sm15mAlgorithm);
  assertEquals(registry.require(FSRS_NAME), fsrsAlgorithm);
});
