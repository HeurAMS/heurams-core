/**
 * cloze 词库（`cloze.bank`）的跨前端共享语义
 *
 * 产品决定（`PUZZLE_MATERIALIZER_VERSION = 2` 起，完整说明见 `ir.ts`）：
 *
 * - **单空 cloze 没有词库**：bank 只在 >= 2 个空位时生成，前端对单空题一律
 *   回退文本输入（否则唯一候选就是答案，点即答对）；
 * - **bank 是答案词的多重集合**：每个空位恰好一个词，重复答案会出现多次；
 *   它不包含干扰词，也不是"任选一个"的独立选项集；
 * - **占用按值的使用次数判定**：某个词还能否被选，取决于
 *   "该值已填入的次数 < 词库中该值出现的次数"，而不是记住"哪个 bank 下标被用了"。
 *   这样两个同答案的空位可以共用一个值的两个副本，也不会因为前端把词库去重
 *   而卡死（这是旧前端按 bank 下标判占用的已知问题）。
 *
 * TUI（`puzzles/tui/`）与 Web（`web/`）参考渲染器都只调用本文件，保证
 * 两端对"哪些词可选 / 点一下填哪个空 / 怎么清空"的行为完全一致。
 *
 * @module
 */

import { CLOZE_BANK_MIN_BLANKS, type ClozeViewNode } from "./ir.ts";

/** 一个多空 cloze 的词库点选布局 */
export interface ClozeBankLayout {
  /** 空位 id（视图遍历顺序 = 从前往后） */
  readonly blankSlots: readonly string[];
  /** 词库（答案词多重集合；顺序已由物化器确定性打乱） */
  readonly bank: readonly string[];
}

/** 空位 → 当前填入的值（未填可缺省或为空串） */
export type ClozeBankAnswers = Readonly<Record<string, string | undefined>>;

/** 词库里的一个可选值（同值只列一次，total 是它的副本数） */
export interface ClozeBankChoice {
  readonly word: string;
  /** 词库中该值的总次数（>= 1；重复答案 > 1） */
  readonly total: number;
}

/**
 * 从 cloze 视图节点提取词库点选布局
 *
 * 返回 `null` 表示该节点**不应该**走点选：没有 bank、或空位少于
 * {@link CLOZE_BANK_MIN_BLANKS}（单空题泄题）。调用方应回退文本输入。
 */
export function clozeBankLayout(node: ClozeViewNode): ClozeBankLayout | null {
  const bank = node.bank;
  if (bank === undefined || bank.length < CLOZE_BANK_MIN_BLANKS) return null;
  const blankSlots: string[] = [];
  for (const token of node.tokens) {
    if (token.type === "blank") blankSlots.push(token.id);
  }
  if (blankSlots.length < CLOZE_BANK_MIN_BLANKS) return null;
  // 契约要求每个空位恰好一个词；旧 IR / 宿主自造 IR 若把重复词去重了，
  // 点选会填不满（历史卡死 bug），这里直接判为"不可点选"回退文本输入。
  if (bank.length !== blankSlots.length) return null;
  return { blankSlots, bank };
}

/** 已用次数：值 → 已填入该值的空位数（空串不算作答） */
export function bankUsage(
  answers: ClozeBankAnswers,
): Map<string, number> {
  const usage = new Map<string, number>();
  for (const raw of Object.values(answers)) {
    if (raw === undefined || raw === "") continue;
    usage.set(raw, (usage.get(raw) ?? 0) + 1);
  }
  return usage;
}

/** 词库中某个值的总出现次数 */
export function bankWordTotal(
  bank: readonly string[],
  word: string,
): number {
  let total = 0;
  for (const candidate of bank) if (candidate === word) total += 1;
  return total;
}

/** 某个值还能被选择的次数（词库次数 - 已用次数；不会小于 0） */
export function bankWordRemaining(
  bank: readonly string[],
  answers: ClozeBankAnswers,
  word: string,
): number {
  const used = bankUsage(answers).get(word) ?? 0;
  return Math.max(0, bankWordTotal(bank, word) - used);
}

/** 某个值当前是否还能选（还有未使用的副本） */
export function isBankWordAvailable(
  bank: readonly string[],
  answers: ClozeBankAnswers,
  word: string,
): boolean {
  return bankWordRemaining(bank, answers, word) > 0;
}

/**
 * 词库里的可选值列表（按首次出现顺序去重）
 *
 * 前端渲染"可选词"时使用：同值只出现一项，`total` 表示它还能用几次；
 * 具体按份渲染（KiriMemo 风格）还是按值渲染（TUI/Web 参考实现）都行，
 * 可用性判断必须走 {@link bankWordRemaining}。
 */
export function bankWordChoices(
  bank: readonly string[],
): ClozeBankChoice[] {
  const totals = new Map<string, number>();
  for (const word of bank) totals.set(word, (totals.get(word) ?? 0) + 1);
  return [...totals].map(([word, total]) => ({ word, total }));
}

/** 第一个还没有作答的空位（按视图从左到右） */
export function firstEmptyBlankSlot(
  blankSlots: readonly string[],
  answers: ClozeBankAnswers,
): string | undefined {
  for (const slot of blankSlots) {
    const value = answers[slot];
    if (value === undefined || value === "") return slot;
  }
  return undefined;
}

/** 全部空位是否都已作答 */
export function isBankComplete(
  blankSlots: readonly string[],
  answers: ClozeBankAnswers,
): boolean {
  return blankSlots.every((slot) => {
    const value = answers[slot];
    return value !== undefined && value !== "";
  });
}

/**
 * 点选一个词：填入第一个空位
 *
 * 返回**新的** answers 记录（不修改入参）；词不可用（副本用完）或没有空位时
 * 返回 `null`，调用方可据此提示用户。
 */
export function assignBankWord(
  layout: ClozeBankLayout,
  answers: ClozeBankAnswers,
  word: string,
): Record<string, string> | null {
  if (!isBankWordAvailable(layout.bank, answers, word)) return null;
  const slot = firstEmptyBlankSlot(layout.blankSlots, answers);
  if (slot === undefined) return null;
  const next: Record<string, string> = {};
  for (const candidate of layout.blankSlots) {
    const value = answers[candidate];
    if (value !== undefined) next[candidate] = value;
  }
  next[slot] = word;
  return next;
}

/** 清空某个空位；返回新的 answers 记录 */
export function clearBankBlank(
  answers: ClozeBankAnswers,
  slot: string,
): Record<string, string> {
  const next: Record<string, string> = {};
  for (const [key, value] of Object.entries(answers)) {
    if (key === slot || value === undefined) continue;
    next[key] = value;
  }
  return next;
}

/**
 * 清空最后面（视图顺序）一个已填的空位
 *
 * 终端没有"点空位清空"的指针操作，Backspace 用这个可预测的撤销语义；
 * Web 端直接点空位清空（{@link clearBankBlank}）。
 */
export function clearLastFilledBlank(
  blankSlots: readonly string[],
  answers: ClozeBankAnswers,
): Record<string, string> {
  for (let index = blankSlots.length - 1; index >= 0; index -= 1) {
    const slot = blankSlots[index];
    const value = answers[slot];
    if (value !== undefined && value !== "") {
      return clearBankBlank(answers, slot);
    }
  }
  return copyAnswers(blankSlots, answers);
}

/**
 * 构造提交给 core 的 slot → 值映射
 *
 * 所有空位都会出现（未填为空串），保证 `PuzzleInteraction.values` 与
 * grading.expected 的 slot 集合一致。
 */
export function bankAnswerValues(
  blankSlots: readonly string[],
  answers: ClozeBankAnswers,
): Record<string, string> {
  const values: Record<string, string> = {};
  for (const slot of blankSlots) values[slot] = answers[slot] ?? "";
  return values;
}

/** 只保留 blankSlots 里的作答（去掉已不在视图里的 slot） */
function copyAnswers(
  blankSlots: readonly string[],
  answers: ClozeBankAnswers,
): Record<string, string> {
  const next: Record<string, string> = {};
  for (const slot of blankSlots) {
    const value = answers[slot];
    if (value !== undefined && value !== "") next[slot] = value;
  }
  return next;
}
