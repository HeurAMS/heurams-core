/**
 * repo 层测试
 *
 * 纯函数部分不需要任何权限；文件系统集成测试在有 read/write 权限时运行
 * （`deno task test` 会授权；裸 `deno test` 下自动标记为 ignored）。
 * @module
 */

import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";

import { jsonCodec, type JsonObject, type JsonValue } from "../core/mod.ts";
import { sm2Algorithm } from "../models/algorithms/mod.ts";
import { type Clock, createLispiteExpander } from "../models/particles/mod.ts";
import { LearningMachine, type MachineSnapshot } from "../machine/mod.ts";
import { MemorySessionStore } from "../machine/session_store.ts";
import { atomsFromRepo, collectAlgodata } from "./assemble.ts";
import {
  convertClassicRepoDir,
  DenoRepoStore,
  loadClassicRepoFromDir,
  loadSnapshotFile,
  writeV2RepoDir,
} from "./deno_store.ts";
import { snapshotFromClassicTexts } from "./from_classic.ts";
import { snapshotFromV2Texts } from "./from_v2.ts";
import { PuzzleLibrary } from "../puzzles/library.ts";
import { findLegacyTemplate } from "./legacy_guard.ts";
import { UnsupportedTemplateError } from "./migrate_templates.ts";
import {
  decodeRepoSnapshot,
  decodeRepoSnapshotText,
  encodeRepoSnapshot,
  sealRepoContentText,
  sealRepoSnapshot,
} from "./snapshot.ts";
import {
  collectSessionAlgodata,
  restoreRepoSessionState,
  resumeRepoSession,
  resumeRepoSessionFromStore,
  saveRepoSession,
  saveRepoSessionState,
  startRepoSession,
  startRepoSessionFromStore,
} from "./session.ts";
import { v2FilesFromSnapshot } from "./to_v2.ts";
import {
  type AlgodataEntry,
  REPO_FORMAT_VERSION,
  RepoError,
  type RepoSnapshot,
  type RepoStore,
} from "./types.ts";

// ============================================================================
// 经典仓库测试夹具（结构照搬 cngk-t，内容缩小）
// ============================================================================

const MANIFEST = `title = "repo 测试"
package = "repo-test"
author = "tester"
desc = "repo 层测试夹具"
`;

const TYPEDEF = `[annotation]
note = "笔记"
translation = "翻译"

[common]
delimiter = "/"
tts_text = "eval:payload['content'].replace('/', '')"

[common.puzzles]
"Recognition" = { __origin__ = "recognition", primary = "eval:payload['content']", secondary = ["eval:payload['note']"], top_dim = ["eval:payload['translation']"] }
"FillBlank" = { __origin__ = "cloze", text = "eval:payload['content']", delimiter = "eval:nucleon['delimiter']", min_denominator = "eval:default['cloze']['min_denominator']" }
"SelectMeaning" = { __origin__ = "mcq", primary = "eval:payload['content']", mapping = "eval:payload['keyword_note']", jammer = "eval:list(payload['keyword_note'].values())", max_riddles_num = "eval:default['mcq']['max_riddles_num']" }
`;

const SCHEDULE = `schedule = ["quick_review", "recognition", "final_review"]

[routes]
quick_review = [["FillBlank", "1.0"], ["Recognition", "1.0"]]
recognition = [["FillBlank", "1.0"]]
final_review = [["FillBlank", "1.0"], ["Recognition", "1.0"]]

[annotation]
quick_review = "复习旧知"
`;

const PAYLOAD = `["u/001"]
note = ["陆游"]
content = "临安/春雨/初霁/"
translation = "临安春雨初霁"
keyword_note = { "临安" = "南宋都城", "霁" = "转晴" }

["u/002"]
note = []
content = "世味/年来/薄似纱/"
translation = "世情淡薄"
keyword_note = { "世味" = "人世滋味" }
`;

/** 经典 algodata：Python json 风格（含裸 Infinity） */
const ALGODATA = `{
  "u/001": {
    "NSP-0": {
      "real_rept": 0,
      "interval": Infinity,
      "next_date": Infinity,
      "is_activated": 1
    }
  },
  "u/002": {
    "NSP-0": {
      "real_rept": 3,
      "interval": 6
    }
  }
}`;

const clock: Clock = { timestamp: () => 5000, daystamp: () => 42 };

function classicSnapshot(): RepoSnapshot {
  return snapshotFromClassicTexts({
    manifest: MANIFEST,
    typedef: TYPEDEF,
    schedule: SCHEDULE,
    payload: PAYLOAD,
    algodata: ALGODATA,
  });
}

/** 经典仓库的最小文本集合（用于整数样 ident 保序测试） */
function classicTexts(
  payload: string,
): Parameters<typeof snapshotFromClassicTexts>[0] {
  return {
    manifest: MANIFEST,
    typedef: '[common]\ndelimiter = "/"\n',
    schedule: "schedule = []\n[routes]\n",
    payload,
  };
}

// ============================================================================
// 纯函数
// ============================================================================

Deno.test("classic → snapshot: 保序、模板迁移、宽容 algodata", () => {
  const snapshot = classicSnapshot();
  const wire: JsonValue = snapshot; // 编译期：RepoSnapshot 可赋给 JsonValue

  assertEquals(wire, snapshot);
  assertEquals(snapshot.formatVersion, 2);
  assertEquals(snapshot.payload.map((unit) => unit.ident), ["u/001", "u/002"]);
  assertEquals(snapshot.manifest["format_version"], 2);

  // 模板已迁成 lisp:
  const common = snapshot.typedef["common"] as JsonObject;
  assert(String(common["tts_text"]).startsWith("lisp:"));
  const puzzles = common["puzzles"] as JsonObject;
  const fillBlank = puzzles["FillBlank"] as JsonObject;
  assertEquals(fillBlank["delimiter"], 'lisp:(get nucleon "delimiter")');

  // 没有遗留 eval:
  assertEquals(findLegacyTemplate(snapshot.typedef), null);
  assertEquals(findLegacyTemplate(snapshot.payload), null);

  // 宽容 algodata：Infinity 保留
  const first = snapshot.algodata[0][1] as JsonObject;
  assertEquals((first["NSP-0"] as JsonObject)["interval"], Infinity);
});

Deno.test("classic payload: 整数样 ident 也保持源文件顺序", () => {
  const snapshot = snapshotFromClassicTexts(
    classicTexts(`["10"]
content = "a"

["2"]
content = "b"

["abc"]
content = "c"
`),
  );
  assertEquals(
    snapshot.payload.map((unit) => unit.ident),
    ["10", "2", "abc"],
  );
});

Deno.test("v2: 源文件往返 + codec 快照往返", () => {
  const snapshot = classicSnapshot();
  const files = v2FilesFromSnapshot(snapshot);

  const fromFiles = snapshotFromV2Texts({
    manifest: files.manifest,
    typedef: files.typedef,
    schedule: files.schedule,
    payload: files.payload,
    algodata: files.algodata,
    puzzles: Object.entries(files.puzzles).map(([name, source]) => ({
      name,
      source,
    })),
  });
  assertEquals(fromFiles, snapshot);

  const fromCodec = decodeRepoSnapshot(encodeRepoSnapshot(snapshot));
  assertEquals(fromCodec, snapshot);

  // 编译产物也是同一个快照
  assertEquals(decodeRepoSnapshot(files.snapshot), snapshot);
});

Deno.test({
  name: "v2 目录：materials/ 读写往返（DenoRepoStore.source 布局）",
  fn: async () => {
    const source = sealRepoSnapshot({
      formatVersion: REPO_FORMAT_VERSION,
      manifest: {
        format_version: 2,
        package: "materials-dir",
        version: "1.0.0",
        title: "资料目录测试",
      },
      typedef: { common: { delimiter: "/" } },
      schedule: { schedule: ["recognition"], routes: { recognition: [] } },
      payload: [{
        ident: "u/001",
        data: { content: "临安", ref: "[1:1~1:2]@教材.txt" },
      }],
      puzzles: [],
      algodata: [],
      materials: {
        "教材.txt": { mime: "text/plain", text: "第一行\n第二行" },
        "笔记.md": { mime: "text/markdown", text: "# 标题" },
      },
    });

    const root = await Deno.makeTempDir({ prefix: "heurams-materials-" });
    try {
      const written = await writeV2RepoDir(root, v2FilesFromSnapshot(source));
      assert(written.includes("materials/教材.txt"));
      assertEquals(
        await Deno.readTextFile(root + "/materials/教材.txt"),
        "第一行\n第二行",
      );

      const loaded = await new DenoRepoStore(root).load();
      assertEquals(loaded, source);
      assertEquals(loaded.materials, source.materials);
      assertEquals(loaded.materials?.["笔记.md"].mime, "text/markdown");

      // 没有 materials/ 目录时按没有材料处理（老仓库兼容）
      const plainRoot = await Deno.makeTempDir({ prefix: "heurams-plain-" });
      try {
        const plain = sealRepoSnapshot({
          formatVersion: REPO_FORMAT_VERSION,
          manifest: source.manifest,
          typedef: source.typedef,
          schedule: source.schedule,
          payload: [{ ident: "u/001", data: { content: "临安" } }],
          puzzles: [],
          algodata: [],
        });
        await writeV2RepoDir(plainRoot, v2FilesFromSnapshot(plain));
        const plainLoaded = await new DenoRepoStore(plainRoot).load();
        assertEquals("materials" in plainLoaded, false);
      } finally {
        await Deno.remove(plainRoot, { recursive: true });
      }
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
});

Deno.test("classic: 不支持的 Python 表达式必须报错，不能静默保留 eval:", () => {
  const texts = classicTexts(`["u"]
content = "x"
`);
  texts.typedef = `[common]
tts_text = "eval:payload['content'] + 1"
`;
  assertThrows(
    () => snapshotFromClassicTexts(texts),
    UnsupportedTemplateError,
  );
});

Deno.test("v2: 加载器拒绝遗留 eval: 模板", () => {
  const texts = {
    manifest: "format_version = 2\n",
    typedef: "[common]\ntts_text = \"eval:payload['content']\"\n",
    schedule: "schedule = []\n[routes]\n",
    payload: '[[unit]]\nident = "u"\n[unit.data]\ncontent = "x"\n',
  };
  assertThrows(
    () => snapshotFromV2Texts(texts),
    RepoError,
    "遗留 eval",
  );
});

Deno.test("assemble + machine: 模板展开、SM-2 会话、algodata 回写", () => {
  const snapshot = classicSnapshot();
  const atoms = atomsFromRepo(snapshot, {
    algorithm: sm2Algorithm,
    clock,
    expander: createLispiteExpander(),
    puzzleDefaults: {
      cloze: { min_denominator: 2 },
      mcq: { max_riddles_num: 2 },
    },
  });
  assertEquals(atoms.length, 2);

  const first = atoms[0];
  assertEquals(first.ident, "u/001");
  assertEquals(first.content["tts_text"], "临安春雨初霁");

  const puzzles = first.content["puzzles"] as JsonObject;
  const fillBlank = puzzles["FillBlank"] as JsonObject;
  assertEquals(fillBlank["text"], "临安/春雨/初霁/");
  assertEquals(fillBlank["delimiter"], "/");
  assertEquals(fillBlank["min_denominator"], 2);

  const recognition = puzzles["Recognition"] as JsonObject;
  assertEquals(recognition["primary"], "临安/春雨/初霁/");
  assertEquals(recognition["top_dim"], ["临安春雨初霁"]);

  const machine = LearningMachine.create(atoms, { random: () => 0.5 });
  let reports = 0;
  while (!machine.isFinished) {
    assert(reports < 200, "机器疑似死循环");
    machine.report(5);
    reports += 1;
  }
  assertEquals(machine.isFinished, true);

  const updated = collectAlgodata(atoms);
  const entry = updated.find(([ident]) => ident === "u/001");
  assert(entry !== undefined);
  const sm2 = entry[1]["SM-2"] as JsonObject;
  assertEquals(sm2["is_activated"], 1);
  assertEquals(sm2["real_rept"], 1);
  assertEquals(sm2["interval"], 1);
  assertEquals(sm2["next_date"], 43);
  // 旧算法状态原样保留
  assertEquals((entry[1]["NSP-0"] as JsonObject)["interval"], Infinity);
});

/** 内存版 RepoStore：验证会话保存写到的是快照上的 algodata */
class MemoryRepoStore implements RepoStore {
  readonly #snapshot: RepoSnapshot;
  saved: AlgodataEntry[] | null = null;

  constructor(snapshot: RepoSnapshot) {
    this.#snapshot = snapshot;
  }

  load(): Promise<RepoSnapshot> {
    return Promise.resolve(this.#snapshot);
  }

  saveAlgodata(entries: readonly AlgodataEntry[]): Promise<void> {
    this.saved = entries.map(([ident, data]) => [ident, data]);
    return Promise.resolve();
  }
}

Deno.test("repo: 空 algodata 快照组装时回填，会话保存后 algodata 非空", async () => {
  // 经典文本不带 algodata.json → 快照 algodata 为空（内容包形态）
  const repo = snapshotFromClassicTexts({
    manifest: MANIFEST,
    typedef: TYPEDEF,
    schedule: SCHEDULE,
    payload: PAYLOAD,
  });
  assertEquals(repo.algodata, []);

  const atoms = atomsFromRepo(repo, {
    algorithm: sm2Algorithm,
    clock,
    expander: createLispiteExpander(),
    puzzleDefaults: {
      cloze: { min_denominator: 2 },
      mcq: { max_riddles_num: 2 },
    },
  });
  // 组装即回填：algodata 覆盖全部 payload（顺序 = payload 顺序）
  assertEquals(
    repo.algodata.map(([ident]) => ident),
    repo.payload.map((unit) => unit.ident),
  );
  for (const atom of atoms) {
    const entry = repo.algodata.find(([ident]) => ident === atom.ident);
    assert(entry !== undefined);
    // 同一对象：Electron 写穿的就是快照里的记录
    assertEquals(entry[1], atom.electron.algodata);
  }

  const session = startRepoSession(repo, {
    algorithm: sm2Algorithm,
    clock,
    expander: createLispiteExpander(),
    puzzleDefaults: {
      cloze: { min_denominator: 2 },
      mcq: { max_riddles_num: 2 },
    },
    random: () => 0.5,
    selection: { scheduledNew: 1 },
  });
  let guard = 0;
  while (!session.machine.isFinished) {
    assert(guard < 200, "机器疑似死循环");
    session.machine.report(5);
    guard += 1;
  }

  const store = new MemoryRepoStore(repo);
  await saveRepoSessionState(store, new MemorySessionStore(), session);
  assert(store.saved !== null);
  assertEquals(
    store.saved.map(([ident]) => ident),
    repo.payload.map((unit) => unit.ident),
  );
  const entry = store.saved.find(([ident]) => ident === "u/001");
  assert(entry !== undefined);
  const sm2 = entry[1]["SM-2"] as JsonObject;
  assertEquals(sm2["is_activated"], 1);
  assertEquals(sm2["real_rept"], 1);
});

Deno.test("session: contentHash 作为仓库身份，恢复时校验", () => {
  const repo = classicSnapshot();
  const options = {
    algorithm: sm2Algorithm,
    clock,
    expander: createLispiteExpander(),
    puzzleDefaults: {
      cloze: { min_denominator: 2 },
      mcq: { max_riddles_num: 2 },
    },
    random: () => 0.5,
  };

  const session = startRepoSession(repo, options);
  assertEquals(session.machine.snapshot().repoContentHash, repo.contentHash);
  session.machine.report(5);
  const machineSnapshot = session.machine.snapshot();

  // 同一仓库可以正常恢复
  const resumed = resumeRepoSession(repo, machineSnapshot, options);
  assertEquals(resumed.machine.progress, session.machine.progress);

  // 内容改过 → 拒绝恢复
  const tampered = sealRepoSnapshot({
    formatVersion: repo.formatVersion,
    manifest: repo.manifest,
    typedef: { ...repo.typedef, annotation: { note: "改过" } },
    schedule: repo.schedule,
    payload: repo.payload,
    puzzles: repo.puzzles,
    algodata: repo.algodata,
  });
  assertThrows(
    () => resumeRepoSession(tampered, machineSnapshot, options),
    RepoError,
    "仓库内容已变化",
  );

  // 旧机器快照没有仓库指纹 → 拒绝
  const legacySnapshot = { ...machineSnapshot, repoContentHash: null };
  assertThrows(
    () => resumeRepoSession(repo, legacySnapshot, options),
    RepoError,
    "repoContentHash",
  );
});

// ============================================================================
// 文件系统集成公共开关（有 read/write 权限时运行）
// ============================================================================

const fsPermissions =
  (await Deno.permissions.query({ name: "read" })).state === "granted" &&
  (await Deno.permissions.query({ name: "write" })).state === "granted";

// ============================================================================
// repo/puzzles/*.lisp
// ============================================================================

const TYPING_SOURCE = `(puzzle
  (column
    (heading (get payload "title") 1)
    (text (get payload "prompt") 'secondary)
    (input "answer" "你的答案")
    (actions (button "submit" "提交")))
  (auto-grade (dict "answer" (get payload "answer")) 4 2))`;

/** 带一个 Lisp 新题型的 v2 仓库快照 */
function typingRepo(): RepoSnapshot {
  return sealRepoSnapshot({
    formatVersion: REPO_FORMAT_VERSION,
    manifest: { format_version: 2, title: "puzzle repo" },
    typedef: { common: { delimiter: "/", puzzles: { Typer: "typing" } } },
    schedule: {
      schedule: ["recognition", "final_review"],
      routes: {
        recognition: [["Typer", 1]],
        final_review: [["Typer", 1]],
      },
    },
    payload: [{
      ident: "u1",
      data: { title: "默写", prompt: "输入 hello", answer: "hello" },
    }],
    puzzles: [{ name: "typing", source: TYPING_SOURCE }],
    algodata: [],
  });
}

Deno.test("v2: puzzles/*.lisp 往返 + 新题型无需前端更新即可进入会话", () => {
  const repo = typingRepo();
  const files = v2FilesFromSnapshot(repo);
  const loaded = snapshotFromV2Texts({
    manifest: files.manifest,
    typedef: files.typedef,
    schedule: files.schedule,
    payload: files.payload,
    algodata: files.algodata,
    puzzles: Object.entries(files.puzzles).map(([name, source]) => ({
      name,
      source,
    })),
  });
  assertEquals(loaded, repo);

  const atoms = atomsFromRepo(loaded, {
    algorithm: sm2Algorithm,
    clock,
    expander: createLispiteExpander(),
    puzzleDefaults: {},
  });
  assertEquals(atoms.length, 1);

  const machine = LearningMachine.create(atoms, {
    random: () => 0.5,
    seed: "typing-session",
    puzzles: PuzzleLibrary.fromSources(loaded.puzzles),
  });
  assertEquals(machine.puzzle?.kind, "typing");
  assertEquals(machine.puzzle?.view.type, "column");
  assert(machine.puzzle?.capabilities.includes("input") === true);

  let guard = 0;
  while (!machine.isFinished) {
    assert(guard < 20);
    const outcome = machine.reportInteraction({
      mode: "auto",
      values: { answer: "hello" },
    });
    assertEquals(outcome.rating, 4);
    guard += 1;
  }
  assertEquals(machine.isFinished, true);
});

Deno.test({
  name: "Deno 适配器: v2 puzzles/*.lisp 目录被加载",
  ignore: !fsPermissions,
  fn: async () => {
    const root = await Deno.makeTempDir({ prefix: "heurams-puzzles-" });
    try {
      const repo = typingRepo();
      const files = v2FilesFromSnapshot(repo);
      await Promise.all([
        Deno.writeTextFile(`${root}/manifest.toml`, files.manifest),
        Deno.writeTextFile(`${root}/typedef.toml`, files.typedef),
        Deno.writeTextFile(`${root}/schedule.toml`, files.schedule),
        Deno.writeTextFile(`${root}/payload.toml`, files.payload),
        Deno.writeFile(`${root}/algodata.json`, files.algodata),
      ]);
      await Deno.mkdir(`${root}/puzzles`, { recursive: true });
      for (const [name, source] of Object.entries(files.puzzles)) {
        await Deno.writeTextFile(`${root}/puzzles/${name}.lisp`, source);
      }

      const loaded = await new DenoRepoStore(root).load();
      assertEquals(loaded, repo);
      assertEquals(loaded.puzzles.length, 1);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
});

// ============================================================================
// 文件系统集成公共工具（有 read/write 权限时运行）
// ============================================================================

async function writeClassicFixture(directory: string): Promise<void> {
  await Deno.mkdir(directory, { recursive: true });
  await Promise.all([
    Deno.writeTextFile(`${directory}/manifest.toml`, MANIFEST),
    Deno.writeTextFile(`${directory}/typedef.toml`, TYPEDEF),
    Deno.writeTextFile(`${directory}/schedule.toml`, SCHEDULE),
    Deno.writeTextFile(`${directory}/payload.toml`, PAYLOAD),
    Deno.writeTextFile(`${directory}/algodata.json`, ALGODATA),
  ]);
}

// ============================================================================
// 文件系统集成：classic → v2 转换
// ============================================================================

Deno.test({
  name: "repo + machine: 会话快照中断后从仓库恢复并完成",
  ignore: !fsPermissions,
  fn: async () => {
    const root = await Deno.makeTempDir({ prefix: "heurams-resume-" });
    try {
      const source = `${root}/classic`;
      const destination = `${root}/v2`;
      await writeClassicFixture(source);
      await convertClassicRepoDir(source, destination);

      const store = new DenoRepoStore(destination);
      const deps = {
        algorithm: sm2Algorithm,
        clock,
        expander: createLispiteExpander(),
        puzzleDefaults: {
          cloze: { min_denominator: 2 },
          mcq: { max_riddles_num: 2 },
        },
      };

      const options = { ...deps, random: () => 0.5 };
      const session = await startRepoSessionFromStore(store, options);
      const machine = session.machine;
      assertEquals(
        machine.snapshot().repoContentHash,
        session.repo.contentHash,
      );
      machine.report(5);
      machine.report(5);
      assert(!machine.isFinished);

      // 中断点：持久化机器快照 + 当前 algodata
      const machineBytes = jsonCodec.encode(
        machine.snapshot() as unknown as JsonValue,
      );
      await saveRepoSession(store, session);

      // 恢复：重新加载仓库 → contentHash 校验 → 套机器快照
      const decoded = jsonCodec.decode(
        machineBytes,
      ) as unknown as MachineSnapshot;
      const resumed = await resumeRepoSessionFromStore(store, decoded, options);
      assertEquals(resumed.machine.progress, machine.progress);

      // 两条分支各自跑完，结果必须一致
      while (!machine.isFinished) machine.report(5);
      while (!resumed.machine.isFinished) resumed.machine.report(5);
      assertEquals(resumed.machine.snapshot(), machine.snapshot());

      await saveRepoSession(store, resumed);
      const finalRepo = await store.load();
      assertEquals(finalRepo.algodata, collectSessionAlgodata(session));
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
});

Deno.test({
  name: "SessionStore: 选材 + 完整会话保存/恢复（algodata + machine 快照）",
  ignore: !fsPermissions,
  fn: async () => {
    const root = await Deno.makeTempDir({ prefix: "heurams-session-store-" });
    try {
      const source = `${root}/classic`;
      const destination = `${root}/v2`;
      await writeClassicFixture(source);
      await convertClassicRepoDir(source, destination);

      const store = new DenoRepoStore(destination);
      const deps = {
        algorithm: sm2Algorithm,
        clock,
        expander: createLispiteExpander(),
        puzzleDefaults: {
          cloze: { min_denominator: 2 },
          mcq: { max_riddles_num: 2 },
        },
      };
      const options = {
        ...deps,
        random: () => 0.5,
        selection: { scheduledNew: 1 },
      };
      const session = await startRepoSessionFromStore(store, options);
      assertEquals(session.atoms.length, 1);
      assert(!session.machine.isFinished);

      const sessionStore = new MemorySessionStore();
      await saveRepoSessionState(store, sessionStore, session);
      const restored = await restoreRepoSessionState(
        store,
        sessionStore,
        { ...deps, random: () => 0.5 },
      );
      assert(restored !== null);
      assertEquals(restored.machine.snapshot(), session.machine.snapshot());
      assertEquals(
        restored.atoms.map((atom) => atom.ident),
        session.atoms.map((atom) => atom.ident),
      );

      // 清空后没有会话
      await sessionStore.clear();
      assertEquals(
        await restoreRepoSessionState(store, sessionStore, {
          ...deps,
          random: () => 0.5,
        }),
        null,
      );
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
});

Deno.test({
  name: "Deno 适配器: classic 目录 → v2 转换 → 加载 → 回写 algodata",
  ignore: !fsPermissions,
  fn: async () => {
    const root = await Deno.makeTempDir({ prefix: "heurams-repo-" });
    try {
      const source = `${root}/classic`;
      const destination = `${root}/v2`;
      await writeClassicFixture(source);

      // 经典适配器读出的快照与纯转换一致
      const classicSnapshot = await loadClassicRepoFromDir(source);
      assertEquals(
        classicSnapshot.payload.map((unit) => unit.ident),
        ["u/001", "u/002"],
      );

      // 转换
      const result = await convertClassicRepoDir(source, destination);
      assertEquals(result.units, 2);
      assertEquals(result.algodataEntries, 2);
      assertEquals(result.legacyTemplates > 0, true);
      assert(result.contentHash.startsWith("sha256:"));

      // v2 store 加载 + 编译产物一致
      const store = new DenoRepoStore(destination);
      const loaded = await store.load();
      assertEquals(loaded, classicSnapshot);
      assertEquals(
        await loadSnapshotFile(`${destination}/repo.snapshot.json`),
        loaded,
      );

      // 会话 → 回写 algodata → 重新加载
      const atoms = atomsFromRepo(loaded, {
        algorithm: sm2Algorithm,
        clock,
        expander: createLispiteExpander(),
        puzzleDefaults: {
          cloze: { min_denominator: 2 },
          mcq: { max_riddles_num: 2 },
        },
      });
      const machine = LearningMachine.create(atoms, { random: () => 0.5 });
      let reports = 0;
      while (!machine.isFinished) {
        assert(reports < 200, "机器疑似死循环");
        machine.report(5);
        reports += 1;
      }
      await store.saveAlgodata(collectAlgodata(atoms));

      const reloaded = await store.load();
      const savedEntry = reloaded.algodata.find(([ident]) => ident === "u/001");
      assert(savedEntry !== undefined);
      const sm2 = savedEntry[1]["SM-2"] as JsonObject;
      assertEquals(sm2["is_activated"], 1);
      assertEquals(sm2["real_rept"], 1);

      // 目标目录已存在：默认拒绝，--force 才覆盖
      await assertRejects(
        () => convertClassicRepoDir(source, destination),
        RepoError,
        "已存在",
      );
      const forced = await convertClassicRepoDir(source, destination, {
        force: true,
      });
      assertEquals(forced.units, 2);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
});
// ============================================================================
// sealRepoContentText：宿主动态内容（日记等预置单元集）→ 校验 + 盖指纹
// ============================================================================

/** 最小可用的日记内容（不含 contentHash / algodata） */
function journalSealContent(): Record<string, unknown> {
  return {
    formatVersion: REPO_FORMAT_VERSION,
    manifest: {
      format_version: REPO_FORMAT_VERSION,
      package: "journal",
      title: "日记",
    },
    typedef: {
      common: {
        delimiter: "/",
        puzzles: {
          DiaryRecall: {
            __origin__: "recognition",
            primary: 'lisp:(get payload "prompt")',
            secondary: [],
            top_dim: [],
            __hint__: 'lisp:(get payload "body")',
          },
        },
      },
    },
    schedule: {
      schedule: ["quick_review", "recognition", "final_review"],
      routes: {
        quick_review: [["DiaryRecall", "1.0"]],
        recognition: [["DiaryRecall", "1.0"]],
        final_review: [],
      },
    },
    payload: [{
      ident: "diary/001",
      data: { prompt: "2026-11-20", body: "今天写了一条日记" },
    }],
    puzzles: [],
  };
}

Deno.test("sealRepoContentText: 宿主内容盖指纹后可严格校验解码", () => {
  const snapshot = sealRepoContentText(JSON.stringify(journalSealContent()));
  assertEquals(snapshot.formatVersion, REPO_FORMAT_VERSION);
  assert(snapshot.contentHash.startsWith("sha256:"));
  assertEquals(snapshot.algodata, []);
  // 与 computeRepoContentHash 同源：verifyContentHash: true 必须通过
  const decoded = decodeRepoSnapshotText(
    new TextDecoder().decode(encodeRepoSnapshot(snapshot)),
    { verifyContentHash: true },
  );
  assertEquals(decoded.contentHash, snapshot.contentHash);
});

Deno.test("sealRepoContentText: 忽略 algodata/contentHash，非法内容拒绝", () => {
  const base = journalSealContent();
  const clean = sealRepoContentText(JSON.stringify(base));
  const polluted = { ...base } as Record<string, unknown>;
  polluted["algodata"] = [["ghost", { is_activated: 1 }]];
  polluted["contentHash"] = "sha256:" + "0".repeat(64);
  const sealed = sealRepoContentText(JSON.stringify(polluted));
  assertEquals(sealed.contentHash, clean.contentHash);
  assertEquals(sealed.algodata, []);

  assertThrows(
    () => sealRepoContentText(JSON.stringify({ formatVersion: 2 })),
    RepoError,
  );
  assertThrows(
    () => sealRepoContentText("not json"),
    Error,
  );
});
