/**
 * 远端内容包加载测试（纯 mock fetch，不依赖网络/端口）
 *
 * 夹具全部是合成的 v2 内容包：模板照搬 `repo/pack_test.ts`，再用 `packRepoSnapshot`
 * 生成 `package.json` / `repo.snapshot.json` 字节；签名用真实的 Ed25519。
 * mock fetch 按文件名路由，同时记录请求 URL，便于断言拼接与可注入性。
 * @module
 */

import {
  assert,
  assertEquals,
  assertNotEquals,
  assertRejects,
} from "@std/assert";

import {
  PACKAGE_FILE_NAMES,
  type PackageMeta,
  packRepoSnapshot,
} from "./pack.ts";
import {
  fetchRemotePackage,
  fetchRemoteSnapshot,
  REMOTE_PACKAGE_FILE_NAMES,
} from "./remote.ts";
import {
  generatePackageKeyPair,
  type PackageSignature,
  signPackage,
} from "./signature.ts";
import { encodeAlgodataFile, sealRepoSnapshot } from "./snapshot.ts";
import {
  type AlgodataEntry,
  REPO_FORMAT_VERSION,
  RepoError,
  type RepoSnapshot,
  type RepoSnapshotContent,
} from "./types.ts";

const BASE_URL = "https://example.com/packages/demo/";
const BASE_URL_NO_SLASH = "https://example.com/packages/demo";
const textEncoder = new TextEncoder();

// ============================================================================
// 合成夹具
// ============================================================================

/** 最小内容（不含 contentHash），结构照搬 v2 仓库 */
function sampleContent(
  overrides: Partial<RepoSnapshotContent> = {},
): RepoSnapshotContent {
  return {
    formatVersion: REPO_FORMAT_VERSION,
    manifest: {
      format_version: REPO_FORMAT_VERSION,
      package: "pkg-remote",
      version: "1.0.0",
      title: "远端加载测试",
      author: "tester",
      desc: "repo/remote_test.ts 的合成内容包",
    },
    typedef: {
      common: {
        delimiter: "/",
        tts_text: 'lisp:(get payload "content")',
        puzzles: {},
      },
    },
    schedule: {
      schedule: ["final_review"],
      routes: { final_review: [["Typer", 1]] },
    },
    payload: [
      { ident: "u/001", data: { content: "临安/春雨/初霁/" } },
      { ident: "u/002", data: { content: "世味/年来/薄似纱/" } },
    ],
    puzzles: [{
      name: "demo",
      source: '(puzzle (text (get payload "content")))',
    }],
    algodata: [],
    ...overrides,
  };
}

/** 合成源仓库快照（已盖 contentHash） */
function sampleSnapshot(): RepoSnapshot {
  return sealRepoSnapshot(sampleContent());
}

/** 内容被改过、并重新盖了指纹的另一份快照（签名对不上它） */
function tamperedSnapshot(): RepoSnapshot {
  const content = sampleContent();
  const tamperedContent: RepoSnapshotContent = {
    ...content,
    payload: content.payload.map((unit) =>
      unit.ident === "u/001"
        ? { ident: unit.ident, data: { ...unit.data, content: "篡改/内容/" } }
        : unit
    ),
  };
  return sealRepoSnapshot(tamperedContent);
}

/** mock 路由：可以同步/异步返回 Response（超时用例会挂起） */
type MockRoute = (init?: RequestInit) => Response | Promise<Response>;

interface MockServer {
  /** 可注入给 fetchRemotePackage 的 fetch 实现 */
  fetch: typeof fetch;
  /** 按调用顺序记录的请求 URL */
  calls: string[];
}

/** 按文件名路由的 mock fetch；未配置的文件返回 404 */
function createMockFetch(files: Record<string, MockRoute>): MockServer {
  const calls: string[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = requestUrl(input);
    calls.push(url);
    const pathname = new URL(url).pathname;
    const fileName = pathname.slice(pathname.lastIndexOf("/") + 1);
    const route = files[fileName];
    if (route === undefined) {
      return new Response("not found", {
        status: 404,
        statusText: "Not Found",
      });
    }
    return await route(init);
  };
  return { fetch: fetchImpl, calls };
}

function requestUrl(input: string | URL | Request): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

/** 200 + 原始字节 */
function bytesRoute(bytes: Uint8Array): MockRoute {
  return () => new Response(new Uint8Array(bytes));
}

/** 200 + JSON */
function jsonRoute(value: unknown): MockRoute {
  return () => new Response(JSON.stringify(value));
}

/** 指定状态码的空响应 */
function statusRoute(status: number): MockRoute {
  return () => new Response("", { status });
}

/** 内容包夹具：默认带合法 Ed25519 签名 */
interface Fixture {
  snapshot: RepoSnapshot;
  meta: PackageMeta;
  signature: PackageSignature;
  files: Record<string, MockRoute>;
}

async function createFixture(): Promise<Fixture> {
  const snapshot = sampleSnapshot();
  const packed = packRepoSnapshot(snapshot, { version: "2.0.0" });
  const keyPair = await generatePackageKeyPair();
  const signature = await signPackage(
    packed.meta.contentHash,
    keyPair.privateKey,
  );
  return {
    snapshot,
    meta: packed.meta,
    signature,
    files: {
      [REMOTE_PACKAGE_FILE_NAMES.meta]: bytesRoute(packed.metaBytes),
      [REMOTE_PACKAGE_FILE_NAMES.snapshot]: bytesRoute(packed.snapshotBytes),
      [REMOTE_PACKAGE_FILE_NAMES.signature]: jsonRoute(signature),
    },
  };
}

/** 改写中间一个字符，保证解出的签名字节确实变化（末尾字符可能是填充位） */
function tamperBase64Url(value: string): string {
  const index = 10;
  const replacement = value[index] === "A" ? "B" : "A";
  return `${value.slice(0, index)}${replacement}${value.slice(index + 1)}`;
}

// ============================================================================
// 成功路径
// ============================================================================

Deno.test("remote: 成功加载内容包（meta/snapshot/签名/请求 URL）", async () => {
  const fixture = await createFixture();
  const server = createMockFetch(fixture.files);

  const remote = await fetchRemotePackage(BASE_URL, { fetch: server.fetch });

  assertEquals(remote.meta, fixture.meta);
  assertEquals(remote.snapshot.contentHash, fixture.snapshot.contentHash);
  assertEquals(remote.snapshot.payload, fixture.snapshot.payload);
  assertEquals(remote.snapshot.puzzles, fixture.snapshot.puzzles);
  // 内容包快照的 algodata 恒为空（可选 algodata.json 另行合并）
  assertEquals(remote.snapshot.algodata, []);
  assertEquals(remote.algodata, undefined);
  assertEquals(remote.signature, fixture.signature);

  // 注入的 fetch 被使用；四个文件都按基址 + 文件名拼接（尾斜杠只出现一次）
  assertEquals(
    server.calls,
    [
      REMOTE_PACKAGE_FILE_NAMES.meta,
      REMOTE_PACKAGE_FILE_NAMES.snapshot,
      REMOTE_PACKAGE_FILE_NAMES.algodata,
      REMOTE_PACKAGE_FILE_NAMES.signature,
    ].map((name) => `${BASE_URL}${name}`),
  );
});

Deno.test("remote: 基址带不带尾斜杠拼出的 URL 相同", async () => {
  const fixture = await createFixture();
  const withSlash = createMockFetch(fixture.files);
  const withoutSlash = createMockFetch(fixture.files);

  await fetchRemotePackage(BASE_URL, { fetch: withSlash.fetch });
  await fetchRemotePackage(BASE_URL_NO_SLASH, {
    fetch: withoutSlash.fetch,
  });

  assertEquals(withoutSlash.calls, withSlash.calls);
  for (const url of withSlash.calls) {
    assert(url.startsWith(BASE_URL), `URL 不在基址目录下: ${url}`);
  }
});

Deno.test("remote: verify=true 且签名有效时通过", async () => {
  const fixture = await createFixture();
  const server = createMockFetch(fixture.files);

  const remote = await fetchRemotePackage(BASE_URL, {
    fetch: server.fetch,
    verify: true,
  });

  assertEquals(remote.signature, fixture.signature);
  assertEquals(remote.snapshot.contentHash, fixture.snapshot.contentHash);
});

Deno.test("remote: 无签名时默认策略（verify 未设置）放行", async () => {
  const fixture = await createFixture();
  delete fixture.files[REMOTE_PACKAGE_FILE_NAMES.signature];
  const server = createMockFetch(fixture.files);

  const remote = await fetchRemotePackage(BASE_URL, { fetch: server.fetch });

  assertEquals(remote.signature, undefined);
  assertEquals(remote.snapshot.contentHash, fixture.snapshot.contentHash);
});

// ============================================================================
// HTTP / URL 错误
// ============================================================================

Deno.test("remote: 必需文件 404 抛 RepoError（带状态码与 URL）", async () => {
  const fixture = await createFixture();
  delete fixture.files[REMOTE_PACKAGE_FILE_NAMES.meta];
  const server = createMockFetch(fixture.files);

  await assertRejects(
    () => fetchRemotePackage(BASE_URL, { fetch: server.fetch }),
    RepoError,
    "HTTP 404",
  );
});

Deno.test("remote: 必需文件返回 500 抛 RepoError", async () => {
  const fixture = await createFixture();
  fixture.files[REMOTE_PACKAGE_FILE_NAMES.snapshot] = statusRoute(500);
  const server = createMockFetch(fixture.files);

  await assertRejects(
    () => fetchRemotePackage(BASE_URL, { fetch: server.fetch }),
    RepoError,
    "HTTP 500",
  );
});

Deno.test("remote: 可选文件返回非 404 错误时不被静默忽略", async () => {
  const fixture = await createFixture();
  fixture.files[REMOTE_PACKAGE_FILE_NAMES.signature] = statusRoute(503);
  const server = createMockFetch(fixture.files);

  await assertRejects(
    () => fetchRemotePackage(BASE_URL, { fetch: server.fetch }),
    RepoError,
    "HTTP 503",
  );
});

Deno.test("remote: 基址非法或非 http(s) 时直接报错且不发请求", async () => {
  const server = createMockFetch({});

  await assertRejects(
    () => fetchRemotePackage("不是 URL", { fetch: server.fetch }),
    RepoError,
    "URL",
  );
  await assertRejects(
    () =>
      fetchRemotePackage("ftp://example.com/pkg/", {
        fetch: server.fetch,
      }),
    RepoError,
    "http(s)",
  );
  assertEquals(server.calls, []);
});

Deno.test("remote: timeoutMs 非正数时参数校验报错且不发请求", async () => {
  const server = createMockFetch({});

  for (const timeoutMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    await assertRejects(
      () => fetchRemotePackage(BASE_URL, { fetch: server.fetch, timeoutMs }),
      RepoError,
      "timeoutMs",
    );
  }
  assertEquals(server.calls, []);
});

Deno.test("remote: timeoutMs 超时抛 RepoError", async () => {
  // 一直挂起，直到实现把 AbortSignal 传进来并触发 abort
  const hangingRoute: MockRoute = (init) => {
    const signal = init?.signal;
    if (signal === undefined || signal === null) {
      return Promise.reject(
        new Error("超时测试要求实现把 AbortSignal 传给 fetch"),
      );
    }
    return new Promise<Response>((_resolve, reject) => {
      signal.addEventListener(
        "abort",
        () => reject(signal.reason),
        { once: true },
      );
    });
  };
  const server = createMockFetch({
    [REMOTE_PACKAGE_FILE_NAMES.meta]: hangingRoute,
  });

  await assertRejects(
    () => fetchRemotePackage(BASE_URL, { fetch: server.fetch, timeoutMs: 10 }),
    RepoError,
    "超时",
  );
  assertEquals(server.calls, [`${BASE_URL}${REMOTE_PACKAGE_FILE_NAMES.meta}`]);
});

// ============================================================================
// 格式 / 一致性错误
// ============================================================================

Deno.test("remote: package.json 不是 JSON 时抛清晰错误", async () => {
  const fixture = await createFixture();
  fixture.files[REMOTE_PACKAGE_FILE_NAMES.meta] = () =>
    new Response(textEncoder.encode("not json"));
  const server = createMockFetch(fixture.files);

  await assertRejects(
    () => fetchRemotePackage(BASE_URL, { fetch: server.fetch }),
    RepoError,
    "JSON",
  );
});

Deno.test("remote: repo.snapshot.json 不是 JSON 时抛清晰错误", async () => {
  const fixture = await createFixture();
  fixture.files[REMOTE_PACKAGE_FILE_NAMES.snapshot] = () =>
    new Response("also not json");
  const server = createMockFetch(fixture.files);

  await assertRejects(
    () => fetchRemotePackage(BASE_URL, { fetch: server.fetch }),
    RepoError,
    "JSON",
  );
});

Deno.test("remote: package.json 的 formatVersion 非法时抛错", async () => {
  const fixture = await createFixture();
  fixture.files[REMOTE_PACKAGE_FILE_NAMES.meta] = jsonRoute({
    ...fixture.meta,
    formatVersion: 1,
  });
  const server = createMockFetch(fixture.files);

  await assertRejects(
    () => fetchRemotePackage(BASE_URL, { fetch: server.fetch }),
    RepoError,
    "formatVersion",
  );
});

Deno.test("remote: meta 与 snapshot 的 contentHash 不一致时抛错", async () => {
  const fixture = await createFixture();
  fixture.files[REMOTE_PACKAGE_FILE_NAMES.meta] = jsonRoute({
    ...fixture.meta,
    contentHash: `sha256:${"0".repeat(64)}`,
  });
  const server = createMockFetch(fixture.files);

  await assertRejects(
    () => fetchRemotePackage(BASE_URL, { fetch: server.fetch }),
    RepoError,
    "contentHash",
  );
});

Deno.test("remote: meta.package 与 manifest.package 不一致时抛错", async () => {
  const fixture = await createFixture();
  fixture.files[REMOTE_PACKAGE_FILE_NAMES.meta] = jsonRoute({
    ...fixture.meta,
    package: "other-package",
  });
  const server = createMockFetch(fixture.files);

  await assertRejects(
    () => fetchRemotePackage(BASE_URL, { fetch: server.fetch }),
    RepoError,
    "manifest.package",
  );
});

Deno.test("remote: 快照内容被改但 contentHash 没重算时抛错", async () => {
  const fixture = await createFixture();
  // 保留旧 contentHash，只改 payload：decodeRepoSnapshot 会校验出不一致
  const tampered = {
    ...fixture.snapshot,
    payload: [
      { ident: "u/001", data: { content: "偷偷换掉的内容" } },
      ...fixture.snapshot.payload.slice(1),
    ],
  };
  fixture.files[REMOTE_PACKAGE_FILE_NAMES.snapshot] = jsonRoute(tampered);
  const server = createMockFetch(fixture.files);

  await assertRejects(
    () => fetchRemotePackage(BASE_URL, { fetch: server.fetch }),
    RepoError,
    "contentHash",
  );
});

// ============================================================================
// algodata.json（可选旁路状态）
// ============================================================================

Deno.test("remote: 可选 algodata.json 存在时合并进快照且 contentHash 不变", async () => {
  const fixture = await createFixture();
  const entries: AlgodataEntry[] = [
    ["u/001", { "SM-2": { real_rept: 3, interval: 6 } }],
  ];
  fixture.files[REMOTE_PACKAGE_FILE_NAMES.algodata] = bytesRoute(
    encodeAlgodataFile(entries),
  );
  const server = createMockFetch(fixture.files);

  const remote = await fetchRemotePackage(BASE_URL, { fetch: server.fetch });

  assertEquals(remote.algodata, entries);
  assertEquals(remote.snapshot.algodata, entries);
  // 用户状态不参与 contentHash，指纹保持不变且签名仍然有效
  assertEquals(remote.snapshot.contentHash, fixture.snapshot.contentHash);
  assertEquals(remote.snapshot.payload, fixture.snapshot.payload);
});

Deno.test("remote: algodata.json 内容非法时抛错", async () => {
  const fixture = await createFixture();
  // 缺 algodata 数组
  fixture.files[REMOTE_PACKAGE_FILE_NAMES.algodata] = jsonRoute({
    format_version: REPO_FORMAT_VERSION,
  });
  const server = createMockFetch(fixture.files);

  await assertRejects(
    () => fetchRemotePackage(BASE_URL, { fetch: server.fetch }),
    RepoError,
    "algodata",
  );
});

// ============================================================================
// signature.json（可选签名）
// ============================================================================

Deno.test("remote: verify=true 但缺少 signature.json 时抛错", async () => {
  const fixture = await createFixture();
  delete fixture.files[REMOTE_PACKAGE_FILE_NAMES.signature];
  const server = createMockFetch(fixture.files);

  await assertRejects(
    () => fetchRemotePackage(BASE_URL, { fetch: server.fetch, verify: true }),
    RepoError,
    "缺少签名",
  );
});

Deno.test("remote: 签名字节被篡改时验签失败抛错", async () => {
  const fixture = await createFixture();
  fixture.files[REMOTE_PACKAGE_FILE_NAMES.signature] = jsonRoute({
    ...fixture.signature,
    signature: tamperBase64Url(fixture.signature.signature),
  });
  const server = createMockFetch(fixture.files);

  await assertRejects(
    () => fetchRemotePackage(BASE_URL, { fetch: server.fetch }),
    RepoError,
    "签名验证失败",
  );
});

Deno.test("remote: 公钥被换成另一把 key 时验签失败抛错", async () => {
  const fixture = await createFixture();
  const otherKeyPair = await generatePackageKeyPair();
  fixture.files[REMOTE_PACKAGE_FILE_NAMES.signature] = jsonRoute({
    ...fixture.signature,
    publicKey: otherKeyPair.publicKey,
  });
  const server = createMockFetch(fixture.files);

  await assertRejects(
    () => fetchRemotePackage(BASE_URL, { fetch: server.fetch }),
    RepoError,
    "签名验证失败",
  );
});

Deno.test("remote: 内容换新且哈希重算、但签名对旧哈希时验签失败", async () => {
  const fixture = await createFixture();
  const tampered = tamperedSnapshot();
  assertNotEquals(tampered.contentHash, fixture.snapshot.contentHash);
  const packedTampered = packRepoSnapshot(tampered, { version: "2.0.0" });
  // meta/snapshot 自洽（哈希匹配），但 signature 仍是对旧 contentHash 的签名
  fixture.files[REMOTE_PACKAGE_FILE_NAMES.meta] = bytesRoute(
    packedTampered.metaBytes,
  );
  fixture.files[REMOTE_PACKAGE_FILE_NAMES.snapshot] = bytesRoute(
    packedTampered.snapshotBytes,
  );
  const server = createMockFetch(fixture.files);

  await assertRejects(
    () => fetchRemotePackage(BASE_URL, { fetch: server.fetch }),
    RepoError,
    "签名验证失败",
  );
});

Deno.test("remote: verify=false 时跳过验签（坏签名也照常返回）", async () => {
  const fixture = await createFixture();
  const tamperedSignature = {
    ...fixture.signature,
    signature: tamperBase64Url(fixture.signature.signature),
  };
  fixture.files[REMOTE_PACKAGE_FILE_NAMES.signature] = jsonRoute(
    tamperedSignature,
  );
  const server = createMockFetch(fixture.files);

  const remote = await fetchRemotePackage(BASE_URL, {
    fetch: server.fetch,
    verify: false,
  });

  assertEquals(remote.signature?.signature, tamperedSignature.signature);
  assertEquals(remote.snapshot.contentHash, fixture.snapshot.contentHash);
});

Deno.test("remote: signature.json 不是 JSON 时抛错", async () => {
  const fixture = await createFixture();
  fixture.files[REMOTE_PACKAGE_FILE_NAMES.signature] = () =>
    new Response("not a signature");
  const server = createMockFetch(fixture.files);

  await assertRejects(
    () => fetchRemotePackage(BASE_URL, { fetch: server.fetch }),
    RepoError,
    "JSON",
  );
});

Deno.test("remote: signature.json 结构非法时抛错", async () => {
  const fixture = await createFixture();
  fixture.files[REMOTE_PACKAGE_FILE_NAMES.signature] = jsonRoute({
    ...fixture.signature,
    algorithm: "RSA",
  });
  const server = createMockFetch(fixture.files);

  await assertRejects(
    () => fetchRemotePackage(BASE_URL, { fetch: server.fetch }),
    RepoError,
    "签名结构",
  );
});

// ============================================================================
// 便捷函数
// ============================================================================

Deno.test("remote: fetchRemoteSnapshot 返回合并 algodata 后的快照", async () => {
  const fixture = await createFixture();
  const entries: AlgodataEntry[] = [
    ["u/002", { "SM-2": { real_rept: 1, interval: 1 } }],
  ];
  fixture.files[REMOTE_PACKAGE_FILE_NAMES.algodata] = bytesRoute(
    encodeAlgodataFile(entries),
  );
  const server = createMockFetch(fixture.files);

  const snapshot = await fetchRemoteSnapshot(BASE_URL, {
    fetch: server.fetch,
  });

  assertEquals(snapshot.algodata, entries);
  assertEquals(snapshot.contentHash, fixture.snapshot.contentHash);
});

// 常量与本地内容包文件名保持一致（Lead 接线时可直接复用 PACKAGE_FILE_NAMES）
Deno.test("remote: 远端文件名与本地内容包常量一致", () => {
  assertEquals(REMOTE_PACKAGE_FILE_NAMES.meta, PACKAGE_FILE_NAMES.meta);
  assertEquals(
    REMOTE_PACKAGE_FILE_NAMES.snapshot,
    PACKAGE_FILE_NAMES.snapshot,
  );
});

Deno.test("remote: Content-Length 超限时立即拒绝", async () => {
  const body = new Uint8Array(2048);
  const server: MockServer = {
    calls: [],
    fetch: () =>
      Promise.resolve(
        new Response(body, {
          status: 200,
          headers: { "content-length": String(body.byteLength) },
        }),
      ),
  };
  await assertRejects(
    () => fetchRemotePackage(BASE_URL, { fetch: server.fetch, maxBytes: 1024 }),
    RepoError,
    "大小上限",
  );
});

Deno.test("remote: 无 Content-Length 时流式累计并超限取消", async () => {
  const chunks = [
    new Uint8Array(600),
    new Uint8Array(600),
    new Uint8Array(600),
  ];
  let index = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index >= chunks.length) {
        controller.close();
        return;
      }
      controller.enqueue(chunks[index++]);
    },
  });
  const server: MockServer = {
    calls: [],
    fetch: () => Promise.resolve(new Response(stream, { status: 200 })),
  };
  await assertRejects(
    () => fetchRemotePackage(BASE_URL, { fetch: server.fetch, maxBytes: 1024 }),
    RepoError,
    "大小上限",
  );
});

Deno.test("remote: maxBytes 必须是正整数，非法值在发请求前报错", async () => {
  const server: MockServer = {
    calls: [],
    fetch: () => Promise.reject(new Error("should not fetch")),
  };
  for (const value of [0, -1, 1.5, Number.NaN]) {
    await assertRejects(
      () =>
        fetchRemotePackage(BASE_URL, { fetch: server.fetch, maxBytes: value }),
      RepoError,
      "maxBytes",
    );
  }
  assertEquals(server.calls.length, 0);
});
