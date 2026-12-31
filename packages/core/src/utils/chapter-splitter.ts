export interface SplitChapter {
  readonly title: string;
  readonly content: string;
}

export interface SplitChaptersOptions {
  readonly pattern?: string;
  readonly includePreamble?: boolean;
  /** 1-based inclusive start chapter index to keep (default: 1). */
  readonly fromChapter?: number;
  /** 1-based inclusive cutoff chapter index to keep (e.g. truncate before a dropped ending). */
  readonly maxChapter?: number;
}

export interface SplitChaptersDetailedResult {
  readonly chapters: ReadonlyArray<SplitChapter>;
  readonly totalDetected: number;
  readonly preamble: string;
  readonly discardedAfterCutoff: ReadonlyArray<SplitChapter>;
  readonly detectedStrategy: "custom-pattern" | "standard-headings" | "numeric-headings" | "none";
}

const VOLUME_OR_SECTION_PREFIX = String.raw`(?:(?:第[零〇○Ｏ０一二三四五六七八九十百千万\d]+卷|卷[零〇○Ｏ０一二三四五六七八九十百千万\d]+|[上下中前后续]卷|正文)\s*[:：·\-—]?\s*)?`;
const NUMBERED_HEADING = new RegExp(
  String.raw`^(#{0,6})\s*(?:[【\[\(（]\s*)?${VOLUME_OR_SECTION_PREFIX}(?:第([零〇○Ｏ０一二三四五六七八九十百千万\d]+)(章|回)(?:(?:\s*[】\]\)）]\s*[:：·\-—]?\s*|\s*[:：·\-—]\s*|\s+)(.*?))?|Chapter\s+(\d+|[IVXLCDM]+)(?:(?:[.:]\s*|\s+)(.*?))?)(?:\s*[】\]\)）])?$`,
  "i",
);
const PROLOGUE_HEADING = /^(#{0,6})\s*(?:[【\[\(（]\s*)?(?:(楔子|序章|序幕|引子|序言)(?:(?:\s*[】\]\)）]\s*[:：·\-—]?\s*|\s*[:：·\-—]\s*|\s+)(.*?))?|(Prologue)(?:(?:\s*[:：·\-—]\s*|\s+)(.*?))?)(?:\s*[】\]\)）])?$/i;
const NUMERIC_HEADING = /^#{0,6}\s*(?:[【\[\(（]\s*)?(0\d{1,3}|[1-9]\d{0,3})(?:\s*[】\]\)）])?\s*(?:[.、:：\-—]|\s+)\s*(\S.{0,48})$/;

function looksLikeProseSentenceTitle(title: string, hasMarkdownHash: boolean): boolean {
  if (!title) return false;
  if (/^[，,。；;！？!?]/.test(title)) return true;
  if (!hasMarkdownHash && /[。！？!?；;]$/.test(title)) return true;
  if (!hasMarkdownHash && title.length > 60) return true;
  return false;
}

/** Numbered document syntax shared by persistence, export and import. */
export function readChapterHeading(line: string): {number:number;title:string;language:'zh'|'en'} | undefined {
  const trimmed = line.trim();
  const match = NUMBERED_HEADING.exec(trimmed);
  if (match) {
    const hasHash = Boolean(match[1]);
    const ordinal = match[2] ?? match[5]!;
    const rawTitle = (match[4] ?? match[6] ?? "").trim();
    if (looksLikeProseSentenceTitle(rawTitle, hasHash)) return undefined;
    let number = Number(ordinal);
    if (!Number.isFinite(number)) {
      if (match[5]) {
        const values: Record<string, number> = { I: 1, V: 5, X: 10, L: 50, C: 100, D: 500, M: 1000 };
        const digits = [...ordinal.toUpperCase()].map((c) => values[c]!);
        number = digits.reduce((sum, value, index) => sum + (value < (digits[index + 1] ?? 0) ? -value : value), 0);
      } else {
        const digits: Record<string, number> = { "零": 0, "〇": 0, "○": 0, "Ｏ": 0, "０": 0, "一": 1, "二": 2, "三": 3, "四": 4, "五": 5, "六": 6, "七": 7, "八": 8, "九": 9 };
        const units: Record<string, number> = { "十": 10, "百": 100, "千": 1000, "万": 10000 };
        let total = 0, section = 0, value = 0;
        for (const character of ordinal) {
          const unit = units[character];
          if (!unit) { value = value * 10 + (digits[character] ?? Number(character)); continue; }
          if (unit === 10000) { total += (section + value || 1) * unit; section = 0; } else section += (value || 1) * unit;
          value = 0;
        }
        number = total + section + value;
      }
    }
    if (!Number.isSafeInteger(number) || number < 0) return undefined;
    return { number, title: rawTitle, language: match[2] ? "zh" : "en" };
  }

  const prologue = PROLOGUE_HEADING.exec(trimmed);
  if (prologue) {
    const hasHash = Boolean(prologue[1]);
    const zhLabel = prologue[2];
    const zhSubtitle = prologue[3]?.trim() ?? "";
    const enLabel = prologue[4];
    const enSubtitle = prologue[5]?.trim() ?? "";
    if (zhLabel) {
      if (looksLikeProseSentenceTitle(zhSubtitle, hasHash)) return undefined;
      return {
        number: 0,
        title: zhSubtitle ? `${zhLabel}：${zhSubtitle}` : zhLabel,
        language: "zh",
      };
    }
    if (enLabel) {
      if (looksLikeProseSentenceTitle(enSubtitle, hasHash)) return undefined;
      return {
        number: 0,
        title: enSubtitle ? `${enLabel}: ${enSubtitle}` : enLabel,
        language: "en",
      };
    }
  }
  return undefined;
}

/**
 * Split a single text file into chapters by matching title lines.
 *
 * Default pattern matches:
 * - "第一章 xxxx" / "第1章 xxxx" / "卷一 第一章 xxxx" / "【第1章】xxxx"
 * - "第一回 xxxx" / "第1回 xxxx"
 * - "楔子" / "序章" / "Prologue"
 * - "# 第1章 xxxx" / "## 第23章 xxxx"
 * - "CHAPTER I." / "CHAPTER II."
 * - Numeric fallback ("001 标题") when no standard heading matches and >=2 ascending chapters exist
 *
 * Each match marks the start of a new chapter. Content between matches
 * belongs to the preceding chapter.
 */
export function splitChapters(
  text: string,
  pattern?: string,
): ReadonlyArray<SplitChapter> {
  return splitChaptersDetailed(text, { pattern }).chapters;
}

export function splitChaptersDetailed(
  text: string,
  options: SplitChaptersOptions = {},
): SplitChaptersDetailedResult {
  const normalizedText = text.replace(/\r\n/g, "\n");
  const lines = normalizedText.split("\n");
  const regex = options.pattern ? new RegExp(options.pattern, "m") : undefined;

  let chapters: Array<{ title: string; startLine: number; number?: number }> = [];
  let detectedStrategy: SplitChaptersDetailedResult["detectedStrategy"] = "none";

  for (let i = 0; i < lines.length; i++) {
    const heading = regex ? undefined : readChapterHeading(lines[i]!);
    const match = regex ? lines[i]!.match(regex) : undefined;
    if (heading || match) {
      const previous = chapters.at(-1);
      // Consecutive aliases of the same numbered heading wrap one chapter.
      // Never discard an empty chapter with a different number or intervening prose.
      if (heading && previous?.number === heading.number && !lines.slice(previous.startLine + 1, i).join("\n").trim()) {
        previous.title ||= heading.title;
        previous.startLine = i;
        continue;
      }
      chapters.push({
        title: heading?.title ?? (match?.[1] ?? match?.[2] ?? "").trim(),
        startLine: i,
        ...(heading ? { number: heading.number } : {}),
      });
    }
  }

  if (chapters.length > 0) {
    detectedStrategy = regex ? "custom-pattern" : "standard-headings";
  } else if (!regex) {
    const numericCandidates: Array<{ title: string; startLine: number; number: number }> = [];
    for (let i = 0; i < lines.length; i++) {
      const m = NUMERIC_HEADING.exec(lines[i]!.trim());
      if (!m) continue;
      const num = Number(m[1]);
      const title = m[2]!.trim();
      if (!Number.isSafeInteger(num) || !title) continue;
      // Avoid matching sentences ending in terminal punctuation as chapter titles.
      if (/[。！？!?；;]$/.test(title)) continue;
      const prev = numericCandidates.at(-1);
      if (prev && num <= prev.number) continue;
      numericCandidates.push({ number: num, title, startLine: i });
    }
    if (numericCandidates.length >= 2) {
      const bodyLengths = numericCandidates.map((cand, idx) => {
        const nextStart = idx + 1 < numericCandidates.length ? numericCandidates[idx + 1]!.startLine : lines.length;
        return lines.slice(cand.startLine + 1, nextStart).join("\n").trim().length;
      });
      const avgBody = bodyLengths.reduce((sum, len) => sum + len, 0) / bodyLengths.length;
      if (avgBody >= 150) {
        chapters = numericCandidates;
        detectedStrategy = "numeric-headings";
      }
    }
  }

  if (chapters.length === 0) {
    return {
      chapters: [],
      totalDetected: 0,
      preamble: normalizedText.trim(),
      discardedAfterCutoff: [],
      detectedStrategy: "none",
    };
  }

  const preamble = lines.slice(0, chapters[0]!.startLine).join("\n").trim();
  const allChapters: SplitChapter[] = [];

  if (options.includePreamble && preamble) {
    const isZh = /[\u4e00-\u9fff]/.test(preamble);
    allChapters.push({
      title: isZh ? "楔子" : "Prologue",
      content: preamble,
    });
  }

  for (let i = 0; i < chapters.length; i++) {
    const chapter = chapters[i]!;
    const nextStart = i + 1 < chapters.length ? chapters[i + 1]!.startLine : lines.length;
    const contentLines = lines.slice(chapter.startLine + 1, nextStart);
    const content = contentLines.join("\n").trim();

    allChapters.push({
      title: chapter.title || inferFallbackTitle(lines[chapter.startLine] ?? "", i + 1),
      content,
    });
  }

  const startIdx = Math.max(0, (options.fromChapter ?? 1) - 1);
  const endIdx = options.maxChapter !== undefined
    ? Math.max(startIdx, Math.min(allChapters.length, options.maxChapter))
    : allChapters.length;

  return {
    chapters: allChapters.slice(startIdx, endIdx),
    totalDetected: allChapters.length,
    preamble,
    discardedAfterCutoff: endIdx < allChapters.length ? allChapters.slice(endIdx) : [],
    detectedStrategy,
  };
}

function inferFallbackTitle(headingLine: string, chapterNumber: number): string {
  if (/chapter\s+(?:\d+|[ivxlcdm]+)/i.test(headingLine)) {
    return `Chapter ${chapterNumber}`;
  }

  if (/第[零一二三四五六七八九十百千万\d]+回/.test(headingLine)) {
    return `第${chapterNumber}回`;
  }

  return `第${chapterNumber}章`;
}
