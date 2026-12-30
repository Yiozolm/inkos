import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { HookRecord } from "../models/runtime-state.js";

export interface VerbatimPassageEvidence {
  readonly chapterNumber: number;
  readonly fileName: string;
  readonly paragraphStart: number;
  readonly paragraphEnd: number;
  readonly score: number;
  readonly excerpt: string;
}

export interface HookVerbatimEvidence {
  readonly hookId: string;
  readonly role: "seed" | "latest";
  readonly chapterNumber: number;
  readonly fileName: string;
  readonly paragraphStart: number;
  readonly paragraphEnd: number;
  readonly score: number;
  readonly excerpt: string;
}

const DEFAULT_MAX_PASSAGE_CHARS = 420;
const DEFAULT_MAX_EVIDENCE_HOOKS = 6;

const EN_STOPWORDS = new Set([
  "the", "and", "for", "that", "with", "from", "this", "into", "will", "have", "has",
  "had", "are", "was", "were", "not", "but", "she", "her", "his", "him", "they", "them",
  "their", "chapter", "hook", "open", "progressing", "resolved", "deferred", "later",
]);

const ZH_STOPWORDS = new Set([
  "一个", "没有", "不是", "还是", "已经", "可以", "自己", "知道", "因为", "所以",
  "如果", "以后", "之前", "之后", "后来", "现在", "当时", "这里", "那里", "什么",
  "怎么", "一样", "一直", "只是", "就是", "可是", "但是", "虽然", "以及", "关于",
  "第一", "第二", "第三", "第四", "第五", "推进", "回收", "伏笔", "状态", "人物",
  "物件", "危机", "诺言", "预言", "名字", "前后", "左右", "其中", "作为", "成为",
]);

interface WeightedTerm {
  readonly text: string;
  readonly weight: number;
}

function stripFrontmatterAndTitle(markdown: string): string {
  return markdown
    .replace(/^---[\s\S]*?---\s*/u, "")
    .replace(/^\s*#\s+.*$/mu, "")
    .trim();
}

function splitParagraphs(markdown: string): string[] {
  const body = stripFrontmatterAndTitle(markdown);
  if (!body) return [];
  return body
    .split(/\r?\n\s*\r?\n/u)
    .map((para) => para.replace(/\r?\n/gu, " ").trim())
    .filter((para) => para.length > 0 && !/^[※*—–\-=~·\s]+$/u.test(para));
}

function extractWeightedTerms(queryTexts: ReadonlyArray<string>): WeightedTerm[] {
  const joined = queryTexts.filter(Boolean).join("\n");
  if (!joined.trim()) return [];
  const weights = new Map<string, number>();
  const add = (raw: string, weight: number) => {
    const term = raw.trim();
    if (!term) return;
    const existing = weights.get(term) ?? 0;
    if (weight > existing) weights.set(term, weight);
  };

  // Quoted strings carry the highest anchor precision (e.g. “保定商户”, 《秘阁书目》).
  for (const match of joined.matchAll(/[“「《"]([^”」》"]{2,16})[”」》"]/gu)) {
    const phrase = match[1]!.trim();
    if (phrase.length >= 2) add(phrase, 8);
  }

  // English / alphanumeric terms.
  for (const match of joined.toLowerCase().matchAll(/[a-z0-9]{3,}/gu)) {
    const word = match[0];
    if (!EN_STOPWORDS.has(word) && !/^\d+$/u.test(word)) {
      add(word, 4);
    }
  }

  // Remove structural chapter labels like "第170章" before extracting Chinese n-grams.
  const cleanedZh = joined.replace(/第\s*\d+\s*章/gu, " ");
  for (const segmentMatch of cleanedZh.matchAll(/[\u4e00-\u9fff]{2,}/gu)) {
    const seg = segmentMatch[0];
    if (seg.length <= 4 && !ZH_STOPWORDS.has(seg)) {
      add(seg, seg.length >= 3 ? 5 : 3);
    }
    // Emit sliding 2-char and 3-char windows for robust Chinese matching without an external segmenter.
    for (let i = 0; i <= seg.length - 2; i += 1) {
      const bi = seg.slice(i, i + 2);
      if (!ZH_STOPWORDS.has(bi)) add(bi, 2);
      if (i <= seg.length - 3) {
        const tri = seg.slice(i, i + 3);
        if (!ZH_STOPWORDS.has(tri)) add(tri, 4);
      }
    }
  }

  return [...weights.entries()]
    .map(([text, weight]) => ({ text, weight }))
    .sort((a, b) => b.weight - a.weight || b.text.length - a.text.length)
    .slice(0, 64);
}

function scoreParagraphsWithIdf(
  paragraphs: ReadonlyArray<string>,
  terms: ReadonlyArray<WeightedTerm>,
): Array<{ readonly score: number; readonly matchedTerms: number }> {
  if (terms.length === 0 || paragraphs.length === 0) {
    return paragraphs.map(() => ({ score: 0, matchedTerms: 0 }));
  }
  const lowers = paragraphs.map((para) => para.toLowerCase());
  const docFreq = terms.map((term) => {
    let count = 0;
    for (const lower of lowers) {
      if (lower.includes(term.text)) count += 1;
    }
    return count;
  });
  // Downweight ubiquitous chapter-wide terms (such as protagonist names appearing in >40% of paragraphs)
  // so rare hook-specific anchors (e.g. objects, tokens, quoted phrases) dominate ranking.
  const effectiveWeights = terms.map((term, idx) => {
    const df = docFreq[idx]!;
    if (df === 0) return 0;
    const ratio = df / paragraphs.length;
    if (paragraphs.length >= 6 && ratio > 0.4) return term.weight * 0.25;
    if (paragraphs.length >= 6 && ratio > 0.2) return term.weight * 0.6;
    return term.weight;
  });

  return lowers.map((lower) => {
    let score = 0;
    let matchedTerms = 0;
    for (let i = 0; i < terms.length; i += 1) {
      const weight = effectiveWeights[i]!;
      if (weight > 0 && lower.includes(terms[i]!.text)) {
        score += weight;
        matchedTerms += 1;
      }
    }
    return { score: Number(score.toFixed(2)), matchedTerms };
  });
}

function clampExcerpt(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

async function findChapterMarkdownFile(
  bookDir: string,
  chapterNumber: number,
): Promise<{ readonly fileName: string; readonly fullPath: string } | null> {
  if (!Number.isInteger(chapterNumber) || chapterNumber < 1) return null;
  const chaptersDir = join(bookDir, "chapters");
  const padded = String(chapterNumber).padStart(4, "0");
  let files: string[];
  try {
    files = await readdir(chaptersDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const match = files
    .filter((file) => file.endsWith(".md") && (file.startsWith(`${padded}_`) || file === `${padded}.md`))
    .sort()[0];
  if (!match) return null;
  return { fileName: match, fullPath: join(chaptersDir, match) };
}

export async function extractAdjacentProseEvidence(params: {
  readonly bookDir: string;
  readonly chapterNumber: number;
  readonly queryTexts: ReadonlyArray<string>;
  readonly maxChars?: number;
}): Promise<VerbatimPassageEvidence | null> {
  const located = await findChapterMarkdownFile(params.bookDir, params.chapterNumber);
  if (!located) return null;

  let content: string;
  try {
    content = await readFile(located.fullPath, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }

  const paragraphs = splitParagraphs(content);
  if (paragraphs.length === 0) return null;

  const terms = extractWeightedTerms(params.queryTexts);
  if (terms.length === 0) return null;

  const scored = scoreParagraphsWithIdf(paragraphs, terms);
  const scores = scored.map((entry) => entry.score);
  let bestIdx = -1;
  let bestScore = 0;
  let bestMatched = 0;
  for (let i = 0; i < scored.length; i += 1) {
    if (scored[i]!.score > bestScore) {
      bestScore = scored[i]!.score;
      bestMatched = scored[i]!.matchedTerms;
      bestIdx = i;
    }
  }
  // Require a credible match (>= 2 distinct terms or >= 6 weighted score) so unrelated chapters return null instead of noise.
  if (bestIdx < 0 || bestScore < 4 || (bestScore < 6 && bestMatched < 2)) return null;

  const maxChars = Math.max(120, params.maxChars ?? DEFAULT_MAX_PASSAGE_CHARS);
  let startIdx = bestIdx;
  let endIdx = bestIdx;
  let combined = paragraphs[bestIdx]!;

  // Expand by 1 adjacent paragraph if budget allows (preferring the higher-scoring neighbor).
  const prevScore = bestIdx > 0 ? scores[bestIdx - 1]! : -1;
  const nextScore = bestIdx + 1 < paragraphs.length ? scores[bestIdx + 1]! : -1;
  const neighborOrder = nextScore >= prevScore
    ? [bestIdx + 1, bestIdx - 1]
    : [bestIdx - 1, bestIdx + 1];

  for (const neighborIdx of neighborOrder) {
    if (neighborIdx < 0 || neighborIdx >= paragraphs.length) continue;
    const candidate = neighborIdx < startIdx
      ? `${paragraphs[neighborIdx]!}\n${combined}`
      : `${combined}\n${paragraphs[neighborIdx]!}`;
    if (candidate.length <= maxChars) {
      combined = candidate;
      startIdx = Math.min(startIdx, neighborIdx);
      endIdx = Math.max(endIdx, neighborIdx);
      break;
    }
  }

  return {
    chapterNumber: params.chapterNumber,
    fileName: located.fileName,
    paragraphStart: startIdx + 1,
    paragraphEnd: endIdx + 1,
    score: bestScore,
    excerpt: clampExcerpt(combined, maxChars),
  };
}

export async function collectHookVerbatimEvidence(params: {
  readonly bookDir: string;
  readonly hooks: ReadonlyArray<HookRecord>;
  readonly hookIds?: ReadonlyArray<string>;
  readonly maxHooks?: number;
  readonly maxCharsPerPassage?: number;
  readonly includeLatestTurn?: boolean;
}): Promise<HookVerbatimEvidence[]> {
  const requestedSet = params.hookIds?.length
    ? new Set(params.hookIds.map((id) => id.trim()).filter(Boolean))
    : null;
  const maxHooks = Math.max(1, params.maxHooks ?? DEFAULT_MAX_EVIDENCE_HOOKS);
  const selectedHooks = (
    requestedSet
      ? params.hooks.filter((hook) => requestedSet.has(hook.hookId))
      : params.hooks
          .filter((hook) => hook.status !== "resolved" && hook.status !== "superseded" && hook.startChapter >= 1)
          .sort((a, b) => b.lastAdvancedChapter - a.lastAdvancedChapter || a.startChapter - b.startChapter)
  ).slice(0, maxHooks);

  const results: HookVerbatimEvidence[] = [];
  for (const hook of selectedHooks) {
    const queryTexts = [hook.type, hook.notes, hook.expectedPayoff];
    if (hook.startChapter >= 1) {
      const seed = await extractAdjacentProseEvidence({
        bookDir: params.bookDir,
        chapterNumber: hook.startChapter,
        queryTexts,
        maxChars: params.maxCharsPerPassage,
      });
      if (seed) {
        results.push({
          hookId: hook.hookId,
          role: "seed",
          ...seed,
        });
      }
    }
    if (
      params.includeLatestTurn !== false
      && hook.lastAdvancedChapter >= 1
      && hook.lastAdvancedChapter !== hook.startChapter
    ) {
      const latest = await extractAdjacentProseEvidence({
        bookDir: params.bookDir,
        chapterNumber: hook.lastAdvancedChapter,
        queryTexts: [hook.notes, hook.type],
        maxChars: params.maxCharsPerPassage,
      });
      if (latest) {
        results.push({
          hookId: hook.hookId,
          role: "latest",
          ...latest,
        });
      }
    }
  }
  return results;
}
