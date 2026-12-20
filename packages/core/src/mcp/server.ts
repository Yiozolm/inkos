import type { Readable, Writable } from "node:stream";
import type { ReviseMode } from "../agents/reviser.js";
import {
  InkosMcpOperationError,
  applyHostStateDeltas,
  commitHostChapter,
  exportHostBook,
  getBookContext,
  inspectBookState,
  listWorksStatus,
  patchHostChapter,
  readChapterDetail,
  readStoryFile,
  renameHostEntity,
  replaceHostChapter,
  resolveLongformBookId,
  resolveValidProjectRoot,
  rollbackHostBook,
  updateHostBookConfig,
  updateHostTruthFile,
  type HostStateDeltaInput,
} from "./operations.js";
import type {
  InkosMcpServerOptions,
  JsonRpcId,
  JsonRpcRequest,
  JsonRpcResponse,
  McpPrompt,
  McpPromptResult,
  McpResource,
  McpResourceContents,
  McpResourceTemplate,
  McpToolCallResult,
  McpToolDefinition,
} from "./types.js";

const SUPPORTED_PROTOCOL_VERSIONS = new Set([
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
]);
const DEFAULT_PROTOCOL_VERSION = "2025-03-26";

const SERVER_INSTRUCTIONS = [
  "InkOS MCP server connects Antigravity to local InkOS novel workspaces.",
  "Preferred zero-LLM workflow (uses Antigravity's own model, no external InkOS API key needed):",
  "1. Call inkos_list_works or inkos_get_book_context to inspect progress, control docs, active facts, pending hooks, and recent chapters.",
  "2. Check progress.pendingProjectionChapter before writing new chapters. If a chapter has a pending/degraded projection, inspect it with inkos_read_chapter + inkos_inspect_state(snapshotChapter: N-1) and repair with inkos_apply_state_delta.",
  "3. Write or revise prose directly in Antigravity, then persist atomically via inkos_commit_chapter (new chapter + RuntimeStateDelta), inkos_patch_chapter (multi-patch spot-fix), inkos_replace_chapter, inkos_update_truth_file, inkos_update_book_config, or inkos_export_book.",
  "Optional pipeline workflow: if the InkOS workspace has its own LLM API key configured, inkos_pipeline_* tools delegate writing, revision, continuity review, or state resync to InkOS's internal multi-agent pipeline.",
  "All tools accept an optional projectRoot parameter to target any InkOS workspace directory.",
].join("\n");

const PROJECT_ROOT_PROP = {
  type: "string",
  description: "Optional path to the InkOS project root directory (defaults to the server's --project or working directory).",
};

const BOOK_ID_PROP = {
  type: "string",
  description: "Longform book/work ID. Optional when the project contains only one longform book.",
};

const STATE_DELTA_SCHEMA = {
  type: "object",
  description: "Structured narrative state delta for one chapter. Updates facts, hooks, and chapter summary deterministically.",
  properties: {
    chapter: { type: "integer", minimum: 1, description: "Chapter number this delta applies to." },
    factOps: {
      type: "object",
      description: "Fact mutations established by this chapter.",
      properties: {
        upsert: {
          type: "array",
          description: "New or updated facts established in this chapter (same subject+predicate automatically supersedes prior active fact).",
          items: {
            type: "object",
            properties: {
              subject: { type: "string", minLength: 1 },
              predicate: { type: "string", minLength: 1 },
              object: { type: "string", minLength: 1 },
            },
            required: ["subject", "predicate", "object"],
          },
        },
        expire: {
          type: "array",
          description: "Active baseline facts invalidated by this chapter. subject and predicate (and optional object) must exactly match an active baseline fact.",
          items: {
            type: "object",
            properties: {
              subject: { type: "string", minLength: 1 },
              predicate: { type: "string", minLength: 1 },
              object: { type: "string", minLength: 1 },
            },
            required: ["subject", "predicate"],
          },
        },
      },
    },
    hookOps: {
      type: "object",
      description: "Updates to existing registered hooks.",
      properties: {
        upsert: {
          type: "array",
          description: "Full replacement records for existing hooks (existing hookId required; use newHookCandidates for brand-new hooks).",
          items: {
            type: "object",
            properties: {
              hookId: { type: "string", minLength: 1 },
              startChapter: { type: "integer", minimum: 0 },
              type: { type: "string", minLength: 1 },
              status: { type: "string", enum: ["open", "progressing", "deferred", "resolved", "superseded"] },
              lastAdvancedChapter: { type: "integer", minimum: 0 },
              expectedPayoff: { type: "string" },
              notes: { type: "string" },
              dependsOn: { type: "array", items: { type: "string", minLength: 1 } },
              paysOffInArc: { type: "string" },
            },
            required: ["hookId", "startChapter", "type", "status", "lastAdvancedChapter", "expectedPayoff", "notes"],
          },
        },
        mention: { type: "array", items: { type: "string", minLength: 1 }, description: "Existing hook IDs merely recalled without advancing." },
        resolve: { type: "array", items: { type: "string", minLength: 1 }, description: "Existing hook IDs resolved in this chapter." },
        defer: { type: "array", items: { type: "string", minLength: 1 }, description: "Existing hook IDs explicitly deferred." },
      },
    },
    newHookCandidates: {
      type: "array",
      description: "Brand-new unresolved plot promises introduced in this chapter (InkOS assigns canonical hook IDs).",
      items: {
        type: "object",
        properties: {
          type: { type: "string", minLength: 1 },
          expectedPayoff: { type: "string", minLength: 1, description: "Timing or expected payoff (e.g. immediate, near-term, mid-arc, slow-burn, endgame)." },
          notes: { type: "string" },
        },
        required: ["type", "expectedPayoff", "notes"],
      },
    },
    chapterSummary: {
      type: "object",
      description: "One-row structured summary appended to story/chapter_summaries.md.",
      properties: {
        chapter: { type: "integer", minimum: 1 },
        title: { type: "string", minLength: 1 },
        characters: { type: "string" },
        events: { type: "string" },
        stateChanges: { type: "string" },
        hookActivity: { type: "string" },
        mood: { type: "string" },
        chapterType: { type: "string" },
      },
      required: ["events"],
    },
  },
};

interface RegisteredTool {
  readonly definition: McpToolDefinition;
  readonly handler: (args: Record<string, unknown>, signal: AbortSignal) => Promise<Record<string, unknown>>;
}

export interface InkosMcpServer {
  readonly listTools: () => ReadonlyArray<McpToolDefinition>;
  readonly handleMessage: (rawOrMessage: string | Record<string, unknown>) => Promise<JsonRpcResponse | null>;
  readonly serveStdio: (streams?: {
    readonly stdin?: Readable;
    readonly stdout?: Writable;
    readonly stderr?: Writable;
  }) => Promise<void>;
}

function asRecord(value: unknown, label = "arguments"): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new InkosMcpOperationError("INVALID_ARGUMENTS", `${label} must be an object.`);
  }
  return value as Record<string, unknown>;
}

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const val = args[key];
  if (val === undefined || val === null) return undefined;
  if (typeof val !== "string") {
    throw new InkosMcpOperationError("INVALID_ARGUMENTS", `Parameter "${key}" must be a string.`);
  }
  return val;
}

function requiredString(args: Record<string, unknown>, key: string): string {
  const val = optionalString(args, key);
  if (!val || !val.trim()) {
    throw new InkosMcpOperationError("INVALID_ARGUMENTS", `Parameter "${key}" is required and must be a non-empty string.`);
  }
  return val;
}

function optionalInt(args: Record<string, unknown>, key: string): number | undefined {
  const val = args[key];
  if (val === undefined || val === null) return undefined;
  if (typeof val !== "number" || !Number.isInteger(val)) {
    throw new InkosMcpOperationError("INVALID_ARGUMENTS", `Parameter "${key}" must be an integer.`);
  }
  return val;
}

function requiredInt(args: Record<string, unknown>, key: string): number {
  const val = optionalInt(args, key);
  if (val === undefined) {
    throw new InkosMcpOperationError("INVALID_ARGUMENTS", `Parameter "${key}" is required and must be an integer.`);
  }
  return val;
}

function optionalBoolean(args: Record<string, unknown>, key: string): boolean | undefined {
  const val = args[key];
  if (val === undefined || val === null) return undefined;
  if (typeof val !== "boolean") {
    throw new InkosMcpOperationError("INVALID_ARGUMENTS", `Parameter "${key}" must be a boolean.`);
  }
  return val;
}

function optionalStringArray(args: Record<string, unknown>, key: string): string[] | undefined {
  const val = args[key];
  if (val === undefined || val === null) return undefined;
  if (!Array.isArray(val) || !val.every((item) => typeof item === "string")) {
    throw new InkosMcpOperationError("INVALID_ARGUMENTS", `Parameter "${key}" must be an array of strings.`);
  }
  return val;
}

function formatToolError(error: unknown): McpToolCallResult {
  const record: Record<string, unknown> = {
    error: error instanceof Error ? error.message : String(error),
  };
  if (error && typeof error === "object") {
    const errObj = error as Record<string, unknown>;
    if (typeof errObj.code === "string") record.code = errObj.code;
    if (errObj.details !== undefined) record.details = errObj.details;
    if (errObj.recovery !== undefined) record.recovery = errObj.recovery;
    if (errObj.firstPendingChapter !== undefined) record.firstPendingChapter = errObj.firstPendingChapter;
    if (errObj.lastAppliedChapter !== undefined) record.lastAppliedChapter = errObj.lastAppliedChapter;
    if (errObj.candidates !== undefined) record.candidates = errObj.candidates;
  }
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify(record, null, 2) }],
    structuredContent: record,
  };
}

function formatToolSuccess(result: Record<string, unknown>): McpToolCallResult {
  return {
    content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
    structuredContent: result,
  };
}

function jsonRpcError(id: JsonRpcId, code: number, message: string, data?: unknown): JsonRpcResponse {
  return {
    jsonrpc: "2.0",
    id,
    error: { code, message, ...(data !== undefined ? { data } : {}) },
  };
}

export function createInkosMcpServer(options: InkosMcpServerOptions): InkosMcpServer {
  const version = options.serverVersion ?? "2.0.0";
  const includePipelineTools = options.includePipelineTools ?? Boolean(options.resolvePipeline);
  const inFlight = new Map<string, AbortController>();

  const rootOf = (args: Record<string, unknown>) =>
    resolveValidProjectRoot(optionalString(args, "projectRoot"), options.defaultProjectRoot);

  const requirePipeline = async (projectRoot: string) => {
    if (!options.resolvePipeline) {
      throw new InkosMcpOperationError(
        "PIPELINE_DISABLED",
        "InkOS LLM pipeline tools are disabled on this server instance. Author directly in Antigravity and commit via inkos_commit_chapter / inkos_patch_chapter / inkos_apply_state_delta.",
      );
    }
    try {
      return await options.resolvePipeline(projectRoot);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new InkosMcpOperationError(
        "INKOS_LLM_UNAVAILABLE",
        `Failed to initialize InkOS LLM pipeline: ${detail}. You can still author directly in Antigravity without an InkOS API key using inkos_commit_chapter, inkos_patch_chapter, and inkos_apply_state_delta.`,
        { cause: detail },
      );
    }
  };

  const tools: RegisteredTool[] = [
    // ── Read-only inspection tools ────────────────────────────────────────
    {
      definition: {
        name: "inkos_list_works",
        description: "List all InkOS Works in a project root, including chapter counts, state projection progress, and any degraded/pending projection chapters.",
        inputSchema: {
          type: "object",
          properties: {
            projectRoot: PROJECT_ROOT_PROP,
            profileId: { type: "string", description: "Optional profile filter (e.g. longform-novel)." },
          },
        },
        annotations: { title: "List InkOS Works", readOnlyHint: true, idempotentHint: true },
      },
      handler: async (args) => listWorksStatus(await rootOf(args), optionalString(args, "profileId")),
    },
    {
      definition: {
        name: "inkos_get_book_context",
        description: "Load a complete authoring context pack for a longform book in one call: book config, chapter progress, pending state projection gaps, author_intent, current_focus, active facts, pending hooks, chapter summaries, core canon docs, and recent chapter prose.",
        inputSchema: {
          type: "object",
          properties: {
            projectRoot: PROJECT_ROOT_PROP,
            bookId: BOOK_ID_PROP,
            includeCoreCanon: { type: "boolean", description: "Include book_rules, story_frame, volume_map, style_guide, parent_canon, fanfic_canon when present (default: true)." },
            includeStoryFiles: { type: "array", items: { type: "string" }, description: "Additional story/ relative file paths to inline (e.g. roles/主要角色/主角.md)." },
            recentChapterCount: { type: "integer", minimum: 0, maximum: 5, description: "How many latest chapters' full prose to inline (default: 1, max: 5)." },
            includeHistoricalFacts: { type: "boolean", description: "Include expired historical facts alongside active facts (default: false)." },
            includeClosedHooks: { type: "boolean", description: "Include resolved/superseded hooks alongside active hooks (default: false)." },
          },
        },
        annotations: { title: "Get Book Context", readOnlyHint: true, idempotentHint: true },
      },
      handler: async (args) => getBookContext(await rootOf(args), {
        bookId: optionalString(args, "bookId"),
        includeCoreCanon: optionalBoolean(args, "includeCoreCanon"),
        includeStoryFiles: optionalStringArray(args, "includeStoryFiles"),
        recentChapterCount: optionalInt(args, "recentChapterCount"),
        includeHistoricalFacts: optionalBoolean(args, "includeHistoricalFacts"),
        includeClosedHooks: optionalBoolean(args, "includeClosedHooks"),
      }),
    },
    {
      definition: {
        name: "inkos_read_chapter",
        description: "Read a persisted chapter's full markdown text, index metadata, observations, measured length, and optional archived version history.",
        inputSchema: {
          type: "object",
          properties: {
            projectRoot: PROJECT_ROOT_PROP,
            bookId: BOOK_ID_PROP,
            chapterNumber: { type: "integer", minimum: 1, description: "Chapter number to read." },
            includeVersions: { type: "boolean", description: "Include archived chapter version list (default: false)." },
          },
          required: ["chapterNumber"],
        },
        annotations: { title: "Read Chapter", readOnlyHint: true, idempotentHint: true },
      },
      handler: async (args) => readChapterDetail(await rootOf(args), {
        bookId: optionalString(args, "bookId"),
        chapterNumber: requiredInt(args, "chapterNumber"),
        includeVersions: optionalBoolean(args, "includeVersions"),
      }),
    },
    {
      definition: {
        name: "inkos_read_story_file",
        description: "Read any text or JSON file inside a Work's source/ directory (such as role cards, outlines, reference drafts, or raw state JSON). Omit path to list all available source files.",
        inputSchema: {
          type: "object",
          properties: {
            projectRoot: PROJECT_ROOT_PROP,
            workId: { type: "string", description: "Work/book ID. Optional if only one longform book exists." },
            path: { type: "string", description: "Relative path under source/ (e.g. story/roles/主要角色/林川.md or book.json). Omit to list files." },
          },
        },
        annotations: { title: "Read Story File", readOnlyHint: true, idempotentHint: true },
      },
      handler: async (args) => readStoryFile(await rootOf(args), {
        workId: optionalString(args, "workId") ?? optionalString(args, "bookId"),
        path: optionalString(args, "path"),
      }),
    },
    {
      definition: {
        name: "inkos_inspect_state",
        description: "Inspect live or historical snapshot runtime state (manifest, active/historical facts, hooks, chapter summaries), run deterministic invariant validation, and detect pending state projection gaps.",
        inputSchema: {
          type: "object",
          properties: {
            projectRoot: PROJECT_ROOT_PROP,
            bookId: BOOK_ID_PROP,
            snapshotChapter: { type: "integer", minimum: 0, description: "Optional historical snapshot chapter number (e.g. N-1 when repairing chapter N). Omit for live state." },
            includeHistoricalFacts: { type: "boolean", description: "Include expired historical facts (default: false)." },
          },
        },
        annotations: { title: "Inspect Runtime State", readOnlyHint: true, idempotentHint: true },
      },
      handler: async (args) => inspectBookState(await rootOf(args), {
        bookId: optionalString(args, "bookId"),
        snapshotChapter: optionalInt(args, "snapshotChapter"),
        includeHistoricalFacts: optionalBoolean(args, "includeHistoricalFacts"),
      }),
    },

    // ── Host-authored deterministic mutations (Zero external LLM calls) ───
    {
      definition: {
        name: "inkos_commit_chapter",
        description: "Atomically commit a brand-new next chapter authored by Antigravity together with its RuntimeStateDelta. Renders canonical heading, counts length, validates and projects facts/hooks/summaries into story/state/, story/*.md, story/snapshots/<N>, chapters/index.json, and work.json. Zero external LLM calls.",
        inputSchema: {
          type: "object",
          properties: {
            projectRoot: PROJECT_ROOT_PROP,
            bookId: BOOK_ID_PROP,
            chapterNumber: { type: "integer", minimum: 1, description: "Must equal the next unwritten chapter number." },
            title: { type: "string", minLength: 1, description: "Chapter title (without '# 第N章' prefix)." },
            content: { type: "string", minLength: 1, description: "Full chapter prose." },
            runtimeStateDelta: STATE_DELTA_SCHEMA,
            allowNewHooks: { type: "boolean", description: "Allow newHookCandidates (default: true)." },
            ignoreLengthBounds: { type: "boolean", description: "Bypass explicit minChapterLength/maxChapterLength guard if true (default: false)." },
          },
          required: ["chapterNumber", "title", "content", "runtimeStateDelta"],
        },
        annotations: { title: "Commit Authored Chapter", readOnlyHint: false, destructiveHint: false },
      },
      handler: async (args) => commitHostChapter(await rootOf(args), {
        bookId: optionalString(args, "bookId"),
        chapterNumber: requiredInt(args, "chapterNumber"),
        title: requiredString(args, "title"),
        content: requiredString(args, "content"),
        runtimeStateDelta: asRecord(args.runtimeStateDelta, "runtimeStateDelta") as HostStateDeltaInput,
        allowNewHooks: optionalBoolean(args, "allowNewHooks"),
        ignoreLengthBounds: optionalBoolean(args, "ignoreLengthBounds"),
      }),
    },
    {
      definition: {
        name: "inkos_patch_chapter",
        description: "Apply one or more exact, unique spot-fix replacements to an existing chapter atomically. Archives the previous chapter version, recalculates word count, syncs work.json, and optionally updates the chapter's RuntimeStateDelta in the same transaction. Zero external LLM calls.",
        inputSchema: {
          type: "object",
          properties: {
            projectRoot: PROJECT_ROOT_PROP,
            bookId: BOOK_ID_PROP,
            chapterNumber: { type: "integer", minimum: 1, description: "Existing chapter number to patch." },
            patches: {
              type: "array",
              minItems: 1,
              description: "Ordered list of exact unique text replacements.",
              items: {
                type: "object",
                properties: {
                  targetText: { type: "string", minLength: 1, description: "Exact, unique substring in the chapter." },
                  replacementText: { type: "string", description: "Replacement text." },
                },
                required: ["targetText", "replacementText"],
              },
            },
            runtimeStateDelta: STATE_DELTA_SCHEMA,
            allowNewHooks: { type: "boolean" },
          },
          required: ["chapterNumber", "patches"],
        },
        annotations: { title: "Patch Chapter Text", readOnlyHint: false, destructiveHint: false },
      },
      handler: async (args) => {
        const rawPatches = args.patches;
        if (!Array.isArray(rawPatches) || rawPatches.length === 0) {
          throw new InkosMcpOperationError("INVALID_ARGUMENTS", 'Parameter "patches" must be a non-empty array.');
        }
        const patches = rawPatches.map((item, idx) => {
          const rec = asRecord(item, `patches[${idx}]`);
          const targetText = requiredString(rec, "targetText");
          const replacementText = optionalString(rec, "replacementText");
          if (replacementText === undefined) {
            throw new InkosMcpOperationError("INVALID_ARGUMENTS", `patches[${idx}].replacementText must be a string.`);
          }
          return { targetText, replacementText };
        });
        return patchHostChapter(await rootOf(args), {
          bookId: optionalString(args, "bookId"),
          chapterNumber: requiredInt(args, "chapterNumber"),
          patches,
          runtimeStateDelta: args.runtimeStateDelta !== undefined
            ? asRecord(args.runtimeStateDelta, "runtimeStateDelta") as HostStateDeltaInput
            : undefined,
          allowNewHooks: optionalBoolean(args, "allowNewHooks"),
        });
      },
    },
    {
      definition: {
        name: "inkos_replace_chapter",
        description: "Replace the full prose (and optionally title) of an existing chapter atomically. Archives the previous version, handles filename changes cleanly, syncs work.json, and optionally applies an updated RuntimeStateDelta. Zero external LLM calls.",
        inputSchema: {
          type: "object",
          properties: {
            projectRoot: PROJECT_ROOT_PROP,
            bookId: BOOK_ID_PROP,
            chapterNumber: { type: "integer", minimum: 1 },
            title: { type: "string", description: "Optional updated chapter title." },
            content: { type: "string", minLength: 1, description: "Complete replacement chapter prose." },
            runtimeStateDelta: STATE_DELTA_SCHEMA,
            allowNewHooks: { type: "boolean" },
          },
          required: ["chapterNumber", "content"],
        },
        annotations: { title: "Replace Chapter", readOnlyHint: false, destructiveHint: false },
      },
      handler: async (args) => replaceHostChapter(await rootOf(args), {
        bookId: optionalString(args, "bookId"),
        chapterNumber: requiredInt(args, "chapterNumber"),
        title: optionalString(args, "title"),
        content: requiredString(args, "content"),
        runtimeStateDelta: args.runtimeStateDelta !== undefined
          ? asRecord(args.runtimeStateDelta, "runtimeStateDelta") as HostStateDeltaInput
          : undefined,
        allowNewHooks: optionalBoolean(args, "allowNewHooks"),
      }),
    },
    {
      definition: {
        name: "inkos_apply_state_delta",
        description: "Deterministically apply or rebuild one or more consecutive chapters' RuntimeStateDelta from snapshot (first - 1), updating story/snapshots/<N>, live story/state/*.json + story/*.md, clearing degraded pendingStateProjection flags, and syncing work.json. Zero external LLM calls.",
        inputSchema: {
          type: "object",
          properties: {
            projectRoot: PROJECT_ROOT_PROP,
            bookId: BOOK_ID_PROP,
            delta: STATE_DELTA_SCHEMA,
            deltas: {
              type: "array",
              minItems: 1,
              items: STATE_DELTA_SCHEMA,
              description: "Consecutive ascending deltas for multi-chapter replay (use instead of single delta when replaying multiple chapters).",
            },
            allowNewHooks: { type: "boolean", description: "Allow newHookCandidates (default: true)." },
          },
        },
        annotations: { title: "Apply State Delta", readOnlyHint: false, destructiveHint: false },
      },
      handler: async (args) => applyHostStateDeltas(await rootOf(args), {
        bookId: optionalString(args, "bookId"),
        delta: args.delta !== undefined ? asRecord(args.delta, "delta") as HostStateDeltaInput : undefined,
        deltas: Array.isArray(args.deltas)
          ? args.deltas.map((item, idx) => asRecord(item, `deltas[${idx}]`) as HostStateDeltaInput)
          : undefined,
        allowNewHooks: optionalBoolean(args, "allowNewHooks"),
      }),
    },
    {
      definition: {
        name: "inkos_update_truth_file",
        description: "Update one allowlisted control, outline, canon, or role file under story/ (e.g. author_intent.md, current_focus.md, style_guide.md, outline/story_frame.md, outline/volume_map.md, roles/主要角色/<name>.md, book_rules.md) and sync work.json. Rejects derived projection markdown files.",
        inputSchema: {
          type: "object",
          properties: {
            projectRoot: PROJECT_ROOT_PROP,
            bookId: BOOK_ID_PROP,
            fileName: { type: "string", minLength: 1, description: "Relative path under story/ (e.g. author_intent.md, current_focus.md, outline/volume_map.md)." },
            content: { type: "string", description: "Complete replacement markdown content." },
            bookRulesData: { type: "object", description: "Required when updating book_rules.md so story/book_rules.json stays valid." },
          },
          required: ["fileName", "content"],
        },
        annotations: { title: "Update Truth File", readOnlyHint: false, destructiveHint: false, idempotentHint: true },
      },
      handler: async (args) => updateHostTruthFile(await rootOf(args), {
        bookId: optionalString(args, "bookId"),
        fileName: requiredString(args, "fileName"),
        content: optionalString(args, "content") ?? "",
        bookRulesData: args.bookRulesData !== undefined ? asRecord(args.bookRulesData, "bookRulesData") : undefined,
      }),
    },
    {
      definition: {
        name: "inkos_update_book_config",
        description: "Update book.json metadata and length specifications (title, status, targetChapters, chapterWordCount, minChapterLength, maxChapterLength, genre, platform) and sync work.json.",
        inputSchema: {
          type: "object",
          properties: {
            projectRoot: PROJECT_ROOT_PROP,
            bookId: BOOK_ID_PROP,
            title: { type: "string", minLength: 1 },
            platform: { type: "string", minLength: 1 },
            genre: { type: "string", minLength: 1 },
            status: { type: "string", enum: ["incubating", "outlining", "active", "paused", "completed", "dropped"] },
            targetChapters: { type: "integer", minimum: 1 },
            chapterWordCount: { type: "integer", minimum: 1 },
            minChapterLength: { type: ["integer", "null"], minimum: 1, description: "Set explicit minimum chapter length, or null to clear." },
            maxChapterLength: { type: ["integer", "null"], minimum: 1, description: "Set explicit maximum chapter length, or null to clear." },
          },
        },
        annotations: { title: "Update Book Config", readOnlyHint: false, destructiveHint: false, idempotentHint: true },
      },
      handler: async (args) => {
        const parseNullableInt = (key: string): number | null | undefined => {
          if (args[key] === undefined) return undefined;
          if (args[key] === null) return null;
          return optionalInt(args, key);
        };
        const status = optionalString(args, "status") as
          | "incubating" | "outlining" | "active" | "paused" | "completed" | "dropped" | undefined;
        return updateHostBookConfig(await rootOf(args), {
          bookId: optionalString(args, "bookId"),
          title: optionalString(args, "title"),
          platform: optionalString(args, "platform"),
          genre: optionalString(args, "genre"),
          status,
          targetChapters: optionalInt(args, "targetChapters"),
          chapterWordCount: optionalInt(args, "chapterWordCount"),
          minChapterLength: parseNullableInt("minChapterLength"),
          maxChapterLength: parseNullableInt("maxChapterLength"),
        });
      },
    },
    {
      definition: {
        name: "inkos_rename_entity",
        description: "Rename a character, location, or organization across all editable truth files, role cards, and chapters in a book, and sync work.json.",
        inputSchema: {
          type: "object",
          properties: {
            projectRoot: PROJECT_ROOT_PROP,
            bookId: BOOK_ID_PROP,
            oldValue: { type: "string", minLength: 1 },
            newValue: { type: "string", minLength: 1 },
            entityType: { type: "string", enum: ["protagonist", "character", "location", "organization"] },
          },
          required: ["oldValue", "newValue"],
        },
        annotations: { title: "Rename Entity", readOnlyHint: false, destructiveHint: false },
      },
      handler: async (args) => renameHostEntity(await rootOf(args), {
        bookId: optionalString(args, "bookId"),
        oldValue: requiredString(args, "oldValue"),
        newValue: requiredString(args, "newValue"),
        entityType: optionalString(args, "entityType") as "protagonist" | "character" | "location" | "organization" | undefined,
      }),
    },
    {
      definition: {
        name: "inkos_export_book",
        description: "Export a book's persisted chapters to txt, md, or epub without requiring an external LLM.",
        inputSchema: {
          type: "object",
          properties: {
            projectRoot: PROJECT_ROOT_PROP,
            bookId: BOOK_ID_PROP,
            format: { type: "string", enum: ["txt", "md", "epub"], description: "Export format (default: txt)." },
            outputPath: { type: "string", description: "Optional custom output file path." },
          },
        },
        annotations: { title: "Export Book", readOnlyHint: false, destructiveHint: false, idempotentHint: true },
      },
      handler: async (args) => exportHostBook(await rootOf(args), {
        bookId: optionalString(args, "bookId"),
        format: optionalString(args, "format") as "txt" | "md" | "epub" | undefined,
        outputPath: optionalString(args, "outputPath"),
      }),
    },
    {
      definition: {
        name: "inkos_rollback_book",
        description: "DESTRUCTIVE: Roll back a book's state and chapters to the snapshot at targetChapter, permanently discarding later chapters and snapshots. Requires confirm: true.",
        inputSchema: {
          type: "object",
          properties: {
            projectRoot: PROJECT_ROOT_PROP,
            bookId: BOOK_ID_PROP,
            targetChapter: { type: "integer", minimum: 0, description: "Snapshot chapter number to restore." },
            confirm: { type: "boolean", description: "Must be true to execute rollback." },
          },
          required: ["targetChapter", "confirm"],
        },
        annotations: { title: "Rollback Book", readOnlyHint: false, destructiveHint: true },
      },
      handler: async (args) => rollbackHostBook(await rootOf(args), {
        bookId: optionalString(args, "bookId"),
        targetChapter: requiredInt(args, "targetChapter"),
        confirm: optionalBoolean(args, "confirm"),
      }),
    },
  ];

  if (includePipelineTools) {
    tools.push(
      {
        definition: {
          name: "inkos_pipeline_write_chapters",
          description: "Delegate writing one or more new consecutive chapters to InkOS's configured LLM pipeline (Writer + ContinuityAuditor + Settler). Requires InkOS LLM credentials; prefer inkos_commit_chapter when Antigravity writes prose itself.",
          inputSchema: {
            type: "object",
            properties: {
              projectRoot: PROJECT_ROOT_PROP,
              bookId: BOOK_ID_PROP,
              chapterCount: { type: "integer", minimum: 1, maximum: 10, description: "Number of consecutive chapters to write (default: 1)." },
              startChapterNumber: { type: "integer", minimum: 1, description: "Optional explicit start chapter number." },
              chapterWordCount: { type: "integer", minimum: 1, description: "Optional per-chapter target length override." },
              instruction: { type: "string", description: "Optional additional steering instruction." },
            },
          },
          annotations: { title: "Pipeline: Write Chapters", readOnlyHint: false, destructiveHint: false, openWorldHint: true },
        },
        handler: async (args, signal) => {
          const projectRoot = await rootOf(args);
          const bookId = await resolveLongformBookId(projectRoot, optionalString(args, "bookId"));
          const { pipeline } = await requirePipeline(projectRoot);
          const count = optionalInt(args, "chapterCount") ?? 1;
          const results = await pipeline.runWithAgentContext({ signal }, () => pipeline.writeChapters(bookId, count, {
            startChapterNumber: optionalInt(args, "startChapterNumber"),
            wordCount: optionalInt(args, "chapterWordCount"),
            externalContext: optionalString(args, "instruction"),
          }));
          return {
            kind: "pipeline_chapters_written",
            projectRoot,
            bookId,
            completedCount: results.length,
            chapters: results.map((item) => ({
              chapterNumber: item.chapterNumber,
              title: item.title,
              wordCount: item.wordCount,
              observations: item.review.observations,
              pendingStateProjection: item.pendingStateProjection ?? null,
              ...(item.delivery ? { delivery: item.delivery } : {}),
            })),
          };
        },
      },
      {
        definition: {
          name: "inkos_pipeline_revise_chapter",
          description: "Delegate revising an existing chapter to InkOS's configured LLM pipeline (Reviser + ContinuityAuditor + Settler). Prefer inkos_patch_chapter for exact spot-fixes authored by Antigravity.",
          inputSchema: {
            type: "object",
            properties: {
              projectRoot: PROJECT_ROOT_PROP,
              bookId: BOOK_ID_PROP,
              chapterNumber: { type: "integer", minimum: 1 },
              instruction: { type: "string", minLength: 1 },
              mode: { type: "string", enum: ["spot-fix", "rewrite"], description: "Revision mode (default: spot-fix)." },
              targetText: { type: "string", description: "Optional exact target excerpt to bind spot-fix edits." },
            },
            required: ["chapterNumber", "instruction"],
          },
          annotations: { title: "Pipeline: Revise Chapter", readOnlyHint: false, destructiveHint: false, openWorldHint: true },
        },
        handler: async (args, signal) => {
          const projectRoot = await rootOf(args);
          const bookId = await resolveLongformBookId(projectRoot, optionalString(args, "bookId"));
          const { pipeline } = await requirePipeline(projectRoot);
          const mode = (optionalString(args, "mode") ?? "spot-fix") as ReviseMode;
          const result = await pipeline.runWithAgentContext({ signal }, () => pipeline.reviseDraft(
            bookId,
            requiredInt(args, "chapterNumber"),
            mode,
            requiredString(args, "instruction"),
            { targetText: optionalString(args, "targetText") },
          ));
          return {
            kind: "pipeline_chapter_revised",
            projectRoot,
            bookId,
            chapterNumber: result.chapterNumber,
            mode,
            changed: result.changed,
            wordCount: result.wordCount,
            changedRegion: result.changedRegion,
            observations: result.observations,
            pendingStateProjection: result.pendingStateProjection ?? null,
            ...(result.delivery ? { delivery: result.delivery } : {}),
          };
        },
      },
      {
        definition: {
          name: "inkos_pipeline_review_chapter",
          description: "Run InkOS's ContinuityAuditor LLM review on a persisted chapter and save its observations.",
          inputSchema: {
            type: "object",
            properties: {
              projectRoot: PROJECT_ROOT_PROP,
              bookId: BOOK_ID_PROP,
              chapterNumber: { type: "integer", minimum: 1 },
            },
            required: ["chapterNumber"],
          },
          annotations: { title: "Pipeline: Review Chapter", readOnlyHint: false, destructiveHint: false, openWorldHint: true },
        },
        handler: async (args, signal) => {
          const projectRoot = await rootOf(args);
          const bookId = await resolveLongformBookId(projectRoot, optionalString(args, "bookId"));
          const { pipeline } = await requirePipeline(projectRoot);
          const review = await pipeline.runWithAgentContext({ signal }, () => pipeline.reviewChapter(
            bookId,
            requiredInt(args, "chapterNumber"),
          ));
          return {
            kind: "pipeline_chapter_reviewed",
            projectRoot,
            bookId,
            chapterNumber: review.chapterNumber,
            summary: review.summary,
            observations: review.observations,
            ...(review.delivery ? { delivery: review.delivery } : {}),
          };
        },
      },
      {
        definition: {
          name: "inkos_pipeline_resync_state",
          description: "Run InkOS's LLM-backed Settler + StateValidator replay starting from chapterNumber through the latest chapter. Prefer inkos_apply_state_delta when Antigravity constructs the exact RuntimeStateDelta directly.",
          inputSchema: {
            type: "object",
            properties: {
              projectRoot: PROJECT_ROOT_PROP,
              bookId: BOOK_ID_PROP,
              chapterNumber: { type: "integer", minimum: 1 },
              allowNewHooks: { type: "boolean", description: "Allow new hooks during resync (default: true)." },
            },
            required: ["chapterNumber"],
          },
          annotations: { title: "Pipeline: Resync State", readOnlyHint: false, destructiveHint: false, openWorldHint: true },
        },
        handler: async (args, signal) => {
          const projectRoot = await rootOf(args);
          const bookId = await resolveLongformBookId(projectRoot, optionalString(args, "bookId"));
          const { pipeline } = await requirePipeline(projectRoot);
          const resynced = await pipeline.runWithAgentContext({ signal }, () => pipeline.resyncChapterStateAndAudit(
            bookId,
            requiredInt(args, "chapterNumber"),
            { allowNewHooks: optionalBoolean(args, "allowNewHooks") },
          ));
          return {
            kind: "pipeline_state_resynced",
            projectRoot,
            bookId,
            chapterNumber: resynced.chapter.chapterNumber,
            rebuiltChapters: resynced.chapter.rebuiltChapters,
            reusedChapters: resynced.chapter.reusedChapters,
            auditSummary: resynced.audit.summary,
            observations: resynced.audit.observations,
          };
        },
      },
    );
  }

  const toolMap = new Map<string, RegisteredTool>(tools.map((tool) => [tool.definition.name, tool]));

  const resources: ReadonlyArray<McpResource> = [
    {
      uri: "inkos://works",
      name: "InkOS Works",
      description: "Summary of all Works and longform projection health in the default project root.",
      mimeType: "application/json",
    },
  ];

  const resourceTemplates: ReadonlyArray<McpResourceTemplate> = [
    {
      uriTemplate: "inkos://books/{bookId}/context",
      name: "Book Authoring Context",
      description: "Full longform book context pack (config, control docs, active facts, hooks, summaries, recent chapter).",
      mimeType: "application/json",
    },
    {
      uriTemplate: "inkos://books/{bookId}/state",
      name: "Book Runtime State",
      description: "Live structured runtime state and validation status for a longform book.",
      mimeType: "application/json",
    },
    {
      uriTemplate: "inkos://books/{bookId}/chapters/{chapterNumber}",
      name: "Chapter Markdown",
      description: "Full markdown text of a specific chapter.",
      mimeType: "text/markdown",
    },
    {
      uriTemplate: "inkos://books/{bookId}/story/{filePath}",
      name: "Story Source File",
      description: "Read a file under works/{bookId}/source/story/{filePath}.",
      mimeType: "text/markdown",
    },
  ];

  const prompts: ReadonlyArray<McpPrompt> = [
    {
      name: "continue-chapter",
      description: "Step-by-step workflow for Antigravity to write and atomically commit the next novel chapter in InkOS.",
      arguments: [
        { name: "bookId", description: "Target longform book ID (optional if only one book).", required: false },
        { name: "direction", description: "Author's plot direction for this chapter.", required: false },
      ],
    },
    {
      name: "repair-state-projection",
      description: "Step-by-step workflow to diagnose and deterministically repair a degraded chapter state projection via inkos_apply_state_delta.",
      arguments: [
        { name: "bookId", description: "Target longform book ID.", required: false },
        { name: "chapterNumber", description: "Degraded chapter number to repair.", required: true },
      ],
    },
    {
      name: "spot-fix-chapter",
      description: "Step-by-step workflow to apply exact local patches to an existing chapter without rewriting untouched prose.",
      arguments: [
        { name: "bookId", description: "Target longform book ID.", required: false },
        { name: "chapterNumber", description: "Chapter number to patch.", required: true },
      ],
    },
  ];

  async function readResourceUri(uri: string): Promise<McpResourceContents> {
    const root = await resolveValidProjectRoot(undefined, options.defaultProjectRoot);
    if (uri === "inkos://works") {
      const data = await listWorksStatus(root);
      return { uri, mimeType: "application/json", text: JSON.stringify(data, null, 2) };
    }
    const contextMatch = /^inkos:\/\/books\/([^/]+)\/context$/u.exec(uri);
    if (contextMatch) {
      const data = await getBookContext(root, { bookId: decodeURIComponent(contextMatch[1]!) });
      return { uri, mimeType: "application/json", text: JSON.stringify(data, null, 2) };
    }
    const stateMatch = /^inkos:\/\/books\/([^/]+)\/state$/u.exec(uri);
    if (stateMatch) {
      const data = await inspectBookState(root, { bookId: decodeURIComponent(stateMatch[1]!) });
      return { uri, mimeType: "application/json", text: JSON.stringify(data, null, 2) };
    }
    const chapterMatch = /^inkos:\/\/books\/([^/]+)\/chapters\/(\d+)$/u.exec(uri);
    if (chapterMatch) {
      const data = await readChapterDetail(root, {
        bookId: decodeURIComponent(chapterMatch[1]!),
        chapterNumber: Number.parseInt(chapterMatch[2]!, 10),
      });
      return { uri, mimeType: "text/markdown", text: data.content };
    }
    const storyMatch = /^inkos:\/\/books\/([^/]+)\/story\/(.+)$/u.exec(uri);
    if (storyMatch) {
      const data = await readStoryFile(root, {
        workId: decodeURIComponent(storyMatch[1]!),
        path: `story/${decodeURIComponent(storyMatch[2]!)}`,
      });
      return { uri, mimeType: "text/markdown", text: data.content ?? "" };
    }
    throw new InkosMcpOperationError("RESOURCE_NOT_FOUND", `Unknown InkOS resource URI: ${uri}`);
  }

  function getPromptResult(name: string, rawArgs: Record<string, unknown>): McpPromptResult {
    const bookRef = optionalString(rawArgs, "bookId") ?? "<bookId>";
    if (name === "continue-chapter") {
      const direction = optionalString(rawArgs, "direction");
      return {
        description: "Write and atomically commit the next InkOS chapter using Antigravity.",
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: [
                `Continue the InkOS novel "${bookRef}" using the InkOS MCP tools:`,
                "1. Call inkos_get_book_context to inspect book specs, author_intent, current_focus, active facts, pending hooks, and the latest chapter.",
                "2. If progress.pendingProjectionChapter is not null, repair that chapter first using inkos_inspect_state + inkos_apply_state_delta.",
                "3. Draft the next chapter matching book.chapterWordCount, canon rules, and active continuity.",
                "4. Construct an exact RuntimeStateDelta (factOps.upsert/expire with exact active baseline keys, hookOps/newHookCandidates, and chapterSummary).",
                "5. Commit atomically with inkos_commit_chapter.",
                ...(direction ? [`\nAuthor direction for this chapter:\n${direction}`] : []),
              ].join("\n"),
            },
          },
        ],
      };
    }
    if (name === "repair-state-projection") {
      const chapter = optionalString(rawArgs, "chapterNumber") ?? "<chapterNumber>";
      return {
        description: "Repair a degraded chapter state projection deterministically.",
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: [
                `Repair state projection for book "${bookRef}", chapter ${chapter}:`,
                `1. Call inkos_read_chapter(bookId="${bookRef}", chapterNumber=${chapter}) to inspect the saved prose and reconciliation observations.`,
                `2. Call inkos_inspect_state(bookId="${bookRef}", snapshotChapter=${Number(chapter) - 1 || 0}) to read the exact active baseline facts and hooks before chapter ${chapter}.`,
                `3. Build the exact RuntimeStateDelta for chapter ${chapter} (reusing existing hookIds and matching exact subject/predicate keys for factOps.expire).`,
                `4. Call inkos_apply_state_delta to commit the projection and clear pendingStateProjection.`,
              ].join("\n"),
            },
          },
        ],
      };
    }
    if (name === "spot-fix-chapter") {
      const chapter = optionalString(rawArgs, "chapterNumber") ?? "<chapterNumber>";
      return {
        description: "Apply exact local patches to an existing chapter.",
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: [
                `Spot-fix chapter ${chapter} of book "${bookRef}":`,
                `1. Call inkos_read_chapter(bookId="${bookRef}", chapterNumber=${chapter}) to read exact lines.`,
                "2. Apply all exact local edits in one atomic inkos_patch_chapter call (preserving untouched prose and archiving the previous version).",
                "3. If factual/hook state changed, pass runtimeStateDelta in inkos_patch_chapter (when editing the latest chapter) or replay downstream chapters with inkos_apply_state_delta.",
              ].join("\n"),
            },
          },
        ],
      };
    }
    throw new InkosMcpOperationError("PROMPT_NOT_FOUND", `Unknown InkOS prompt: ${name}`);
  }

  async function handleMessage(rawOrMessage: string | Record<string, unknown>): Promise<JsonRpcResponse | null> {
    let message: JsonRpcRequest;
    if (typeof rawOrMessage === "string") {
      try {
        const parsed = JSON.parse(rawOrMessage) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return jsonRpcError(null, -32600, "Invalid Request: expected a JSON object.");
        }
        message = parsed as JsonRpcRequest;
      } catch (error) {
        return jsonRpcError(null, -32700, `Parse error: ${error instanceof Error ? error.message : String(error)}`);
      }
    } else {
      message = rawOrMessage as unknown as JsonRpcRequest;
    }

    if (message.jsonrpc !== "2.0" || typeof message.method !== "string") {
      return jsonRpcError(message.id ?? null, -32600, "Invalid Request: jsonrpc must be '2.0' and method must be a string.");
    }

    const isNotification = message.id === undefined;
    const id: JsonRpcId = message.id ?? null;

    if (message.method === "notifications/initialized") {
      return null;
    }

    if (message.method === "notifications/cancelled") {
      const requestId = message.params?.requestId;
      if (requestId !== undefined && requestId !== null) {
        inFlight.get(String(requestId))?.abort();
      }
      return null;
    }

    const requestKey = isNotification ? null : String(id);
    const abortController = new AbortController();
    if (requestKey !== null) inFlight.set(requestKey, abortController);

    try {
      const params = asRecord(message.params, "params");
      let result: unknown;

      switch (message.method) {
        case "initialize": {
          const clientVersion = optionalString(params, "protocolVersion");
          const negotiated = clientVersion && SUPPORTED_PROTOCOL_VERSIONS.has(clientVersion)
            ? clientVersion
            : DEFAULT_PROTOCOL_VERSION;
          result = {
            protocolVersion: negotiated,
            capabilities: {
              tools: { listChanged: false },
              resources: { subscribe: false, listChanged: false },
              prompts: { listChanged: false },
            },
            serverInfo: {
              name: "inkos",
              version,
            },
            instructions: SERVER_INSTRUCTIONS,
          };
          break;
        }
        case "ping": {
          result = {};
          break;
        }
        case "tools/list": {
          result = {
            tools: tools.map((tool) => tool.definition),
          };
          break;
        }
        case "tools/call": {
          const name = requiredString(params, "name");
          const tool = toolMap.get(name);
          if (!tool) {
            return isNotification ? null : jsonRpcError(id, -32602, `Unknown tool: ${name}`);
          }
          const toolArgs = asRecord(params.arguments, "arguments");
          try {
            const payload = await tool.handler(toolArgs, abortController.signal);
            result = formatToolSuccess(payload);
          } catch (toolError) {
            result = formatToolError(toolError);
          }
          break;
        }
        case "resources/list": {
          result = { resources };
          break;
        }
        case "resources/templates/list": {
          result = { resourceTemplates };
          break;
        }
        case "resources/read": {
          const uri = requiredString(params, "uri");
          const content = await readResourceUri(uri);
          result = { contents: [content] };
          break;
        }
        case "prompts/list": {
          result = { prompts };
          break;
        }
        case "prompts/get": {
          const name = requiredString(params, "name");
          const promptArgs = asRecord(params.arguments, "arguments");
          result = getPromptResult(name, promptArgs);
          break;
        }
        default: {
          return isNotification ? null : jsonRpcError(id, -32601, `Method not found: ${message.method}`);
        }
      }

      if (isNotification) return null;
      return { jsonrpc: "2.0", id, result };
    } catch (error) {
      if (isNotification) return null;
      if (error instanceof InkosMcpOperationError) {
        return jsonRpcError(id, -32602, error.message, { code: error.code, details: error.details });
      }
      return jsonRpcError(id, -32603, error instanceof Error ? error.message : String(error));
    } finally {
      if (requestKey !== null) inFlight.delete(requestKey);
    }
  }

  async function serveStdio(streams?: {
    readonly stdin?: Readable;
    readonly stdout?: Writable;
    readonly stderr?: Writable;
  }): Promise<void> {
    const stdin = streams?.stdin ?? process.stdin;
    const stdout = streams?.stdout ?? process.stdout;
    const stderr = streams?.stderr ?? process.stderr;

    let buffer = "";
    let writeChain = Promise.resolve();
    const pendingTasks = new Set<Promise<void>>();

    const writeResponse = (response: JsonRpcResponse): Promise<void> => {
      const line = Buffer.from(`${JSON.stringify(response)}\n`, "utf-8");
      writeChain = writeChain.then(() => new Promise<void>((resolveWrite, rejectWrite) => {
        stdout.write(line, (err?: Error | null) => (err ? rejectWrite(err) : resolveWrite()));
      }));
      return writeChain;
    };

    const dispatchLine = (rawLine: string) => {
      const trimmed = rawLine.replace(/\r$/u, "").trim();
      if (!trimmed) return;
      const task = handleMessage(trimmed)
        .then(async (response) => {
          if (response) await writeResponse(response);
        })
        .catch((error) => {
          stderr.write(`[inkos-mcp] Failed handling message: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
        })
        .finally(() => {
          pendingTasks.delete(task);
        });
      pendingTasks.add(task);
    };

    await new Promise<void>((resolveEnd, rejectEnd) => {
      stdin.setEncoding("utf-8");
      const onData = (chunk: string | Buffer) => {
        buffer += typeof chunk === "string" ? chunk : chunk.toString("utf-8");
        let newlineIdx = buffer.indexOf("\n");
        while (newlineIdx >= 0) {
          const line = buffer.slice(0, newlineIdx);
          buffer = buffer.slice(newlineIdx + 1);
          dispatchLine(line);
          newlineIdx = buffer.indexOf("\n");
        }
      };
      const onEnd = () => {
        if (buffer.trim()) {
          dispatchLine(buffer);
          buffer = "";
        }
        resolveEnd();
      };
      const onError = (err: Error) => {
        rejectEnd(err);
      };
      stdin.on("data", onData);
      stdin.on("end", onEnd);
      stdin.on("error", onError);
    });

    await Promise.allSettled([...pendingTasks]);
    await writeChain;
  }

  return {
    listTools: () => tools.map((tool) => tool.definition),
    handleMessage,
    serveStdio,
  };
}
