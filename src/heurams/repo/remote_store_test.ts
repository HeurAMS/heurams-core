/**
 * RemoteSnapshotRepoStore 安全默认测试：外部内容包默认必须带 Ed25519 签名。
 */
import { assert, assertEquals, assertRejects } from "@std/assert";
import { PACKAGE_FILE_NAMES, packRepoSnapshot } from "./pack.ts";
import { generatePackageKeyPair, signPackage } from "./signature.ts";
import { sealRepoSnapshot } from "./snapshot.ts";
import { REMOTE_PACKAGE_FILE_NAMES } from "./remote.ts";
import { RemoteSnapshotRepoStore } from "./remote_store.ts";
import {
  REPO_FORMAT_VERSION,
  RepoError,
  type RepoSnapshotContent,
} from "./types.ts";

function sampleContent(): RepoSnapshotContent {
  return {
    formatVersion: REPO_FORMAT_VERSION,
    manifest: {
      format_version: REPO_FORMAT_VERSION,
      package: "pkg-store",
      version: "1.0.0",
      title: "远端 store 测试",
      author: "tester",
      desc: "repo/remote_store_test.ts",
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
    payload: [{ ident: "u/001", data: { content: "临安/春雨/" } }],
    puzzles: [{
      name: "demo",
      source: '(puzzle (text (get payload "content")))',
    }],
    algodata: [],
  };
}

interface Mocked {
  fetch: typeof fetch;
  calls: number;
}

function mockedFetch(files: Record<string, () => Response>): Mocked {
  const state = { calls: 0 };
  const fetchImpl: typeof fetch = (input) => {
    state.calls += 1;
    const url = String(input);
    const fileName = new URL(url).pathname.split("/").at(-1) ?? "";
    const route = files[fileName];
    if (route === undefined) {
      return Promise.resolve(new Response("missing", { status: 404 }));
    }
    return Promise.resolve(route());
  };
  return {
    get fetch() {
      return fetchImpl;
    },
    get calls() {
      return state.calls;
    },
  } as Mocked;
}

async function filesFor(
  signed: boolean,
): Promise<Record<string, () => Response>> {
  const snapshot = sealRepoSnapshot(sampleContent());
  const packed = packRepoSnapshot(snapshot, { version: "2.0.0" });
  const files: Record<string, () => Response> = {
    [PACKAGE_FILE_NAMES.meta]: () =>
      new Response(packed.metaBytes.buffer as ArrayBuffer),
    [PACKAGE_FILE_NAMES.snapshot]: () =>
      new Response(packed.snapshotBytes.buffer as ArrayBuffer),
  };
  if (signed) {
    const keyPair = await generatePackageKeyPair();
    const signature = await signPackage(
      packed.meta.contentHash,
      keyPair.privateKey,
    );
    files[REMOTE_PACKAGE_FILE_NAMES.signature] = () =>
      new Response(JSON.stringify(signature));
  }
  return files;
}

Deno.test("remote store: 默认拒绝未签名内容包", async () => {
  const files = await filesFor(false);
  const mock = mockedFetch(files);
  const store = new RemoteSnapshotRepoStore("https://example.com/pkg/", {
    fetch: mock.fetch,
  });
  await assertRejects(() => store.load(), RepoError, "签名");
});

Deno.test("remote store: 显式 verify:false 才允许未签名（兼容旧分发）", async () => {
  const files = await filesFor(false);
  const mock = mockedFetch(files);
  const store = new RemoteSnapshotRepoStore("https://example.com/pkg/", {
    fetch: mock.fetch,
    verify: false,
  });
  const snapshot = await store.load();
  assertEquals(snapshot.manifest.package, "pkg-store");
});

Deno.test("remote store: 合法签名默认通过", async () => {
  const files = await filesFor(true);
  const mock = mockedFetch(files);
  const store = new RemoteSnapshotRepoStore("https://example.com/pkg/", {
    fetch: mock.fetch,
  });
  const snapshot = await store.load();
  assert(snapshot.contentHash.startsWith("sha256:"));
});
