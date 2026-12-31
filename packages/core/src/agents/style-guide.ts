import type { LLMClient } from "../llm/provider.js";
import { runWorkerAgent } from "../agent/worker-agent.js";
import { prepareWorkerMessages } from "./base.js";
import type { ActivatedSkillGuidance } from "../agent/skill-tool.js";
import { loadAvailableAgentSkills, mergeActivatedSkillGuidance } from "../skills/index.js";

export type StyleGuideMode = "imitation" | "continuation";

export interface StyleSampleChapter {
  readonly number?: number;
  readonly title: string;
  readonly content: string;
}

export interface SampleStyleReferenceResult {
  readonly text: string;
  readonly sampled: boolean;
  readonly sampledChapterNumbers: ReadonlyArray<number>;
  readonly totalChapters: number;
  readonly charCount: number;
}

const DEFAULT_MAX_STYLE_SAMPLE_CHARS = 24_000;

function trimToParagraphBoundary(text: string, maxChars: number, fromEnd = false): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  if (fromEnd) {
    const raw = trimmed.slice(-maxChars);
    const breakIdx = raw.indexOf("\n");
    return (breakIdx > 0 && breakIdx < Math.floor(maxChars * 0.35) ? raw.slice(breakIdx + 1) : raw).trim();
  }
  const raw = trimmed.slice(0, maxChars);
  const breakIdx = raw.lastIndexOf("\n");
  return (breakIdx > Math.floor(maxChars * 0.65) ? raw.slice(0, breakIdx) : raw).trim();
}

function formatChapterBlock(
  chapter: StyleSampleChapter,
  fallbackNumber: number,
  language: "zh" | "en",
  maxChars?: number,
  fromEnd = false,
): string {
  const num = chapter.number ?? fallbackNumber;
  const heading = language === "en"
    ? `### Chapter ${num}: ${chapter.title}`
    : `### 第${num}章 ${chapter.title}`;
  const body = maxChars !== undefined
    ? trimToParagraphBoundary(chapter.content, maxChars, fromEnd)
    : chapter.content.trim();
  return `${heading}\n\n${body}`;
}

/**
 * Deterministically build a bounded, stratified prose sample across opening,
 * midpoint, and pre-continuation tail chapters so style extraction never overflows
 * context on long novels while anchoring heavily on recent voice cadence.
 */
export function sampleStyleReferenceText(input: {
  readonly referenceText?: string;
  readonly chapters?: ReadonlyArray<StyleSampleChapter>;
  readonly maxChars?: number;
  readonly language?: "zh" | "en";
}): SampleStyleReferenceResult {
  const maxChars = Math.max(1_200, input.maxChars ?? DEFAULT_MAX_STYLE_SAMPLE_CHARS);
  const language = input.language ?? "zh";

  if (input.chapters && input.chapters.length > 0) {
    const chapters = input.chapters;
    const totalChapters = chapters.length;
    const fullBlocks = chapters.map((ch, idx) => formatChapterBlock(ch, idx + 1, language));
    const fullText = fullBlocks.join("\n\n---\n\n");
    if (fullText.length <= maxChars) {
      return {
        text: fullText,
        sampled: false,
        sampledChapterNumbers: chapters.map((ch, idx) => ch.number ?? idx + 1),
        totalChapters,
        charCount: fullText.length,
      };
    }

    // Stratified selection: opening (25%), midpoint (25%), pre-continuation tail (50%)
    const openingIdx = [0];
    const midCenter = Math.floor(totalChapters / 2);
    const midpointIdx = totalChapters >= 3 ? [midCenter] : [];
    const tailStart = Math.max(0, totalChapters - 3);
    const tailIdx: number[] = [];
    for (let i = tailStart; i < totalChapters; i++) tailIdx.push(i);

    const used = new Set<number>();
    const pickUnique = (indices: number[]): number[] => {
      const result: number[] = [];
      for (const idx of indices) {
        if (!used.has(idx) && idx >= 0 && idx < totalChapters) {
          used.add(idx);
          result.push(idx);
        }
      }
      return result;
    };

    const chosenTail = pickUnique(tailIdx);
    const chosenOpening = pickUnique(openingIdx);
    const chosenMid = pickUnique(midpointIdx);

    const tailBudget = Math.floor(maxChars * 0.5);
    const openingBudget = Math.floor(maxChars * (chosenMid.length > 0 ? 0.25 : 0.45));
    const midBudget = Math.max(0, maxChars - tailBudget - openingBudget);

    const sections: string[] = [];
    const sampledNumbers: number[] = [];

    if (chosenOpening.length > 0) {
      const perChapter = Math.floor(openingBudget / chosenOpening.length);
      const blocks = chosenOpening.map((idx) => {
        sampledNumbers.push(chapters[idx]!.number ?? idx + 1);
        return formatChapterBlock(chapters[idx]!, idx + 1, language, perChapter, false);
      });
      sections.push([
        language === "en" ? "## Opening Voice Sample" : "## 开篇文风样本",
        ...blocks,
      ].join("\n\n"));
    }

    if (chosenMid.length > 0 && midBudget > 0) {
      const perChapter = Math.floor(midBudget / chosenMid.length);
      const blocks = chosenMid.map((idx) => {
        sampledNumbers.push(chapters[idx]!.number ?? idx + 1);
        return formatChapterBlock(chapters[idx]!, idx + 1, language, perChapter, false);
      });
      sections.push([
        language === "en" ? "## Midpoint Pacing Sample" : "## 中段节奏样本",
        ...blocks,
      ].join("\n\n"));
    }

    if (chosenTail.length > 0) {
      const perChapter = Math.floor(tailBudget / chosenTail.length);
      const blocks = chosenTail.map((idx, pos) => {
        sampledNumbers.push(chapters[idx]!.number ?? idx + 1);
        const keepEnding = pos === chosenTail.length - 1;
        return formatChapterBlock(chapters[idx]!, idx + 1, language, perChapter, keepEnding);
      });
      sections.push([
        language === "en" ? "## Pre-Continuation Tail Sample (Highest Weight)" : "## 续写衔接前段样本（最高权重）",
        ...blocks,
      ].join("\n\n"));
    }

    sampledNumbers.sort((a, b) => a - b);
    const text = sections.join("\n\n---\n\n");
    return {
      text,
      sampled: true,
      sampledChapterNumbers: sampledNumbers,
      totalChapters,
      charCount: text.length,
    };
  }

  const raw = (input.referenceText ?? "").trim();
  if (!raw) {
    return { text: "", sampled: false, sampledChapterNumbers: [], totalChapters: 0, charCount: 0 };
  }
  if (raw.length <= maxChars) {
    return { text: raw, sampled: false, sampledChapterNumbers: [], totalChapters: 0, charCount: raw.length };
  }

  const openingLen = Math.floor(maxChars * 0.25);
  const midLen = Math.floor(maxChars * 0.25);
  const tailLen = maxChars - openingLen - midLen;
  const midStart = Math.max(openingLen, Math.floor((raw.length - midLen) / 2));

  const opening = trimToParagraphBoundary(raw.slice(0, openingLen + 400), openingLen, false);
  const midpoint = trimToParagraphBoundary(raw.slice(midStart, midStart + midLen + 400), midLen, false);
  const tail = trimToParagraphBoundary(raw.slice(-(tailLen + 400)), tailLen, true);

  const text = [
    language === "en" ? "## Opening Sample\n\n" + opening : "## 开篇样本\n\n" + opening,
    language === "en" ? "## Midpoint Sample\n\n" + midpoint : "## 中段样本\n\n" + midpoint,
    language === "en" ? "## Closing / Tail Sample\n\n" + tail : "## 末段样本\n\n" + tail,
  ].join("\n\n---\n\n");

  return {
    text,
    sampled: true,
    sampledChapterNumbers: [],
    totalChapters: 0,
    charCount: text.length,
  };
}

export async function compileStyleGuide(input: {
  readonly client: LLMClient;
  readonly model: string;
  readonly projectRoot: string;
  readonly referenceText?: string;
  readonly chapters?: ReadonlyArray<StyleSampleChapter>;
  readonly sourceName?: string;
  readonly language?: "zh" | "en";
  readonly mode?: StyleGuideMode;
  readonly maxSampleChars?: number;
  readonly activeSkills?: ReadonlyArray<ActivatedSkillGuidance>;
  readonly signal?: AbortSignal;
}): Promise<string> {
  const language = input.language ?? "zh";
  const mode: StyleGuideMode = input.mode ?? "imitation";
  const sampled = sampleStyleReferenceText({
    referenceText: input.referenceText,
    chapters: input.chapters,
    maxChars: input.maxSampleChars,
    language,
  });
  if (!sampled.text) throw new Error("Reference text is required for style extraction.");

  const available = await loadAvailableAgentSkills({ projectRoot: input.projectRoot });
  const requiredSkillIds = mode === "continuation"
    ? ["inkos-long-story-analysis", "inkos-continuation-writing"]
    : ["inkos-long-story-analysis", "inkos-imitation-writing"];
  const skills = requiredSkillIds.map((id) => {
    const skill = available.skills.find((candidate) => candidate.id === id);
    if (!skill) throw new Error(`Style extraction requires unavailable skill: ${id}`);
    return { skill, resources: [] };
  });

  const systemPrompt = mode === "continuation"
    ? (language === "en"
        ? "Compile the source novel samples into an operational Continuation Style & Voice Guide in Markdown. Unlike imitation of a separate original story, direct continuation MUST preserve the author's established voice, narrative distance, sentence/paragraph rhythm, dialogue density, recurring sensory motifs, character speech tics and forms of address, and explicit anti-patterns that would sound generic or off-tone. Include 3–5 short verbatim exemplar snippets from the source as rhythm anchors. Return Markdown only."
        : "把原著样本编译为可直接执行的《原线续写文风与角色声纹指南》（只返回 Markdown）。与仿写原创故事不同，原线续写必须严格延续原作的叙事距离、视角习惯、句长与分段节奏、对白密度、感官意象偏好，以及主要角色的说话口癖、称谓体系与情绪克制尺度，并明确列出“会破坏原著味道的 AI 腔禁区”。在文末保留 3–5 段简短的原著逐字示范句段作为语感锚点。")
    : (language === "en"
        ? "Compile the reference into an evidence-backed operational style guide. Return Markdown only."
        : "把参考文本编译为有证据、可执行的文风指南，只返回 Markdown。");

  const sampleNote = sampled.sampled
    ? (language === "en"
        ? ` (stratified sample from ${sampled.totalChapters || "long"} chapters: ${sampled.sampledChapterNumbers.join(", ") || "opening/mid/tail"})`
        : `（已从${sampled.totalChapters ? `共 ${sampled.totalChapters} 章` : "长文本"}中按开篇/中段/续写前段分层抽样${sampled.sampledChapterNumbers.length > 0 ? `：第 ${sampled.sampledChapterNumbers.join("、")} 章` : ""}）`)
    : "";

  const response = await runWorkerAgent(input.client, input.model, await prepareWorkerMessages({ ...input, activatedSkills: mergeActivatedSkillGuidance(input.activeSkills ?? [], skills) }, [
    {
      role: "system",
      content: systemPrompt,
    },
    {
      role: "user",
      content: language === "en"
        ? `Source: ${input.sourceName?.trim() || "reference"}${sampleNote}\n\n${sampled.text}`
        : `来源：${input.sourceName?.trim() || "参考文本"}${sampleNote}\n\n${sampled.text}`,
    },
  ], undefined, "style-guide"), {

    signal: input.signal,
  });
  const guide = response.content.trim();
  if (!guide) throw new Error("Style extraction returned an empty guide.");
  return guide;
}
