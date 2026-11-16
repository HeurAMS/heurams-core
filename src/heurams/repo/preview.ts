/**
 * `repo preview` 的单文件 HTML 报告与只读预览服务
 *
 * 目标：不依赖任何前端构建，直接给作者/审阅者一个可双击打开的页面：
 *
 * - 单元列表（ident + payload JSON + 引用列表）；
 * - 材料全文，并把所有 payload ref 的区间渲染成 `<mark>` 高亮；
 * - 点击单元里的引用会闪一下对应高亮，点击高亮跳回引用它的单元。
 *
 * 同一个 HTML 既写盘成报告，也由 `createPreviewRequestHandler` 作为只读
 * HTTP 页面返回（`repo preview --port`）。
 *
 * @module
 */

import {
  type MaterialRange,
  materialTextByteSize,
  refValueOfUnit,
  resolveMaterialRefValue,
} from "./materials.ts";
import { contentHashShort } from "./pack.ts";
import type { RepoSnapshot } from "./types.ts";

/** 生成好的预览文档 */
export interface PreviewDocument {
  html: string;
  unitCount: number;
  materialCount: number;
  /** 可解析的 ref 条目数（一个 material + 若干 range 记 1 条） */
  refCount: number;
  /** 合并后的高亮片段数（同一材料上重叠/包含的区间合并为一段） */
  highlightCount: number;
}

/** 预览生成选项 */
export interface PreviewOptions {
  /** 页面标题；缺省用 manifest.title / package */
  title?: string;
}

/** 合并后的高亮片段（UTF-16 偏移，半开 [start, end)） */
export interface MaterialHighlight {
  start: number;
  end: number;
  /** 引用该片段的单元下标（payload 顺序） */
  units: number[];
}

/** 单元里的一个引用（渲染链接用） */
interface UnitRefLink {
  material: string;
  materialIndex: number;
  ranges: MaterialRange[];
}

/** 单元视图 */
interface UnitView {
  ident: string;
  data: Record<string, unknown>;
  links: UnitRefLink[];
}

/**
 * 生成单文件预览 HTML（纯函数）
 *
 * 坏 ref 按运行时语义降级（跳过并忽略），不会让预览失败；严格校验请先用
 * `repo lint` / `repo inspect`。
 */
export function buildPreviewHtml(
  repo: RepoSnapshot,
  options: PreviewOptions = {},
): PreviewDocument {
  const materials = repo.materials ?? {};
  const materialNames = Object.keys(materials).sort();
  const materialIndexByName = new Map<string, number>();
  materialNames.forEach((name, index) => {
    materialIndexByName.set(name, index);
  });

  const units: UnitView[] = [];
  const highlightsByMaterial = new Map<string, MaterialHighlight[]>();
  let refCount = 0;

  repo.payload.forEach((unit, unitIndex) => {
    const raw = refValueOfUnit(unit);
    const resolved = raw === undefined
      ? { refs: [], warnings: [] }
      : resolveMaterialRefValue(raw, materials);
    const links: UnitRefLink[] = [];
    for (const ref of resolved.refs) {
      const materialIndex = materialIndexByName.get(ref.material);
      if (materialIndex === undefined) continue;
      links.push({
        material: ref.material,
        materialIndex,
        ranges: ref.ranges,
      });
      refCount += 1;
      const bucket = highlightsByMaterial.get(ref.material) ?? [];
      for (const range of ref.ranges) {
        bucket.push({
          start: range.startOffset,
          end: range.endOffset,
          units: [unitIndex],
        });
      }
      highlightsByMaterial.set(ref.material, bucket);
    }
    units.push({
      ident: unit.ident,
      data: unit.data as Record<string, unknown>,
      links,
    });
  });

  let highlightCount = 0;
  for (const [name, bucket] of highlightsByMaterial) {
    const merged = mergeMaterialHighlights(bucket);
    highlightsByMaterial.set(name, merged);
    highlightCount += merged.length;
  }

  const title = options.title ??
    stringField(repo.manifest, "title") ??
    stringField(repo.manifest, "package") ??
    "repo";
  const packageName = stringField(repo.manifest, "package") ?? "(未命名)";
  const version = stringField(repo.manifest, "version") ?? "0.1.0";
  const author = stringField(repo.manifest, "author");
  const desc = stringField(repo.manifest, "desc");

  const html = renderDocument({
    title,
    packageName,
    version,
    author,
    desc,
    contentHash: repo.contentHash,
    formatVersion: repo.formatVersion,
    stageCount: Array.isArray(repo.schedule["schedule"])
      ? repo.schedule["schedule"].length
      : 0,
    puzzleCount: repo.puzzles.length,
    units,
    materialNames,
    materials,
    highlightsByMaterial,
    unitCount: units.length,
    refCount,
  });

  return {
    html,
    unitCount: units.length,
    materialCount: materialNames.length,
    refCount,
    highlightCount,
  };
}

/** 合并同一材料上重叠/包含的高亮区间（相邻区间保持独立） */
export function mergeMaterialHighlights(
  entries: readonly MaterialHighlight[],
): MaterialHighlight[] {
  if (entries.length === 0) return [];
  const sorted = [...entries].sort((left, right) => {
    if (left.start !== right.start) return left.start - right.start;
    return right.end - left.end;
  });
  const merged: MaterialHighlight[] = [];
  for (const entry of sorted) {
    const last = merged[merged.length - 1];
    if (last !== undefined && entry.start < last.end) {
      if (entry.end > last.end) last.end = entry.end;
      for (const unit of entry.units) {
        if (!last.units.includes(unit)) last.units.push(unit);
      }
      last.units.sort((left, right) => left - right);
      continue;
    }
    merged.push({
      start: entry.start,
      end: entry.end,
      units: [...entry.units],
    });
  }
  return merged;
}

/** 报告文件名：`<package>-<version>-<contentHash 前 12 位>.html` */
export function previewReportFileName(repo: RepoSnapshot): string {
  const packageName = sanitizePathSegment(
    stringField(repo.manifest, "package") ?? "repo",
  );
  const version = sanitizePathSegment(
    stringField(repo.manifest, "version") ?? "0.0.0",
  );
  return packageName + "-" + version + "-" +
    contentHashShort(repo.contentHash) +
    ".html";
}

/**
 * 只读预览的请求处理器
 *
 * 只认 `/`、`/index.html`、`/report.html` 三个路径；其它路径 404，
 * 非 GET/HEAD 405。不读文件系统、不代理，纯粹返回这份 HTML。
 */
export function createPreviewRequestHandler(
  html: string,
): (request: Request) => Response {
  const contentType = "text/html; charset=utf-8";
  return (request: Request): Response => {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method Not Allowed\n", {
        status: 405,
        headers: {
          "content-type": "text/plain; charset=utf-8",
          "allow": "GET, HEAD",
        },
      });
    }
    const pathname = new URL(request.url).pathname;
    if (
      pathname === "/" || pathname === "/index.html" ||
      pathname === "/report.html"
    ) {
      return new Response(request.method === "HEAD" ? null : html, {
        status: 200,
        headers: {
          "content-type": contentType,
          "cache-control": "no-store",
        },
      });
    }
    return new Response("Not Found\n", {
      status: 404,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  };
}

// ============================================================================
// 渲染
// ============================================================================

interface DocumentInput {
  title: string;
  packageName: string;
  version: string;
  author?: string;
  desc?: string;
  contentHash: string;
  formatVersion: number;
  stageCount: number;
  puzzleCount: number;
  units: UnitView[];
  materialNames: string[];
  materials: NonNullable<RepoSnapshot["materials"]>;
  highlightsByMaterial: Map<string, MaterialHighlight[]>;
  unitCount: number;
  refCount: number;
}

function renderDocument(input: DocumentInput): string {
  const parts: string[] = [];
  parts.push("<!doctype html>");
  parts.push('<html lang="zh-CN">');
  parts.push("<head>");
  parts.push('<meta charset="utf-8">');
  parts.push(
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
  );
  parts.push(
    "<title>HeurAMS 内容包预览 - " + escapeHtml(input.title) +
      "</title>",
  );
  parts.push("<style>");
  parts.push(STYLES);
  parts.push("</style>");
  parts.push("</head>");
  parts.push("<body>");
  parts.push("<header>");
  parts.push('<p class="eyebrow">HeurAMS repo v2 预览</p>');
  parts.push("<h1>" + escapeHtml(input.title) + "</h1>");
  parts.push(
    '<p class="sub"><code>' + escapeHtml(input.packageName) + "</code> · v" +
      escapeHtml(input.version) + " · formatVersion " + input.formatVersion +
      "</p>",
  );
  if (input.desc !== undefined && input.desc.length > 0) {
    parts.push('<p class="desc">' + escapeHtml(input.desc) + "</p>");
  }
  const summary: Array<[string, string]> = [
    ["单元", String(input.unitCount)],
    ["材料", String(input.materialNames.length)],
    ["引用", String(input.refCount)],
    ["谜题", String(input.puzzleCount)],
    ["调度阶段", String(input.stageCount)],
  ];
  if (input.author !== undefined && input.author.length > 0) {
    summary.push(["作者", input.author]);
  }
  parts.push('<dl class="summary">');
  for (const [label, value] of summary) {
    parts.push(
      "<div><dt>" + escapeHtml(label) + "</dt><dd>" + escapeHtml(value) +
        "</dd></div>",
    );
  }
  parts.push("</dl>");
  parts.push(
    '<p class="hash">contentHash <code>' + escapeHtml(input.contentHash) +
      "</code></p>",
  );
  parts.push("</header>");
  parts.push("<main>");

  parts.push('<section class="units" id="units">');
  parts.push("<h2>单元（" + input.unitCount + "）</h2>");
  if (input.units.length === 0) {
    parts.push('<p class="empty">payload 里还没有单元。</p>');
  }
  input.units.forEach((unit, unitIndex) => {
    parts.push(
      '<article class="unit" id="u-' + unitIndex + '">',
    );
    parts.push(
      '<h3><span class="index">#' + (unitIndex + 1) + "</span> " +
        escapeHtml(unit.ident) + "</h3>",
    );
    parts.push(
      '<pre class="payload">' + escapeHtml(prettyJson(unit.data)) + "</pre>",
    );
    if (unit.links.length > 0) {
      parts.push('<div class="refs"><span class="refs-label">引用</span>');
      for (const link of unit.links) {
        parts.push(
          '<a class="ref" href="#m-' + link.materialIndex +
            '" data-jump-unit="' + unitIndex + '" data-jump-mat="' +
            link.materialIndex + '">' + escapeHtml(link.material) +
            '<span class="ranges">' + escapeHtml(formatRanges(link.ranges)) +
            "</span></a>",
        );
      }
      parts.push("</div>");
    }
    parts.push("</article>");
  });
  parts.push("</section>");

  parts.push('<section class="materials" id="materials">');
  parts.push("<h2>材料（" + input.materialNames.length + "）</h2>");
  if (input.materialNames.length === 0) {
    parts.push(
      '<p class="empty">没有材料。把 .md / .txt 放进 <code>materials/</code>，' +
        "再在单元里写 <code>ref</code> 即可在这里看到全文与高亮。</p>",
    );
  }
  input.materialNames.forEach((name, materialIndex) => {
    const file = input.materials[name];
    const highlights = input.highlightsByMaterial.get(name) ?? [];
    const lineCount = file.text.split(/\r?\n/).length;
    parts.push('<article class="material" id="m-' + materialIndex + '">');
    parts.push(
      '<h3><span class="index">#' + (materialIndex + 1) + "</span> " +
        escapeHtml(name) + ' <span class="meta">' + lineCount + " 行 · " +
        materialTextByteSize(file.text) + " B · " + highlights.length +
        " 处高亮 · " + escapeHtml(file.mime) + "</span></h3>",
    );
    parts.push(
      '<pre class="material-text">' +
        renderMaterialText(file.text, highlights, materialIndex) +
        "</pre>",
    );
    parts.push("</article>");
  });
  parts.push("</section>");
  parts.push("</main>");
  parts.push(
    "<footer>由 <code>repo preview</code> 生成；只读静态报告，不依赖任何前端构建。" +
      "</footer>",
  );
  parts.push("<script>");
  parts.push(SCRIPT);
  parts.push("</script>");
  parts.push("</body>");
  parts.push("</html>");
  return parts.join("\n") + "\n";
}

/** 渲染材料全文（overlap 已合并，按偏移切片；文本整体 HTML 转义） */
function renderMaterialText(
  text: string,
  highlights: readonly MaterialHighlight[],
  materialIndex: number,
): string {
  if (highlights.length === 0) return escapeHtml(text);
  let html = "";
  let cursor = 0;
  for (const highlight of highlights) {
    if (highlight.start > cursor) {
      html += escapeHtml(text.slice(cursor, highlight.start));
    }
    html += '<mark class="hl" data-mat="' + materialIndex +
      '" data-units="' + highlight.units.join(",") +
      '" title="被 ' + highlight.units.length +
      ' 个单元引用">' +
      escapeHtml(text.slice(highlight.start, highlight.end)) + "</mark>";
    cursor = highlight.end;
  }
  if (cursor < text.length) html += escapeHtml(text.slice(cursor));
  return html;
}

function formatRanges(ranges: readonly MaterialRange[]): string {
  return ranges.map((range) =>
    range.start.line + ":" + range.start.column + "~" + range.end.line + ":" +
    range.end.column
  ).join(", ");
}

function prettyJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

// ============================================================================
// 工具
// ============================================================================

/** HTML 转义（材料/单元内容可能含任意字符，必须逐段转义） */
export function escapeHtml(text: string): string {
  return text.replace(
    /[&<>"']/g,
    (character) => {
      switch (character) {
        case "&":
          return "&amp;";
        case "<":
          return "&lt;";
        case ">":
          return "&gt;";
        case '"':
          return "&quot;";
        default:
          return "&#39;";
      }
    },
  );
}

function stringField(
  manifest: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = manifest[key];
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : undefined;
}

/** 目录/文件名安全化（与 pack.ts 的包目录名策略一致） */
function sanitizePathSegment(value: string): string {
  const sanitized = value
    .trim()
    .replace(/[/\\:*?"<>|\s]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return sanitized.length === 0 ? "repo" : sanitized;
}

const STYLES = `
:root {
  color-scheme: light dark;
  --fg: #1f2328;
  --muted: #59636e;
  --bg: #ffffff;
  --panel: #f6f8fa;
  --border: #d1d9e0;
  --accent: #0969da;
  --mark: #fff8c5;
  --mark-border: #d4a72c;
}
@media (prefers-color-scheme: dark) {
  :root {
    --fg: #e6edf3;
    --muted: #9198a1;
    --bg: #0d1117;
    --panel: #161b22;
    --border: #30363d;
    --accent: #4493f8;
    --mark: #3a2f00;
    --mark-border: #9e6a03;
  }
}
* { box-sizing: border-box; }
body {
  margin: 0;
  padding: 0 0 4rem;
  font: 15px/1.6 -apple-system, "Segoe UI", "Noto Sans CJK SC", sans-serif;
  color: var(--fg);
  background: var(--bg);
}
header, main, footer { max-width: 1040px; margin: 0 auto; padding: 0 1.5rem; }
header { padding-top: 2.5rem; }
.eyebrow { margin: 0; color: var(--muted); letter-spacing: .12em; font-size: .78rem; text-transform: uppercase; }
h1 { margin: .3rem 0 .4rem; font-size: 1.9rem; }
.sub, .desc { margin: .2rem 0; color: var(--muted); }
code, pre { font-family: ui-monospace, "JetBrains Mono", "Cascadia Code", monospace; }
.summary { display: flex; flex-wrap: wrap; gap: .4rem 2rem; margin: 1.2rem 0 .6rem; }
.summary div { display: flex; gap: .4rem; align-items: baseline; }
.summary dt { color: var(--muted); font-size: .85rem; }
.summary dd { margin: 0; font-weight: 600; }
.hash { color: var(--muted); font-size: .8rem; overflow-wrap: anywhere; }
h2 { margin: 2.4rem 0 .8rem; padding-bottom: .35rem; border-bottom: 1px solid var(--border); font-size: 1.15rem; }
article { background: var(--panel); border: 1px solid var(--border); border-radius: 10px; padding: .9rem 1.1rem; margin: 0 0 1rem; }
article h3 { margin: 0 0 .6rem; font-size: 1rem; display: flex; flex-wrap: wrap; gap: .5rem; align-items: baseline; }
.index { color: var(--muted); font-weight: 400; font-size: .82rem; }
.meta { color: var(--muted); font-weight: 400; font-size: .78rem; }
pre { margin: 0; padding: .75rem .9rem; background: var(--bg); border: 1px solid var(--border); border-radius: 8px; overflow: auto; font-size: .82rem; line-height: 1.55; white-space: pre-wrap; overflow-wrap: anywhere; }
.payload { max-height: 22rem; }
.material-text { max-height: 46rem; }
.refs { display: flex; flex-wrap: wrap; gap: .4rem; align-items: baseline; margin-top: .7rem; }
.refs-label { color: var(--muted); font-size: .8rem; }
a.ref { display: inline-flex; gap: .45rem; align-items: baseline; font-size: .8rem; color: var(--accent); text-decoration: none; border: 1px solid var(--border); border-radius: 999px; padding: .1rem .65rem; background: var(--bg); }
a.ref:hover { border-color: var(--accent); }
a.ref .ranges { color: var(--muted); font-family: ui-monospace, monospace; }
mark.hl { background: var(--mark); border-bottom: 2px solid var(--mark-border); color: inherit; padding: 0 1px; border-radius: 2px; cursor: pointer; }
mark.hl.active { outline: 2px solid var(--accent); outline-offset: 1px; }
article.flash, .flash { animation: flash 1.4s ease-out; }
@keyframes flash { 0% { background: var(--mark); } 100% { background: transparent; } }
.empty { color: var(--muted); }
footer { margin-top: 3rem; color: var(--muted); font-size: .8rem; }
`;

const SCRIPT = `
(function () {
  function flash(element) {
    element.classList.add("active");
    window.setTimeout(function () { element.classList.remove("active"); }, 1600);
  }
  document.addEventListener("click", function (event) {
    var target = event.target;
    if (!(target instanceof Element)) return;
    var link = target.closest("a[data-jump-unit]");
    if (link !== null) {
      var unit = link.getAttribute("data-jump-unit");
      var material = link.getAttribute("data-jump-mat");
      var marks = document.querySelectorAll('mark[data-mat="' + material + '"]');
      for (var index = 0; index < marks.length; index += 1) {
        var units = (marks[index].getAttribute("data-units") || "").split(",");
        if (units.indexOf(unit) >= 0) flash(marks[index]);
      }
      return;
    }
    var mark = target.closest("mark[data-units]");
    if (mark === null) return;
    var first = (mark.getAttribute("data-units") || "").split(",")[0];
    var unitArticle = document.getElementById("u-" + first);
    if (unitArticle === null) return;
    unitArticle.scrollIntoView({ behavior: "smooth", block: "center" });
    unitArticle.classList.add("flash");
    window.setTimeout(function () {
      unitArticle.classList.remove("flash");
    }, 1400);
  });
})();
`;
