import type { Readable, Writable } from "node:stream";
import type { ReviseMode } from "../agents/reviser.js";
import {
  InkosMcpOperationError,
  applyHostStateDeltas,
  bootstrapImportedState,
  commitHostChapter,
  exportHostBook,
  getBookContext,
  importHostManuscript,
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
  type HostBootstrapFactInput,
  type HostBootstrapHookInput,
  type HostBootstrapSummaryInput,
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
  "2. Check progress.pendingProjectionChapter before writing new chapters. If a chapter has a pending/degraded projection, inspect it with inkos_read_chapter + inkos_inspect_state(snapshotChapter: N-1) and repair with inkos_apply_state_delta(deltas: [...]).",
  "3. Write or revise prose directly in Antigravity, then persist atomically via inkos_commit_chapter (new chapter + RuntimeStateDelta), inkos_patch_chapter (multi-patch spot-fix), inkos_replace_chapter, inkos_update_truth_file, inkos_update_book_config, or inkos_export_book.",
  "3b. Continuation / dropped-novel rescue workflow: import an existing manuscript (with optional maxChapter cutoff + discarded reference archive) via inkos_import_manuscript, author continuation story/style_guide.md & canon via inkos_update_truth_file, jump runtime state directly to the cutoff chapter via inkos_bootstrap_imported_state, then continue with inkos_get_book_context(recentChapterCount: 3, includeStyleAnchors: true, view: 'writer') + inkos_commit_chapter.",
  "4. Run inkos_apply_state_delta or book_rules.md updates in their own turn (avoid mixing deeply nested payloads with large parallel batches). Nested params (runtimeStateDelta, deltas, delta, patches, bookRulesData) also accept JSON-encoded strings as a lazy-mode fallback.",
  "Optional pipeline workflow: if the InkOS workspace has its own LLM API key configured, inkos_pipeline_* tools delegate writing, revision, continuity review, or state resync to InkOS's internal multi-agent pipeline.",
  "All tools accept an optional projectRoot parameter to target any InkOS workspace directory.",
].join("\n");

const PROJECT_ROOT_PROP = {
  type: "string",
  description: "Optional InkOS project root path.",
};

const BOOK_ID_PROP = {
  type: "string",
  description: "Book/work ID (optional if only one book).",
};

const STATE_DELTA_SCHEMA = {
  type: "object",
  properties: {
    chapter: { type: "integer" },
    factOps: {
      type: "object",
      properties: {
        upsert: {
          type: "array",
          items: {
            type: "object",
            properties: {
              subject: { type: "string" },
              predicate: { type: "string" },
              object: { type: "string" },
              mode: {
                type: "string",
                enum: ["replace", "append"],
                description: 'Use "replace" (default) for single-valued state (location, rank, status); use "append" for parallel multi-valued facts (skills, items, memories, secrets, relationships) so prior active values with the same subject+predicate are preserved.',
              },
            },
            required: ["subject", "predicate", "object"],
          },
        },
        expire: {
          type: "array",
          items: {
            type: "object",
            properties: {
              subject: { type: "string" },
              predicate: { type: "string" },
              object: { type: "string" },
            },
            required: ["subject", "predicate"],
          },
        },
      },
    },
    hookOps: {
      type: "object",
      properties: {
        upsert: {
          type: "array",
          items: {
            type: "object",
            properties: {
              hookId: { type: "string" },
              startChapter: { type: "integer" },
              type: { type: "string" },
              status: { type: "string", enum: ["open", "progressing", "deferred", "resolved", "superseded"] },
              lastAdvancedChapter: { type: "integer" },
              expectedPayoff: { type: "string" },
              notes: { type: "string" },
              dependsOn: { type: "array", items: { type: "string" } },
              paysOffInArc: { type: "string" },
              knownBy: { type: "array", items: { type: "string" }, description: "Characters/POVs who know the hidden truth behind this hook (merged with existing knownBy by default)." },
              revealAfterChapter: { type: "integer", minimum: 1, description: "Optional chapter gate before which expectedPayoff is withheld in writer view." },
              replaceExpectedPayoff: { type: "boolean", description: "Set true only to intentionally overwrite an existing hook's expectedPayoff." },
              replaceNotes: { type: "boolean", description: "Set true only to replace notes instead of appending a new progress line." },
              replaceKnownBy: { type: "boolean", description: "Set true only to overwrite knownBy instead of appending." },
            },
            required: ["hookId"],
          },
        },
        mention: { type: "array", items: { type: "string" } },
        resolve: { type: "array", items: { type: "string" } },
        defer: { type: "array", items: { type: "string" } },
      },
    },
    newHookCandidates: {
      type: "array",
      items: {
        type: "object",
        properties: {
          type: { type: "string" },
          expectedPayoff: { type: "string" },
          notes: { type: "string" },
          knownBy: { type: "array", items: { type: "string" } },
          revealAfterChapter: { type: "integer", minimum: 1 },
        },
        required: ["type", "expectedPayoff", "notes"],
      },
    },
    chapterSummary: {
      type: "object",
      properties: {
        chapter: { type: "integer" },
        title: { type: "string" },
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

const BOOK_RULES_DATA_SCHEMA = {
  type: "object",
  description: "Required for book_rules.md to sync story/book_rules.json (also accepts JSON string).",
  properties: {
    version: { type: "string" },
    protagonist: {
      type: "object",
      properties: {
        name: { type: "string" },
        personalityLock: { type: "array", items: { type: "string" } },
        behavioralConstraints: { type: "array", items: { type: "string" } },
      },
      required: ["name", "personalityLock", "behavioralConstraints"],
    },
    genreLock: {
      type: "object",
      properties: {
        primary: { type: "string" },
        forbidden: { type: "array", items: { type: "string" } },
      },
      required: ["primary", "forbidden"],
    },
    narrativePerson: { type: "string" },
    prohibitions: { type: "array", items: { type: "string" } },
    enableFullCastTracking: { type: "boolean" },
    fanficMode: { type: "string" },
    allowedDeviations: { type: "array", items: { type: "string" } },
  },
  required: ["prohibitions", "enableFullCastTracking", "allowedDeviations"],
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

function describeRuntimeValue(value: unknown): string {
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  if (Array.isArray(value)) {
    const sample = value.slice(0, 4).map((item) => (item === null ? "null" : typeof item)).join(", ");
    return `array(${value.length}: [${sample}${value.length > 4 ? ", ..." : ""}])`;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length <= 24 ? `string(${JSON.stringify(trimmed)})` : `string(${value.length} chars)`;
  }
  return `${typeof value}(${String(value)})`;
}

function corruptedNestedArgError(label: string, value: unknown): InkosMcpOperationError {
  return new InkosMcpOperationError(
    "CORRUPTED_NESTED_ARGUMENT",
    `Parameter "${label}" received corrupted value ${describeRuntimeValue(value)} (likely host nested-argument serialization corruption under lazy call_mcp_tool). Do NOT retry the same batched call: pass "${label}" as a JSON-encoded string, run this tool alone without parallel tool calls, or enable eager loading for InkOS in mcp_config.json.`,
    { parameter: label, received: describeRuntimeValue(value) },
  );
}

function parseStructuredObject(
  value: unknown,
  label: string,
  options: { readonly required: boolean },
): Record<string, unknown> | undefined {
  if (value === undefined) {
    if (options.required) {
      throw new InkosMcpOperationError("INVALID_ARGUMENTS", `Parameter "${label}" is required and must be an object (or JSON object string).`);
    }
    return undefined;
  }
  if (value === null || typeof value === "boolean" || typeof value === "number" || Array.isArray(value)) {
    throw corruptedNestedArgError(label, value);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) {
      throw corruptedNestedArgError(label, value);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (error) {
      throw new InkosMcpOperationError(
        "INVALID_ARGUMENTS",
        `Parameter "${label}" JSON string failed to parse: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw corruptedNestedArgError(label, parsed);
    }
    return parsed as Record<string, unknown>;
  }
  if (typeof value === "object") {
    return value as Record<string, unknown>;
  }
  throw corruptedNestedArgError(label, value);
}

function parseStructuredObjectArray(
  value: unknown,
  label: string,
  options: { readonly required: boolean; readonly nonEmpty?: boolean },
): Record<string, unknown>[] | undefined {
  if (value === undefined) {
    if (options.required) {
      throw new InkosMcpOperationError("INVALID_ARGUMENTS", `Parameter "${label}" is required and must be an array of objects (or JSON array string).`);
    }
    return undefined;
  }
  if (value === null || typeof value === "boolean" || typeof value === "number") {
    throw corruptedNestedArgError(label, value);
  }
  let rawArray: unknown = value;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) {
      throw corruptedNestedArgError(label, value);
    }
    try {
      rawArray = JSON.parse(trimmed);
    } catch (error) {
      throw new InkosMcpOperationError(
        "INVALID_ARGUMENTS",
        `Parameter "${label}" JSON string failed to parse: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  if (!Array.isArray(rawArray)) {
    throw corruptedNestedArgError(label, rawArray);
  }
  if (options.nonEmpty && rawArray.length === 0) {
    throw corruptedNestedArgError(label, rawArray);
  }
  return rawArray.map((item, idx) => {
    if (typeof item === "string") {
      return parseStructuredObject(item, `${label}[${idx}]`, { required: true })!;
    }
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      throw corruptedNestedArgError(`${label}[${idx}]`, item);
    }
    return item as Record<string, unknown>;
  });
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
        description: "List InkOS works with chapter counts, projection progress, and pending/degraded chapters.",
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
        description: "Load authoring context pack: book config, progress, control docs, active facts, pending hooks, summaries, core canon, and recent chapters.",
        inputSchema: {
          type: "object",
          properties: {
            projectRoot: PROJECT_ROOT_PROP,
            bookId: BOOK_ID_PROP,
            includeCoreCanon: { type: "boolean", description: "Include book_rules/story_frame/volume_map/style_guide (default: true)." },
            includeStoryFiles: { type: "array", items: { type: "string" }, description: "Extra story/ relative paths to inline." },
            recentChapterCount: { type: "integer", minimum: 0, maximum: 5, description: "Latest chapters to inline (default: 1, max: 5)." },
            includeHistoricalFacts: { type: "boolean", description: "Include expired facts (default: false)." },
            includeClosedHooks: { type: "boolean", description: "Include resolved/superseded hooks (default: false)." },
            activeFactLimit: { type: "integer", minimum: 0, description: "Max active facts to inline (default: 120; 0 = unlimited). Keeps most recent facts and lists omitted subject counts when truncated." },
            factSubjects: { type: "array", items: { type: "string" }, description: "Optional subject filters to pull matching active facts regardless of age." },
            factQuery: { type: "string", description: "Optional keyword filter across active fact subject/predicate/object." },
            summaryWindow: { type: "integer", minimum: 0, description: "Recent chapter summaries to inline (default: 40; 0 = all)." },
            view: { type: "string", enum: ["director", "writer"], description: 'Hook projection view: "director" (default, full expectedPayoff) or "writer" (withholds future/deferred/POV-unaware payoffs to prevent spoilers).' },
            pov: { type: "string", description: "Optional POV character name for epistemicGuard knowledge-boundary filtering." },
            includeHookEvidence: { type: "boolean", description: "Attach verbatim prose excerpts from seed/latest chapters for active hooks (default: false)." },
            evidenceHookIds: { type: "array", items: { type: "string" }, description: "Specific hookIds whose seed/latest verbatim prose excerpts should be attached." },
            includeStyleAnchors: { type: "boolean", description: "Attach stratified verbatim prose anchors (opening/midpoint/pre-continuation tail) to keep voice cadence locked (default: false)." },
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
        activeFactLimit: optionalInt(args, "activeFactLimit"),
        factSubjects: optionalStringArray(args, "factSubjects"),
        factQuery: optionalString(args, "factQuery"),
        summaryWindow: optionalInt(args, "summaryWindow"),
        view: optionalString(args, "view") === "writer" ? "writer" : optionalString(args, "view") === "director" ? "director" : undefined,
        pov: optionalString(args, "pov"),
        includeHookEvidence: optionalBoolean(args, "includeHookEvidence"),
        evidenceHookIds: optionalStringArray(args, "evidenceHookIds"),
        includeStyleAnchors: optionalBoolean(args, "includeStyleAnchors"),
      }),
    },
    {
      definition: {
        name: "inkos_read_chapter",
        description: "Read a chapter's full markdown, index metadata, observations, length, and optional archived versions.",
        inputSchema: {
          type: "object",
          properties: {
            projectRoot: PROJECT_ROOT_PROP,
            bookId: BOOK_ID_PROP,
            chapterNumber: { type: "integer", minimum: 1 },
            includeVersions: { type: "boolean", description: "Include archived version list (default: false)." },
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
        description: "Inspect live or snapshotChapter runtime state (manifest, facts, hooks, summaries), run invariant validation, and detect pending gaps.",
        inputSchema: {
          type: "object",
          properties: {
            projectRoot: PROJECT_ROOT_PROP,
            bookId: BOOK_ID_PROP,
            snapshotChapter: { type: "integer", minimum: 0, description: "Historical snapshot N (omit for live state)." },
            includeHistoricalFacts: { type: "boolean", description: "Include expired facts (default: false)." },
            subject: { type: "string", description: "Optional subject substring filter for facts." },
            predicate: { type: "string", description: "Optional predicate substring filter for facts." },
            query: { type: "string", description: "Optional keyword filter across fact subject/predicate/object." },
            summaryFromChapter: { type: "integer", minimum: 1, description: "Optional lower chapter bound for chapterSummaries." },
            summaryToChapter: { type: "integer", minimum: 1, description: "Optional upper chapter bound for chapterSummaries." },
            view: { type: "string", enum: ["director", "writer"], description: 'Hook view mode: "director" (default) or "writer" (spoiler-guarded).' },
            pov: { type: "string", description: "Optional POV character name for epistemicGuard boundaries." },
            includeHookEvidence: { type: "boolean", description: "Attach verbatim prose excerpts for active hooks (default: false)." },
            evidenceHookIds: { type: "array", items: { type: "string" }, description: "Specific hookIds whose verbatim prose excerpts should be attached." },
          },
        },
        annotations: { title: "Inspect Runtime State", readOnlyHint: true, idempotentHint: true },
      },
      handler: async (args) => inspectBookState(await rootOf(args), {
        bookId: optionalString(args, "bookId"),
        snapshotChapter: optionalInt(args, "snapshotChapter"),
        includeHistoricalFacts: optionalBoolean(args, "includeHistoricalFacts"),
        subject: optionalString(args, "subject"),
        predicate: optionalString(args, "predicate"),
        query: optionalString(args, "query"),
        summaryFromChapter: optionalInt(args, "summaryFromChapter"),
        summaryToChapter: optionalInt(args, "summaryToChapter"),
        view: optionalString(args, "view") === "writer" ? "writer" : optionalString(args, "view") === "director" ? "director" : undefined,
        pov: optionalString(args, "pov"),
        includeHookEvidence: optionalBoolean(args, "includeHookEvidence"),
        evidenceHookIds: optionalStringArray(args, "evidenceHookIds"),
      }),
    },

    // ── Host-authored deterministic mutations (Zero external LLM calls) ───
    {
      definition: {
        name: "inkos_commit_chapter",
        description: "Atomically commit the next unwritten chapter + RuntimeStateDelta into chapters/, story/state/, story/snapshots/<N>, and work.json.",
        inputSchema: {
          type: "object",
          properties: {
            projectRoot: PROJECT_ROOT_PROP,
            bookId: BOOK_ID_PROP,
            chapterNumber: { type: "integer", minimum: 1, description: "Next unwritten chapter number." },
            title: { type: "string", description: "Chapter title (without '# 第N章')." },
            content: { type: "string", description: "Full chapter prose." },
            runtimeStateDelta: STATE_DELTA_SCHEMA,
            allowNewHooks: { type: "boolean" },
            ignoreLengthBounds: { type: "boolean" },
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
        runtimeStateDelta: parseStructuredObject(args.runtimeStateDelta, "runtimeStateDelta", { required: true }) as HostStateDeltaInput,
        allowNewHooks: optionalBoolean(args, "allowNewHooks"),
        ignoreLengthBounds: optionalBoolean(args, "ignoreLengthBounds"),
      }),
    },
    {
      definition: {
        name: "inkos_patch_chapter",
        description: "Atomically apply exact unique text patches to an existing chapter, archive previous version, sync work.json, and optionally apply runtimeStateDelta.",
        inputSchema: {
          type: "object",
          properties: {
            projectRoot: PROJECT_ROOT_PROP,
            bookId: BOOK_ID_PROP,
            chapterNumber: { type: "integer", minimum: 1 },
            patches: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  targetText: { type: "string" },
                  replacementText: { type: "string" },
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
        const rawPatches = parseStructuredObjectArray(args.patches, "patches", { required: true, nonEmpty: true })!;
        const patches = rawPatches.map((rec, idx) => {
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
          runtimeStateDelta: parseStructuredObject(args.runtimeStateDelta, "runtimeStateDelta", { required: false }) as HostStateDeltaInput | undefined,
          allowNewHooks: optionalBoolean(args, "allowNewHooks"),
        });
      },
    },
    {
      definition: {
        name: "inkos_replace_chapter",
        description: "Replace the full prose (and optionally title) of an existing chapter atomically. Archives the previous version, handles filename changes cleanly, syncs work.json, and optionally applies an updated RuntimeStateDelta.",
        inputSchema: {
          type: "object",
          properties: {
            projectRoot: PROJECT_ROOT_PROP,
            bookId: BOOK_ID_PROP,
            chapterNumber: { type: "integer", minimum: 1 },
            title: { type: "string", description: "Optional updated chapter title." },
            content: { type: "string", description: "Complete replacement chapter prose." },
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
        runtimeStateDelta: parseStructuredObject(args.runtimeStateDelta, "runtimeStateDelta", { required: false }) as HostStateDeltaInput | undefined,
        allowNewHooks: optionalBoolean(args, "allowNewHooks"),
      }),
    },
    {
      definition: {
        name: "inkos_apply_state_delta",
        description: "Deterministically apply/rebuild 1 or more consecutive chapter RuntimeStateDeltas from snapshot (first - 1), updating snapshots, live state, projections, and work.json. Prefer deltas: [{ chapter, ... }].",
        inputSchema: {
          type: "object",
          properties: {
            projectRoot: PROJECT_ROOT_PROP,
            bookId: BOOK_ID_PROP,
            deltas: {
              type: "array",
              items: STATE_DELTA_SCHEMA,
              description: "1 or more consecutive ascending chapter deltas.",
            },
            delta: {
              type: "string",
              description: "Optional JSON-encoded single delta fallback (prefer typed deltas array).",
            },
            allowNewHooks: { type: "boolean" },
          },
        },
        annotations: { title: "Apply State Delta", readOnlyHint: false, destructiveHint: false },
      },
      handler: async (args) => applyHostStateDeltas(await rootOf(args), {
        bookId: optionalString(args, "bookId"),
        delta: parseStructuredObject(args.delta, "delta", { required: false }) as HostStateDeltaInput | undefined,
        deltas: parseStructuredObjectArray(args.deltas, "deltas", { required: false, nonEmpty: true }) as HostStateDeltaInput[] | undefined,
        allowNewHooks: optionalBoolean(args, "allowNewHooks"),
      }),
    },
    {
      definition: {
        name: "inkos_update_truth_file",
        description: "Update one allowlisted truth file under story/ (author_intent.md, current_focus.md, style_guide.md, outline/*, roles/*, book_rules.md) and sync work.json. Rejects derived projection files.",
        inputSchema: {
          type: "object",
          properties: {
            projectRoot: PROJECT_ROOT_PROP,
            bookId: BOOK_ID_PROP,
            fileName: { type: "string", description: "Relative path under story/ (e.g. current_focus.md, outline/volume_map.md)." },
            content: { type: "string", description: "Complete replacement markdown content." },
            bookRulesData: BOOK_RULES_DATA_SCHEMA,
          },
          required: ["fileName", "content"],
        },
        annotations: { title: "Update Truth File", readOnlyHint: false, destructiveHint: false, idempotentHint: true },
      },
      handler: async (args) => updateHostTruthFile(await rootOf(args), {
        bookId: optionalString(args, "bookId"),
        fileName: requiredString(args, "fileName"),
        content: optionalString(args, "content") ?? "",
        bookRulesData: parseStructuredObject(args.bookRulesData, "bookRulesData", { required: false }),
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
            title: { type: "string" },
            platform: { type: "string" },
            genre: { type: "string" },
            status: { type: "string", enum: ["incubating", "outlining", "active", "paused", "completed", "dropped"] },
            targetChapters: { type: "integer", minimum: 1 },
            chapterWordCount: { type: "integer", minimum: 1 },
            minChapterLength: { type: "integer", minimum: 0, description: "Positive integer to set, or 0 to clear." },
            maxChapterLength: { type: "integer", minimum: 0, description: "Positive integer to set, or 0 to clear." },
          },
        },
        annotations: { title: "Update Book Config", readOnlyHint: false, destructiveHint: false, idempotentHint: true },
      },
      handler: async (args) => {
        const parseNullableLengthBound = (key: string): number | null | undefined => {
          if (args[key] === undefined) return undefined;
          if (args[key] === null) return null;
          const num = optionalInt(args, key);
          if (num === undefined) return undefined;
          if (num === 0) return null;
          if (num < 0) {
            throw new InkosMcpOperationError("INVALID_ARGUMENTS", `Parameter "${key}" must be >= 0 (use 0 or null to clear).`);
          }
          return num;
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
          minChapterLength: parseNullableLengthBound("minChapterLength"),
          maxChapterLength: parseNullableLengthBound("maxChapterLength"),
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
    {
      definition: {
        name: "inkos_import_manuscript",
        description: "Deterministic zero-LLM import of an existing unfinished/dropped novel from a local .txt/.md file, chapter directory, or inline chapter array into an InkOS book (provenance: imported). Supports dryRun preview, maxChapter cutoff truncation, archiving discarded chapters as non-canonical reference, and stratified style sample extraction.",
        inputSchema: {
          type: "object",
          properties: {
            projectRoot: PROJECT_ROOT_PROP,
            bookId: BOOK_ID_PROP,
            title: { type: "string", description: "Book title (used when creating a new book)." },
            genre: { type: "string", description: "Book genre (default: 其他 / general)." },
            platform: { type: "string", description: "Target platform (default: other)." },
            language: { type: "string", enum: ["zh", "en"], description: "Override auto-detected language." },
            chapterWordCount: { type: "integer", minimum: 500, description: "Target chapter length (auto-inferred from median imported chapter length if omitted)." },
            targetChapters: { type: "integer", minimum: 1, description: "Planned total chapters (default: importedCount + 30)." },
            sourcePath: { type: "string", description: "Local .txt/.md file path (auto-split) or directory of .md/.txt chapters." },
            chapters: {
              type: "array",
              description: "Inline array of { title, content } chapters (also accepts JSON string). Mutually exclusive with sourcePath.",
              items: {
                type: "object",
                properties: {
                  title: { type: "string" },
                  content: { type: "string" },
                },
                required: ["title", "content"],
              },
            },
            splitPattern: { type: "string", description: "Optional custom regex for single-file chapter splitting." },
            includePreamble: { type: "boolean", description: "Include leading text before first chapter heading as prologue chapter (default: false)." },
            fromChapter: { type: "integer", minimum: 1, description: "1-based start chapter index to import (default: 1)." },
            maxChapter: { type: "integer", minimum: 1, description: "1-based cutoff chapter index (truncate before a dropped/bad ending)." },
            archiveDiscardedAfterCutoff: { type: "boolean", description: "Save chapters after maxChapter to story/discarded_reference.md as non-canonical reference (default: true)." },
            continuationDirection: { type: "string", description: "Author's continuation/rescue goals written into story/author_intent.md." },
            createBook: { type: "boolean", description: "Create the book and work.json automatically if bookId does not exist yet (default: true)." },
            dryRun: { type: "boolean", description: "Preview detected chapters, cutoff, word counts, and stratified style passages without writing files." },
          },
        },
        annotations: { title: "Import Manuscript (Continuation)", readOnlyHint: false, destructiveHint: false },
      },
      handler: async (args) => {
        const rawChapters = parseStructuredObjectArray(args.chapters, "chapters", { required: false, nonEmpty: true });
        const chapters = rawChapters?.map((item, idx) => ({
          title: requiredString(item, "title"),
          content: typeof item.content === "string" ? item.content : requiredString(item, `chapters[${idx}].content`),
        }));
        const lang = optionalString(args, "language");
        return importHostManuscript(await rootOf(args), {
          bookId: optionalString(args, "bookId"),
          title: optionalString(args, "title"),
          genre: optionalString(args, "genre"),
          platform: optionalString(args, "platform") as import("../models/book.js").Platform | undefined,
          language: lang === "zh" || lang === "en" ? lang : undefined,
          chapterWordCount: optionalInt(args, "chapterWordCount"),
          targetChapters: optionalInt(args, "targetChapters"),
          sourcePath: optionalString(args, "sourcePath"),
          chapters,
          splitPattern: optionalString(args, "splitPattern"),
          includePreamble: optionalBoolean(args, "includePreamble"),
          fromChapter: optionalInt(args, "fromChapter"),
          maxChapter: optionalInt(args, "maxChapter"),
          archiveDiscardedAfterCutoff: optionalBoolean(args, "archiveDiscardedAfterCutoff"),
          continuationDirection: optionalString(args, "continuationDirection"),
          createBook: optionalBoolean(args, "createBook"),
          dryRun: optionalBoolean(args, "dryRun"),
        });
      },
    },
    {
      definition: {
        name: "inkos_bootstrap_imported_state",
        description: "Atomically install a validated Schema v2 runtime state snapshot directly at an imported cutoff chapter N (live story/state/* + derived Markdown + story/snapshots/N + work.json), skipping N sequential replay calls for long imported novels. facts, hooks, and chapterSummaries also accept JSON-encoded strings.",
        inputSchema: {
          type: "object",
          properties: {
            projectRoot: PROJECT_ROOT_PROP,
            bookId: BOOK_ID_PROP,
            throughChapter: { type: "integer", minimum: 1, description: "Cutoff chapter number N to bootstrap state through." },
            facts: {
              type: "array",
              description: "Canonical active (and optional historical) facts established by chapter N.",
              items: {
                type: "object",
                properties: {
                  subject: { type: "string" },
                  predicate: { type: "string" },
                  object: { type: "string" },
                  validFromChapter: { type: "integer", minimum: 0 },
                  validUntilChapter: { type: "integer", minimum: 0, description: "Optional chapter when this fact expired (omit for still-active facts)." },
                  sourceChapter: { type: "integer", minimum: 0 },
                },
                required: ["subject", "predicate", "object"],
              },
            },
            hooks: {
              type: "array",
              description: "Unresolved (and optional resolved) hooks through chapter N, with optional knownBy and revealAfterChapter.",
              items: {
                type: "object",
                properties: {
                  hookId: { type: "string" },
                  startChapter: { type: "integer", minimum: 0 },
                  type: { type: "string" },
                  status: { type: "string", enum: ["open", "progressing", "deferred", "resolved", "superseded"] },
                  lastAdvancedChapter: { type: "integer", minimum: 0 },
                  expectedPayoff: { type: "string" },
                  notes: { type: "string" },
                  dependsOn: { type: "array", items: { type: "string" } },
                  paysOffInArc: { type: "string" },
                  knownBy: { type: "array", items: { type: "string" } },
                  revealAfterChapter: { type: "integer", minimum: 1 },
                },
                required: ["hookId", "type", "expectedPayoff", "notes"],
              },
            },
            chapterSummaries: {
              type: "array",
              description: "Milestone or full chapter summaries (1..throughChapter, unique chapter numbers).",
              items: {
                type: "object",
                properties: {
                  chapter: { type: "integer", minimum: 1 },
                  title: { type: "string" },
                  characters: { type: "string" },
                  events: { type: "string" },
                  stateChanges: { type: "string" },
                  hookActivity: { type: "string" },
                  mood: { type: "string" },
                  chapterType: { type: "string" },
                },
                required: ["chapter", "events"],
              },
            },
            overwrite: { type: "boolean", description: "Allow replacing existing runtime state when lastAppliedChapter > 0 (default: false)." },
            allowNonImported: { type: "boolean", description: "Allow bootstrapping across chapters whose provenance is not 'imported' (default: false)." },
          },
          required: ["throughChapter", "facts", "hooks", "chapterSummaries"],
        },
        annotations: { title: "Bootstrap Imported State", readOnlyHint: false, destructiveHint: false },
      },
      handler: async (args) => {
        const rawFacts = parseStructuredObjectArray(args.facts, "facts", { required: true })!;
        const rawHooks = parseStructuredObjectArray(args.hooks, "hooks", { required: true })!;
        const rawSummaries = parseStructuredObjectArray(args.chapterSummaries, "chapterSummaries", { required: true })!;
        return bootstrapImportedState(await rootOf(args), {
          bookId: optionalString(args, "bookId"),
          throughChapter: requiredInt(args, "throughChapter"),
          facts: rawFacts as unknown as ReadonlyArray<HostBootstrapFactInput>,
          hooks: rawHooks as unknown as ReadonlyArray<HostBootstrapHookInput>,
          chapterSummaries: rawSummaries as unknown as ReadonlyArray<HostBootstrapSummaryInput>,
          overwrite: optionalBoolean(args, "overwrite"),
          allowNonImported: optionalBoolean(args, "allowNonImported"),
        });
      },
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
