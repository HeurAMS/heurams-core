/**
 * Web demo HTTP 层测试（不启动真实 server，也不依赖浏览器）
 *
 * 用 fake controller + 内存 asset 验证 API 路由、协议形状和静态资源；
 * 真正的页面渲染由 Chromium E2E 覆盖。
 * @module
 */

import { assertEquals, assertStringIncludes } from "@std/assert";

import {
  createWebHandler,
  type WebAsset,
  type WebAssetMap,
} from "./web/server.ts";
import type {
  WebInteractionResponse,
  WebPuzzleState,
  WebSessionController,
} from "./web/protocol.ts";
import type { PuzzleInteraction } from "./puzzles/ir.ts";

const EMPTY_STATE: WebPuzzleState = {
  instance: null,
  finished: false,
  title: "测试仓库",
  progress: {
    atom: null,
    phase: "recognition",
    puzzleIndex: 0,
    puzzleCount: 1,
  },
};

class FakeController implements WebSessionController {
  readonly submissions: PuzzleInteraction[] = [];
  resets = 0;
  debugRatings: number[] = [];

  state(): WebPuzzleState {
    return EMPTY_STATE;
  }

  async submit(
    interaction: PuzzleInteraction,
  ): Promise<WebInteractionResponse> {
    this.submissions.push(interaction);
    return Promise.resolve({
      outcome: { correct: true, rating: 4, details: { answer: true } },
      state: EMPTY_STATE,
    });
  }

  reset(): Promise<WebPuzzleState> {
    this.resets += 1;
    return Promise.resolve(EMPTY_STATE);
  }

  debugRate(rating: number): Promise<WebPuzzleState> {
    this.debugRatings.push(rating);
    return Promise.resolve(EMPTY_STATE);
  }
}

function assets(): WebAssetMap {
  const map = new Map<string, WebAsset>();
  map.set("/", {
    body: "<html>web demo</html>",
    contentType: "text/html; charset=utf-8",
  });
  map.set("/app.js", {
    body: "console.log('app')",
    contentType: "text/javascript; charset=utf-8",
  });
  map.set("/styles.css", {
    body: "body{}",
    contentType: "text/css; charset=utf-8",
  });
  map.set("/lite", {
    body: "<html>lite</html>",
    contentType: "text/html; charset=utf-8",
  });
  return map;
}

function makeHandler() {
  const controller = new FakeController();
  const handler = createWebHandler({ controller, assets: assets() });
  return { controller, handler };
}

Deno.test("GET /api/state 返回 WebPuzzleState", async () => {
  const { handler } = makeHandler();
  const response = await handler(
    new Request("http://localhost/api/state"),
  );
  assertEquals(response.status, 200);
  assertStringIncludes(
    response.headers.get("content-type") ?? "",
    "application/json",
  );
  assertEquals(await response.json(), EMPTY_STATE);
});

Deno.test("POST /api/interaction 转发交互并返回 outcome", async () => {
  const { controller, handler } = makeHandler();
  const interaction: PuzzleInteraction = { mode: "self", rating: 5 };
  const response = await handler(
    new Request("http://localhost/api/interaction", {
      method: "POST",
      body: JSON.stringify(interaction),
    }),
  );
  assertEquals(response.status, 200);
  const body = await response.json() as WebInteractionResponse;
  assertEquals(body.outcome.rating, 4);
  assertEquals(controller.submissions, [interaction]);
});

Deno.test("POST /api/debug/rate 直接上报 rating（调试）", async () => {
  const { controller, handler } = makeHandler();
  const response = await handler(
    new Request("http://localhost/api/debug/rate", {
      method: "POST",
      body: JSON.stringify({ rating: 5 }),
    }),
  );
  assertEquals(response.status, 200);
  const body = await response.json() as { rating: number };
  assertEquals(body.rating, 5);
  assertEquals(controller.debugRatings, [5]);

  const bad = await handler(
    new Request("http://localhost/api/debug/rate", {
      method: "POST",
      body: JSON.stringify({ rating: 9 }),
    }),
  );
  assertEquals(bad.status, 400);
});

Deno.test("POST /api/reset 重置 controller", async () => {
  const { controller, handler } = makeHandler();
  const response = await handler(
    new Request("http://localhost/api/reset", { method: "POST" }),
  );
  assertEquals(response.status, 200);
  assertEquals(controller.resets, 1);
});

Deno.test("非法交互 / 方法错误 / 未知路径", async () => {
  const { handler } = makeHandler();

  const bad = await handler(
    new Request("http://localhost/api/interaction", {
      method: "POST",
      body: "{}",
    }),
  );
  assertEquals(bad.status, 400);

  const wrongMethod = await handler(
    new Request("http://localhost/api/state", { method: "POST" }),
  );
  assertEquals(wrongMethod.status, 405);

  const unknown = await handler(
    new Request("http://localhost/nope"),
  );
  assertEquals(unknown.status, 404);

  const badJson = await handler(
    new Request("http://localhost/api/interaction", {
      method: "POST",
      body: "{",
    }),
  );
  assertEquals(badJson.status, 500);
});

Deno.test("静态资源按 content-type 返回", async () => {
  const { handler } = makeHandler();
  const html = await handler(new Request("http://localhost/"));
  assertEquals(html.status, 200);
  assertEquals(html.headers.get("content-type"), "text/html; charset=utf-8");

  const js = await handler(new Request("http://localhost/app.js"));
  assertEquals(
    js.headers.get("content-type"),
    "text/javascript; charset=utf-8",
  );
  assertEquals(await js.text(), "console.log('app')");
});
