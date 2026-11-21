/**
 * HeurAMS 内核桥协议 schema —— 协议的唯一源
 *
 * 下游全部从这里派生：
 * - `bridge/main.ts`：协议版本与错误码常量；
 * - `./tools/heur codegen`：KiriMemo/lib/core/core_bridge_protocol.g.dart 与
 *   KiriMemo/docs/PROTOCOL.md；
 * - bridge 测试：HeurAMS 方法集合 / state 字段 / 错误码必须与 schema 完全一致。
 *
 * 改协议（版本 / 方法 / 错误码 / state 字段 / 描述文字）时只改这里，然后运行
 * `./tools/heur codegen` 重新生成，最后 `./tools/heur codegen --check` 校验。
 *
 * 约束：
 * - 这个模块会被静态打进 QuickJS / 浏览器单文件产物（bridge/main.ts import 它），
 *   因此只能使用语言内置能力，不得 import Deno / Node / 其它 core 模块；
 * - 协议 hash 是 schema canonical JSON（递归排序 key）的 sha256；任何描述文字
 *   变化都会改变 hash，从而被 codegen --check 捕获。
 *
 * @module
 */

/** 桥方法参数（宿主传给 JS 的 JSON 标量）。 */
export interface BridgeProtocolParam {
  /** 参数名（与 bridge/main.ts 的形参一致）。 */
  readonly name: string;
  /** JSON 层类型，如 `string` / `number`。 */
  readonly type: string;
  /** 是否可省略（宿主可不传或传 null）。 */
  readonly optional: boolean;
}

/** 一个桥方法。 */
export interface BridgeProtocolMethod {
  /** 方法名（`globalThis.HeurAMS.<name>`）。 */
  readonly name: string;
  /** 形参列表；长度必须与实现函数的 `Function.length` 一致。 */
  readonly params: readonly BridgeProtocolParam[];
  /** envelope `data` 形状标记（文档 / 生成表格用，不是运行期类型）。 */
  readonly returns: string;
  /** 一句话说明。 */
  readonly summary: string;
  /** 仅宿主开启调试 API 时才暴露（release 产物默认没有）。 */
  readonly debug: boolean;
}

/** 错误码的含义与宿主处置建议。 */
export interface BridgeProtocolErrorSpec {
  /** 错误含义。 */
  readonly meaning: string;
  /** 宿主处置建议（回退 / 重试 / 清档 / 换内容包…）。 */
  readonly recovery: string;
  /** 仅调试 API 会产生的错误码。 */
  readonly debug: boolean;
}

/** 协议中一个错误码条目。 */
export interface BridgeProtocolErrorCode extends BridgeProtocolErrorSpec {
  readonly code: string;
}

/** 协议里的一个字段（bridge 标识字段 / state / plan / PuzzleInstance）。 */
export interface BridgeProtocolField {
  readonly name: string;
  /** 字段类型描述（含 nullability）。 */
  readonly type: string;
  readonly summary: string;
}

/** 完整的桥协议 schema。 */
export interface BridgeProtocolSchema {
  /** 破坏性变更时 +1；KiriMemo 启动时强校验相等。 */
  readonly protocolVersion: number;
  /** bridge 对象上的非方法字段。 */
  readonly bridgeFields: readonly BridgeProtocolField[];
  /** 全部桥方法（含 debug 方法）。 */
  readonly methods: readonly BridgeProtocolMethod[];
  /** 全部桥错误码（envelope `error.code`）。 */
  readonly errorCodes: readonly BridgeProtocolErrorCode[];
  /** `HeurAMS.state` / `createSession.data.state` 的字段。 */
  readonly stateFields: readonly BridgeProtocolField[];
  /** `state.plan` 的字段。 */
  readonly planFields: readonly BridgeProtocolField[];
  /** `state.instance`（PuzzleInstance IR）的顶层字段。 */
  readonly puzzleFields: readonly BridgeProtocolField[];
}

/**
 * 错误码规格表（唯一源）
 *
 * 顺序即文档与生成常量的顺序；新增错误码时同时补 `meaning` / `recovery`。
 */
const ERROR_SPECS = {
  BAD_CONFIG: {
    meaning: "学习配置非法（JSON 解析失败或字段不合法）",
    recovery: "宿主回退资产默认配置后重试；不要清学习记录",
    debug: false,
  },
  BAD_REPO: {
    meaning: "内容包 / 组装 / 谜题定义 / 快照内容问题",
    recovery: "不可自愈；提示用户更换或重新同步内容包",
    debug: false,
  },
  BAD_ALGODATA: {
    meaning: "用户学习状态（algodata）结构或算法记录损坏，无法解码",
    recovery: "清空本地学习记录后重新开始（可自愈）",
    debug: false,
  },
  BAD_SESSION: {
    meaning: "会话存档与当前内容不匹配或恢复失败",
    recovery: "丢弃会话存档、保留 algodata 重建（可自愈）",
    debug: false,
  },
  BAD_INTERACTION: {
    meaning: "判分 / 交互载荷无效，当前题无法识别该提交",
    recovery: "提示本次提交失败并允许重试",
    debug: false,
  },
  BAD_RATING: {
    meaning: "调试评分不是 0–5 的整数",
    recovery: "修正宿主传入的 rating（调试接口）",
    debug: false,
  },
  NO_SESSION: {
    meaning: "会话 handle 不存在（已 dispose 或宿主传错）",
    recovery: "重新 createSession 后重试",
    debug: false,
  },
  CORE_ERROR: {
    meaning: "未分类的内部错误（兜底）",
    recovery: "展示通用错误；记录 message 用于排障",
    debug: false,
  },
  LISP_ERROR: {
    meaning: "Lispite REPL 求值失败",
    recovery: "调试接口：把错误信息展示在 REPL 输出里",
    debug: true,
  },
  LISP_REPL_COMMAND: {
    meaning: "Lispite REPL 不支持的命令（移动端无文件系统）",
    recovery: "调试接口：提示可用命令（:help / :reset / :env）",
    debug: true,
  },
  JS_EVAL_ERROR: {
    meaning: "调试控制台执行 JS 源码抛错",
    recovery: "调试接口：把错误信息展示在控制台输出里",
    debug: true,
  },
} as const;

/** 错误码名字的联合类型。 */
export type BridgeErrorCodeName = keyof typeof ERROR_SPECS;

/**
 * 稳定错误码常量表（`BRIDGE_ERROR.BAD_REPO === "BAD_REPO"`）
 *
 * 兼容层：bridge/main.ts 内部用这些常量代替字符串字面量，宿主看到的 envelope
 * `error.code` 仍是其字面值。表由 {@link ERROR_SPECS} 派生，不单独维护。
 */
export const BRIDGE_ERROR = Object.freeze(
  Object.fromEntries(
    (Object.keys(ERROR_SPECS) as BridgeErrorCodeName[]).map((code) => [
      code,
      code,
    ]),
  ),
) as { readonly [K in BridgeErrorCodeName]: K };

/** 错误码清单（含含义 / 处置建议 / 是否仅调试接口）。 */
export const BRIDGE_ERROR_CODES: readonly BridgeProtocolErrorCode[] = (
  Object.keys(ERROR_SPECS) as BridgeErrorCodeName[]
).map((code) => ({
  code,
  meaning: ERROR_SPECS[code].meaning,
  recovery: ERROR_SPECS[code].recovery,
  debug: ERROR_SPECS[code].debug,
}));

/** 完整协议 schema（唯一源）。 */
export const BRIDGE_PROTOCOL_SCHEMA: BridgeProtocolSchema = {
  protocolVersion: 2,
  bridgeFields: [
    {
      name: "protocolVersion",
      type: "number",
      summary: "桥协议版本；与宿主常量不相等时必须拒绝加载",
    },
    {
      name: "version",
      type: "string",
      summary: '内核展示版本（如 "0.1.0"），与协议版本独立演进',
    },
    {
      name: "core",
      type: "string",
      summary: '内核标识（"heurams-core"），便于宿主日志 / 诊断',
    },
    {
      name: "errorCodes",
      type: "readonly string[]",
      summary:
        "桥支持的稳定错误码清单（诊断用；宿主分支以 envelope error.code 为准）",
    },
  ],
  methods: [
    {
      name: "plan",
      params: [
        { name: "repoJson", type: "string", optional: false },
        { name: "configJson", type: "string", optional: true },
        { name: "algodataJson", type: "string", optional: true },
      ],
      returns: "CorePlan",
      summary: "只读选材统计；不创建会话",
      debug: false,
    },
    {
      name: "overview",
      params: [
        { name: "repoJson", type: "string", optional: false },
        { name: "configJson", type: "string", optional: true },
        { name: "algodataJson", type: "string", optional: true },
        { name: "limit", type: "number", optional: true },
      ],
      returns:
        "CoreOverview {plan, stats, algorithms, entries, entriesTotal, load}",
      summary:
        "管理 / 统计 / 账户页数据源（entries 默认上限 500，entriesTotal 为全量条目数，可判断截断）",
      debug: false,
    },
    {
      name: "inspectRepo",
      params: [{ name: "repoJson", type: "string", optional: false }],
      returns: "CoreRepoInspection",
      summary: "内容包安装前只读校验（强制重算 contentHash、严格校验材料 ref）",
      debug: false,
    },
    {
      name: "materialIndex",
      params: [{ name: "repoJson", type: "string", optional: false }],
      returns: "CoreMaterialIndex {materials, units, warnings}",
      summary: "附带资料索引；坏 ref 降级为 warning",
      debug: false,
    },
    {
      name: "materialText",
      params: [
        { name: "repoJson", type: "string", optional: false },
        { name: "name", type: "string", optional: false },
      ],
      returns: "CoreMaterialText {name, mime, text, meta?}",
      summary: "读取一份附带资料全文（.md / .txt）",
      debug: false,
    },
    {
      name: "createSession",
      params: [
        { name: "repoJson", type: "string", optional: false },
        { name: "configJson", type: "string", optional: true },
        { name: "sessionJson", type: "string", optional: true },
        { name: "algodataJson", type: "string", optional: true },
        { name: "seed", type: "string", optional: true },
      ],
      returns: "CoreCreateSessionResult {handle, protocolVersion, state, plan}",
      summary: "新建会话或从 snapshot + algodata 恢复",
      debug: false,
    },
    {
      name: "state",
      params: [{ name: "handle", type: "string", optional: false }],
      returns: "CoreState",
      summary: "读取会话当前状态",
      debug: false,
    },
    {
      name: "submit",
      params: [
        { name: "handle", type: "string", optional: false },
        { name: "interactionJson", type: "string", optional: false },
      ],
      returns:
        "CoreSubmitResult {outcome, state, session, algodata}（session/algodata 为可直接落盘的 jsonCodec 文本）",
      summary: "提交一次 PuzzleInteraction 并判分，同时返回可持久化快照",
      debug: false,
    },
    {
      name: "debugRate",
      params: [
        { name: "handle", type: "string", optional: false },
        { name: "rating", type: "number", optional: false },
      ],
      returns:
        "CoreDebugRateResult {rating, state, session, algodata}（同 submit，可直接落盘）",
      summary: "越过当前题直接上报评分（0–5，调试用）",
      debug: false,
    },
    {
      name: "snapshot",
      params: [{ name: "handle", type: "string", optional: false }],
      returns: "CoreSessionSnapshot {session, algodata}（jsonCodec 文本）",
      summary: "导出可持久化的会话快照与用户状态",
      debug: false,
    },
    {
      name: "resetSession",
      params: [{ name: "handle", type: "string", optional: false }],
      returns: "CoreResetResult {handle, state, plan}",
      summary: "保留 algodata，按选材规则重开当前轮",
      debug: false,
    },
    {
      name: "dispose",
      params: [{ name: "handle", type: "string", optional: false }],
      returns: "{disposed: true}",
      summary: "释放内核侧会话 handle（不存在时忽略）",
      debug: false,
    },
    {
      name: "encodeRepo",
      params: [{ name: "snapshotJson", type: "string", optional: false }],
      returns: "{snapshot: string}",
      summary: "解码后按 jsonCodec 重新规范化快照（调试 / 迁移用）",
      debug: false,
    },
    {
      name: "sealRepo",
      params: [{ name: "repoContentJson", type: "string", optional: false }],
      returns: "{snapshot: string, contentHash: string}",
      summary:
        "校验宿主构造的内容（不含 contentHash）并盖指纹；用于宿主动态生成的预置单元集（如日记）",
      debug: false,
    },
    {
      name: "lispiteEval",
      params: [{ name: "source", type: "string", optional: false }],
      returns: "{output: string}",
      summary: "在持久 Lispite REPL 环境求值（调试接口）",
      debug: true,
    },
    {
      name: "lispiteReset",
      params: [],
      returns: "{reset: true}",
      summary: "重置 Lispite REPL 全局环境（调试接口）",
      debug: true,
    },
    {
      name: "debugEval",
      params: [{ name: "source", type: "string", optional: false }],
      returns: "{value: string, type: string}",
      summary: "间接 eval 任意 JS 源码（调试接口，攻击面）",
      debug: true,
    },
  ],
  errorCodes: BRIDGE_ERROR_CODES,
  stateFields: [
    {
      name: "instance",
      type: "PuzzleInstance | null",
      summary: "当前题面 IR；一轮完成 / 无题时为 null",
    },
    {
      name: "finished",
      type: "boolean",
      summary: "当前一轮是否已经完成",
    },
    {
      name: "atom",
      type: "string | null",
      summary: "当前题面所属条目 ident；无条目时为 null",
    },
    {
      name: "phase",
      type: "string | null",
      summary: "阶段展示名（processionName ?? state），不是路由枚举",
    },
    {
      name: "stage",
      type: "string",
      summary: "阶段路由值（如 recognition / final_review）",
    },
    {
      name: "stageName",
      type: "string | null",
      summary: "阶段展示名（可能为 null）",
    },
    {
      name: "stagePosition",
      type: "number",
      summary: "当前阶段已处理到第几个原子（0 起，按 atom 计）",
    },
    {
      name: "stageTotal",
      type: "number",
      summary: "当前阶段队列总长度（按 atom 计）",
    },
    {
      name: "puzzleIndex",
      type: "number",
      summary: "当前题在一条目内的序号（0 起）",
    },
    {
      name: "puzzleCount",
      type: "number",
      summary: "当前条目内的谜题总数",
    },
    {
      name: "plan",
      type: "CorePlan",
      summary: "会话创建 / 提交 / 重置后的排程摘要",
    },
    {
      name: "materials",
      type: "CoreMaterialRefs[]",
      summary: "当前原子引用的材料区间（无引用时为空数组）",
    },
  ],
  planFields: [
    {
      name: "algorithm",
      type: "string",
      summary: "调度算法标识（如 NSP-0）",
    },
    {
      name: "scheduledNew",
      type: "number",
      summary: "配置里的每日新识记上限",
    },
    {
      name: "totalItems",
      type: "number",
      summary: "内容包里的条目总数",
    },
    {
      name: "activatedItems",
      type: "number",
      summary: "已激活（学过至少一次）的条目数",
    },
    {
      name: "freshItems",
      type: "number",
      summary: "从未学过、今天仍有额度的条目数（未截断）",
    },
    {
      name: "dueItems",
      type: "number",
      summary: "今天到期待复习的条目数",
    },
    {
      name: "newItems",
      type: "number",
      summary: "今天实际会引入的新识记条目数（已按 scheduledNew 截断）",
    },
    {
      name: "selectedItems",
      type: "number",
      summary: "当前一轮实际选中的条目数",
    },
  ],
  puzzleFields: [
    {
      name: "irVersion",
      type: "number",
      summary: "谜题 IR 版本（当前 1）",
    },
    {
      name: "materializerVersion",
      type: "number",
      summary: "题面物化器语义版本；与当前版本不一致的冻结题面必须重建",
    },
    {
      name: "id",
      type: "string",
      summary: "稳定 id（atom ident + 阶段 / 序号）",
    },
    {
      name: "kind",
      type: "string",
      summary: "谜题名 / 来源（Lisp 文件名或 legacy __origin__）",
    },
    {
      name: "seed",
      type: "string",
      summary: "随机种子（题面可复现）",
    },
    {
      name: "needs",
      type: "PuzzleNeed[]",
      summary: "物化时读取的数据路径与值（诊断 / 隐私审查）",
    },
    {
      name: "data",
      type: "object",
      summary: "题面自己的数据载荷（纯 JSON）",
    },
    {
      name: "view",
      type: "ViewNode",
      summary: "抽象组件树（UI 只渲染它，不执行 Lisp）",
    },
    {
      name: "grading",
      type: "PuzzleGrading",
      summary: "声明式判分规格（core 是权威判分方）",
    },
    {
      name: "capabilities",
      type: "string[]",
      summary: "视图用到的原语集合（去重排序）",
    },
  ],
};

/** 协议版本（供 bridge/main.ts 与测试直接引用）。 */
export const BRIDGE_PROTOCOL_VERSION: number =
  BRIDGE_PROTOCOL_SCHEMA.protocolVersion;

/** schema 校验错误。 */
export class BridgeProtocolSchemaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BridgeProtocolSchemaError";
  }
}

const METHOD_NAME_RE = /^[a-z][A-Za-z0-9]*$/;
const ERROR_CODE_RE = /^[A-Z][A-Z0-9_]*$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireRecord(
  value: unknown,
  path: string,
): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new BridgeProtocolSchemaError(path + " 必须是对象");
  }
  return value;
}

function requireString(value: unknown, path: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new BridgeProtocolSchemaError(path + " 必须是非空字符串");
  }
  return value;
}

function requireBoolean(value: unknown, path: string): boolean {
  if (typeof value !== "boolean") {
    throw new BridgeProtocolSchemaError(path + " 必须是布尔值");
  }
  return value;
}

function requireArray(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new BridgeProtocolSchemaError(path + " 必须是非空数组");
  }
  return value;
}

/** 允许为空的列表（方法参数可以为 0 个）。 */
function requireList(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) {
    throw new BridgeProtocolSchemaError(path + " 必须是数组");
  }
  return value;
}

function requireUniqueNames(
  names: readonly string[],
  path: string,
): void {
  const seen = new Set<string>();
  for (const name of names) {
    if (seen.has(name)) {
      throw new BridgeProtocolSchemaError(path + " 存在重复项: " + name);
    }
    seen.add(name);
  }
}

function assertFieldList(value: unknown, path: string): void {
  const list = requireArray(value, path);
  list.forEach((item, index) => {
    const field = requireRecord(item, path + "[" + index + "]");
    requireString(field.name, path + "[" + index + "].name");
    requireString(field.type, path + "[" + index + "].type");
    requireString(field.summary, path + "[" + index + "].summary");
  });
  requireUniqueNames(
    list.map((item) => (item as Record<string, unknown>).name as string),
    path,
  );
}

function assertErrorCodeList(value: unknown, path: string): void {
  const list = requireArray(value, path);
  list.forEach((item, index) => {
    const code = requireRecord(item, path + "[" + index + "]");
    const name = requireString(code.code, path + "[" + index + "].code");
    if (!ERROR_CODE_RE.test(name)) {
      throw new BridgeProtocolSchemaError(
        path + "[" + index + "].code 必须是大写蛇形: " + name,
      );
    }
    requireString(code.meaning, path + "[" + index + "].meaning");
    requireString(code.recovery, path + "[" + index + "].recovery");
    requireBoolean(code.debug, path + "[" + index + "].debug");
  });
  requireUniqueNames(
    list.map((item) => (item as Record<string, unknown>).code as string),
    path,
  );
}

/**
 * 校验任意值是否是合法协议 schema（运行时守卫）
 *
 * 用于测试与导出脚本；生成器对跨进程 JSON 做同构的轻量校验（tools 不能静态
 * import core 源码）。
 */
export function validateBridgeProtocolSchema(
  value: unknown,
): BridgeProtocolSchema {
  const schema = requireRecord(value, "schema");
  const version = schema.protocolVersion;
  if (
    typeof version !== "number" || !Number.isInteger(version) || version <= 0
  ) {
    throw new BridgeProtocolSchemaError(
      "schema.protocolVersion 必须是正整数",
    );
  }
  assertFieldList(schema.bridgeFields, "schema.bridgeFields");
  assertFieldList(schema.stateFields, "schema.stateFields");
  assertFieldList(schema.planFields, "schema.planFields");
  assertFieldList(schema.puzzleFields, "schema.puzzleFields");
  assertErrorCodeList(schema.errorCodes, "schema.errorCodes");

  const methods = requireArray(schema.methods, "schema.methods");
  methods.forEach((item, index) => {
    const path = "schema.methods[" + index + "]";
    const method = requireRecord(item, path);
    const name = requireString(method.name, path + ".name");
    if (!METHOD_NAME_RE.test(name)) {
      throw new BridgeProtocolSchemaError(
        path + ".name 必须是 lowerCamelCase: " + name,
      );
    }
    requireString(method.returns, path + ".returns");
    requireString(method.summary, path + ".summary");
    requireBoolean(method.debug, path + ".debug");
    const params = requireList(method.params, path + ".params");
    params.forEach((param, paramIndex) => {
      const paramPath = path + ".params[" + paramIndex + "]";
      const entry = requireRecord(param, paramPath);
      requireString(entry.name, paramPath + ".name");
      requireString(entry.type, paramPath + ".type");
      requireBoolean(entry.optional, paramPath + ".optional");
    });
    requireUniqueNames(
      params.map((param) => (param as Record<string, unknown>).name as string),
      path + ".params",
    );
  });
  requireUniqueNames(
    methods.map((item) => (item as Record<string, unknown>).name as string),
    "schema.methods",
  );

  const bridgeFields = schema.bridgeFields as unknown[];
  const bridgeFieldNames = bridgeFields.map((item) =>
    (item as Record<string, unknown>).name
  );
  if (!bridgeFieldNames.includes("protocolVersion")) {
    throw new BridgeProtocolSchemaError(
      "schema.bridgeFields 必须包含 protocolVersion",
    );
  }
  return value as BridgeProtocolSchema;
}

/** 递归 key 排序后的 canonical JSON（schema hash 的输入）。 */
function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "number":
    case "boolean":
      return JSON.stringify(value);
    case "string":
      return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return "[" + value.map((item) => canonicalJson(item)).join(",") + "]";
  }
  if (isRecord(value)) {
    const keys = Object.keys(value).sort();
    return "{" + keys.map((key) =>
      JSON.stringify(key) + ":" + canonicalJson(value[key])
    ).join(",") + "}";
  }
  throw new BridgeProtocolSchemaError(
    "canonicalJson 不支持的类型: " + typeof value,
  );
}

/**
 * schema 的 canonical JSON 文本
 *
 * 导出脚本把它（去掉末尾换行）打到 stdout，codegen 对这段字节做 sha256，
 * 因此 core 与 tools 的 schema hash 永远相等。
 */
export function canonicalBridgeProtocolSchemaJson(): string {
  return canonicalJson(BRIDGE_PROTOCOL_SCHEMA);
}

/** 协议 schema 的 sha256（带 `sha256:` 前缀），用作生成文件的漂移指纹。 */
export async function bridgeProtocolSchemaHash(): Promise<string> {
  const text = canonicalBridgeProtocolSchemaJson();
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  const hex = Array.from(new Uint8Array(digest)).map((byte) =>
    byte.toString(16).padStart(2, "0")
  ).join("");
  return "sha256:" + hex;
}
