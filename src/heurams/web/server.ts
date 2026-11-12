/**
 * Web demo 的 HTTP 层
 *
 * 能力边界：
 * - 服务端负责 repo/machine/判分；浏览器只拿 `PuzzleInstance` IR 和 `PuzzleOutcome`；
 * - 这里不加载 TOML/不执行 Lisp，UI 静态资源由 `web/build.ts` 预构建。
 * @module
 */

import type { Rating } from "../models/particles/mod.ts";
import type {
  WebDebugRateResponse,
  WebErrorResponse,
  WebSessionController,
} from "./protocol.ts";
import { WEB_API } from "./protocol.ts";

/** 一个静态资源（HTML/CSS/JS 都是 UTF-8 文本） */
export interface WebAsset {
  body: string;
  contentType: string;
}

/** 静态资源表（key = URL path，如 "/app.js"） */
export type WebAssetMap = ReadonlyMap<string, WebAsset>;

/** handler 选项 */
export interface WebHandlerOptions {
  controller: WebSessionController;
  assets: WebAssetMap;
}

/** 创建可注入 controller/assets 的 request handler（便于测试） */
export function createWebHandler(
  options: WebHandlerOptions,
): (request: Request) => Promise<Response> {
  const { controller, assets } = options;

  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);

    try {
      if (url.pathname === WEB_API.state) {
        if (request.method !== "GET") return methodNotAllowed("GET");
        return json(controller.state());
      }

      if (url.pathname === WEB_API.interaction) {
        if (request.method !== "POST") return methodNotAllowed("POST");
        const body = await readJson(request);
        if (!isInteractionShaped(body)) {
          return json<WebErrorResponse>(
            { error: "请求体不是合法的 PuzzleInteraction" },
            400,
          );
        }
        return json(await controller.submit(body as never));
      }

      if (url.pathname === WEB_API.reset) {
        if (request.method !== "POST") return methodNotAllowed("POST");
        return json(await controller.reset());
      }

      if (url.pathname === WEB_API.debugRate) {
        if (request.method !== "POST") return methodNotAllowed("POST");
        const body = await readJson(request);
        const rating = (body as { rating?: unknown })?.rating;
        if (!isRating(rating)) {
          return json<WebErrorResponse>(
            { error: "debug rate 的 rating 必须是 0–5 的整数" },
            400,
          );
        }
        if (typeof controller.debugRate !== "function") {
          return json<WebErrorResponse>(
            { error: "当前 controller 不支持 debugRate" },
            501,
          );
        }
        const state = await controller.debugRate(rating);
        const response: WebDebugRateResponse = { rating, state };
        return json(response);
      }

      if (request.method === "GET") {
        const asset = assets.get(url.pathname);
        if (asset !== undefined) {
          return new Response(asset.body, {
            headers: { "content-type": asset.contentType },
          });
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return json<WebErrorResponse>({ error: message }, 500);
    }

    return json<WebErrorResponse>({ error: `未知路径: ${url.pathname}` }, 404);
  };
}

function requireAsset(assets: WebAssetMap, path: string): WebAsset {
  const asset = assets.get(path);
  if (asset === undefined) throw new Error(`静态资源缺失: ${path}`);
  return asset;
}

/** 从目录加载产物（main.ts 使用） */
export async function loadWebAssets(
  directory: string,
): Promise<WebAssetMap> {
  const entries = [
    ["/", "index.html", "text/html; charset=utf-8"],
    ["/index.html", "index.html", "text/html; charset=utf-8"],
    ["/app.js", "app.js", "text/javascript; charset=utf-8"],
    ["/styles.css", "styles.css", "text/css; charset=utf-8"],
    ["/lite", "lite.html", "text/html; charset=utf-8"],
    ["/lite.html", "lite.html", "text/html; charset=utf-8"],
  ] as const;

  const assets = new Map<string, WebAsset>();
  for (const [path, file, contentType] of entries) {
    const body = await Deno.readTextFile(`${directory}/${file}`);
    // "/" 和 "/index.html" 指向同一份内容，避免重复读
    const existing = [...assets.values()].find((asset) =>
      asset.contentType === contentType && asset.body === body
    );
    assets.set(path, existing ?? { body, contentType });
  }
  return assets;
}

/** 检查某个静态资源是否存在（启动时给出友好错误） */
export function assertWebAssets(assets: WebAssetMap): void {
  for (const path of ["/", "/app.js", "/styles.css", "/lite"]) {
    requireAsset(assets, path);
  }
}

function json<T>(value: T, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function methodNotAllowed(allow: string): Response {
  return new Response(JSON.stringify({ error: "method not allowed" }), {
    status: 405,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "allow": allow,
    },
  });
}

async function readJson(request: Request): Promise<unknown> {
  const text = await request.text();
  if (text.trim() === "") throw new Error("请求体为空");
  return JSON.parse(text);
}

/** 轻量形状校验；判分/合法性仍由 controller 负责 */
function isInteractionShaped(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const mode = (value as Record<string, unknown>)["mode"];
  return mode === "auto" || mode === "self";
}

function isRating(value: unknown): value is Rating {
  return typeof value === "number" && Number.isInteger(value) &&
    value >= 0 && value <= 5;
}
