/**
 * 运行时粒子 (particles) 测试
 *
 * 覆盖：Nucleon 合并/两阶段展开/错误、Electron 默认值与写穿、Atom 组装与
 * 运行时状态、快照零映射与 codec 往返、repo 数据组装。
 * @module
 */

import {
  assert,
  assertEquals,
  assertStrictEquals,
  assertThrows,
} from "@std/assert";

import { jsonCodec, type JsonObject, type JsonValue } from "../../core/mod.ts";
// 测试直接引用具体模块（而不是只经 mod.ts barrel）：这些实现文件的所有权由本测试登记。
import {
  assembleAtom,
  Atom,
  type AtomDeps,
  type AtomSnapshot,
} from "./atom.ts";
import { type Algorithm, Electron } from "./electron.ts";
import { type ContentExpander, Nucleon } from "./nucleon.ts";
import {
  type Clock,
  type Orbital,
  ParticleError,
  type SchedulableAtom,
} from "./types.ts";

// ============================================================================
// 测试替身
// ============================================================================

/** 可推进的假时钟：timestamp 是 UNIX 秒，daystamp 固定 */
function makeClock(timestamp = 1000.5) {
  let now = timestamp;
  const clock: Clock = {
    timestamp: () => now,
    daystamp: () => 42,
  };
  return { clock, advance: (seconds: number) => (now += seconds) };
}

/** 极简算法替身：不参与真实调度，只用来验证粒子层的委托/写穿 */
function fakeAlgorithm(): Algorithm {
  return {
    name: "fake",
    defaults(clock) {
      return {
        real_rept: 0,
        rept: 0,
        interval: 0,
        last_date: 0,
        next_date: 0,
        is_activated: 0,
        last_modify: clock.timestamp(),
      };
    },
    checkIntegrity(data) {
      return typeof data["real_rept"] === "number" &&
        typeof data["rept"] === "number" &&
        typeof data["next_date"] === "number" &&
        typeof data["is_activated"] !== "undefined";
    },
    revise(data, rating, clock, isNewActivation) {
      const success = rating >= 3;
      const rept = isNewActivation ? 0 : Number(data["rept"]) + 1;
      return {
        ...data,
        real_rept: Number(data["real_rept"]) + 1,
        rept: success ? rept : 0,
        interval: success ? 1 : 0,
        last_date: clock.daystamp(),
        next_date: clock.daystamp() + (success ? 1 : 0),
        is_activated: 1,
        last_modify: clock.timestamp(),
        last_rating: rating,
      };
    },
    isDue(data, clock) {
      return Number(data["next_date"]) <= clock.daystamp();
    },
    nextDate(data) {
      return Number(data["next_date"]);
    },
    getRating(data) {
      return `reps=${String(data["rept"])}`;
    },
  };
}

/** 默认注入依赖 */
function makeDeps(
  algorithm: Algorithm = fakeAlgorithm(),
  clock: Clock = makeClock().clock,
): AtomDeps {
  return { clock, algorithms: new Map([[algorithm.name, algorithm]]) };
}

const orbital: Orbital = {
  schedule: ["quick_review", "final_review"],
  routes: {
    quick_review: [["Cloze", 1]],
    final_review: [["Cloze", 1], ["Recognition", 0.5]],
  },
};

// ============================================================================
// Nucleon
// ============================================================================

Deno.test("Nucleon: payload/common 合并（common 覆盖），源数据不被修改", () => {
  const payload: JsonObject = {
    title: "临安春雨初霁",
    shared: "from-payload",
    puzzles: { cloze: { __origin__: "cloze" } },
  };
  const common: JsonObject = { shared: "from-common", hint: "note" };
  const payloadBefore = structuredClone(payload);

  const nucleon = new Nucleon("cngk-t/0001", payload, common);

  assertEquals(nucleon.data, {
    title: "临安春雨初霁",
    shared: "from-common",
    hint: "note",
    puzzles: { cloze: { __origin__: "cloze" } },
  });
  assertEquals(nucleon.puzzles, { cloze: { __origin__: "cloze" } });
  assertEquals(payload, payloadBefore); // 展开用的是深拷贝
  assertEquals(nucleon.get("title"), "临安春雨初霁");
  assert(nucleon.has("hint"));
});

Deno.test("Nucleon: 两阶段展开（先主数据，后 puzzles）", () => {
  const stages: Array<{ stage: string; payload: JsonObject }> = [];

  const expander: ContentExpander = (value, environment) => {
    if (typeof value === "string") {
      if (value === "@title") {
        stages.push({
          stage: "main",
          payload: structuredClone(environment.payload),
        });
        return "T";
      }
      if (value === "@echo") {
        stages.push({
          stage: "puzzles",
          payload: structuredClone(environment.payload),
        });
        return `title=${String(environment.payload["title"])}`;
      }
      return value;
    }
    if (Array.isArray(value)) {
      return value.map((item) => expander(item, environment));
    }
    if (value !== null && typeof value === "object") {
      const output: JsonObject = {};
      for (const [key, item] of Object.entries(value)) {
        output[key] = expander(item, environment);
      }
      return output;
    }
    return value;
  };

  const nucleon = new Nucleon(
    "u1",
    { title: "@title", puzzles: { hint: "@echo" } },
    {},
    { expander },
  );

  assertEquals(nucleon.get("title"), "T");
  assertEquals(nucleon.puzzles["hint"], "title=T");
  assertEquals(stages.length, 2);
  assertEquals(stages[0].stage, "main");
  assertEquals(stages[0].payload["puzzles"], {}); // 第一阶段 puzzles 是空占位
  assertEquals(stages[1].stage, "puzzles");
  assertEquals(stages[1].payload["title"], "T"); // puzzles 能看到展开后的主数据
});

Deno.test("Nucleon: 缺少 puzzles 视为空对象", () => {
  const nucleon = new Nucleon("u1", { title: "x" }, {});
  assertEquals(nucleon.puzzles, {});
  assertEquals(nucleon.data, { title: "x", puzzles: {} });
});

Deno.test("Nucleon: 展开失败抛 ParticleError 并保留 cause", () => {
  const expander: ContentExpander = () => {
    throw new Error("boom");
  };
  try {
    new Nucleon("u1", { a: 1 }, {}, { expander });
    assert(false, "应当抛错");
  } catch (error) {
    assert(error instanceof ParticleError);
    assert(error.cause instanceof Error);
    assertEquals(error.cause.message, "boom");
  }
});

Deno.test("Nucleon: 展开结果不是对象时抛 ParticleError", () => {
  const expander: ContentExpander = () => "not-an-object";
  assertThrows(
    () => new Nucleon("u1", { a: 1 }, {}, { expander }),
    ParticleError,
    "展开结果必须是对象",
  );
});

Deno.test("Nucleon: snapshot 用源数据引用（零拷贝），fromSnapshot 可重建", () => {
  const payload: JsonObject = { a: 1 };
  const common: JsonObject = { b: 2 };
  const nucleon = new Nucleon("u1", payload, common);

  const snapshot = nucleon.snapshot();
  assertStrictEquals(snapshot.payload, payload);
  assertStrictEquals(snapshot.common, common);

  const restored = Nucleon.fromSnapshot(snapshot);
  assertEquals(restored.ident, "u1");
  assertEquals(restored.data, nucleon.data);
});

// ============================================================================
// Electron
// ============================================================================

Deno.test("Electron: 缺失算法数据时写入 defaults", () => {
  const { clock } = makeClock(123.5);
  const algorithm = fakeAlgorithm();
  const algodata: JsonObject = {};

  const electron = new Electron("u1", algodata, { clock, algorithm });
  // 构造函数保证该键存在；测试里直接断言类型
  const data = algodata["fake"] as JsonObject;
  assertEquals(data["last_modify"], 123.5);
  assertEquals(data["rept"], 0);
  assertEquals(electron.isActivated(), false);
  assertEquals(electron.lastModified(), 123.5);
});

Deno.test("Electron: 已有合法数据保留；不完整数据抛错", () => {
  const { clock } = makeClock();
  const algorithm = fakeAlgorithm();
  const valid = algorithm.defaults(clock);
  const algodata: JsonObject = { fake: valid };

  const electron = new Electron("u1", algodata, { clock, algorithm });
  assertStrictEquals(electron.data, valid);

  // 已有但校验失败：不静默重置，抛错交给迁移/调用方处理
  assertThrows(
    () => new Electron("u2", { fake: { rept: 1 } }, { clock, algorithm }),
    ParticleError,
    "算法数据不完整",
  );
});

Deno.test("Electron: activate / isDue / 字段访问", () => {
  const timestamp = makeClock(1000.5);
  const algorithm = fakeAlgorithm();
  const algodata: JsonObject = {
    fake: {
      ...algorithm.defaults(timestamp.clock),
      is_activated: 1,
      next_date: 41, // 早于假时钟 daystamp=42
    },
  };
  const electron = new Electron("u1", algodata, {
    clock: timestamp.clock,
    algorithm,
  });

  assertEquals(electron.isActivated(), true);
  assertEquals(electron.isDue(), true);
  assertEquals(electron.rept(), 0);
  assertEquals(electron.nextDate(), 41);
  assertEquals(electron.lastDate(), 0);
  assertEquals(electron.rating(), "reps=0");

  // 兼容 boolean 形式的激活标记
  const booleanFlagged = new Electron(
    "u2",
    { fake: { ...algorithm.defaults(timestamp.clock), is_activated: true } },
    { clock: timestamp.clock, algorithm },
  );
  assertEquals(booleanFlagged.isActivated(), true);

  timestamp.advance(10);
  electron.activate();
  assertEquals(electron.lastModified(), 1010.5);

  // next_date 在未来 → 不到期
  electron.data["next_date"] = 99;
  assertEquals(electron.isDue(), false);
});

Deno.test("Electron: revise 写穿共享 algodata", () => {
  const { clock } = makeClock(2000);
  const algorithm = fakeAlgorithm();
  const algodata: JsonObject = {};
  const electron = new Electron("u1", algodata, { clock, algorithm });

  electron.revise(5, true);

  // 构造函数保证该键存在；测试里直接断言类型
  const data = algodata["fake"] as JsonObject;
  assertEquals(data["last_rating"], 5);
  assertEquals(data["is_activated"], 1);
  assertEquals(data["real_rept"], 1);
  assertEquals(data["last_modify"], 2000);
  assertStrictEquals(electron.data, data);
});

Deno.test("Electron: snapshot / fromSnapshot 校验算法一致", () => {
  const algorithm = fakeAlgorithm();
  const { clock } = makeClock();
  const algodata: JsonObject = {};
  const electron = new Electron("u1", algodata, { clock, algorithm });

  const snapshot = electron.snapshot();
  assertStrictEquals(snapshot.algodata, algodata);
  assertEquals(snapshot.algorithm, "fake");

  const restored = Electron.fromSnapshot(snapshot, { clock, algorithm });
  assertEquals(restored.ident, "u1");

  const other: Algorithm = { ...fakeAlgorithm(), name: "other" };
  assertThrows(
    () => Electron.fromSnapshot(snapshot, { clock, algorithm: other }),
    ParticleError,
    "不一致",
  );
});

// ============================================================================
// Atom
// ============================================================================

Deno.test("Atom: nucleon/electron 标识不一致抛错", () => {
  const algorithm = fakeAlgorithm();
  const { clock } = makeClock();
  assertThrows(
    () =>
      new Atom(
        new Nucleon("a", {}, {}),
        new Electron("b", {}, { clock, algorithm }),
        orbital,
      ),
    ParticleError,
    "标识不一致",
  );
});

Deno.test("Atom: runtime 初值、lock 与 minimize", () => {
  const deps = makeDeps();
  const atom = assembleAtom(
    {
      ident: "u1",
      payload: { title: "x" },
      common: {},
      algodata: {},
      orbital,
      algorithm: "fake",
    },
    deps,
  );

  assertEquals(atom.runtime, {
    locked: false,
    minRate: Number.POSITIVE_INFINITY,
    newActivation: true,
  });
  assertEquals(atom.lock(), false);
  assertEquals(atom.lock(true), true);
  assertEquals(atom.lock(), true);
  atom.lock(false);
  assertEquals(atom.lock(), false);

  atom.minimize(4);
  atom.minimize(2);
  assertEquals(atom.runtime.minRate, 2);

  // 未激活 → newActivation true；activate 只写 algodata，不清除该标志
  assert(atom.runtime.newActivation);
  atom.activate();
  assertEquals(atom.isActivated(), true);
  assertEquals(atom.runtime.newActivation, true);
});

Deno.test("Atom: revise 只在 locked 且评过分时生效，评分夹到 0–5", () => {
  const deps = makeDeps();
  const makeAtom = () =>
    assembleAtom(
      {
        ident: "u1",
        payload: {},
        common: {},
        algodata: {},
        orbital,
        algorithm: "fake",
      },
      deps,
    );

  // 未 locked：不生效
  const unlocked = makeAtom();
  unlocked.minimize(3);
  unlocked.revise();
  assertEquals(unlocked.electron.data["real_rept"], 0);

  // locked 但一次都没评分（minRate = Infinity）：不生效
  const noRating = makeAtom();
  noRating.lock(true);
  noRating.revise();
  assertEquals(noRating.electron.data["real_rept"], 0);

  // locked + 4.6 → 四舍五入到 5，并且 newActivation 被消费
  const rated = makeAtom();
  rated.minimize(4.6);
  rated.lock(true);
  rated.revise();
  assertEquals(rated.electron.data["last_rating"], 5);
  assertEquals(rated.electron.data["is_activated"], 1);
  assertEquals(rated.runtime.newActivation, false);

  // 负数夹到 0
  const negative = makeAtom();
  negative.minimize(-3);
  negative.lock(true);
  negative.revise();
  assertEquals(negative.electron.data["last_rating"], 0);
});

Deno.test("Atom: snapshot 是纯 JsonValue，可经 codec 往返并恢复运行时", () => {
  const deps = makeDeps();
  const atom = assembleAtom(
    {
      ident: "u1",
      payload: { title: "临安", puzzles: { cloze: { __origin__: "cloze" } } },
      common: {},
      algodata: {},
      orbital,
      algorithm: "fake",
    },
    deps,
  );
  atom.minimize(3.7);
  atom.lock(true);
  atom.revise();

  const snapshot = atom.snapshot();
  // 编译期断言：快照形状必须可赋给 JsonValue
  const wire: JsonValue = snapshot;

  const decoded = jsonCodec.decode(jsonCodec.encode(wire));
  const restored = Atom.fromSnapshot(
    decoded as unknown as AtomSnapshot,
    deps,
  );

  assertEquals(restored.ident, atom.ident);
  assertEquals(restored.content, atom.content);
  assertEquals(restored.runtime, atom.runtime);
  assertEquals(restored.isActivated(), true);
  assertEquals(restored.electron.data["last_rating"], 4);

  // 再导出一份，和原快照等价
  assertEquals(restored.snapshot(), atom.snapshot());
});

Deno.test("Atom: 未评分快照的 Infinity 也能经 codec 往返", () => {
  const deps = makeDeps();
  const atom = assembleAtom(
    {
      ident: "u1",
      payload: {},
      common: {},
      algodata: {},
      orbital,
      algorithm: "fake",
    },
    deps,
  );
  assertEquals(atom.runtime.minRate, Number.POSITIVE_INFINITY);

  const wire: JsonValue = atom.snapshot();
  const decoded = jsonCodec.decode(jsonCodec.encode(wire));
  const restored = Atom.fromSnapshot(
    decoded as unknown as AtomSnapshot,
    deps,
  );
  assertEquals(restored.runtime.minRate, Number.POSITIVE_INFINITY);
  assertEquals(restored.runtime.locked, false);
});

Deno.test("Atom: snapshot 复用源引用（零映射成本）", () => {
  const algodata: JsonObject = {};
  const payload: JsonObject = { title: "x" };
  const deps = makeDeps();
  const atom = assembleAtom(
    { ident: "u1", payload, common: {}, algodata, orbital, algorithm: "fake" },
    deps,
  );

  const snapshot = atom.snapshot();
  assertStrictEquals(snapshot.nucleon.payload, payload);
  assertStrictEquals(snapshot.electron.algodata, algodata);
  assertStrictEquals(snapshot.orbital, orbital);
});

Deno.test("Atom: SchedulableAtom 契约可赋值", () => {
  const deps = makeDeps();
  const atom: SchedulableAtom = assembleAtom(
    {
      ident: "u1",
      payload: {},
      common: {},
      algodata: {},
      orbital,
      algorithm: "fake",
    },
    deps,
  );
  assertEquals(atom.ident, "u1");
  assertEquals(atom.puzzlesConfig, {});
});

Deno.test("Atom: 算法未注入时组装失败", () => {
  assertThrows(
    () =>
      assembleAtom(
        {
          ident: "u1",
          payload: {},
          common: {},
          algodata: {},
          orbital,
          algorithm: "missing",
        },
        makeDeps(),
      ),
    ParticleError,
    "未注入算法",
  );
});
