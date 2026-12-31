import { mkdir, readFile, readdir, stat, unlink } from "node:fs/promises";
import { basename, join, relative, resolve } from "node:path";
import { BookConfigSchema, PlatformSchema, type BookConfig, type Platform } from "../models/book.js";
import { BookRulesSchema } from "../models/book-rules.js";
import { ChapterMetaSchema, type ChapterMeta } from "../models/chapter.js";
import {
  ChapterSummariesStateSchema,
  ChapterSummaryRowSchema,
  CurrentStateFactSchema,
  CurrentStateStateSchema,
  HookRecordSchema,
  HooksStateSchema,
  RuntimeStateDeltaSchema,
  StateManifestSchema,
  type ChapterSummaryRow,
  type CurrentStateFact,
  type HookRecord,
  type HookUpsertInput,
  type NewHookCandidate,
  type RuntimeStateDelta,
  type StateFactInput,
  type StateFactSelector,
} from "../models/runtime-state.js";
import { analyzeRuntimeStateHealth } from "../state/state-health.js";
import { projectHooksForEpistemicView, type ContextViewMode } from "../state/epistemic-guard.js";
import { collectHookVerbatimEvidence } from "../utils/verbatim-evidence.js";
import { sampleStyleReferenceText, type StyleSampleChapter } from "../agents/style-guide.js";
import { splitChaptersDetailed, type SplitChapter } from "../utils/chapter-splitter.js";
import { loadChaptersFromPath, continuationChapter } from "../agent/chapter-import-source.js";
import { StateManager } from "../state/manager.js";
import {
  buildRuntimeStateArtifacts,
  buildRuntimeStateArtifactsFromSnapshot,
  loadRuntimeStateSnapshot,
  loadRuntimeStateSnapshotAtChapter,
  runtimeProjectionWrites,
  type RuntimeStateArtifacts,
  type RuntimeStateProjection,
} from "../state/runtime-state-store.js";
import {
  renderChapterSummariesProjection,
  renderCurrentStateProjection,
  renderHooksProjection,
} from "../state/state-projections.js";
import type { RuntimeStateSnapshot } from "../state/state-reducer.js";
import { validateRuntimeState } from "../state/state-validator.js";
import {
  archiveChapterVersion,
  listChapterVersions,
  readChapterPlanDocument,
  readChapterUserBrief,
} from "../state/chapter-workspace.js";
import { firstPendingChapterProjection } from "../pipeline/chapter-projection-replay.js";
import { createWorkManifest, listWorkManifests, loadWorkManifest, saveWorkManifest, workDirectory } from "../harness/work-store.js";
import { captureWorkSourceState, changedWorkSourcePaths, syncWorkSourceArtifacts } from "../harness/source-sync.js";
import { assertSafeTruthFileName } from "../harness/tools/longform-edits.js";
import { executeEditTransaction } from "../interaction/edit-controller.js";
import { writeExportArtifact } from "../interaction/export-artifact.js";
import { assertSafeBookId, deriveBookIdFromTitle } from "../utils/book-id.js";
import { renderChapterDocument } from "../utils/chapter-document.js";
import { buildLengthSpec, chapterLengthDelivery, countChapterLength } from "../utils/length-metrics.js";
import { safeChildPath } from "../utils/path-safety.js";
import { toPosixPath } from "../utils/posix-path.js";
import type { AtomicFileWrite } from "../utils/atomic-file-set.js";

const DERIVED_PROJECTION_FILES = new Set([
  "current_state.md",
  "pending_hooks.md",
  "chapter_summaries.md",
]);

const CORE_CANON_FILES = [
  "story/book_rules.md",
  "story/outline/story_frame.md",
  "story/outline/volume_map.md",
  "story/style_guide.md",
  "story/parent_canon.md",
  "story/fanfic_canon.md",
] as const;

export type HostHookUpsertInput = Partial<Omit<HookUpsertInput, "hookId">> & {
  readonly hookId: string;
};

export interface HostStateDeltaInput {
  readonly chapter?: number;
  readonly factOps?: {
    readonly upsert?: ReadonlyArray<StateFactInput>;
    readonly expire?: ReadonlyArray<StateFactSelector>;
  };
  readonly hookOps?: {
    readonly upsert?: ReadonlyArray<HostHookUpsertInput>;
    readonly mention?: ReadonlyArray<string>;
    readonly resolve?: ReadonlyArray<string>;
    readonly defer?: ReadonlyArray<string>;
  };
  readonly newHookCandidates?: ReadonlyArray<NewHookCandidate>;
  readonly chapterSummary?: Partial<ChapterSummaryRow> & {
    readonly title?: string;
    readonly characters?: string;
    readonly events?: string;
    readonly stateChanges?: string;
    readonly hookActivity?: string;
    readonly mood?: string;
    readonly chapterType?: string;
  };
}

export class InkosMcpOperationError extends Error {
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "InkosMcpOperationError";
    this.code = code;
    this.details = details;
  }
}

export async function resolveValidProjectRoot(
  requestedProjectRoot: string | undefined,
  defaultProjectRoot: string,
): Promise<string> {
  const candidate = resolve(requestedProjectRoot?.trim() || defaultProjectRoot);
  let info;
  try {
    info = await stat(candidate);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new InkosMcpOperationError(
        "PROJECT_ROOT_NOT_FOUND",
        `Project root directory does not exist: ${candidate}`,
        { projectRoot: candidate },
      );
    }
    throw error;
  }
  if (!info.isDirectory()) {
    throw new InkosMcpOperationError(
      "PROJECT_ROOT_INVALID",
      `Project root is not a directory: ${candidate}`,
      { projectRoot: candidate },
    );
  }
  return candidate;
}

export async function resolveLongformBookId(
  projectRoot: string,
  requestedBookId?: string,
): Promise<string> {
  const state = new StateManager(projectRoot);
  const books = await state.listBooks();
  if (requestedBookId?.trim()) {
    const bookId = assertSafeBookId(requestedBookId.trim(), "bookId");
    if (!books.includes(bookId)) {
      throw new InkosMcpOperationError(
        "BOOK_NOT_FOUND",
        `Longform book "${bookId}" was not found in ${projectRoot}.`,
        { bookId, availableBooks: books },
      );
    }
    return bookId;
  }
  if (books.length === 1) return books[0]!;
  if (books.length === 0) {
    throw new InkosMcpOperationError(
      "NO_BOOKS_FOUND",
      `No longform books found in ${projectRoot}. Pass projectRoot pointing to your InkOS novel project or create a book first.`,
      { projectRoot },
    );
  }
  throw new InkosMcpOperationError(
    "BOOK_ID_REQUIRED",
    `Multiple books found (${books.join(", ")}). Specify bookId.`,
    { availableBooks: books },
  );
}

async function withBookLock<T>(
  state: StateManager,
  bookId: string,
  task: () => Promise<T>,
): Promise<T> {
  const release = await state.acquireBookLock(bookId);
  try {
    return await task();
  } finally {
    await release();
  }
}

function sanitizeChapterFilename(title: string): string {
  const cleaned = title
    .replace(/[/\\?%*:|"<>]/g, "")
    .replace(/\s+/g, "_")
    .slice(0, 50)
    .trim();
  return cleaned || "chapter";
}

async function findChapterFile(
  bookDir: string,
  chapterNumber: number,
): Promise<{ readonly fileName: string; readonly fullPath: string } | null> {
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

async function listSnapshotChapters(bookDir: string): Promise<number[]> {
  const snapshotsDir = join(bookDir, "story", "snapshots");
  try {
    const entries = await readdir(snapshotsDir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory() && /^\d+$/u.test(entry.name))
      .map((entry) => Number.parseInt(entry.name, 10))
      .filter((num) => Number.isFinite(num))
      .sort((a, b) => a - b);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

async function listSourceFiles(rootDir: string, currentDir = rootDir): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(currentDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const results: string[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (
      entry.name === ".write.lock"
      || entry.name === ".versions"
      || entry.name === ".trash"
      || entry.name === "snapshots"
      || entry.name.endsWith(".db-wal")
      || entry.name.endsWith(".db-shm")
    ) {
      continue;
    }
    const full = join(currentDir, entry.name);
    if (entry.isDirectory()) {
      results.push(...await listSourceFiles(rootDir, full));
    } else if (entry.isFile()) {
      results.push(toPosixPath(relative(rootDir, full)));
    }
  }
  return results;
}

async function readTextIfPresent(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function matchesActiveFact(fact: CurrentStateFact, selector: StateFactSelector): boolean {
  const subject = selector.subject.trim();
  const predicate = selector.predicate.trim();
  const object = selector.object?.trim();
  return fact.subject === subject
    && fact.predicate === predicate
    && (object === undefined || fact.object === object);
}

function candidateActiveFacts(
  activeFacts: ReadonlyArray<CurrentStateFact>,
  selector: StateFactSelector,
): Array<{ readonly subject: string; readonly predicate: string; readonly object: string }> {
  const subject = selector.subject.trim().toLowerCase();
  const predicate = selector.predicate.trim().toLowerCase();
  const object = selector.object?.trim().toLowerCase();
  const scored = activeFacts.map((fact) => {
    const fSubject = fact.subject.toLowerCase();
    const fPredicate = fact.predicate.toLowerCase();
    const fObject = fact.object.toLowerCase();
    let score = 0;
    if (subject && fSubject === subject) score += 6;
    else if (subject && (fSubject.includes(subject) || subject.includes(fSubject))) score += 3;
    if (predicate && fPredicate === predicate) score += 6;
    else if (predicate && (fPredicate.includes(predicate) || predicate.includes(fPredicate))) score += 3;
    if (object && (fObject === object || fObject.includes(object) || object.includes(fObject))) score += 2;
    return { fact: { subject: fact.subject, predicate: fact.predicate, object: fact.object }, score };
  });
  const relevant = scored.filter((item) => item.score > 0).sort((a, b) => b.score - a.score);
  return (relevant.length > 0 ? relevant : scored).slice(0, 12).map((item) => item.fact);
}

function validateExpireSelectors(
  baselineSnapshot: RuntimeStateSnapshot,
  delta: RuntimeStateDelta,
): void {
  const activeFacts = baselineSnapshot.currentState.facts.filter(
    (fact) => fact.validUntilChapter === null || fact.validUntilChapter >= delta.chapter,
  );
  for (const selector of delta.factOps.expire) {
    const matches = activeFacts.filter((fact) => matchesActiveFact(fact, selector));
    if (matches.length === 0) {
      throw new InkosMcpOperationError(
        "STATE_FACT_SELECTOR_UNMATCHED",
        `factOps.expire selector (${selector.subject} / ${selector.predicate}) did not match any active baseline fact at chapter ${delta.chapter}.`,
        {
          chapter: delta.chapter,
          selector: {
            subject: selector.subject.trim(),
            predicate: selector.predicate.trim(),
            ...(selector.object !== undefined ? { object: selector.object.trim() } : {}),
          },
          candidates: candidateActiveFacts(activeFacts, selector),
          instruction: "Copy the exact subject/predicate (and optional object) from candidates or inkos_inspect_state and retry.",
        },
      );
    }
    if (selector.object === undefined && matches.length > 1) {
      throw new InkosMcpOperationError(
        "STATE_FACT_SELECTOR_AMBIGUOUS",
        `factOps.expire selector (${selector.subject} / ${selector.predicate}) matched ${matches.length} active facts at chapter ${delta.chapter}. Supply exact object to expire only the intended fact.`,
        {
          chapter: delta.chapter,
          selector: {
            subject: selector.subject.trim(),
            predicate: selector.predicate.trim(),
          },
          candidates: matches.map((fact) => ({
            subject: fact.subject,
            predicate: fact.predicate,
            object: fact.object,
          })),
          instruction: "Provide the exact object value from candidates so parallel multi-valued facts are not accidentally wiped.",
        },
      );
    }
  }
}

export function normalizeHostStateDelta(
  input: HostStateDeltaInput,
  fallbackChapter: number,
  fallbackTitle?: string,
  baseline?: RuntimeStateSnapshot,
): RuntimeStateDelta {
  const chapter = input.chapter ?? fallbackChapter;
  const baselineHooks = new Map((baseline?.hooks.hooks ?? []).map((hook) => [hook.hookId, hook]));
  const normalizedHookUpserts = (input.hookOps?.upsert ?? []).map((rawHook) => {
    const existing = baselineHooks.get(rawHook.hookId);
    if (!existing) {
      return rawHook;
    }
    const status = rawHook.status ?? existing.status;
    const defaultLastAdvanced = status === "deferred"
      ? existing.lastAdvancedChapter
      : (rawHook.notes?.trim() || status !== existing.status
          ? Math.max(existing.lastAdvancedChapter, chapter)
          : existing.lastAdvancedChapter);
    return {
      hookId: rawHook.hookId,
      startChapter: rawHook.startChapter ?? existing.startChapter,
      type: rawHook.type ?? existing.type,
      status,
      lastAdvancedChapter: rawHook.lastAdvancedChapter ?? defaultLastAdvanced,
      expectedPayoff: rawHook.expectedPayoff ?? "",
      notes: rawHook.notes ?? "",
      ...(rawHook.dependsOn !== undefined ? { dependsOn: rawHook.dependsOn } : {}),
      ...(rawHook.paysOffInArc !== undefined ? { paysOffInArc: rawHook.paysOffInArc } : {}),
      ...(rawHook.knownBy !== undefined ? { knownBy: rawHook.knownBy } : {}),
      ...(rawHook.revealAfterChapter !== undefined ? { revealAfterChapter: rawHook.revealAfterChapter } : {}),
      ...(rawHook.replaceExpectedPayoff !== undefined ? { replaceExpectedPayoff: rawHook.replaceExpectedPayoff } : {}),
      ...(rawHook.replaceNotes !== undefined ? { replaceNotes: rawHook.replaceNotes } : {}),
      ...(rawHook.replaceKnownBy !== undefined ? { replaceKnownBy: rawHook.replaceKnownBy } : {}),
    };
  });
  const summary = input.chapterSummary
    ? {
        chapter: input.chapterSummary.chapter ?? chapter,
        title: input.chapterSummary.title?.trim() || fallbackTitle || `Chapter ${chapter}`,
        characters: input.chapterSummary.characters ?? "",
        events: input.chapterSummary.events ?? "",
        stateChanges: input.chapterSummary.stateChanges ?? "",
        hookActivity: input.chapterSummary.hookActivity ?? "",
        mood: input.chapterSummary.mood ?? "",
        chapterType: input.chapterSummary.chapterType ?? "progression",
      }
    : undefined;

  return RuntimeStateDeltaSchema.parse({
    chapter,
    factOps: {
      upsert: input.factOps?.upsert ?? [],
      expire: input.factOps?.expire ?? [],
    },
    hookOps: {
      upsert: normalizedHookUpserts,
      mention: input.hookOps?.mention ?? [],
      resolve: input.hookOps?.resolve ?? [],
      defer: input.hookOps?.defer ?? [],
    },
    newHookCandidates: input.newHookCandidates ?? [],
    ...(summary ? { chapterSummary: summary } : {}),
  });
}

function emptyRuntimeSnapshot(language: "zh" | "en"): RuntimeStateSnapshot {
  return {
    manifest: {
      schemaVersion: 2,
      language,
      lastAppliedChapter: 0,
      projectionVersion: 1,
    },
    currentState: { chapter: 0, facts: [] },
    hooks: { hooks: [] },
    chapterSummaries: { rows: [] },
  };
}

async function loadBaselineSnapshotForChapter(params: {
  readonly bookDir: string;
  readonly chapterNumber: number;
  readonly language: "zh" | "en";
}): Promise<RuntimeStateSnapshot> {
  const baselineChapter = params.chapterNumber - 1;
  try {
    return await loadRuntimeStateSnapshotAtChapter({
      bookDir: params.bookDir,
      chapterNumber: baselineChapter,
      language: params.language,
    });
  } catch (snapshotError) {
    let live: RuntimeStateSnapshot | null = null;
    try {
      live = await loadRuntimeStateSnapshot(params.bookDir);
    } catch {
      live = null;
    }
    if (live && live.manifest.lastAppliedChapter === baselineChapter) {
      return live;
    }
    if (baselineChapter === 0) {
      return emptyRuntimeSnapshot(params.language);
    }
    throw new InkosMcpOperationError(
      "STATE_PROJECTION_BASELINE_UNAVAILABLE",
      `Baseline state snapshot for chapter ${baselineChapter} is unavailable: ${snapshotError instanceof Error ? snapshotError.message : String(snapshotError)}`,
      {
        baselineChapter,
        requestedChapter: params.chapterNumber,
        liveLastAppliedChapter: live?.manifest.lastAppliedChapter ?? null,
      },
    );
  }
}

function clearStateProjectionObservations(chapter: ChapterMeta): ChapterMeta {
  const { pendingStateProjection: _cleared, ...rest } = chapter;
  return {
    ...rest,
    observations: chapter.observations.filter((obs) => (
      obs.scope !== "state-projection"
      && obs.code !== "state-validation-unavailable"
      && obs.code !== "state-sync-required"
      && obs.code !== "upstream-revision"
      && obs.code !== "manual-edit-review"
      && !(obs.category === "execution" && (obs.code.startsWith("state-reconciliation:") || obs.code === "state-projection-review"))
    )),
  };
}

function toProjectWrites(bookId: string, bookRelativeWrites: ReadonlyArray<AtomicFileWrite>): AtomicFileWrite[] {
  return bookRelativeWrites.map((write) => ({
    ...write,
    relativePath: join("works", bookId, "source", write.relativePath),
  }));
}

async function clearChapterRuntimeArtifacts(bookDir: string, chapterNumber: number): Promise<string[]> {
  const padded = String(chapterNumber).padStart(4, "0");
  const runtimeDir = join(bookDir, "story", "runtime");
  let entries: string[];
  try {
    entries = await readdir(runtimeDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const removable = entries.filter(
    (name) => name.startsWith(`chapter-${padded}.`) && name !== `chapter-${padded}.user-brief.md`,
  );
  await Promise.all(removable.map(async (name) => {
    try {
      await unlink(join(runtimeDir, name));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }));
  return removable.map((name) => toPosixPath(join("story", "runtime", name)));
}

// ---------------------------------------------------------------------------
// 1. Read-Only Inspection Operations
// ---------------------------------------------------------------------------

export async function listWorksStatus(projectRoot: string, profileId?: string) {
  const works = await listWorkManifests(projectRoot, profileId);
  const state = new StateManager(projectRoot);
  const items = await Promise.all(works.map(async (work) => {
    const base = {
      id: work.id,
      title: work.title,
      profileId: work.profileId,
      status: work.status,
      language: work.language,
      artifactCount: work.artifacts.length,
      updatedAt: work.updatedAt,
    };
    if (work.profileId !== "longform-novel") return base;

    try {
      const bookDir = state.bookDir(work.id);
      const [book, chapters, liveState] = await Promise.all([
        state.loadBookConfig(work.id),
        state.loadChapterIndex(work.id),
        loadRuntimeStateSnapshot(bookDir).catch(() => null),
      ]);
      const pendingProjectionChapter = liveState
        ? await firstPendingChapterProjection(bookDir, chapters, liveState)
        : (chapters.length > 0 ? chapters[0]!.number : undefined);
      return {
        ...base,
        bookStatus: book.status,
        genre: book.genre,
        platform: book.platform,
        targetChapters: book.targetChapters,
        chapterWordCount: book.chapterWordCount,
        ...(book.minChapterLength !== undefined ? { minChapterLength: book.minChapterLength } : {}),
        ...(book.maxChapterLength !== undefined ? { maxChapterLength: book.maxChapterLength } : {}),
        chapterCount: chapters.length,
        latestChapterNumber: chapters.reduce((max, c) => Math.max(max, c.number), 0),
        lastAppliedChapter: liveState?.manifest.lastAppliedChapter ?? null,
        pendingProjectionChapter: pendingProjectionChapter ?? null,
        degradedChapters: chapters
          .filter((chapter) => Boolean(chapter.pendingStateProjection))
          .map((chapter) => ({
            number: chapter.number,
            code: chapter.pendingStateProjection!.code,
            lastAppliedChapter: chapter.pendingStateProjection!.lastAppliedChapter,
          })),
      };
    } catch (error) {
      return {
        ...base,
        loadError: error instanceof Error ? error.message : String(error),
      };
    }
  }));

  return {
    projectRoot,
    workCount: items.length,
    works: items,
  };
}

const DEFAULT_CONTEXT_ACTIVE_FACT_LIMIT = 120;
const DEFAULT_CONTEXT_SUMMARY_WINDOW = 40;

function filterFacts(
  facts: ReadonlyArray<CurrentStateFact>,
  options: {
    readonly subjects?: ReadonlyArray<string>;
    readonly predicate?: string;
    readonly query?: string;
  },
): CurrentStateFact[] {
  const normalizedSubjects = (options.subjects ?? [])
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
  const normalizedPredicate = options.predicate?.trim().toLowerCase();
  const normalizedQuery = options.query?.trim().toLowerCase();

  return facts.filter((fact) => {
    if (normalizedSubjects.length > 0) {
      const subjectLower = fact.subject.toLowerCase();
      if (!normalizedSubjects.some((needle) => subjectLower === needle || subjectLower.includes(needle))) {
        return false;
      }
    }
    if (normalizedPredicate && !fact.predicate.toLowerCase().includes(normalizedPredicate)) {
      return false;
    }
    if (normalizedQuery) {
      const haystack = `${fact.subject}\n${fact.predicate}\n${fact.object}`.toLowerCase();
      if (!haystack.includes(normalizedQuery)) return false;
    }
    return true;
  });
}

export async function getBookContext(
  projectRoot: string,
  input: {
    readonly bookId?: string;
    readonly includeCoreCanon?: boolean;
    readonly includeStoryFiles?: ReadonlyArray<string>;
    readonly recentChapterCount?: number;
    readonly includeHistoricalFacts?: boolean;
    readonly includeClosedHooks?: boolean;
    readonly activeFactLimit?: number;
    readonly factSubjects?: ReadonlyArray<string>;
    readonly factQuery?: string;
    readonly summaryWindow?: number;
    readonly view?: ContextViewMode;
    readonly pov?: string;
    readonly includeHookEvidence?: boolean;
    readonly evidenceHookIds?: ReadonlyArray<string>;
    readonly includeStyleAnchors?: boolean;
  } = {},
) {
  const bookId = await resolveLongformBookId(projectRoot, input.bookId);
  const state = new StateManager(projectRoot);
  const bookDir = state.bookDir(bookId);

  const [book, chapters, controlDocs, liveState, sourceFiles, snapshots] = await Promise.all([
    state.loadBookConfig(bookId),
    state.loadChapterIndex(bookId),
    state.loadControlDocuments(bookId),
    loadRuntimeStateSnapshot(bookDir).catch(() => null),
    listSourceFiles(bookDir),
    listSnapshotChapters(bookDir),
  ]);

  const sortedChapters = [...chapters].sort((a, b) => a.number - b.number);
  const latestChapterNumber = sortedChapters.at(-1)?.number ?? 0;
  const pendingProjectionChapter = liveState
    ? await firstPendingChapterProjection(bookDir, sortedChapters, liveState)
    : (sortedChapters.length > 0 ? sortedChapters[0]!.number : undefined);
  const nextChapterNumber = await state.getNextChapterNumber(bookId);

  const allActiveFacts = liveState
    ? liveState.currentState.facts.filter((fact) => fact.validUntilChapter === null)
    : [];
  const filteredActiveFacts = filterFacts(allActiveFacts, {
    subjects: input.factSubjects,
    query: input.factQuery,
  });
  const factLimit = input.activeFactLimit === undefined
    ? DEFAULT_CONTEXT_ACTIVE_FACT_LIMIT
    : Math.max(0, input.activeFactLimit);
  const factTruncated = factLimit > 0 && filteredActiveFacts.length > factLimit;
  const activeFacts = factTruncated
    ? [...filteredActiveFacts]
        .sort((left, right) => (
          right.validFromChapter - left.validFromChapter
          || right.sourceChapter - left.sourceChapter
          || left.subject.localeCompare(right.subject)
          || left.predicate.localeCompare(right.predicate)
          || left.object.localeCompare(right.object)
        ))
        .slice(0, factLimit)
        .sort((left, right) => (
          left.validFromChapter - right.validFromChapter
          || left.subject.localeCompare(right.subject)
          || left.predicate.localeCompare(right.predicate)
        ))
    : filteredActiveFacts;

  let omittedSubjectCounts: Array<{ readonly subject: string; readonly count: number }> | undefined;
  if (factTruncated) {
    const includedKeys = new Set(activeFacts.map((fact) => `${fact.subject}\0${fact.predicate}\0${fact.object}\0${fact.validFromChapter}`));
    const omittedMap = new Map<string, number>();
    for (const fact of filteredActiveFacts) {
      const key = `${fact.subject}\0${fact.predicate}\0${fact.object}\0${fact.validFromChapter}`;
      if (includedKeys.has(key)) continue;
      omittedMap.set(fact.subject, (omittedMap.get(fact.subject) ?? 0) + 1);
    }
    omittedSubjectCounts = [...omittedMap.entries()]
      .map(([subject, count]) => ({ subject, count }))
      .sort((a, b) => b.count - a.count || a.subject.localeCompare(b.subject))
      .slice(0, 30);
  }

  const oldestIncludedFactChapter = activeFacts.reduce<number | null>(
    (min, fact) => (min === null ? fact.validFromChapter : Math.min(min, fact.validFromChapter)),
    null,
  );

  const historicalFacts = liveState && input.includeHistoricalFacts
    ? filterFacts(
        liveState.currentState.facts.filter((fact) => fact.validUntilChapter !== null),
        { subjects: input.factSubjects, query: input.factQuery },
      )
    : undefined;
  const rawHooks = liveState
    ? (input.includeClosedHooks
        ? liveState.hooks.hooks
        : liveState.hooks.hooks.filter((hook) => hook.status !== "resolved" && hook.status !== "superseded"))
    : [];
  const viewMode: ContextViewMode = input.view ?? "director";
  const epistemicProjection = liveState
    ? projectHooksForEpistemicView(rawHooks, {
        currentChapter: nextChapterNumber,
        view: viewMode,
        pov: input.pov,
      })
    : null;
  const hooks = epistemicProjection ? epistemicProjection.hooks : [];
  const shouldIncludeEpistemicGuard = Boolean(
    epistemicProjection
    && (
      viewMode === "writer"
      || Boolean(input.pov?.trim())
      || epistemicProjection.epistemicGuard.withheldPayoffCount > 0
      || epistemicProjection.epistemicGuard.povUnawareBoundaries.length > 0
      || epistemicProjection.epistemicGuard.generalBoundaries.length > 0
    ),
  );
  const hookVerbatimEvidence = liveState && (input.includeHookEvidence || (input.evidenceHookIds?.length ?? 0) > 0)
    ? await collectHookVerbatimEvidence({
        bookDir,
        hooks: liveState.hooks.hooks,
        hookIds: input.evidenceHookIds,
      })
    : undefined;

  const allSummaries = liveState ? liveState.chapterSummaries.rows : [];
  const summaryWindow = input.summaryWindow === undefined
    ? DEFAULT_CONTEXT_SUMMARY_WINDOW
    : Math.max(0, input.summaryWindow);
  const summaryTruncated = summaryWindow > 0 && allSummaries.length > summaryWindow;
  const chapterSummaries = summaryTruncated
    ? allSummaries.slice(-summaryWindow)
    : allSummaries;

  const stateHealth = liveState
    ? analyzeRuntimeStateHealth(liveState, {
        currentChapter: Math.max(latestChapterNumber, liveState.manifest.lastAppliedChapter),
      })
    : null;

  const storyDocuments: Record<string, string> = {};
  const requestedPaths = new Set<string>();
  if (input.includeCoreCanon ?? true) {
    for (const rel of CORE_CANON_FILES) requestedPaths.add(rel);
  }
  for (const rel of input.includeStoryFiles ?? []) {
    const normalized = toPosixPath(rel.trim().replace(/^source\//u, ""));
    if (normalized) requestedPaths.add(normalized.startsWith("story/") ? normalized : `story/${normalized}`);
  }
  for (const rel of requestedPaths) {
    const abs = safeChildPath(bookDir, rel);
    const text = await readTextIfPresent(abs);
    if (text !== null) storyDocuments[rel] = text;
  }

  const recentCount = Math.max(0, Math.min(5, input.recentChapterCount ?? 1));
  const recentChapters = await Promise.all(
    sortedChapters.slice(-recentCount).map(async (meta) => {
      const located = await findChapterFile(bookDir, meta.number);
      const content = located ? await readFile(located.fullPath, "utf-8") : null;
      return {
        number: meta.number,
        title: meta.title,
        wordCount: meta.wordCount,
        fileName: located?.fileName ?? null,
        pendingStateProjection: meta.pendingStateProjection ?? null,
        observations: meta.observations,
        content,
      };
    }),
  );

  let structuredBookRules: ReturnType<typeof BookRulesSchema.parse> | null = null;
  if (input.includeCoreCanon ?? true) {
    const rawRulesJson = await readTextIfPresent(safeChildPath(bookDir, "story/book_rules.json"));
    if (rawRulesJson) {
      try {
        const parsed = BookRulesSchema.safeParse(JSON.parse(rawRulesJson));
        if (parsed.success) structuredBookRules = parsed.data;
      } catch {
        // Ignore malformed book_rules.json here so context read remains resilient.
      }
    }
  }

  const nextUserBrief = await readChapterUserBrief(bookDir, nextChapterNumber);
  const nextPlan = await readChapterPlanDocument(bookDir, nextChapterNumber);

  let styleAnchors:
    | {
        readonly sampled: boolean;
        readonly sampledChapterNumbers: ReadonlyArray<number>;
        readonly totalChapters: number;
        readonly charCount: number;
        readonly excerpt: string;
      }
    | undefined;
  if (input.includeStyleAnchors && sortedChapters.length > 0) {
    const total = sortedChapters.length;
    const pickIdx = new Set<number>([
      0,
      ...(total >= 3 ? [Math.floor(total / 2)] : []),
      ...Array.from({ length: Math.min(3, total) }, (_, offset) => Math.max(0, total - 1 - offset)),
    ]);
    const sampledMetas = [...pickIdx].sort((a, b) => a - b).map((idx) => sortedChapters[idx]!);
    const loadedSamples = (await Promise.all(
      sampledMetas.map(async (meta): Promise<StyleSampleChapter | null> => {
        const located = await findChapterFile(bookDir, meta.number);
        if (!located) return null;
        const raw = await readFile(located.fullPath, "utf-8");
        const lines = raw.replace(/\r\n/g, "\n").split("\n");
        const body = (lines[0]?.trim().startsWith("#") ? lines.slice(1) : lines).join("\n").trim();
        return body ? { number: meta.number, title: meta.title, content: body } : null;
      }),
    )).filter((entry): entry is StyleSampleChapter => entry !== null);
    if (loadedSamples.length > 0) {
      const sample = sampleStyleReferenceText({
        chapters: loadedSamples,
        maxChars: 12_000,
        language: book.language,
      });
      styleAnchors = {
        sampled: sample.sampled || loadedSamples.length < total,
        sampledChapterNumbers: sample.sampledChapterNumbers,
        totalChapters: total,
        charCount: sample.charCount,
        excerpt: sample.text,
      };
    }
  }

  const hasDiscardedReference = sourceFiles.includes("story/discarded_reference.md");

  return {
    projectRoot,
    bookId,
    book,
    ...(structuredBookRules ? { bookRules: structuredBookRules } : {}),
    progress: {
      chapterCount: sortedChapters.length,
      latestChapterNumber: sortedChapters.at(-1)?.number ?? 0,
      nextChapterNumber,
      lastAppliedChapter: liveState?.manifest.lastAppliedChapter ?? null,
      pendingProjectionChapter: pendingProjectionChapter ?? null,
      snapshotChapters: snapshots,
      hasDiscardedReference,
      degradedChapters: sortedChapters
        .filter((c) => Boolean(c.pendingStateProjection))
        .map((c) => ({ number: c.number, ...c.pendingStateProjection! })),
    },
    controlDocuments: {
      authorIntent: controlDocs.authorIntent,
      currentFocus: controlDocs.currentFocus,
      ...(nextUserBrief ? { nextChapterUserBrief: nextUserBrief } : {}),
      ...(nextPlan ? { nextChapterPlan: nextPlan } : {}),
    },
    runtimeState: liveState
      ? {
          manifest: liveState.manifest,
          activeFactCount: allActiveFacts.length,
          totalFactCount: liveState.currentState.facts.length,
          activeFactWindow: {
            returned: activeFacts.length,
            matched: filteredActiveFacts.length,
            totalActive: allActiveFacts.length,
            truncated: factTruncated,
            oldestIncludedChapter: oldestIncludedFactChapter,
            ...(omittedSubjectCounts ? { omittedSubjectCounts } : {}),
          },
          activeFacts,
          ...(historicalFacts ? { historicalFacts } : {}),
          hooks,
          ...(hookVerbatimEvidence ? { hookVerbatimEvidence } : {}),
          summaryWindowInfo: {
            returned: chapterSummaries.length,
            total: allSummaries.length,
            truncated: summaryTruncated,
            earliestIncludedChapter: chapterSummaries[0]?.chapter ?? null,
            latestIncludedChapter: chapterSummaries.at(-1)?.chapter ?? null,
          },
          chapterSummaries,
        }
      : null,
    ...(shouldIncludeEpistemicGuard && epistemicProjection ? { epistemicGuard: epistemicProjection.epistemicGuard } : {}),
    ...(stateHealth ? { stateHealth } : {}),
    ...(styleAnchors ? { styleAnchors } : {}),
    chapters: sortedChapters.map((c) => ({
      number: c.number,
      title: c.title,
      wordCount: c.wordCount,
      provenance: c.provenance,
      updatedAt: c.updatedAt,
      observationCount: c.observations.length,
      observations: c.observations,
      pendingStateProjection: c.pendingStateProjection ?? null,
    })),
    storyDocuments,
    availableSourceFiles: sourceFiles.filter((file) => file.startsWith("story/") || file === "book.json"),
    recentChapters,
  };
}

export async function readChapterDetail(
  projectRoot: string,
  input: {
    readonly bookId?: string;
    readonly chapterNumber: number;
    readonly includeVersions?: boolean;
  },
) {
  const bookId = await resolveLongformBookId(projectRoot, input.bookId);
  const state = new StateManager(projectRoot);
  const bookDir = state.bookDir(bookId);
  const [book, chapters] = await Promise.all([
    state.loadBookConfig(bookId),
    state.loadChapterIndex(bookId),
  ]);

  const located = await findChapterFile(bookDir, input.chapterNumber);
  if (!located) {
    throw new InkosMcpOperationError(
      "CHAPTER_NOT_FOUND",
      `Chapter ${input.chapterNumber} markdown file not found for book "${bookId}".`,
      { bookId, chapterNumber: input.chapterNumber },
    );
  }
  const content = await readFile(located.fullPath, "utf-8");
  const meta = chapters.find((entry) => entry.number === input.chapterNumber) ?? null;
  const spec = meta?.lengthSpec ?? buildLengthSpec(book.chapterWordCount, book.language, book);
  const measuredLength = countChapterLength(content, spec.countingMode);
  const delivery = chapterLengthDelivery(measuredLength, spec) ?? null;
  const versions = input.includeVersions
    ? await listChapterVersions(bookDir, input.chapterNumber)
    : undefined;
  const userBrief = await readChapterUserBrief(bookDir, input.chapterNumber);
  const planDocument = await readChapterPlanDocument(bookDir, input.chapterNumber);

  return {
    projectRoot,
    bookId,
    chapterNumber: input.chapterNumber,
    fileName: located.fileName,
    sourcePath: `source/chapters/${located.fileName}`,
    meta,
    measuredLength,
    countingMode: spec.countingMode,
    delivery,
    ...(userBrief ? { userBrief } : {}),
    ...(planDocument ? { planDocument } : {}),
    ...(versions ? { versions } : {}),
    content,
  };
}

export async function readStoryFile(
  projectRoot: string,
  input: {
    readonly workId?: string;
    readonly path?: string;
  } = {},
) {
  const workId = input.workId?.trim()
    ? assertSafeBookId(input.workId.trim(), "workId")
    : await resolveLongformBookId(projectRoot);
  const work = await loadWorkManifest(projectRoot, workId);
  const sourceRoot = join(workDirectory(projectRoot, workId), "source");

  if (!input.path?.trim()) {
    const files = await listSourceFiles(sourceRoot);
    return {
      projectRoot,
      workId,
      title: work.title,
      profileId: work.profileId,
      files,
    };
  }

  const normalized = toPosixPath(
    input.path.trim()
      .replace(new RegExp(`^works/${workId}/`, "u"), "")
      .replace(/^source\//u, ""),
  );
  const fullPath = safeChildPath(sourceRoot, normalized);
  const content = await readFile(fullPath, "utf-8");
  const workPath = `source/${normalized}`;
  const artifact = work.artifacts.find((item) =>
    item.revisions.some((rev) => rev.id === item.currentRevisionId && rev.path === workPath),
  );

  return {
    projectRoot,
    workId,
    path: workPath,
    artifactId: artifact?.id ?? null,
    currentRevisionId: artifact?.currentRevisionId ?? null,
    content,
  };
}

export async function inspectBookState(
  projectRoot: string,
  input: {
    readonly bookId?: string;
    readonly snapshotChapter?: number;
    readonly includeHistoricalFacts?: boolean;
    readonly subject?: string;
    readonly predicate?: string;
    readonly query?: string;
    readonly summaryFromChapter?: number;
    readonly summaryToChapter?: number;
    readonly view?: ContextViewMode;
    readonly pov?: string;
    readonly includeHookEvidence?: boolean;
    readonly evidenceHookIds?: ReadonlyArray<string>;
  } = {},
) {
  const bookId = await resolveLongformBookId(projectRoot, input.bookId);
  const state = new StateManager(projectRoot);
  const bookDir = state.bookDir(bookId);
  const [book, chapters, snapshots, live] = await Promise.all([
    state.loadBookConfig(bookId),
    state.loadChapterIndex(bookId),
    listSnapshotChapters(bookDir),
    loadRuntimeStateSnapshot(bookDir),
  ]);

  const snapshot = input.snapshotChapter !== undefined
    ? await loadRuntimeStateSnapshotAtChapter({
        bookDir,
        chapterNumber: input.snapshotChapter,
        language: book.language,
      })
    : live;

  const validationIssues = validateRuntimeState(snapshot);
  const pendingProjectionChapter = await firstPendingChapterProjection(bookDir, chapters, live);
  const allActiveFacts = snapshot.currentState.facts.filter((fact) => fact.validUntilChapter === null);
  const allHistoricalFacts = snapshot.currentState.facts.filter((fact) => fact.validUntilChapter !== null);
  const filterSpec = {
    subjects: input.subject ? [input.subject] : undefined,
    predicate: input.predicate,
    query: input.query,
  };
  const activeFacts = filterFacts(allActiveFacts, filterSpec);
  const historicalFacts = input.includeHistoricalFacts ? filterFacts(allHistoricalFacts, filterSpec) : undefined;
  const chapterSummaries = snapshot.chapterSummaries.rows.filter((row) => (
    (input.summaryFromChapter === undefined || row.chapter >= input.summaryFromChapter)
    && (input.summaryToChapter === undefined || row.chapter <= input.summaryToChapter)
  ));
  const stateHealth = analyzeRuntimeStateHealth(snapshot, {
    currentChapter: snapshot.manifest.lastAppliedChapter,
  });
  const viewMode: ContextViewMode = input.view ?? "director";
  const epistemicProjection = projectHooksForEpistemicView(snapshot.hooks.hooks, {
    currentChapter: snapshot.manifest.lastAppliedChapter,
    view: viewMode,
    pov: input.pov,
  });
  const shouldIncludeEpistemicGuard = (
    viewMode === "writer"
    || Boolean(input.pov?.trim())
    || epistemicProjection.epistemicGuard.withheldPayoffCount > 0
    || epistemicProjection.epistemicGuard.povUnawareBoundaries.length > 0
    || epistemicProjection.epistemicGuard.generalBoundaries.length > 0
  );
  const hookVerbatimEvidence = (input.includeHookEvidence || (input.evidenceHookIds?.length ?? 0) > 0)
    ? await collectHookVerbatimEvidence({
        bookDir,
        hooks: snapshot.hooks.hooks,
        hookIds: input.evidenceHookIds,
      })
    : undefined;

  return {
    projectRoot,
    bookId,
    scope: input.snapshotChapter !== undefined ? `snapshot:${input.snapshotChapter}` : "live",
    manifest: snapshot.manifest,
    liveLastAppliedChapter: live.manifest.lastAppliedChapter,
    pendingProjectionChapter: pendingProjectionChapter ?? null,
    snapshotChapters: snapshots,
    validationIssues,
    totalActiveFactCount: allActiveFacts.length,
    activeFacts,
    ...(historicalFacts ? { historicalFacts } : { historicalFactCount: allHistoricalFacts.length }),
    hooks: epistemicProjection.hooks,
    ...(hookVerbatimEvidence ? { hookVerbatimEvidence } : {}),
    chapterSummaries,
    ...(shouldIncludeEpistemicGuard ? { epistemicGuard: epistemicProjection.epistemicGuard } : {}),
    stateHealth,
  };
}

// ---------------------------------------------------------------------------
// 2. Host-Authored Deterministic Mutations (Zero External LLM Calls)
// ---------------------------------------------------------------------------

export async function commitHostChapter(
  projectRoot: string,
  input: {
    readonly bookId?: string;
    readonly chapterNumber: number;
    readonly title: string;
    readonly content: string;
    readonly runtimeStateDelta: HostStateDeltaInput;
    readonly allowNewHooks?: boolean;
    readonly ignoreLengthBounds?: boolean;
    readonly provenance?: "generated" | "edited" | "imported";
  },
) {
  const bookId = await resolveLongformBookId(projectRoot, input.bookId);
  const state = new StateManager(projectRoot);
  const bookDir = state.bookDir(bookId);
  const title = input.title.trim();
  if (!title) {
    throw new InkosMcpOperationError("CHAPTER_TITLE_REQUIRED", "Chapter title must be non-empty.");
  }
  if (!input.content.trim()) {
    throw new InkosMcpOperationError("CHAPTER_CONTENT_REQUIRED", "Chapter content must be non-empty.");
  }

  return withBookLock(state, bookId, async () => {
    const [book, chapters, liveState] = await Promise.all([
      state.loadBookConfig(bookId),
      state.loadChapterIndex(bookId),
      loadRuntimeStateSnapshot(bookDir),
    ]);

    const pendingChapter = await firstPendingChapterProjection(bookDir, chapters, liveState);
    if (pendingChapter !== undefined) {
      throw new InkosMcpOperationError(
        "STATE_PROJECTION_GAP",
        `Chapter ${pendingChapter} still needs state projection reconciliation before writing chapter ${input.chapterNumber}.`,
        {
          bookId,
          firstPendingChapter: pendingChapter,
          lastAppliedChapter: liveState.manifest.lastAppliedChapter,
          recovery: {
            tool: "inkos_apply_state_delta",
            parameters: { bookId, chapterNumber: pendingChapter },
            reason: "Inspect the pending chapter and baseline snapshot, then apply its RuntimeStateDelta before committing new chapters.",
          },
        },
      );
    }

    const expectedNext = await state.getNextChapterNumber(bookId);
    if (input.chapterNumber !== expectedNext) {
      throw new InkosMcpOperationError(
        "CHAPTER_SEQUENCE_MISMATCH",
        `Expected next chapter ${expectedNext}, but received chapter ${input.chapterNumber}. Use inkos_patch_chapter or inkos_replace_chapter to modify existing chapters.`,
        { bookId, expectedChapterNumber: expectedNext, requestedChapterNumber: input.chapterNumber },
      );
    }

    const rendered = renderChapterDocument(input.chapterNumber, title, input.content, book.language);
    const normalizedContent = rendered.endsWith("\n") ? rendered : `${rendered}\n`;
    const lengthSpec = buildLengthSpec(book.chapterWordCount, book.language, book);
    const wordCount = countChapterLength(normalizedContent, lengthSpec.countingMode);
    const delivery = chapterLengthDelivery(wordCount, lengthSpec);
    if (!input.ignoreLengthBounds && delivery?.status === "needs_revision") {
      throw new InkosMcpOperationError(
        "CHAPTER_LENGTH_OUT_OF_RANGE",
        `Chapter ${input.chapterNumber} measured ${wordCount} (${lengthSpec.countingMode}), outside configured bounds [${lengthSpec.minChapterLength ?? "-"}, ${lengthSpec.maxChapterLength ?? "-"}].`,
        { bookId, chapterNumber: input.chapterNumber, delivery },
      );
    }

    const delta = normalizeHostStateDelta(input.runtimeStateDelta, input.chapterNumber, title, liveState);
    if (delta.chapter !== input.chapterNumber) {
      throw new InkosMcpOperationError(
        "STATE_DELTA_CHAPTER_MISMATCH",
        `runtimeStateDelta.chapter (${delta.chapter}) must match chapterNumber (${input.chapterNumber}).`,
      );
    }
    validateExpireSelectors(liveState, delta);

    const artifacts = await buildRuntimeStateArtifacts({
      bookDir,
      delta,
      language: book.language,
      allowNewHooks: input.allowNewHooks ?? true,
    });

    const paddedNum = String(input.chapterNumber).padStart(4, "0");
    const fileName = `${paddedNum}_${sanitizeChapterFilename(title)}.md`;
    const chaptersDir = join(bookDir, "chapters");
    await mkdir(chaptersDir, { recursive: true });
    const existingFiles = await readdir(chaptersDir).catch((error) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [] as string[];
      throw error;
    });
    const superseded = existingFiles.filter(
      (file) => file.startsWith(`${paddedNum}_`) && file.endsWith(".md") && file !== fileName,
    );

    const now = new Date().toISOString();
    const meta: ChapterMeta = ChapterMetaSchema.parse({
      number: input.chapterNumber,
      title,
      wordCount,
      createdAt: now,
      updatedAt: now,
      observations: [],
      provenance: input.provenance ?? "generated",
      lengthSpec,
    });
    const updatedIndex = [...chapters.filter((entry) => entry.number !== input.chapterNumber), meta]
      .sort((a, b) => a.number - b.number);

    const bookWrites: AtomicFileWrite[] = [
      { relativePath: join("chapters", fileName), content: normalizedContent },
      { relativePath: join("chapters", "index.json"), content: `${JSON.stringify(updatedIndex, null, 2)}\n` },
      ...runtimeProjectionWrites("story", artifacts),
      ...runtimeProjectionWrites(join("story", "snapshots", String(input.chapterNumber)), artifacts),
    ];

    if (book.status === "incubating" || book.status === "outlining") {
      const nextBook = BookConfigSchema.parse({ ...book, status: "active", updatedAt: now });
      bookWrites.push({ relativePath: "book.json", content: `${JSON.stringify(nextBook, null, 2)}\n` });
    }

    const projectWrites = toProjectWrites(bookId, bookWrites);
    const projectDeletes = superseded.map((file) => join("works", bookId, "source", "chapters", file));
    await syncWorkSourceArtifacts(
      projectDeletes.length > 0
        ? { projectRoot, workId: bookId, accept: true, writes: projectWrites, deletes: projectDeletes, updatedAt: now }
        : { projectRoot, workId: bookId, accept: true, writes: projectWrites, updatedAt: now },
    );

    return {
      kind: "host_chapter_committed",
      projectRoot,
      bookId,
      chapterNumber: input.chapterNumber,
      title,
      fileName,
      sourcePath: `source/chapters/${fileName}`,
      wordCount,
      countingMode: lengthSpec.countingMode,
      ...(delivery ? { delivery } : {}),
      stateProjection: {
        lastAppliedChapter: artifacts.snapshot.manifest.lastAppliedChapter,
        activeFactCount: artifacts.snapshot.currentState.facts.filter((f) => f.validUntilChapter === null).length,
        hookCount: artifacts.snapshot.hooks.hooks.length,
        summaryRowCount: artifacts.snapshot.chapterSummaries.rows.length,
      },
    };
  });
}

export async function patchHostChapter(
  projectRoot: string,
  input: {
    readonly bookId?: string;
    readonly chapterNumber: number;
    readonly patches: ReadonlyArray<{ readonly targetText: string; readonly replacementText: string }>;
    readonly runtimeStateDelta?: HostStateDeltaInput;
    readonly allowNewHooks?: boolean;
  },
) {
  if (!input.patches.length) {
    throw new InkosMcpOperationError("PATCHES_REQUIRED", "Provide at least one { targetText, replacementText } patch.");
  }
  const bookId = await resolveLongformBookId(projectRoot, input.bookId);
  const state = new StateManager(projectRoot);
  const bookDir = state.bookDir(bookId);

  return withBookLock(state, bookId, async () => {
    const [book, chapters, liveState] = await Promise.all([
      state.loadBookConfig(bookId),
      state.loadChapterIndex(bookId),
      loadRuntimeStateSnapshot(bookDir),
    ]);
    const located = await findChapterFile(bookDir, input.chapterNumber);
    if (!located) {
      throw new InkosMcpOperationError("CHAPTER_NOT_FOUND", `Chapter ${input.chapterNumber} not found in "${bookId}".`);
    }
    const previousContent = await readFile(located.fullPath, "utf-8");
    let nextContent = previousContent;
    for (let idx = 0; idx < input.patches.length; idx += 1) {
      const patch = input.patches[idx]!;
      if (!patch.targetText) {
        throw new InkosMcpOperationError("PATCH_TARGET_EMPTY", `Patch #${idx + 1} has an empty targetText.`);
      }
      const first = nextContent.indexOf(patch.targetText);
      if (first < 0) {
        throw new InkosMcpOperationError(
          "PATCH_TARGET_NOT_FOUND",
          `Patch #${idx + 1} targetText was not found in chapter ${input.chapterNumber}.`,
          { patchIndex: idx, targetPreview: patch.targetText.slice(0, 120) },
        );
      }
      if (nextContent.indexOf(patch.targetText, first + patch.targetText.length) >= 0) {
        throw new InkosMcpOperationError(
          "PATCH_TARGET_AMBIGUOUS",
          `Patch #${idx + 1} targetText matched multiple times in chapter ${input.chapterNumber}; include more surrounding context.`,
          { patchIndex: idx, targetPreview: patch.targetText.slice(0, 120) },
        );
      }
      nextContent = `${nextContent.slice(0, first)}${patch.replacementText}${nextContent.slice(first + patch.targetText.length)}`;
    }
    if (nextContent === previousContent) {
      throw new InkosMcpOperationError("PATCH_NO_CHANGE", `Patches made no change to chapter ${input.chapterNumber}.`);
    }

    const existingMeta = chapters.find((c) => c.number === input.chapterNumber);
    const maxChapterNumber = chapters.reduce((max, c) => Math.max(max, c.number), 0);
    let projectionArtifacts: RuntimeStateArtifacts | null = null;
    if (input.runtimeStateDelta) {
      if (input.chapterNumber < maxChapterNumber) {
        throw new InkosMcpOperationError(
          "DOWNSTREAM_REPLAY_REQUIRED",
          `Chapter ${input.chapterNumber} is followed by chapters up to ${maxChapterNumber}. Patch prose first without runtimeStateDelta, then call inkos_apply_state_delta with deltas for chapters ${input.chapterNumber}..${maxChapterNumber}.`,
          { chapterNumber: input.chapterNumber, maxChapterNumber },
        );
      }
      const baseline = await loadBaselineSnapshotForChapter({
        bookDir,
        chapterNumber: input.chapterNumber,
        language: book.language,
      });
      const delta = normalizeHostStateDelta(input.runtimeStateDelta, input.chapterNumber, existingMeta?.title, baseline);
      validateExpireSelectors(baseline, delta);
      projectionArtifacts = buildRuntimeStateArtifactsFromSnapshot({
        snapshot: baseline,
        delta,
        language: book.language,
        allowReapply: false,
        allowNewHooks: input.allowNewHooks ?? true,
      });
    }

    const archivedVersion = await archiveChapterVersion(bookDir, input.chapterNumber, previousContent, "agent");
    const removedRuntimeFiles = await clearChapterRuntimeArtifacts(bookDir, input.chapterNumber);

    const spec = existingMeta?.lengthSpec ?? buildLengthSpec(book.chapterWordCount, book.language, book);
    const wordCount = countChapterLength(nextContent, spec.countingMode);
    const now = new Date().toISOString();
    const updatedIndex = chapters.map((entry) => {
      if (entry.number !== input.chapterNumber) return entry;
      const base: ChapterMeta = {
        ...entry,
        wordCount,
        updatedAt: now,
        provenance: "edited",
      };
      return projectionArtifacts ? clearStateProjectionObservations(base) : base;
    });

    const bookWrites: AtomicFileWrite[] = [
      { relativePath: join("chapters", located.fileName), content: nextContent },
      { relativePath: join("chapters", "index.json"), content: `${JSON.stringify(updatedIndex, null, 2)}\n` },
    ];
    if (projectionArtifacts) {
      bookWrites.push(...runtimeProjectionWrites(join("story", "snapshots", String(input.chapterNumber)), projectionArtifacts));
      if (input.chapterNumber >= liveState.manifest.lastAppliedChapter) {
        bookWrites.push(...runtimeProjectionWrites("story", projectionArtifacts));
      }
    }

    await syncWorkSourceArtifacts({
      projectRoot,
      workId: bookId,
      accept: true,
      writes: toProjectWrites(bookId, bookWrites),
      updatedAt: now,
    });

    return {
      kind: "host_chapter_patched",
      projectRoot,
      bookId,
      chapterNumber: input.chapterNumber,
      fileName: located.fileName,
      patchCount: input.patches.length,
      wordCount,
      countingMode: spec.countingMode,
      archivedVersionId: archivedVersion.id,
      clearedRuntimeFiles: removedRuntimeFiles,
      stateProjectionUpdated: Boolean(projectionArtifacts),
      ...(!projectionArtifacts ? {
        stateSyncNote: input.chapterNumber < maxChapterNumber
          ? `If factual/hook changes affect continuity, replay state deltas for chapters ${input.chapterNumber}..${maxChapterNumber} via inkos_apply_state_delta.`
          : `If factual/hook changes affect continuity, call inkos_apply_state_delta for chapter ${input.chapterNumber}.`,
      } : {}),
    };
  });
}

export async function replaceHostChapter(
  projectRoot: string,
  input: {
    readonly bookId?: string;
    readonly chapterNumber: number;
    readonly title?: string;
    readonly content: string;
    readonly runtimeStateDelta?: HostStateDeltaInput;
    readonly allowNewHooks?: boolean;
  },
) {
  if (!input.content.trim()) {
    throw new InkosMcpOperationError("CHAPTER_CONTENT_REQUIRED", "Replacement chapter content must be non-empty.");
  }
  const bookId = await resolveLongformBookId(projectRoot, input.bookId);
  const state = new StateManager(projectRoot);
  const bookDir = state.bookDir(bookId);

  return withBookLock(state, bookId, async () => {
    const [book, chapters, liveState] = await Promise.all([
      state.loadBookConfig(bookId),
      state.loadChapterIndex(bookId),
      loadRuntimeStateSnapshot(bookDir),
    ]);
    const located = await findChapterFile(bookDir, input.chapterNumber);
    if (!located) {
      throw new InkosMcpOperationError("CHAPTER_NOT_FOUND", `Chapter ${input.chapterNumber} not found in "${bookId}".`);
    }
    const existingMeta = chapters.find((c) => c.number === input.chapterNumber);
    const title = input.title?.trim() || existingMeta?.title || `Chapter ${input.chapterNumber}`;
    const rendered = renderChapterDocument(input.chapterNumber, title, input.content, book.language);
    const nextContent = rendered.endsWith("\n") ? rendered : `${rendered}\n`;
    const previousContent = await readFile(located.fullPath, "utf-8");

    const maxChapterNumber = chapters.reduce((max, c) => Math.max(max, c.number), 0);
    let projectionArtifacts: RuntimeStateArtifacts | null = null;
    if (input.runtimeStateDelta) {
      if (input.chapterNumber < maxChapterNumber) {
        throw new InkosMcpOperationError(
          "DOWNSTREAM_REPLAY_REQUIRED",
          `Chapter ${input.chapterNumber} is followed by chapters up to ${maxChapterNumber}. Replace prose first without runtimeStateDelta, then replay chapters ${input.chapterNumber}..${maxChapterNumber} via inkos_apply_state_delta.`,
          { chapterNumber: input.chapterNumber, maxChapterNumber },
        );
      }
      const baseline = await loadBaselineSnapshotForChapter({
        bookDir,
        chapterNumber: input.chapterNumber,
        language: book.language,
      });
      const delta = normalizeHostStateDelta(input.runtimeStateDelta, input.chapterNumber, title, baseline);
      validateExpireSelectors(baseline, delta);
      projectionArtifacts = buildRuntimeStateArtifactsFromSnapshot({
        snapshot: baseline,
        delta,
        language: book.language,
        allowReapply: false,
        allowNewHooks: input.allowNewHooks ?? true,
      });
    }

    const paddedNum = String(input.chapterNumber).padStart(4, "0");
    const nextFileName = `${paddedNum}_${sanitizeChapterFilename(title)}.md`;
    if (nextContent === previousContent && nextFileName === located.fileName && !projectionArtifacts) {
      throw new InkosMcpOperationError("REPLACE_NO_CHANGE", `Chapter ${input.chapterNumber} already has the supplied content and title.`);
    }

    const archivedVersion = await archiveChapterVersion(bookDir, input.chapterNumber, previousContent, "agent");
    const removedRuntimeFiles = await clearChapterRuntimeArtifacts(bookDir, input.chapterNumber);
    const spec = existingMeta?.lengthSpec ?? buildLengthSpec(book.chapterWordCount, book.language, book);
    const wordCount = countChapterLength(nextContent, spec.countingMode);
    const now = new Date().toISOString();

    const updatedIndex = chapters.map((entry) => {
      if (entry.number !== input.chapterNumber) return entry;
      const base: ChapterMeta = {
        ...entry,
        title,
        wordCount,
        updatedAt: now,
        provenance: "edited",
      };
      return projectionArtifacts ? clearStateProjectionObservations(base) : base;
    });

    const bookWrites: AtomicFileWrite[] = [
      { relativePath: join("chapters", nextFileName), content: nextContent },
      { relativePath: join("chapters", "index.json"), content: `${JSON.stringify(updatedIndex, null, 2)}\n` },
    ];
    if (projectionArtifacts) {
      bookWrites.push(...runtimeProjectionWrites(join("story", "snapshots", String(input.chapterNumber)), projectionArtifacts));
      if (input.chapterNumber >= liveState.manifest.lastAppliedChapter) {
        bookWrites.push(...runtimeProjectionWrites("story", projectionArtifacts));
      }
    }

    const projectWrites = toProjectWrites(bookId, bookWrites);
    const deletes = nextFileName !== located.fileName
      ? [join("works", bookId, "source", "chapters", located.fileName)]
      : [];

    await syncWorkSourceArtifacts(
      deletes.length > 0
        ? { projectRoot, workId: bookId, accept: true, writes: projectWrites, deletes, updatedAt: now }
        : { projectRoot, workId: bookId, accept: true, writes: projectWrites, updatedAt: now },
    );

    return {
      kind: "host_chapter_replaced",
      projectRoot,
      bookId,
      chapterNumber: input.chapterNumber,
      title,
      fileName: nextFileName,
      wordCount,
      countingMode: spec.countingMode,
      archivedVersionId: archivedVersion.id,
      clearedRuntimeFiles: removedRuntimeFiles,
      stateProjectionUpdated: Boolean(projectionArtifacts),
    };
  });
}

export async function applyHostStateDeltas(
  projectRoot: string,
  input: {
    readonly bookId?: string;
    readonly delta?: HostStateDeltaInput;
    readonly deltas?: ReadonlyArray<HostStateDeltaInput>;
    readonly allowNewHooks?: boolean;
  },
) {
  const rawDeltas = input.deltas?.length
    ? input.deltas
    : input.delta
      ? [input.delta]
      : [];
  if (rawDeltas.length === 0) {
    throw new InkosMcpOperationError("STATE_DELTA_REQUIRED", "Provide delta or a non-empty deltas array.");
  }

  const bookId = await resolveLongformBookId(projectRoot, input.bookId);
  const state = new StateManager(projectRoot);
  const bookDir = state.bookDir(bookId);

  return withBookLock(state, bookId, async () => {
    const [book, chapters, liveState] = await Promise.all([
      state.loadBookConfig(bookId),
      state.loadChapterIndex(bookId),
      loadRuntimeStateSnapshot(bookDir),
    ]);
    const chapterByNumber = new Map(chapters.map((entry) => [entry.number, entry]));
    const maxChapterNumber = chapters.reduce((max, entry) => Math.max(max, entry.number), 0);

    const orderedRawDeltas = rawDeltas.map((raw, index) => {
      if (raw.chapter === undefined) {
        throw new InkosMcpOperationError("STATE_DELTA_CHAPTER_REQUIRED", `Delta at index ${index} requires chapter.`);
      }
      const meta = chapterByNumber.get(raw.chapter);
      if (!meta) {
        throw new InkosMcpOperationError(
          "CHAPTER_NOT_FOUND",
          `Chapter ${raw.chapter} is not in chapters/index.json for "${bookId}".`,
          { bookId, chapterNumber: raw.chapter },
        );
      }
      return { raw, chapter: raw.chapter, title: meta.title };
    }).sort((a, b) => a.chapter - b.chapter);

    const first = orderedRawDeltas[0]!.chapter;
    const last = orderedRawDeltas[orderedRawDeltas.length - 1]!.chapter;
    for (let i = 0; i < orderedRawDeltas.length; i += 1) {
      if (orderedRawDeltas[i]!.chapter !== first + i) {
        throw new InkosMcpOperationError(
          "STATE_DELTA_RANGE_NOT_CONSECUTIVE",
          `Deltas must form a consecutive chapter range without duplicates or gaps (expected ${first + i}, got ${orderedRawDeltas[i]!.chapter}).`,
        );
      }
    }

    if (last < liveState.manifest.lastAppliedChapter) {
      throw new InkosMcpOperationError(
        "DOWNSTREAM_REPLAY_REQUIRED",
        `Live state is already at chapter ${liveState.manifest.lastAppliedChapter}, but supplied deltas stop at chapter ${last}. Supply consecutive deltas through at least chapter ${Math.max(liveState.manifest.lastAppliedChapter, maxChapterNumber)} so downstream snapshots stay consistent.`,
        {
          first,
          last,
          liveLastAppliedChapter: liveState.manifest.lastAppliedChapter,
          maxChapterNumber,
        },
      );
    }

    let baseline = await loadBaselineSnapshotForChapter({
      bookDir,
      chapterNumber: first,
      language: book.language,
    });
    if (baseline.manifest.lastAppliedChapter !== first - 1) {
      throw new InkosMcpOperationError(
        "STATE_PROJECTION_GAP",
        `Baseline snapshot ends at chapter ${baseline.manifest.lastAppliedChapter}, before requested chapter ${first}. Repair from chapter ${baseline.manifest.lastAppliedChapter + 1} first.`,
        {
          baselineLastAppliedChapter: baseline.manifest.lastAppliedChapter,
          firstPendingChapter: baseline.manifest.lastAppliedChapter + 1,
          requestedChapter: first,
        },
      );
    }

    const bookWrites: AtomicFileWrite[] = [];
    const appliedChapters: number[] = [];
    let latestArtifacts: RuntimeStateArtifacts | null = null;
    for (const entry of orderedRawDeltas) {
      const delta = normalizeHostStateDelta(entry.raw, entry.chapter, entry.title, baseline);
      validateExpireSelectors(baseline, delta);
      const artifacts = buildRuntimeStateArtifactsFromSnapshot({
        snapshot: baseline,
        delta,
        language: book.language,
        allowReapply: false,
        allowNewHooks: input.allowNewHooks ?? true,
      });
      baseline = artifacts.snapshot;
      latestArtifacts = artifacts;
      appliedChapters.push(delta.chapter);
      bookWrites.push(...runtimeProjectionWrites(join("story", "snapshots", String(delta.chapter)), artifacts));
    }

    if (latestArtifacts) {
      bookWrites.push(...runtimeProjectionWrites("story", latestArtifacts));
    }

    const updatedIndex = chapters.map((entry) => (
      entry.number >= first && entry.number <= last
        ? clearStateProjectionObservations(entry)
        : entry
    ));
    bookWrites.push({
      relativePath: join("chapters", "index.json"),
      content: `${JSON.stringify(updatedIndex, null, 2)}\n`,
    });

    await syncWorkSourceArtifacts({
      projectRoot,
      workId: bookId,
      accept: true,
      writes: toProjectWrites(bookId, bookWrites),
    });

    const remainingPendingChapters = updatedIndex
      .filter((entry) => entry.number > last)
      .map((entry) => entry.number);

    return {
      kind: "host_state_deltas_applied",
      projectRoot,
      bookId,
      appliedChapters,
      lastAppliedChapter: latestArtifacts!.snapshot.manifest.lastAppliedChapter,
      activeFactCount: latestArtifacts!.snapshot.currentState.facts.filter((f) => f.validUntilChapter === null).length,
      hookCount: latestArtifacts!.snapshot.hooks.hooks.length,
      summaryRowCount: latestArtifacts!.snapshot.chapterSummaries.rows.length,
      remainingPendingChapters,
    };
  });
}

export async function updateHostTruthFile(
  projectRoot: string,
  input: {
    readonly bookId?: string;
    readonly fileName: string;
    readonly content: string;
    readonly bookRulesData?: Record<string, unknown>;
  },
) {
  const bookId = await resolveLongformBookId(projectRoot, input.bookId);
  const rawName = input.fileName.trim();
  const normalizedCandidate = (rawName.endsWith(".md") ? rawName : `${rawName}.md`).toLowerCase();
  if (DERIVED_PROJECTION_FILES.has(normalizedCandidate)) {
    throw new InkosMcpOperationError(
      "DERIVED_PROJECTION_READ_ONLY",
      `"${normalizedCandidate}" is a derived projection generated from story/state/*.json. Use inkos_apply_state_delta to update state, hooks, or chapter summaries.`,
      { fileName: normalizedCandidate, recommendedTool: "inkos_apply_state_delta" },
    );
  }
  const fileName = assertSafeTruthFileName(input.fileName);

  const state = new StateManager(projectRoot);
  const bookDir = state.bookDir(bookId);

  return withBookLock(state, bookId, async () => {
    await state.ensureControlDocuments(bookId);
    const normalized = input.content.endsWith("\n") ? input.content : `${input.content}\n`;
    const bookWrites: AtomicFileWrite[] = [];

    if (fileName === "book_rules.md") {
      if (!input.bookRulesData) {
        throw new InkosMcpOperationError(
          "BOOK_RULES_DATA_REQUIRED",
          "Updating book_rules.md requires bookRulesData so story/book_rules.json stays synchronized.",
        );
      }
      const parsed = BookRulesSchema.parse({ version: "2", ...input.bookRulesData });
      bookWrites.push(
        { relativePath: join("story", "book_rules.md"), content: normalized },
        { relativePath: join("story", "book_rules.json"), content: `${JSON.stringify(parsed, null, 2)}\n` },
      );
    } else {
      const targetPath = safeChildPath(join(bookDir, "story"), fileName);
      await mkdir(join(targetPath, ".."), { recursive: true });
      bookWrites.push({ relativePath: join("story", fileName), content: normalized });
    }

    await syncWorkSourceArtifacts({
      projectRoot,
      workId: bookId,
      accept: true,
      writes: toProjectWrites(bookId, bookWrites),
    });

    return {
      kind: "truth_file_updated",
      projectRoot,
      bookId,
      fileName,
      sourcePath: `source/story/${toPosixPath(fileName)}`,
      byteLength: Buffer.byteLength(normalized, "utf-8"),
    };
  });
}

export async function updateHostBookConfig(
  projectRoot: string,
  input: {
    readonly bookId?: string;
    readonly title?: string;
    readonly platform?: string;
    readonly genre?: string;
    readonly status?: BookConfig["status"];
    readonly targetChapters?: number;
    readonly chapterWordCount?: number;
    readonly minChapterLength?: number | null;
    readonly maxChapterLength?: number | null;
  },
) {
  const bookId = await resolveLongformBookId(projectRoot, input.bookId);
  const state = new StateManager(projectRoot);

  return withBookLock(state, bookId, async () => {
    const current = await state.loadBookConfig(bookId);
    const now = new Date().toISOString();
    const nextCandidate: Record<string, unknown> = {
      ...current,
      ...(input.title !== undefined ? { title: input.title.trim() } : {}),
      ...(input.platform !== undefined ? { platform: input.platform.trim() } : {}),
      ...(input.genre !== undefined ? { genre: input.genre.trim() } : {}),
      ...(input.status !== undefined ? { status: input.status } : {}),
      ...(input.targetChapters !== undefined ? { targetChapters: input.targetChapters } : {}),
      ...(input.chapterWordCount !== undefined ? { chapterWordCount: input.chapterWordCount } : {}),
      updatedAt: now,
    };
    if (input.minChapterLength === null) {
      delete nextCandidate.minChapterLength;
    } else if (input.minChapterLength !== undefined) {
      nextCandidate.minChapterLength = input.minChapterLength;
    }
    if (input.maxChapterLength === null) {
      delete nextCandidate.maxChapterLength;
    } else if (input.maxChapterLength !== undefined) {
      nextCandidate.maxChapterLength = input.maxChapterLength;
    }

    const updated = BookConfigSchema.parse(nextCandidate);
    if (
      updated.minChapterLength !== undefined
      && updated.maxChapterLength !== undefined
      && updated.minChapterLength > updated.maxChapterLength
    ) {
      throw new InkosMcpOperationError(
        "INVALID_LENGTH_BOUNDS",
        `minChapterLength (${updated.minChapterLength}) cannot exceed maxChapterLength (${updated.maxChapterLength}).`,
      );
    }

    await syncWorkSourceArtifacts({
      projectRoot,
      workId: bookId,
      accept: true,
      title: updated.title,
      updatedAt: now,
      writes: toProjectWrites(bookId, [
        { relativePath: "book.json", content: `${JSON.stringify(updated, null, 2)}\n` },
      ]),
    });

    return {
      kind: "book_config_updated",
      projectRoot,
      bookId,
      book: updated,
    };
  });
}

export async function renameHostEntity(
  projectRoot: string,
  input: {
    readonly bookId?: string;
    readonly oldValue: string;
    readonly newValue: string;
    readonly entityType?: "protagonist" | "character" | "location" | "organization";
  },
) {
  const bookId = await resolveLongformBookId(projectRoot, input.bookId);
  const state = new StateManager(projectRoot);

  return withBookLock(state, bookId, async () => {
    const before = await captureWorkSourceState(projectRoot, bookId);
    const execution = await executeEditTransaction(
      {
        bookDir: (id) => state.bookDir(id),
        loadChapterIndex: (id) => state.loadChapterIndex(id),
        saveChapterIndex: (id, index) => state.saveChapterIndex(id, index),
      },
      {
        kind: "entity-rename",
        bookId,
        entityType: input.entityType ?? "character",
        oldValue: input.oldValue,
        newValue: input.newValue,
      },
    );
    const changed = await changedWorkSourcePaths(projectRoot, bookId, before);
    if (changed.length > 0) {
      await syncWorkSourceArtifacts({
        projectRoot,
        workId: bookId,
        accept: true,
        acceptPaths: changed,
      });
    }
    return {
      ...execution,
      kind: "entity_renamed",
      projectRoot,
    };
  });
}

export async function exportHostBook(
  projectRoot: string,
  input: {
    readonly bookId?: string;
    readonly format?: "txt" | "md" | "epub";
    readonly outputPath?: string;
  } = {},
) {
  const bookId = await resolveLongformBookId(projectRoot, input.bookId);
  const state = new StateManager(projectRoot);
  const bookDir = state.bookDir(bookId);
  const resolvedOutput = input.outputPath?.trim() ? resolve(projectRoot, input.outputPath.trim()) : undefined;

  const result = await writeExportArtifact(state, bookId, {
    format: input.format ?? "txt",
    ...(resolvedOutput ? { outputPath: resolvedOutput } : {}),
  });

  const relToBook = toPosixPath(relative(bookDir, result.outputPath));
  if (relToBook && !relToBook.startsWith("../") && relToBook !== "..") {
    await syncWorkSourceArtifacts({
      projectRoot,
      workId: bookId,
      accept: true,
      acceptPaths: [`source/${relToBook}`],
    });
  }

  return {
    projectRoot,
    bookId,
    fileName: basename(result.outputPath),
    ...result,
  };
}

export async function rollbackHostBook(
  projectRoot: string,
  input: {
    readonly bookId?: string;
    readonly targetChapter: number;
    readonly confirm?: boolean;
  },
) {
  if (input.confirm !== true) {
    throw new InkosMcpOperationError(
      "CONFIRMATION_REQUIRED",
      `Rolling back to chapter ${input.targetChapter} permanently discards all later chapters and snapshots. Re-call with confirm: true to proceed.`,
      { targetChapter: input.targetChapter },
    );
  }
  const bookId = await resolveLongformBookId(projectRoot, input.bookId);
  const state = new StateManager(projectRoot);

  return withBookLock(state, bookId, async () => {
    const before = await captureWorkSourceState(projectRoot, bookId);
    const discardedChapters = await state.rollbackToChapter(bookId, input.targetChapter);
    const changed = await changedWorkSourcePaths(projectRoot, bookId, before);
    if (changed.length > 0) {
      await syncWorkSourceArtifacts({
        projectRoot,
        workId: bookId,
        accept: true,
        acceptPaths: changed,
      });
    }
    return {
      kind: "book_rolled_back",
      projectRoot,
      bookId,
      targetChapter: input.targetChapter,
      discardedChapters,
    };
  });
}

export interface HostImportManuscriptInput {
  readonly bookId?: string;
  readonly title?: string;
  readonly genre?: string;
  readonly platform?: Platform;
  readonly language?: "zh" | "en";
  readonly chapterWordCount?: number;
  readonly targetChapters?: number;
  readonly sourcePath?: string;
  readonly chapters?: ReadonlyArray<{ readonly title: string; readonly content: string }>;
  readonly splitPattern?: string;
  readonly includePreamble?: boolean;
  readonly fromChapter?: number;
  readonly maxChapter?: number;
  readonly archiveDiscardedAfterCutoff?: boolean;
  readonly continuationDirection?: string;
  readonly createBook?: boolean;
  readonly dryRun?: boolean;
}

export interface HostBootstrapFactInput {
  readonly subject: string;
  readonly predicate: string;
  readonly object: string;
  readonly validFromChapter?: number;
  readonly validUntilChapter?: number | null;
  readonly sourceChapter?: number;
}

export interface HostBootstrapHookInput {
  readonly hookId: string;
  readonly startChapter?: number;
  readonly type: string;
  readonly status?: HookRecord["status"];
  readonly lastAdvancedChapter?: number;
  readonly expectedPayoff: string;
  readonly notes: string;
  readonly dependsOn?: ReadonlyArray<string>;
  readonly paysOffInArc?: string;
  readonly knownBy?: ReadonlyArray<string>;
  readonly revealAfterChapter?: number;
}

export interface HostBootstrapSummaryInput {
  readonly chapter: number;
  readonly title?: string;
  readonly characters?: string;
  readonly events: string;
  readonly stateChanges?: string;
  readonly hookActivity?: string;
  readonly mood?: string;
  readonly chapterType?: string;
}

export interface HostBootstrapImportedStateInput {
  readonly bookId?: string;
  readonly throughChapter: number;
  readonly facts: ReadonlyArray<HostBootstrapFactInput>;
  readonly hooks: ReadonlyArray<HostBootstrapHookInput>;
  readonly chapterSummaries: ReadonlyArray<HostBootstrapSummaryInput>;
  readonly overwrite?: boolean;
  readonly allowNonImported?: boolean;
}

function inferManuscriptLanguage(chapters: ReadonlyArray<SplitChapter>): "zh" | "en" {
  const sample = chapters.slice(0, 3).map((ch) => `${ch.title}\n${ch.content.slice(0, 800)}`).join("\n");
  const cjk = (sample.match(/[\u4e00-\u9fff]/g) ?? []).length;
  const latin = (sample.match(/[A-Za-z]/g) ?? []).length;
  return cjk >= latin * 0.25 ? "zh" : "en";
}

function inferMedianChapterLength(lengths: ReadonlyArray<number>, language: "zh" | "en"): number {
  if (lengths.length === 0) return language === "en" ? 2500 : 3000;
  const sorted = [...lengths].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)]!;
  const rounded = Math.round(median / 100) * 100;
  return Math.max(1000, Math.min(10000, rounded || (language === "en" ? 2500 : 3000)));
}

function buildDiscardedReferenceMarkdown(
  discarded: ReadonlyArray<SplitChapter>,
  cutoffChapter: number,
  language: "zh" | "en",
): string {
  const header = language === "en"
    ? [
        `# Discarded Source Chapters After Cutoff (After Chapter ${cutoffChapter})`,
        "",
        "> Non-canonical reference archived during continuation cutoff import. Do NOT treat events here as established canon unless explicitly salvaged by the author in author_intent.md.",
        "",
      ]
    : [
        `# 截断点之后已舍弃的原著章节参考（第 ${cutoffChapter} 章之后）`,
        "",
        "> 此文件为截断导入时归档的非正典参考资料（用于回溯烂尾原因或挑选可回收的世界观设定）。除非作者在 author_intent.md 中明确采用，否则严禁当作既成正典。",
        "",
      ];
  const body = discarded.map((ch, idx) => {
    const origNum = cutoffChapter + idx + 1;
    const heading = language === "en"
      ? `## Original Chapter ${origNum}: ${ch.title}`
      : `## 原著第${origNum}章 ${ch.title}`;
    return `${heading}\n\n${ch.content.trim()}`;
  });
  return [...header, ...body, ""].join("\n\n");
}

function buildInitialContinuationAuthorIntent(
  title: string,
  importedCount: number,
  discardedCount: number,
  direction: string | undefined,
  language: "zh" | "en",
): string {
  if (language === "en") {
    return [
      `# Author Intent — ${title} (Continuation)`,
      "",
      `- **Imported Canon**: Chapters 1–${importedCount} (authoritative source prose; do not rewrite unless explicitly requested).`,
      ...(discardedCount > 0
        ? [`- **Cutoff / Retcon**: ${discardedCount} later source chapter(s) were discarded after chapter ${importedCount} and archived in \`story/discarded_reference.md\` as non-canonical reference.`]
        : []),
      "",
      "## Continuation Direction",
      direction?.trim() || "(Pending author direction — record ending goals, kept/retconned plotlines, and tonal boundaries here.)",
      "",
    ].join("\n");
  }
  return [
    `# 创作意图 — 《${title}》（原线续写）`,
    "",
    `- **已导入正典**：第 1–${importedCount} 章（原著正文为最高事实依据，未经明确要求不改动原文）。`,
    ...(discardedCount > 0
      ? [`- **截断重续（Retcon）**：原著第 ${importedCount} 章之后的 ${discardedCount} 章已舍弃，并作为非正典参考归档至 \`story/discarded_reference.md\`，便于按需吸收有效设定而不污染正典。`]
      : []),
    "",
    "## 续写方向与救场目标",
    direction?.trim() || "（待补充：记录期望的剧情走向、需回收的核心伏笔、需规避的烂尾问题与结局目标。）",
    "",
  ].join("\n");
}

function buildInitialContinuationCurrentFocus(
  importedCount: number,
  language: "zh" | "en",
): string {
  if (language === "en") {
    return [
      "# Current Focus",
      "",
      `## Continuation Point: Ready after imported Chapter ${importedCount} (Next chapter: ${importedCount + 1})`,
      "",
      "- Step 1: Compile `story/style_guide.md` (voice, rhythm, character speech tics, verbatim style anchors), `story/book_rules.md`, `story/outline/*`, and `story/roles/*` via `inkos_update_truth_file`.",
      `- Step 2: Populate chapter ${importedCount} milestone state (active facts, unresolved hooks, key/recent chapter summaries) via \`inkos_bootstrap_imported_state\`.`,
      `- Step 3: Draft and commit chapter ${importedCount + 1} via \`inkos_get_book_context(recentChapterCount: 3, view: "writer", includeStyleAnchors: true)\` + \`inkos_commit_chapter\`.`,
      "",
    ].join("\n");
  }
  return [
    "# 当前创作焦点",
    "",
    `## 续写衔接点：已导入至第 ${importedCount} 章（下一续写章：第 ${importedCount + 1} 章）`,
    "",
    "- 第一步：基于原著样本用 `inkos_update_truth_file` 补齐 `style_guide.md`（续写文风与角色声纹/口癖 + 原著示范邻段）、`book_rules.md`、`outline/story_frame.md`、`outline/volume_map.md` 与主要 `roles/*`。",
    `- 第二步：调用 \`inkos_bootstrap_imported_state(throughChapter: ${importedCount}, ...)\` 一次性建立截断点账本（活跃事实、未回收伏笔、关键/近期章节摘要），跳过逐章重放。`,
    `- 第三步：调用 \`inkos_get_book_context(recentChapterCount: 3, view: "writer", includeStyleAnchors: true, includeHookEvidence: true)\` 后直接用 \`inkos_commit_chapter\` 续写第 ${importedCount + 1} 章。`,
    "",
  ].join("\n");
}

/**
 * Deterministic zero-LLM manuscript import for continuation writing and dropped-novel rescue.
 * Supports single-file splitting (with preamble & cutoff truncation), directory import,
 * or inline chapter arrays, plus dry-run preview and stratified style sample extraction.
 */
export async function importHostManuscript(
  projectRoot: string,
  input: HostImportManuscriptInput,
) {
  const hasSourcePath = Boolean(input.sourcePath?.trim());
  const hasInlineChapters = Boolean(input.chapters && input.chapters.length > 0);
  if (hasSourcePath === hasInlineChapters) {
    throw new InkosMcpOperationError(
      "INVALID_ARGUMENTS",
      'Provide exactly one of "sourcePath" (local .txt/.md file or directory) or non-empty "chapters" array.',
    );
  }

  let selectedChapters: ReadonlyArray<SplitChapter> = [];
  let discardedAfterCutoff: ReadonlyArray<SplitChapter> = [];
  let totalDetected = 0;
  let preamble = "";
  let detectedStrategy: "custom-pattern" | "standard-headings" | "numeric-headings" | "directory" | "inline" | "none" = "none";

  if (hasSourcePath) {
    const resolvedSource = resolve(projectRoot, input.sourcePath!.trim());
    let sourceStat;
    try {
      sourceStat = await stat(resolvedSource);
    } catch (error) {
      throw new InkosMcpOperationError(
        "SOURCE_NOT_FOUND",
        `Source path does not exist: ${resolvedSource}`,
        { sourcePath: resolvedSource, cause: String(error) },
      );
    }

    if (sourceStat.isDirectory()) {
      const all = (await loadChaptersFromPath(resolvedSource, input.splitPattern)).map(continuationChapter);
      totalDetected = all.length;
      const startIdx = Math.max(0, (input.fromChapter ?? 1) - 1);
      const endIdx = input.maxChapter !== undefined
        ? Math.max(startIdx, Math.min(all.length, input.maxChapter))
        : all.length;
      selectedChapters = all.slice(startIdx, endIdx);
      discardedAfterCutoff = endIdx < all.length ? all.slice(endIdx) : [];
      detectedStrategy = "directory";
    } else {
      const rawText = await readFile(resolvedSource, "utf-8");
      const detailed = splitChaptersDetailed(rawText, {
        pattern: input.splitPattern,
        includePreamble: input.includePreamble ?? false,
        fromChapter: input.fromChapter,
        maxChapter: input.maxChapter,
      });
      preamble = detailed.preamble;
      detectedStrategy = detailed.detectedStrategy;
      if (detailed.totalDetected === 0 && !input.splitPattern && rawText.trim()) {
        const fallbackTitle = basename(resolvedSource).replace(/\.(md|txt)$/i, "") || "第1章";
        selectedChapters = [{ title: fallbackTitle, content: rawText.trim() }];
        totalDetected = 1;
      } else {
        selectedChapters = detailed.chapters;
        discardedAfterCutoff = detailed.discardedAfterCutoff;
        totalDetected = detailed.totalDetected;
      }
    }
  } else {
    const all = input.chapters!.map((ch) => ({
      title: ch.title.trim(),
      content: ch.content.trim(),
    }));
    totalDetected = all.length;
    const startIdx = Math.max(0, (input.fromChapter ?? 1) - 1);
    const endIdx = input.maxChapter !== undefined
      ? Math.max(startIdx, Math.min(all.length, input.maxChapter))
      : all.length;
    selectedChapters = all.slice(startIdx, endIdx);
    discardedAfterCutoff = endIdx < all.length ? all.slice(endIdx) : [];
    detectedStrategy = "inline";
  }

  if (selectedChapters.length === 0) {
    throw new InkosMcpOperationError(
      "CHAPTER_IMPORT_EMPTY_CONTENT",
      "No chapters matched the source or chapter range.",
      { totalDetected, fromChapter: input.fromChapter ?? 1, maxChapter: input.maxChapter ?? null, detectedStrategy },
    );
  }
  const emptyChapters = selectedChapters
    .map((ch, idx) => (ch.content.trim() ? null : idx + 1))
    .filter((num): num is number => num !== null);
  if (emptyChapters.length > 0) {
    throw new InkosMcpOperationError(
      "CHAPTER_IMPORT_EMPTY_CONTENT",
      `Empty content found in chapter(s): ${emptyChapters.join(", ")}`,
      { emptyChapters },
    );
  }

  const language: "zh" | "en" = input.language ?? inferManuscriptLanguage(selectedChapters);
  const countingMode = language === "en" ? "en_words" : "zh_chars";
  const chapterLengths = selectedChapters.map((ch) => countChapterLength(ch.content, countingMode));
  const totalLength = chapterLengths.reduce((sum, n) => sum + n, 0);
  const inferredWordCount = input.chapterWordCount ?? inferMedianChapterLength(chapterLengths, language);
  const styleSamples = sampleStyleReferenceText({
    chapters: selectedChapters.map((ch, idx) => ({ number: idx + 1, title: ch.title, content: ch.content })),
    maxChars: 14_000,
    language,
  });

  const chapterPreviews = selectedChapters.map((ch, idx) => ({
    number: idx + 1,
    title: ch.title,
    wordCount: chapterLengths[idx]!,
  }));

  if (input.dryRun) {
    return {
      kind: "manuscript_import_preview",
      dryRun: true,
      projectRoot,
      language,
      detectedStrategy,
      totalDetected,
      selectedCount: selectedChapters.length,
      discardedCount: discardedAfterCutoff.length,
      hasPreamble: Boolean(preamble),
      preamblePreview: preamble ? preamble.slice(0, 300) : null,
      totalLength,
      inferredChapterWordCount: inferredWordCount,
      chapters: chapterPreviews,
      discardedTitles: discardedAfterCutoff.map((ch, idx) => ({
        originalNumber: selectedChapters.length + (input.fromChapter ?? 1) - 1 + idx + 1,
        title: ch.title,
      })),
      sampleStylePassages: styleSamples,
    };
  }

  const derivedTitle = input.title?.trim()
    || input.bookId?.trim()
    || (input.sourcePath ? basename(input.sourcePath.trim()).replace(/\.(md|txt)$/i, "") : "");
  const requestedBookId = input.bookId?.trim()
    ? assertSafeBookId(input.bookId.trim(), "bookId")
    : derivedTitle
      ? deriveBookIdFromTitle(derivedTitle)
      : await resolveLongformBookId(projectRoot);
  const bookId = assertSafeBookId(requestedBookId, "bookId");

  const state = new StateManager(projectRoot);
  const bookDir = state.bookDir(bookId);
  let existingBook: BookConfig | null = null;
  try {
    existingBook = await state.loadBookConfig(bookId);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  if (!existingBook && input.createBook === false) {
    throw new InkosMcpOperationError(
      "BOOK_NOT_FOUND",
      `Book "${bookId}" does not exist and createBook is false.`,
      { bookId },
    );
  }

  const now = new Date().toISOString();
  const title = input.title?.trim() || existingBook?.title || bookId;
  const genre = input.genre?.trim() || existingBook?.genre || (language === "en" ? "general" : "其他");
  const platform: Platform = PlatformSchema.parse(input.platform ?? existingBook?.platform ?? "other");
  const targetChapters = input.targetChapters ?? Math.max(selectedChapters.length + 30, existingBook?.targetChapters ?? 50);

  if (!existingBook) {
    await mkdir(join(bookDir, "chapters"), { recursive: true });
    await mkdir(join(bookDir, "story", "outline"), { recursive: true });
    await mkdir(join(bookDir, "story", "roles", language === "en" ? "major" : "主要角色"), { recursive: true });
    await mkdir(join(bookDir, "story", "roles", language === "en" ? "minor" : "次要角色"), { recursive: true });
    const manifest = createWorkManifest({
      id: bookId,
      title,
      profileId: "longform-novel",
      language,
      now,
    });
    await saveWorkManifest(projectRoot, manifest);
  }

  return withBookLock(state, bookId, async () => {
    const existingIndex = existingBook ? await state.loadChapterIndex(bookId) : [];
    if (existingIndex.length > 0) {
      throw new InkosMcpOperationError(
        "BOOK_ALREADY_HAS_CHAPTERS",
        `Book "${bookId}" already has ${existingIndex.length} chapter(s). Create a new bookId or roll back to chapter 0 before importing a fresh manuscript.`,
        { bookId, existingChapterCount: existingIndex.length },
      );
    }

    const bookConfig = BookConfigSchema.parse({
      ...(existingBook ?? {}),
      id: bookId,
      title,
      genre,
      platform,
      status: "outlining",
      targetChapters,
      chapterWordCount: inferredWordCount,
      language,
      createdAt: existingBook?.createdAt ?? now,
      updatedAt: now,
    });

    const initialSnapshot: RuntimeStateSnapshot = {
      manifest: StateManifestSchema.parse({
        schemaVersion: 2,
        language,
        lastAppliedChapter: 0,
        projectionVersion: 1,
      }),
      currentState: CurrentStateStateSchema.parse({ chapter: 0, facts: [] }),
      hooks: HooksStateSchema.parse({ hooks: [] }),
      chapterSummaries: ChapterSummariesStateSchema.parse({ rows: [] }),
    };
    const initialProjection: RuntimeStateProjection = {
      snapshot: initialSnapshot,
      currentStateMarkdown: renderCurrentStateProjection(initialSnapshot.currentState, language),
      hooksMarkdown: renderHooksProjection(initialSnapshot.hooks, language),
      chapterSummariesMarkdown: renderChapterSummariesProjection(initialSnapshot.chapterSummaries, language),
    };

    const indexEntries: ChapterMeta[] = [];
    const bookWrites: AtomicFileWrite[] = [
      { relativePath: "book.json", content: `${JSON.stringify(bookConfig, null, 2)}\n` },
      ...runtimeProjectionWrites("story", initialProjection),
      ...runtimeProjectionWrites(join("story", "snapshots", "0"), initialProjection),
    ];

    for (let i = 0; i < selectedChapters.length; i++) {
      const ch = selectedChapters[i]!;
      const chapterNumber = i + 1;
      const wordCount = chapterLengths[i]!;
      const paddedNum = String(chapterNumber).padStart(4, "0");
      const fileName = `${paddedNum}_${sanitizeChapterFilename(ch.title)}.md`;
      const docContent = renderChapterDocument(chapterNumber, ch.title, ch.content, language);

      bookWrites.push({
        relativePath: join("chapters", fileName),
        content: docContent,
      });
      indexEntries.push(ChapterMetaSchema.parse({
        number: chapterNumber,
        title: ch.title,
        wordCount,
        createdAt: now,
        updatedAt: now,
        observations: [],
        provenance: "imported",
        lengthSpec: buildLengthSpec(Math.max(1, wordCount), language),
      }));
    }

    bookWrites.push({
      relativePath: join("chapters", "index.json"),
      content: `${JSON.stringify(indexEntries, null, 2)}\n`,
    });

    const existingAuthorIntent = await readTextIfPresent(safeChildPath(bookDir, "story/author_intent.md"));
    if (!existingAuthorIntent?.trim() || input.continuationDirection?.trim()) {
      bookWrites.push({
        relativePath: join("story", "author_intent.md"),
        content: buildInitialContinuationAuthorIntent(
          title,
          selectedChapters.length,
          discardedAfterCutoff.length,
          input.continuationDirection,
          language,
        ),
      });
    }
    const existingCurrentFocus = await readTextIfPresent(safeChildPath(bookDir, "story/current_focus.md"));
    if (!existingCurrentFocus?.trim()) {
      bookWrites.push({
        relativePath: join("story", "current_focus.md"),
        content: buildInitialContinuationCurrentFocus(selectedChapters.length, language),
      });
    }

    const shouldArchiveDiscarded = discardedAfterCutoff.length > 0 && (input.archiveDiscardedAfterCutoff ?? true);
    if (shouldArchiveDiscarded) {
      bookWrites.push({
        relativePath: join("story", "discarded_reference.md"),
        content: buildDiscardedReferenceMarkdown(discardedAfterCutoff, selectedChapters.length, language),
      });
    }

    await syncWorkSourceArtifacts({
      projectRoot,
      workId: bookId,
      accept: true,
      writes: toProjectWrites(bookId, bookWrites),
      updatedAt: now,
    });

    return {
      kind: "manuscript_imported",
      projectRoot,
      bookId,
      title,
      language,
      detectedStrategy,
      importedCount: selectedChapters.length,
      totalDetected,
      discardedCount: discardedAfterCutoff.length,
      discardedReferencePath: shouldArchiveDiscarded ? "story/discarded_reference.md" : null,
      hasPreamble: Boolean(preamble),
      totalLength,
      chapterWordCount: inferredWordCount,
      nextChapterNumber: selectedChapters.length + 1,
      chapters: chapterPreviews,
      sampleStylePassages: styleSamples,
      nextSteps: [
        "1. Write continuation story/style_guide.md (voice, cadence, character speech tics, verbatim anchors), story/book_rules.md, story/outline/story_frame.md, story/outline/volume_map.md, and story/roles/* via inkos_update_truth_file.",
        `2. Bootstrap milestone runtime state directly at chapter ${selectedChapters.length} via inkos_bootstrap_imported_state(bookId: "${bookId}", throughChapter: ${selectedChapters.length}, facts: [...], hooks: [...], chapterSummaries: [...]).`,
        `3. Author chapter ${selectedChapters.length + 1} with inkos_get_book_context(bookId: "${bookId}", recentChapterCount: 3, view: "writer", includeStyleAnchors: true, includeHookEvidence: true) + inkos_commit_chapter.`,
      ],
    };
  });
}

/**
 * Atomically bootstrap a validated Schema v2 runtime state snapshot directly at
 * an imported cutoff chapter N — avoiding N sequential LLM replay turns for long
 * imported novels while keeping live state, snapshot/N, and work.json 100% valid.
 */
export async function bootstrapImportedState(
  projectRoot: string,
  input: HostBootstrapImportedStateInput,
) {
  const bookId = await resolveLongformBookId(projectRoot, input.bookId);
  const state = new StateManager(projectRoot);
  const bookDir = state.bookDir(bookId);

  return withBookLock(state, bookId, async () => {
    const [book, chapters] = await Promise.all([
      state.loadBookConfig(bookId),
      state.loadChapterIndex(bookId),
    ]);
    const sortedChapters = [...chapters].sort((a, b) => a.number - b.number);
    const maxExistingChapter = sortedChapters.at(-1)?.number ?? 0;

    if (!Number.isInteger(input.throughChapter) || input.throughChapter < 1 || input.throughChapter > maxExistingChapter) {
      throw new InkosMcpOperationError(
        "INVALID_CHAPTER_RANGE",
        `throughChapter (${input.throughChapter}) must be an integer between 1 and ${maxExistingChapter}.`,
        { throughChapter: input.throughChapter, maxExistingChapter },
      );
    }

    const chapterByNumber = new Map(sortedChapters.map((c) => [c.number, c]));
    for (let ch = 1; ch <= input.throughChapter; ch++) {
      const meta = chapterByNumber.get(ch);
      if (!meta) {
        throw new InkosMcpOperationError(
          "MISSING_CHAPTER_INDEX",
          `Chapter ${ch} is missing from chapters/index.json; cannot bootstrap through chapter ${input.throughChapter}.`,
          { missingChapter: ch, throughChapter: input.throughChapter },
        );
      }
      if (!input.allowNonImported && meta.provenance !== "imported") {
        throw new InkosMcpOperationError(
          "NON_IMPORTED_CHAPTER_IN_BOOTSTRAP",
          `Chapter ${ch} has provenance "${meta.provenance}", not "imported". Pass allowNonImported: true only if you intentionally want to overwrite non-imported state.`,
          { chapter: ch, provenance: meta.provenance },
        );
      }
    }

    let existingManifestChapter = 0;
    let projectionVersion = 1;
    try {
      const current = await loadRuntimeStateSnapshot(bookDir);
      existingManifestChapter = current.manifest.lastAppliedChapter;
      projectionVersion = current.manifest.projectionVersion;
    } catch {
      // Initial or uninitialized state is allowed.
    }
    if (existingManifestChapter > 0 && !input.overwrite) {
      throw new InkosMcpOperationError(
        "STATE_ALREADY_INITIALIZED",
        `Book "${bookId}" already has runtime state applied through chapter ${existingManifestChapter}. Pass overwrite: true to replace it.`,
        { bookId, existingManifestChapter },
      );
    }

    const normalizedFacts: CurrentStateFact[] = input.facts.map((raw, idx) => {
      const validFromChapter = raw.validFromChapter ?? raw.sourceChapter ?? input.throughChapter;
      const sourceChapter = raw.sourceChapter ?? validFromChapter;
      const validUntilChapter = raw.validUntilChapter === undefined ? null : raw.validUntilChapter;
      if (validFromChapter < 0 || validFromChapter > input.throughChapter) {
        throw new InkosMcpOperationError(
          "INVALID_FACT_CHAPTER",
          `facts[${idx}].validFromChapter (${validFromChapter}) must be within 0..${input.throughChapter}.`,
        );
      }
      if (sourceChapter < 0 || sourceChapter > input.throughChapter) {
        throw new InkosMcpOperationError(
          "INVALID_FACT_CHAPTER",
          `facts[${idx}].sourceChapter (${sourceChapter}) must be within 0..${input.throughChapter}.`,
        );
      }
      if (validUntilChapter !== null && (validUntilChapter < validFromChapter || validUntilChapter > input.throughChapter)) {
        throw new InkosMcpOperationError(
          "INVALID_FACT_CHAPTER",
          `facts[${idx}].validUntilChapter (${validUntilChapter}) must be null or within ${validFromChapter}..${input.throughChapter}.`,
        );
      }
      return CurrentStateFactSchema.parse({
        subject: raw.subject.trim(),
        predicate: raw.predicate.trim(),
        object: raw.object.trim(),
        validFromChapter,
        validUntilChapter,
        sourceChapter,
      });
    });

    const normalizedHooks: HookRecord[] = input.hooks.map((raw, idx) => {
      const startChapter = raw.startChapter ?? input.throughChapter;
      const lastAdvancedChapter = raw.lastAdvancedChapter ?? startChapter;
      if (startChapter < 0 || startChapter > input.throughChapter) {
        throw new InkosMcpOperationError(
          "INVALID_HOOK_CHAPTER",
          `hooks[${idx}].startChapter (${startChapter}) must be within 0..${input.throughChapter}.`,
        );
      }
      if (lastAdvancedChapter < startChapter || lastAdvancedChapter > input.throughChapter) {
        throw new InkosMcpOperationError(
          "INVALID_HOOK_CHAPTER",
          `hooks[${idx}].lastAdvancedChapter (${lastAdvancedChapter}) must be within ${startChapter}..${input.throughChapter}.`,
        );
      }
      const uniqueKnownBy = raw.knownBy
        ? [...new Set(raw.knownBy.map((name) => name.trim()).filter(Boolean))]
        : undefined;
      return HookRecordSchema.parse({
        hookId: raw.hookId.trim(),
        startChapter,
        type: raw.type.trim(),
        status: raw.status ?? "open",
        lastAdvancedChapter,
        expectedPayoff: raw.expectedPayoff.trim(),
        notes: raw.notes.trim(),
        ...(raw.dependsOn ? { dependsOn: raw.dependsOn.map((d) => d.trim()).filter(Boolean) } : {}),
        ...(raw.paysOffInArc?.trim() ? { paysOffInArc: raw.paysOffInArc.trim() } : {}),
        ...(uniqueKnownBy ? { knownBy: uniqueKnownBy } : {}),
        ...(raw.revealAfterChapter !== undefined ? { revealAfterChapter: raw.revealAfterChapter } : {}),
      });
    });

    const normalizedSummaries: ChapterSummaryRow[] = input.chapterSummaries
      .map((raw, idx) => {
        if (!Number.isInteger(raw.chapter) || raw.chapter < 1 || raw.chapter > input.throughChapter) {
          throw new InkosMcpOperationError(
            "INVALID_SUMMARY_CHAPTER",
            `chapterSummaries[${idx}].chapter (${raw.chapter}) must be within 1..${input.throughChapter}.`,
          );
        }
        const meta = chapterByNumber.get(raw.chapter);
        return ChapterSummaryRowSchema.parse({
          chapter: raw.chapter,
          title: raw.title?.trim() || meta?.title || `第${raw.chapter}章`,
          characters: (raw.characters ?? "").trim(),
          events: raw.events.trim(),
          stateChanges: (raw.stateChanges ?? "").trim(),
          hookActivity: (raw.hookActivity ?? "").trim(),
          mood: (raw.mood ?? "").trim(),
          chapterType: (raw.chapterType ?? "imported").trim(),
        });
      })
      .sort((a, b) => a.chapter - b.chapter);

    const snapshot: RuntimeStateSnapshot = {
      manifest: StateManifestSchema.parse({
        schemaVersion: 2,
        language: book.language,
        lastAppliedChapter: input.throughChapter,
        projectionVersion,
      }),
      currentState: CurrentStateStateSchema.parse({
        chapter: input.throughChapter,
        facts: normalizedFacts.sort((left, right) => (
          left.predicate.localeCompare(right.predicate)
          || left.object.localeCompare(right.object)
        )),
      }),
      hooks: HooksStateSchema.parse({
        hooks: normalizedHooks.sort((left, right) => (
          left.startChapter - right.startChapter
          || left.lastAdvancedChapter - right.lastAdvancedChapter
          || left.hookId.localeCompare(right.hookId)
        )),
      }),
      chapterSummaries: ChapterSummariesStateSchema.parse({
        rows: normalizedSummaries,
      }),
    };

    const issues = validateRuntimeState(snapshot);
    if (issues.length > 0) {
      throw new InkosMcpOperationError(
        "STATE_VALIDATION_FAILED",
        `Bootstrapped runtime state failed validation: ${issues.map((i) => `${i.code}: ${i.message}`).join("; ")}`,
        { issues },
      );
    }

    const projection: RuntimeStateProjection = {
      snapshot,
      currentStateMarkdown: renderCurrentStateProjection(snapshot.currentState, book.language),
      hooksMarkdown: renderHooksProjection(snapshot.hooks, book.language),
      chapterSummariesMarkdown: renderChapterSummariesProjection(snapshot.chapterSummaries, book.language),
    };

    const now = new Date().toISOString();
    const updatedIndex = sortedChapters.map((entry) => {
      if (entry.number <= input.throughChapter && entry.pendingStateProjection) {
        const { pendingStateProjection: _cleared, ...rest } = entry;
        return ChapterMetaSchema.parse({ ...rest, updatedAt: now });
      }
      return entry;
    });

    const bookWrites: AtomicFileWrite[] = [
      ...runtimeProjectionWrites("story", projection),
      ...runtimeProjectionWrites(join("story", "snapshots", String(input.throughChapter)), projection),
      { relativePath: join("chapters", "index.json"), content: `${JSON.stringify(updatedIndex, null, 2)}\n` },
    ];

    if (book.status === "incubating" || book.status === "outlining") {
      const nextBook = BookConfigSchema.parse({ ...book, status: "active", updatedAt: now });
      bookWrites.push({ relativePath: "book.json", content: `${JSON.stringify(nextBook, null, 2)}\n` });
    }

    await syncWorkSourceArtifacts({
      projectRoot,
      workId: bookId,
      accept: true,
      writes: toProjectWrites(bookId, bookWrites),
      updatedAt: now,
    });

    const stateHealth = analyzeRuntimeStateHealth(snapshot);
    return {
      kind: "imported_state_bootstrapped",
      projectRoot,
      bookId,
      throughChapter: input.throughChapter,
      nextChapterNumber: input.throughChapter + 1,
      snapshotPath: `story/snapshots/${input.throughChapter}`,
      summaryCount: snapshot.chapterSummaries.rows.length,
      stateHealth,
      validation: [],
    };
  });
}
