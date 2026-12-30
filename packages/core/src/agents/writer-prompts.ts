import type { BookConfig } from "../models/book.js";
import type { BookRules } from "../models/book-rules.js";
import type { LengthSpec } from "../models/length-governance.js";
import { buildLengthSpec } from "../utils/length-metrics.js";

/** Writer protocol. Narrative craft comes from the active long-writing Skill. */
export function buildWriterSystemPrompt(
  book: BookConfig,
  bookRules: BookRules | null,
  bookRulesBody: string,
  styleGuide: string,
  languageOverride?: "zh" | "en",
  lengthSpec?: LengthSpec,
): string {
  const language = languageOverride ?? book.language;
  const resolvedLength = lengthSpec ?? buildLengthSpec(book.chapterWordCount, language);
  const sections = language === "en"
    ? [
        `Write one chapter for the active ${book.genre} Work on ${book.platform} using the activated professional Skills.`,
        governedContract("en"),
        lengthContract(resolvedLength, "en"),
        genreLockContract(bookRules, "en"),
        narrativePersonContract(bookRules, "en"),
        protagonistContract(bookRules, "en"),
        prohibitionsContract(bookRules, "en"),
        fanficAndDeviationsContract(bookRules, "en"),
        authorityBlock("Book rules", bookRulesBody),
        authorityBlock("Style guide", styleGuide),
      ]
    : [
        `按已激活的专业 Skill 为当前${book.genre}作品写一章。平台：${book.platform}。`,
        governedContract("zh"),
        lengthContract(resolvedLength, "zh"),
        genreLockContract(bookRules, "zh"),
        narrativePersonContract(bookRules, "zh"),
        protagonistContract(bookRules, "zh"),
        prohibitionsContract(bookRules, "zh"),
        fanficAndDeviationsContract(bookRules, "zh"),
        authorityBlock("本书规则", bookRulesBody),
        authorityBlock("文风指南", styleGuide),
      ];
  return sections.filter(Boolean).join("\n\n");
}

function governedContract(language: "zh" | "en"): string {
  return language === "en"
    ? `## Authority
The current user instruction and chapter memo govern this chapter. Established facts, explicit prohibitions, selected context, and real hook ids remain binding. The outline is a fallback only when it does not conflict with higher authority. Satisfy every populated memo requirement in the prose; do not duplicate or rename an existing narrative promise.`
    : `## 权威顺序
当前用户指令和 chapter memo 决定本章任务；既成事实、显式禁令、已选上下文和真实 hook id 必须保留。卷纲仅在无冲突时作为兜底。memo 已填写的每项要求都要在正文落地，不要为同一承诺重复开 hook，也不要改名既有叙事承诺。`;
}

function lengthContract(spec: LengthSpec, language: "zh" | "en"): string {
  return language === "en"
    ? `## Length\nUser target: ${spec.target} words. Preserve scene completeness instead of padding or cutting mechanically.`
    : `## 字数\n用户目标：${spec.target} 字。保持场景完整，不要机械注水或裁切。`;
}

function genreLockContract(bookRules: BookRules | null, language: "zh" | "en"): string {
  const lock = bookRules?.genreLock;
  if (!lock) return "";
  const separator = language === "en" ? "; " : "；";
  const forbidden = lock.forbidden.join(separator);
  if (language === "en") {
    return `## Genre lock\nPrimary genre: ${lock.primary}\nForbidden tropes/genres: ${forbidden || "(none)"}`;
  }
  return `## 题材锁定\n主题材：${lock.primary}\n禁止偏移/禁忌元素：${forbidden || "（无）"}`;
}

function narrativePersonContract(bookRules: BookRules | null, language: "zh" | "en"): string {
  const person = bookRules?.narrativePerson;
  if (!person) return "";
  if (language === "en") return `## Narrative person\n${person}; this durable constraint overrides model defaults.`;
  return `## 叙事人称\n${person}；该持久约束优先于模型默认。`;
}

function protagonistContract(bookRules: BookRules | null, language: "zh" | "en"): string {
  const protagonist = bookRules?.protagonist;
  if (!protagonist) return "";
  const separator = language === "en" ? ", " : "、";
  const locks = protagonist.personalityLock.join(separator);
  const boundaries = protagonist.behavioralConstraints.join(language === "en" ? "; " : "；");
  return language === "en"
    ? `## Protagonist authority\nName: ${protagonist.name}\nPersonality: ${locks || "(none)"}\nBehavioral constraints: ${boundaries || "(none)"}`
    : `## 主角权威\n名字：${protagonist.name}\n性格锁：${locks || "（无）"}\n行为约束：${boundaries || "（无）"}`;
}

function prohibitionsContract(bookRules: BookRules | null, language: "zh" | "en"): string {
  if (!bookRules || bookRules.prohibitions.length === 0) return "";
  const prohibitions = bookRules.prohibitions.join(language === "en" ? "; " : "；");
  return language === "en"
    ? `## Book prohibitions\n${prohibitions}`
    : `## 本书禁忌\n${prohibitions}`;
}

function fanficAndDeviationsContract(bookRules: BookRules | null, language: "zh" | "en"): string {
  if (!bookRules) return "";
  const hasFanficMode = Boolean(bookRules.fanficMode);
  const hasDeviations = bookRules.allowedDeviations.length > 0;
  if (!hasFanficMode && !hasDeviations) return "";
  const separator = language === "en" ? "; " : "；";
  const lines: string[] = [];
  if (language === "en") {
    lines.push("## Canon & deviation boundaries");
    if (bookRules.fanficMode) lines.push(`Fanfic mode: ${bookRules.fanficMode}`);
    if (hasDeviations) lines.push(`Allowed deviations: ${bookRules.allowedDeviations.join(separator)}`);
  } else {
    lines.push("## 正典与允许偏离边界");
    if (bookRules.fanficMode) lines.push(`同人模式：${bookRules.fanficMode}`);
    if (hasDeviations) lines.push(`允许偏离项：${bookRules.allowedDeviations.join(separator)}`);
  }
  return lines.join("\n");
}

function authorityBlock(title: string, body: string | undefined): string {
  const trimmed = body?.trim();
  if (!trimmed) return "";
  return `## ${title}\n${trimmed}`;
}
