import { access, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import type { ChapterMeta } from "../models/chapter.js";
import { StateManifestSchema } from "../models/runtime-state.js";
import {
  archiveChapterVersion,
  type ChapterVersionSource,
} from "../state/chapter-workspace.js";
import { commitAtomicFileSet, type AtomicFileWrite } from "../utils/atomic-file-set.js";
import { DERIVED_PROJECTION_FILE_NAMES } from "../harness/tools/longform-edits.js";
import { classifyTruthAuthority, normalizeTruthFileName, type TruthAuthority } from "./truth-authority.js";

export type EditRequest =
  | {
      readonly kind: "entity-rename";
      readonly bookId: string;
      readonly entityType: "protagonist" | "character" | "location" | "organization";
      readonly oldValue: string;
      readonly newValue: string;
    }
  | {
      readonly kind: "chapter-rewrite";
      readonly bookId: string;
      readonly chapterNumber: number;
      readonly instruction: string;
    }
  | {
      readonly kind: "chapter-replace";
      readonly bookId: string;
      readonly chapterNumber: number;
      readonly fullText: string;
      readonly versionSource?: ChapterVersionSource;
    }
  | {
      readonly kind: "chapter-local-edit";
      readonly bookId: string;
      readonly chapterNumber: number;
      readonly instruction: string;
      readonly targetText?: string;
      readonly replacementText?: string;
    }
  | {
      readonly kind: "truth-file-edit";
      readonly bookId: string;
      readonly fileName: string;
      readonly instruction: string;
    }
  | {
      readonly kind: "focus-edit";
      readonly bookId: string;
      readonly instruction: string;
    };

export interface PlannedEditTransaction {
  readonly transactionType: EditRequest["kind"];
  readonly bookId: string;
  readonly chapterNumber?: number;
  readonly truthAuthority?: TruthAuthority;
  readonly normalizedFileName?: string;
  readonly affectedScope: "chapter" | "downstream" | "future" | "book";
  readonly requiresTruthRebuild: boolean;
}

export interface EditExecutionDeps {
  readonly bookDir: (bookId: string) => string;
  readonly loadChapterIndex: (bookId: string) => Promise<ReadonlyArray<ChapterMeta>>;
  readonly saveChapterIndex: (bookId: string, index: ReadonlyArray<ChapterMeta>) => Promise<void>;
}

export interface ExecutedEditTransaction {
  readonly transactionType: EditRequest["kind"];
  readonly bookId: string;
  readonly chapterNumber?: number;
  readonly touchedFiles: ReadonlyArray<string>;
  readonly summary: string;
}

function isMissingDirectoryError(error: unknown): boolean {
  return typeof error === "object"
    && error !== null
    && "code" in error
    && (error as { code?: unknown }).code === "ENOENT";
}

export function planEditTransaction(request: EditRequest): PlannedEditTransaction {
  switch (request.kind) {
    case "entity-rename":
      return {
        transactionType: request.kind,
        bookId: request.bookId,
        affectedScope: "book",
        requiresTruthRebuild: true,
      };
    case "chapter-rewrite":
      return {
        transactionType: request.kind,
        bookId: request.bookId,
        chapterNumber: request.chapterNumber,
        affectedScope: "downstream",
        requiresTruthRebuild: true,
      };
    case "chapter-replace":
      return {
        transactionType: request.kind,
        bookId: request.bookId,
        chapterNumber: request.chapterNumber,
        affectedScope: "chapter",
        requiresTruthRebuild: true,
      };
    case "chapter-local-edit":
      return {
        transactionType: request.kind,
        bookId: request.bookId,
        chapterNumber: request.chapterNumber,
        affectedScope: "chapter",
        requiresTruthRebuild: true,
      };
    case "truth-file-edit": {
      const normalizedFileName = normalizeTruthFileName(request.fileName);
      const truthAuthority = classifyTruthAuthority(normalizedFileName);
      return {
        transactionType: request.kind,
        bookId: request.bookId,
        normalizedFileName,
        truthAuthority,
        affectedScope: truthAuthority === "runtime-truth" ? "book" : truthAuthority === "memory" ? "book" : "book",
        requiresTruthRebuild: truthAuthority === "runtime-truth" || truthAuthority === "memory",
      };
    }
    case "focus-edit":
      return {
        transactionType: request.kind,
        bookId: request.bookId,
        truthAuthority: "direction",
        normalizedFileName: "current_focus.md",
        affectedScope: "future",
        requiresTruthRebuild: false,
      };
  }
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function collectEditableFiles(dir: string): Promise<ReadonlyArray<string>> {
  const entries = await readdir(dir, { withFileTypes: true }).catch((error) => {
    if (isMissingDirectoryError(error)) {
      return [];
    }
    throw error;
  });
  const files = await Promise.all(entries.map(async (entry) => {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      // Snapshots are frozen history; dot-directories (e.g. chapters/.trash)
      // hold discarded content — neither may be rewritten by edits.
      if (entry.name === "snapshots" || entry.name.startsWith(".")) return [];
      return collectEditableFiles(fullPath);
    }
    if (!/\.(md|json|ya?ml|txt)$/i.test(entry.name)) {
      return [];
    }
    return [fullPath];
  }));
  return files.flat();
}

interface PlannedFileRename {
  readonly fromAbs: string;
  readonly toAbs: string;
  readonly from: string;
  readonly to: string;
}

// newValue is LLM-supplied (system boundary). A name embedded into a filename must stay a single
// path component — reject path separators so a rename target can never escape its directory.
function assertEntityRenameTargetIsSafe(newValue: string): void {
  if (/[/\\]/.test(newValue)) {
    throw new Error(`Invalid rename target "${newValue}": entity names cannot contain path separators.`);
  }
}

// Entity files are addressed by path elsewhere (e.g. roles/主要角色/<name>.md). When the content pass
// rewrites those path references from oldValue to newValue, the files themselves must be renamed too,
// or the references dangle. Plan the disk renames up front (before any write) so a name collision
// aborts the whole transaction cleanly instead of leaving content half-rewritten.
async function planEntityFileRenames(
  root: string,
  files: ReadonlyArray<string>,
  oldValue: string,
  newValue: string,
): Promise<ReadonlyArray<PlannedFileRename>> {
  const planned: PlannedFileRename[] = [];
  for (const filePath of files) {
    const base = basename(filePath);
    if (!base.includes(oldValue)) {
      continue;
    }
    const nextBase = base.split(oldValue).join(newValue);
    if (nextBase === base) {
      continue;
    }
    const toAbs = join(dirname(filePath), nextBase);
    const targetExists = await access(toAbs).then(
      () => true,
      (error: unknown) => {
        if (isMissingDirectoryError(error)) return false;
        throw error;
      },
    );
    if (targetExists) {
      throw new Error(
        `Cannot rename "${relative(root, filePath)}" to "${nextBase}": a file with that name already exists.`,
      );
    }
    planned.push({ fromAbs: filePath, toAbs, from: relative(root, filePath), to: relative(root, toAbs) });
  }
  return planned;
}

function replaceStringsInJsonValue(
  value: unknown,
  matcher: RegExp,
  replacement: string,
): { readonly value: unknown; readonly changed: boolean } {
  if (typeof value === "string") {
    const next = value.replace(matcher, replacement);
    return { value: next, changed: next !== value };
  }
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const updated = replaceStringsInJsonValue(item, matcher, replacement);
      if (updated.changed) changed = true;
      return updated.value;
    });
    return { value: changed ? next : value, changed };
  }
  if (value && typeof value === "object") {
    let changed = false;
    const entries = Object.entries(value as Record<string, unknown>);
    const nextObj: Record<string, unknown> = {};
    for (const [key, entryValue] of entries) {
      const updated = replaceStringsInJsonValue(entryValue, matcher, replacement);
      if (updated.changed) changed = true;
      nextObj[key] = updated.value;
    }
    return { value: changed ? nextObj : value, changed };
  }
  return { value, changed: false };
}

async function executeEntityRename(
  deps: EditExecutionDeps,
  request: Extract<EditRequest, { kind: "entity-rename" }>,
): Promise<ExecutedEditTransaction> {
  const root = deps.bookDir(request.bookId);
  assertEntityRenameTargetIsSafe(request.newValue);
  const files = await collectEditableFiles(root);
  const plannedRenames = await planEntityFileRenames(root, files, request.oldValue, request.newValue);
  const renameByFrom = new Map(plannedRenames.map((planned) => [planned.from, planned]));
  const matcher = new RegExp(escapeRegExp(request.oldValue), "g");
  const touched = new Set<string>();
  const writes: AtomicFileWrite[] = [];
  const deletes: string[] = [];

  for (const filePath of files) {
    const relFrom = relative(root, filePath);
    const plannedRename = renameByFrom.get(relFrom);
    const content = await readFile(filePath, "utf-8");
    let nextContent = content;
    if (/\.json$/i.test(filePath)) {
      const parsed: unknown = JSON.parse(content);
      const updated = replaceStringsInJsonValue(parsed, matcher, request.newValue);
      if (updated.changed) {
        nextContent = `${JSON.stringify(updated.value, null, 2)}\n`;
      }
    } else {
      nextContent = content.replace(matcher, request.newValue);
    }

    if (plannedRename) {
      writes.push({ relativePath: plannedRename.to, content: nextContent });
      deletes.push(plannedRename.from);
      touched.add(plannedRename.to);
    } else if (nextContent !== content) {
      writes.push({ relativePath: relFrom, content: nextContent });
      touched.add(relFrom);
    }
  }

  if (touched.size === 0) {
    throw new Error(`No occurrences of "${request.oldValue}" were found in "${request.bookId}".`);
  }

  await commitAtomicFileSet({
    rootDir: root,
    writes,
    deletes,
  });

  const touchedFiles = [...touched];
  const renameNote = plannedRenames.length > 0
    ? ` (${plannedRenames.length} file${plannedRenames.length === 1 ? "" : "s"} renamed on disk)`
    : "";
  return {
    transactionType: request.kind,
    bookId: request.bookId,
    touchedFiles,
    summary: `Renamed ${request.oldValue} to ${request.newValue} across ${touchedFiles.length} files${renameNote}.`,
  };
}

async function findChapterPath(root: string, chapterNumber: number): Promise<{ readonly chaptersDir: string; readonly chapterPath: string; readonly chapterFile: string }> {
  const chaptersDir = join(root, "chapters");
  const paddedChapter = String(chapterNumber).padStart(4, "0");
  const chapterFile = (await readdir(chaptersDir).catch((error) => {
    if (isMissingDirectoryError(error)) {
      return [];
    }
    throw error;
  }))
    .find((file) => file.startsWith(`${paddedChapter}_`) && file.endsWith(".md"));

  if (!chapterFile) {
    throw new Error(`Chapter ${chapterNumber} not found.`);
  }
  return { chaptersDir, chapterPath: join(chaptersDir, chapterFile), chapterFile };
}

async function listChapterRuntimeFilesToClear(root: string, chapterNumber: number): Promise<ReadonlyArray<string>> {
  const paddedChapter = String(chapterNumber).padStart(4, "0");
  const runtimeDir = join(root, "story", "runtime");
  const runtimeFiles = (await readdir(runtimeDir).catch((error) => {
    if (isMissingDirectoryError(error)) {
      return [];
    }
    throw error;
  }))
    .filter((file) => (
      file.startsWith(`chapter-${paddedChapter}.`)
      && file !== `chapter-${paddedChapter}.user-brief.md`
    ));
  return runtimeFiles.map((file) => relative(root, join(runtimeDir, file)));
}

async function pendingStateProjectionForManualEdit(
  root: string,
  chapterNumber: number,
): Promise<ChapterMeta["pendingStateProjection"]> {
  const manifestPath = join(root, "story", "state", "manifest.json");
  let raw: string;
  try {
    raw = await readFile(manifestPath, "utf-8");
  } catch (error) {
    if (isMissingDirectoryError(error)) return undefined;
    throw error;
  }
  const parsed = StateManifestSchema.safeParse(JSON.parse(raw));
  if (!parsed.success || parsed.data.lastAppliedChapter < chapterNumber) {
    return undefined;
  }
  return {
    status: "degraded",
    lastAppliedChapter: Math.min(parsed.data.lastAppliedChapter, Math.max(0, chapterNumber - 1)),
    missingStages: ["state-projection"],
    code: "STATE_PROJECTION_SOURCE_CHANGED",
  };
}

function recordManualEditObservation(
  index: ReadonlyArray<ChapterMeta>,
  chapterNumber: number,
  issue: string,
  wordCount?: number,
  pendingStateProjection?: ChapterMeta["pendingStateProjection"],
): ReadonlyArray<ChapterMeta> {
  const now = new Date().toISOString();
  return index.map((chapter) => chapter.number === chapterNumber
    ? {
        ...chapter,
        updatedAt: now,
        ...(typeof wordCount === "number" ? { wordCount } : {}),
        provenance: "edited" as const,
        ...(pendingStateProjection ? { pendingStateProjection } : {}),
        observations: [
          ...chapter.observations.filter((existing) => existing.code !== "manual-edit-review"),
          {
            code: "manual-edit-review",
            summary: issue,
            evidence: [],
          },
        ],
      }
    : chapter);
}

function roughChapterLength(content: string): number {
  return content
    .replace(/^---[\s\S]*?---\s*/m, "")
    .replace(/^#{1,6}\s+.*$/gm, "")
    .replace(/\s+/g, "")
    .length;
}

async function executeChapterReplace(
  deps: EditExecutionDeps,
  request: Extract<EditRequest, { kind: "chapter-replace" }>,
): Promise<ExecutedEditTransaction> {
  const root = deps.bookDir(request.bookId);
  const fullText = request.fullText.trim();
  if (!fullText) {
    throw new Error("Chapter replacement requires fullText.");
  }
  const { chapterPath } = await findChapterPath(root, request.chapterNumber);
  const previousContent = await readFile(chapterPath, "utf-8");
  const replacementContent = fullText.endsWith("\n") ? fullText : `${fullText}\n`;
  if (replacementContent === previousContent) {
    throw new Error(`Chapter ${request.chapterNumber} already has the supplied content.`);
  }
  await archiveChapterVersion(
    root,
    request.chapterNumber,
    previousContent,
    request.versionSource ?? "agent",
  );
  const removedRuntimeFiles = await listChapterRuntimeFilesToClear(root, request.chapterNumber);
  const pendingStateProjection = await pendingStateProjectionForManualEdit(root, request.chapterNumber);
  const updatedIndex = recordManualEditObservation(
    await deps.loadChapterIndex(request.bookId),
    request.chapterNumber,
    "Chapter content was replaced by an explicit edit action.",
    roughChapterLength(fullText),
    pendingStateProjection,
  );
  await commitAtomicFileSet({
    rootDir: root,
    writes: [
      { relativePath: relative(root, chapterPath), content: replacementContent },
      { relativePath: join("chapters", "index.json"), content: `${JSON.stringify(updatedIndex, null, 2)}\n` },
    ],
    deletes: [...removedRuntimeFiles],
  });

  return {
    transactionType: request.kind,
    bookId: request.bookId,
    chapterNumber: request.chapterNumber,
    touchedFiles: [
      relative(root, chapterPath),
      ...removedRuntimeFiles,
      "chapters/index.json",
    ],
    summary: `Replaced chapter ${request.chapterNumber}.`,
  };
}

async function executeChapterLocalEdit(
  deps: EditExecutionDeps,
  request: Extract<EditRequest, { kind: "chapter-local-edit" }>,
): Promise<ExecutedEditTransaction> {
  const root = deps.bookDir(request.bookId);
  const { chapterPath } = await findChapterPath(root, request.chapterNumber);
  if (!request.targetText || request.replacementText === undefined) {
    throw new Error("Chapter-local edits require targetText and replacementText.");
  }

  const content = await readFile(chapterPath, "utf-8");
  const nextContent = replaceChapterTargetText(content, request.targetText, request.replacementText);
  if (nextContent === content) throw new Error("The replacement would not change the chapter.");
  await archiveChapterVersion(root, request.chapterNumber, content, "agent");
  const removedRuntimeFiles = await listChapterRuntimeFilesToClear(root, request.chapterNumber);
  const pendingStateProjection = await pendingStateProjectionForManualEdit(root, request.chapterNumber);
  const updatedIndex = recordManualEditObservation(
    await deps.loadChapterIndex(request.bookId),
    request.chapterNumber,
    "Chapter content was changed by an explicit local edit action.",
    roughChapterLength(nextContent),
    pendingStateProjection,
  );
  await commitAtomicFileSet({
    rootDir: root,
    writes: [
      { relativePath: relative(root, chapterPath), content: nextContent },
      { relativePath: join("chapters", "index.json"), content: `${JSON.stringify(updatedIndex, null, 2)}\n` },
    ],
    deletes: [...removedRuntimeFiles],
  });

  return {
    transactionType: request.kind,
    bookId: request.bookId,
    chapterNumber: request.chapterNumber,
    touchedFiles: [
      relative(root, chapterPath),
      ...removedRuntimeFiles,
      "chapters/index.json",
    ],
    summary: `Patched chapter ${request.chapterNumber}.`,
  };
}

function replaceChapterTargetText(content: string, targetText: string, replacementText: string): string {
  const first = content.indexOf(targetText);
  if (first < 0) {
    throw new Error("Target text was not found in the chapter.");
  }
  if (content.indexOf(targetText, first + targetText.length) >= 0) {
    throw new Error("Target text appears more than once; provide a unique exact excerpt.");
  }
  return `${content.slice(0, first)}${replacementText}${content.slice(first + targetText.length)}`;
}

export async function executeEditTransaction(
  deps: EditExecutionDeps,
  request: EditRequest,
): Promise<ExecutedEditTransaction> {
  switch (request.kind) {
    case "entity-rename":
      return executeEntityRename(deps, request);
    case "chapter-replace":
      return executeChapterReplace(deps, request);
    case "chapter-local-edit":
      return executeChapterLocalEdit(deps, request);
    case "truth-file-edit": {
      const root = deps.bookDir(request.bookId);
      const normalizedFileName = normalizeTruthFileName(request.fileName);
      if (DERIVED_PROJECTION_FILE_NAMES.has(normalizedFileName)) {
        throw Object.assign(
          new Error(`"${normalizedFileName}" is a derived projection generated from story/state/*.json and cannot be overwritten directly.`),
          { code: "DERIVED_PROJECTION_READ_ONLY" },
        );
      }
      const filePath = join(root, "story", normalizedFileName);
      await writeFile(filePath, request.instruction, "utf-8");
      return {
        transactionType: request.kind,
        bookId: request.bookId,
        touchedFiles: [relative(root, filePath)],
        summary: `Updated ${normalizedFileName}.`,
      };
    }
    default:
      throw new Error(`Edit transaction "${request.kind}" is not executable yet.`);
  }
}
