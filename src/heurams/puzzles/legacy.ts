/**
 * legacy `__origin__` 谜题适配器
 *
 * 把当前 typedef 里的经典谜题表（`recognition` / `cloze` / `mcq`）物化成
 * Puzzle IR v1 的 {@link PuzzleDraft}：
 *
 * - 只读 `definition`（已展开的 PuzzleDef），不执行 Lisp、不读 payload；
 * - 随机源由宿主注入，同一随机序列 → 同一题面，保证恢复/重放一致；
 * - 字段缺失或类型错误一律抛 {@link PuzzleError}，不静默产出一个坏题；
 * - `needs` 记录实际读取并校验过的配置字段（路径 `puzzles.<alia>.<field>`），
 *   供缓存、诊断与隐私审查使用。
 *
 * 经典语义来源：`HeurAMS-Classic/src/heurams/kernel/puzzles/*.py`。
 *
 * @module
 */

import type { JsonObject, JsonValue } from "../core/mod.ts";
import {
  type ActionsViewNode,
  type AutoPuzzleGrading,
  type ChoiceOption,
  type ClozeToken,
  DEFAULT_SELF_RATE_OPTIONS,
  type PuzzleDraft,
  PuzzleError,
  type PuzzleNeed,
  type RevealViewNode,
  type SelfRateOption,
  type ViewNode,
} from "./ir.ts";

/** 物化 legacy 谜题的上下文（全部由宿主注入） */
export interface LegacyPuzzleContext {
  /** 已展开的 PuzzleDef（legacy 表，带 `__origin__`） */
  readonly definition: JsonObject;
  /** 已展开的 atom 内容；当前三种题型只读 definition，保留给后续题型 */
  readonly payload: JsonObject;
  /** 随机源（必须注入，禁止全局 Math.random） */
  readonly random: () => number;
  /** 稳定题 id，如 `atom:stage:index` */
  readonly id: string;
  /** 会话 seed（用于日志/快照；内容随机由 random 注入） */
  readonly seed: string;
  /** 谜题别名（轨道 routes 的键，也是 typedef 里的配置键） */
  readonly alia: string;
}

/** 物化结果 */
export interface LegacyPuzzleResult {
  /** 题型=定义里的 `__origin__` */
  readonly kind: string;
  /** 待补 id/seed/needs/capabilities 的 IR 草稿 */
  readonly draft: PuzzleDraft;
  /** 实际读取并校验过的配置字段（路径 + 原始值） */
  readonly needs: PuzzleNeed[];
}

/** 支持的 legacy 题型（`__origin__` 取值） */
const LEGACY_ORIGINS = ["recognition", "cloze", "mcq"] as const;

/** 选择题选项数（经典实现固定 4 项） */
const MCQ_OPTION_COUNT = 4;

/** 选择题最大题数（经典实现夹紧到 1–5） */
const MCQ_MAX_QUESTIONS = 5;

/** 是否是 legacy 谜题定义：普通对象且 `__origin__` 是字符串 */
export function isLegacyPuzzleDefinition(
  value: JsonValue | undefined,
): value is JsonObject {
  return isPlainObject(value) && typeof value["__origin__"] === "string";
}

/** 把一份 legacy 谜题定义物化成 IR 草稿 */
export function materializeLegacyPuzzle(
  context: LegacyPuzzleContext,
): LegacyPuzzleResult {
  if (!isLegacyPuzzleDefinition(context.definition)) {
    throw new PuzzleError(
      "legacy 谜题定义必须是带字符串 __origin__ 的 JSON 对象",
    );
  }
  const reader = new LegacyFieldReader(context.definition, context.alia);
  const origin = reader.string("__origin__");

  let draft: PuzzleDraft;
  switch (origin) {
    case "recognition":
      draft = materializeRecognition(reader);
      break;
    case "cloze":
      draft = materializeCloze(reader, context.random, context.payload);
      break;
    case "mcq":
      draft = materializeMcq(reader, context.random);
      break;
    default:
      throw new PuzzleError(
        `未知的 legacy 谜题 __origin__: ${origin}（支持 ${
          LEGACY_ORIGINS.join(", ")
        }）`,
      );
  }

  return { kind: origin, draft, needs: reader.needs };
}

// ============================================================================
// 三种题型
// ============================================================================

/** recognition：展示 primary/secondary/top_dim，交给用户自评 */
function materializeRecognition(reader: LegacyFieldReader): PuzzleDraft {
  const primary = reader.string("primary");
  const secondary = reader.lines("secondary");
  const topDim = reader.lines("top_dim");
  const hint = reader.optionalString("__hint__") ?? "";

  const children: ViewNode[] = [
    { type: "heading", text: "识别", level: 2 },
    { type: "text", role: "primary", text: primary },
  ];
  for (const paragraph of secondary) {
    children.push({ type: "text", role: "secondary", text: paragraph });
  }
  if (topDim.length > 0) {
    children.push({ type: "tags", label: "维度", items: [...topDim] });
  }
  children.push({
    type: "text",
    role: "muted",
    text: "先凭记忆回想，再展开提示或笔记确认。",
  });
  if (hint.trim().length > 0) children.push(hintReveal(hint));
  children.push({ type: "divider" });
  children.push({
    type: "self-rate",
    label: "记忆程度",
    options: cloneSelfRateOptions(),
  });

  const data: JsonObject = {
    primary,
    secondary: [...secondary],
    topDim: [...topDim],
  };

  return {
    view: { type: "column", gap: "md", children },
    grading: { mode: "self" },
    data,
  };
}

/** cloze：按 delimiter 分词后随机挖空，自动判分 */
function materializeCloze(
  reader: LegacyFieldReader,
  random: () => number,
  payload: JsonObject,
): PuzzleDraft {
  const text = reader.string("text");
  const delimiter = reader.string("delimiter");
  const minDenominator = reader.integerLike("min_denominator");
  const hint = reader.optionalString("__hint__") ?? "";

  if (delimiter.length === 0) {
    throw new PuzzleError(`${reader.path("delimiter")} 不能为空字符串`);
  }
  if (minDenominator < 1) {
    throw new PuzzleError(
      `${reader.path("min_denominator")} 必须 >= 1，收到 ${minDenominator}`,
    );
  }

  // 经典语义：先按 delimiter 切词并丢掉空串，再决定挖空数
  const words = text.split(delimiter).filter((word) => word.length > 0);
  if (words.length === 0) {
    throw new PuzzleError(`${reader.path("text")} 按分隔符分词后为空`);
  }
  const numBlanks = Math.min(
    Math.max(1, Math.floor(words.length / minDenominator)),
    words.length,
  );
  const blankIndices = new Set(sampleIndices(words.length, numBlanks, random));

  const tokens: ClozeToken[] = [];
  const expected: Record<string, string> = {};
  let blankCount = 0;
  for (const [index, word] of words.entries()) {
    if (!blankIndices.has(index)) {
      tokens.push({ type: "text", text: word });
      continue;
    }
    const id = `blank-${blankCount}`;
    blankCount += 1;
    tokens.push({ type: "blank", id, width: word.length });
    expected[id] = word;
  }

  // 选词填空：正确答案 + 从原文其它词里抽的干扰词，打乱后作为词库。
  // 全挖空时没有其它词，词库就是原文所有词（仍然只能点击选择）。
  const correctWords = Object.values(expected);
  const distractors = words.filter((word, index) =>
    !blankIndices.has(index) && !correctWords.includes(word)
  );
  const distractorCount = Math.min(
    distractors.length,
    Math.max(2, 6 - correctWords.length),
  );
  const bank = shuffleInPlace(
    [
      ...correctWords,
      ...sampleIndices(distractors.length, distractorCount, random).map(
        (index) => distractors[index],
      ),
    ],
    random,
  );

  const children: ViewNode[] = [
    { type: "heading", text: "选词填空", level: 2 },
    { type: "cloze", tokens, bank, label: "原文", size: "md" },
  ];
  if (hint.trim().length > 0) children.push(hintReveal(hint));
  // 兜底 UX：当所有词都被挖空时，题干没有任何上下文，用户无法作答。
  // 用 payload 的 translation/note 给一个可选「上下文提示」；classic 旧配置
  // （min_denominator=1）或单词条目会命中。提示需要用户主动展开，不直接答题。
  if (blankCount === words.length) {
    const context = payloadContext(payload);
    if (context !== null) {
      reader.recordNeed(context.path, context.value);
      children.push({
        type: "reveal",
        label: "上下文提示",
        open: "manual",
        children: [{ type: "text", role: "hint", text: context.text }],
      });
    }
  }
  children.push(submitActions());

  const grading: AutoPuzzleGrading = {
    mode: "auto",
    expected,
    normalize: ["trim"],
    rating: { correct: 4, wrong: 2 },
  };

  const data: JsonObject = { text, delimiter, minDenominator };
  return {
    view: { type: "column", gap: "md", children },
    grading,
    data,
  };
}

/** 取 payload 里可用的上下文提示（translation 优先，其次 note） */
function payloadContext(
  payload: JsonObject,
): { path: string; value: JsonValue; text: string } | null {
  const translation = payload["translation"];
  if (typeof translation === "string" && translation.trim().length > 0) {
    return {
      path: "payload.translation",
      value: translation,
      text: translation.trim(),
    };
  }
  const note = payload["note"];
  if (typeof note === "string" && note.trim().length > 0) {
    return { path: "payload.note", value: note, text: note.trim() };
  }
  if (Array.isArray(note)) {
    const lines = note.filter((item): item is string =>
      typeof item === "string"
    ).map((item) => item.trim()).filter((item) => item.length > 0);
    if (lines.length > 0) {
      return {
        path: "payload.note",
        value: note,
        text: lines.join("\n"),
      };
    }
  }
  return null;
}

/** mcq：从 mapping 随机抽题，每题 4 个选项（正确 + 干扰池），自动判分 */
function materializeMcq(
  reader: LegacyFieldReader,
  random: () => number,
): PuzzleDraft {
  const entries = reader.mapping("mapping");
  if (entries.length === 0) {
    throw new PuzzleError(`${reader.path("mapping")} 为空，无法出题`);
  }
  const jammer = reader.stringArray("jammer");
  const maxRiddles = reader.integerLike("max_riddles_num");
  const prefix = reader.string("prefix");
  const hint = reader.optionalString("__hint__") ?? "";
  // cngk typedef 里还有 primary（上下文原句）；任务约定未列，按可选增强处理
  const primary = reader.optionalString("primary");

  const questions = buildMcqQuestions(
    reader,
    entries,
    jammer,
    maxRiddles,
    random,
  );

  const headingText = stripTrailingColon(prefix) || "选择正确释义";
  const children: ViewNode[] = [{
    type: "heading",
    text: headingText,
    level: 2,
  }];
  if (primary !== undefined && primary.trim().length > 0) {
    children.push({ type: "text", role: "secondary", text: primary });
  }
  if (hint.trim().length > 0) children.push(hintReveal(hint));
  for (const [index, question] of questions.entries()) {
    children.push({ type: "text", role: "primary", text: question.question });
    children.push({
      type: "choices",
      slot: `q${index}`,
      options: question.options,
    });
  }
  children.push({ type: "divider" });
  children.push(submitActions());

  const expected: Record<string, string> = {};
  const questionData: JsonValue[] = [];
  for (const [index, question] of questions.entries()) {
    expected[`q${index}`] = question.correctOptionId;
    const options: JsonValue[] = question.options.map((option) => ({
      id: option.id,
      label: option.label,
    }));
    questionData.push({
      question: question.question,
      answer: question.answer,
      answerOptionId: question.correctOptionId,
      options,
    });
  }

  const grading: AutoPuzzleGrading = {
    mode: "auto",
    expected,
    rating: { correct: 4, wrong: 2 },
  };
  const data: JsonObject = { questions: questionData };
  return {
    view: { type: "column", gap: "md", children },
    grading,
    data,
  };
}

// ============================================================================
// 选择题生成
// ============================================================================

/** mapping 的一项：问题 → 正确答案 */
type MappingEntry = readonly [question: string, answer: string];

/** 一道已经物化好的选择题 */
interface McqQuestion {
  readonly question: string;
  readonly answer: string;
  readonly correctOptionId: string;
  readonly options: ChoiceOption[];
}

/** 抽题并为每题生成 4 个选项 */
function buildMcqQuestions(
  reader: LegacyFieldReader,
  entries: readonly MappingEntry[],
  jammer: readonly string[],
  maxRiddles: number,
  random: () => number,
): McqQuestion[] {
  // 经典语义：题数 = min(clamp(max_riddles_num, 1, 5), mapping 条目数)
  const limit = Math.min(
    Math.max(1, Math.min(MCQ_MAX_QUESTIONS, maxRiddles)),
    entries.length,
  );
  // 干扰池 = 传入的 jammer + 所有正确答案，按出现顺序去重
  const pool = dedupe([
    ...jammer,
    ...entries.map(([, answer]) => answer),
  ]).filter((label) => label.length > 0);

  const selected = sampleIndices(entries.length, limit, random).map((index) =>
    entries[index]
  );
  const questions: McqQuestion[] = [];
  for (const [index, [question, answer]] of selected.entries()) {
    const distractors = pickDistractors(reader, answer, pool, index, random);
    const labels = shuffleInPlace([answer, ...distractors], random);
    const options: ChoiceOption[] = labels.map((label, optionIndex) => ({
      id: `q${index}-opt-${optionIndex}`,
      label,
    }));
    const correctOption = options.find((option) => option.label === answer);
    if (correctOption === undefined) {
      throw new PuzzleError(
        `${reader.path("mapping")}[${JSON.stringify(question)}] 生成选项失败`,
      );
    }
    questions.push({
      question,
      answer,
      correctOptionId: correctOption.id,
      options,
    });
  }
  return questions;
}

/** 从干扰池挑 3 个干扰项；池不足时按经典语义重复填充 */
function pickDistractors(
  reader: LegacyFieldReader,
  correctAnswer: string,
  pool: readonly string[],
  questionIndex: number,
  random: () => number,
): string[] {
  const available = pool.filter((label) => label !== correctAnswer);
  if (available.length === 0) {
    throw new PuzzleError(
      `无法为第 ${questionIndex + 1} 题生成干扰项：${
        reader.path("mapping")
      } 与 ${reader.path("jammer")} 中没有可用干扰项`,
    );
  }

  const picked: string[] = [];
  const needed = MCQ_OPTION_COUNT - 1;
  if (available.length >= needed) {
    for (const index of sampleIndices(available.length, needed, random)) {
      picked.push(available[index]);
    }
  } else {
    for (let slot = 0; slot < needed; slot += 1) {
      picked.push(available[randomIndex(random, available.length)]);
    }
  }
  return picked;
}

// ============================================================================
// 视图小工具
// ============================================================================

/** 可折叠提示区 */
function hintReveal(hint: string): RevealViewNode {
  return {
    type: "reveal",
    label: "提示",
    open: "manual",
    children: [{ type: "text", role: "hint", text: hint }],
  };
}

/** 提交/重置操作区 */
function submitActions(): ActionsViewNode {
  return {
    type: "actions",
    children: [
      { type: "button", action: "submit", label: "提交", tone: "primary" },
      { type: "button", action: "reset", label: "重置", tone: "neutral" },
    ],
  };
}

/** 克隆默认自评选项，避免多个实例共享同一份可变数组 */
function cloneSelfRateOptions(): SelfRateOption[] {
  return DEFAULT_SELF_RATE_OPTIONS.map((option) => ({ ...option }));
}

/** 去掉 prefix 末尾的冒号，作为标题更自然（"选择正确项: " → "选择正确项"） */
function stripTrailingColon(text: string): string {
  return text.trim().replace(/[:：]\s*$/, "").trim();
}

// ============================================================================
// 通用工具
// ============================================================================

/** 把展开后的任意 JSON 值拍平成可显示的文本行 */
function flattenTextLines(value: JsonValue): string[] {
  if (typeof value === "string") {
    return value.length === 0 ? [] : [value];
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return [String(value)];
  }
  if (Array.isArray(value)) {
    return value.flatMap((item) => flattenTextLines(item));
  }
  if (typeof value === "object" && value !== null) {
    const lines: string[] = [];
    for (const [key, item] of Object.entries(value)) {
      if (typeof item === "string" && item.length > 0) {
        lines.push(`${key}: ${item}`);
      } else {
        lines.push(...flattenTextLines(item));
      }
    }
    return lines;
  }
  return [];
}

/** 定义字段读取器：统一校验类型，并把读到的字段记进 needs */
class LegacyFieldReader {
  readonly #definition: JsonObject;
  readonly #alia: string;
  readonly #needs: PuzzleNeed[] = [];

  constructor(definition: JsonObject, alia: string) {
    this.#definition = definition;
    this.#alia = alia;
  }

  /** 已读取并校验的字段（按读取顺序） */
  get needs(): PuzzleNeed[] {
    return this.#needs;
  }

  /** 记录一个非 definition 来源的依赖（如 payload.translation） */
  recordNeed(path: string, value: JsonValue): void {
    this.#needs.push({ path, value });
  }

  /** 字段的诊断路径，如 `puzzles.FillBlank.text` */
  path(field: string): string {
    return `puzzles.${this.#alia}.${field}`;
  }

  /** 必填字符串 */
  string(field: string): string {
    const { path, value } = this.#field(field);
    if (typeof value !== "string") {
      throw new PuzzleError(`${path} 必须是字符串`);
    }
    this.#accept(path, value);
    return value;
  }

  /** 可选字符串：缺失返回 undefined，存在则必须是字符串 */
  optionalString(field: string): string | undefined {
    if (!Object.hasOwn(this.#definition, field)) return undefined;
    return this.string(field);
  }

  /**
   * 必填文本行数组：兼容经典展开后混入的数组/字典
   *
   * cngk 的 Recognition.secondary 会被模板展开成 ["陆游"] 或
   * { "临安": "南宋都城" }，经典 UI 会逐项显示，这里统一拍平成文本行。
   */
  lines(field: string): string[] {
    const { path, value } = this.#field(field);
    if (!Array.isArray(value)) {
      throw new PuzzleError(`${path} 必须是数组`);
    }
    this.#accept(path, value);
    return flattenTextLines(value);
  }

  /** 必填字符串数组（可为空数组） */
  stringArray(field: string): string[] {
    const { path, value } = this.#field(field);
    if (!Array.isArray(value)) {
      throw new PuzzleError(`${path} 必须是字符串数组`);
    }
    const items: string[] = [];
    for (const [index, item] of value.entries()) {
      if (typeof item !== "string") {
        throw new PuzzleError(`${path}[${index}] 必须是字符串`);
      }
      items.push(item);
    }
    this.#accept(path, value);
    return items;
  }

  /** 数字字段；兼容经典数据里的数字字符串（trim 后 Number 转换） */
  integerLike(field: string): number {
    const { path, value } = this.#field(field);
    const numeric = typeof value === "number"
      ? value
      : typeof value === "string" && value.trim().length > 0
      ? Number(value.trim())
      : Number.NaN;
    if (!Number.isFinite(numeric)) {
      throw new PuzzleError(
        `${path} 必须是数字（兼容数字字符串），收到: ${JSON.stringify(value)}`,
      );
    }
    this.#accept(path, value);
    // 经典实现用 int() 截断
    return Math.trunc(numeric);
  }

  /** 必填的 问题→答案 映射（值为非空字符串） */
  mapping(field: string): readonly MappingEntry[] {
    const { path, value } = this.#field(field);
    if (!isPlainObject(value)) {
      throw new PuzzleError(`${path} 必须是对象（问题 → 答案）`);
    }
    const entries: MappingEntry[] = [];
    for (const [question, answer] of Object.entries(value)) {
      if (question.trim().length === 0) {
        throw new PuzzleError(`${path} 的问题键不能为空`);
      }
      if (typeof answer !== "string" || answer.trim().length === 0) {
        throw new PuzzleError(
          `${path}[${JSON.stringify(question)}] 必须是非空字符串答案`,
        );
      }
      entries.push([question, answer]);
    }
    this.#accept(path, value);
    return entries;
  }

  /** 取一个字段；缺失直接报错 */
  #field(field: string): { path: string; value: JsonValue } {
    const path = this.path(field);
    const value = Object.hasOwn(this.#definition, field)
      ? this.#definition[field]
      : undefined;
    if (value === undefined) {
      throw new PuzzleError(`缺少谜题配置字段: ${path}`);
    }
    return { path, value };
  }

  /** 记录一个成功读取的字段 */
  #accept(path: string, value: JsonValue): void {
    this.#needs.push({ path, value });
  }
}

/** [0, length) 的随机下标；注入的 random 越界时夹紧，保证产物稳定 */
function randomIndex(random: () => number, length: number): number {
  if (length <= 0) return 0;
  const value = random();
  if (!Number.isFinite(value)) return 0;
  const clamped = Math.min(Math.max(value, 0), 1 - Number.EPSILON);
  return Math.min(length - 1, Math.floor(clamped * length));
}

/** 从 [0, count) 中不重复地随机取 take 个下标（部分 Fisher-Yates） */
function sampleIndices(
  count: number,
  take: number,
  random: () => number,
): number[] {
  const indices = Array.from({ length: count }, (_, index) => index);
  const size = Math.min(take, count);
  for (let position = 0; position < size; position += 1) {
    const candidate = position + randomIndex(random, count - position);
    const temp = indices[position];
    indices[position] = indices[candidate];
    indices[candidate] = temp;
  }
  return indices.slice(0, size);
}

/** 原地 Fisher-Yates 洗牌（随机源注入） */
function shuffleInPlace<T>(items: T[], random: () => number): T[] {
  for (let position = items.length - 1; position > 0; position -= 1) {
    const candidate = randomIndex(random, position + 1);
    const temp = items[position];
    items[position] = items[candidate];
    items[candidate] = temp;
  }
  return items;
}

/** 按出现顺序去重 */
function dedupe(labels: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const label of labels) {
    if (seen.has(label)) continue;
    seen.add(label);
    result.push(label);
  }
  return result;
}

/** 是否是普通 JSON 对象（排除数组 / null） */
function isPlainObject(value: JsonValue | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
