import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { buildAntigravityMcpServerEntry } from "./antigravity.js";

export interface ClaudeMcpServerEntry {
  readonly type: "stdio";
  readonly command: string;
  readonly args: ReadonlyArray<string>;
}

export interface BuildClaudeConfigOptions {
  readonly projectRoot?: string;
  readonly noPipeline?: boolean;
  readonly useBin?: boolean;
  readonly nodePath?: string;
  readonly cliEntryPath?: string;
  readonly platform?: NodeJS.Platform;
}

export interface InstallClaudeOptions extends BuildClaudeConfigOptions {
  readonly serverName?: string;
  readonly configPath?: string;
  readonly skillDir?: string;
  readonly installSkill?: boolean;
}

export interface InstallClaudeResult {
  readonly serverName: string;
  readonly configPath: string;
  readonly entry: ClaudeMcpServerEntry;
  readonly skillPath?: string;
}

export const DEFAULT_CLAUDE_MCP_SERVER_NAME = "inkos";

export const CLAUDE_INKOS_SKILL_MD = `---
name: inkos-writing
description: >-
  Write, revise, inspect, reconcile state projections, and export InkOS longform
  novel workspaces directly from any MCP-capable agent through the InkOS MCP server.
  Activate whenever working on an InkOS novel project (works/<bookId>/source/book.json),
  continuing chapters, applying spot-fixes, repairing STATE_PROJECTION_GAP, updating
  author_intent/current_focus/book.json, or exporting manuscripts.
---

# InkOS Novel Authoring Workflow (InkOS MCP)

Use the \`inkos\` MCP server to keep every chapter, state ledger, snapshot, and \`work.json\` revision 100% consistent with InkOS TUI and Studio — without needing an external LLM API key configured inside InkOS.

## 1. Always Start With Governed Context

1. Call \`inkos_list_works\` (pass \`projectRoot\` if the novel directory differs from the MCP default).
2. Call \`inkos_get_book_context\` for the target \`bookId\` to read:
   - \`book\` config (\`chapterWordCount\`, \`targetChapters\`, \`minChapterLength\`, \`maxChapterLength\`)
   - \`progress\` (\`nextChapterNumber\`, \`lastAppliedChapter\`, \`pendingProjectionChapter\`, \`degradedChapters\`)
   - \`controlDocuments\` (\`author_intent.md\`, \`current_focus.md\`)
   - \`runtimeState\` (active facts with windowing metadata, open/progressing hooks, recent summaries, optional \`hookVerbatimEvidence\` via \`evidenceHookIds\` / \`includeHookEvidence\`)
   - \`stateHealth\` (overdue/inactive \`staleHooks\` and \`possibleSubjectDuplicates\`) and optional \`epistemicGuard\` (pass \`view: "writer"\` and \`pov\` to withhold future hook payoffs and inspect POV-unaware boundaries)
   - Core canon (\`book_rules.md\`, structured \`bookRules\`, \`story_frame.md\`, \`volume_map.md\`, \`style_guide.md\`) and the latest chapter.
3. Read additional role cards or reference drafts as needed with \`inkos_read_story_file\`.

## 2. Check and Repair State Projection Gaps First

If \`progress.pendingProjectionChapter\` is not \`null\`:

1. Call \`inkos_read_chapter\` for that chapter (reviewing prose and any \`state-reconciliation\` observations).
2. Call \`inkos_inspect_state\` with \`snapshotChapter: N - 1\` to inspect the exact active baseline facts and hooks before chapter \`N\`.
3. Build the grounded \`RuntimeStateDelta\` for chapter \`N\` and call \`inkos_apply_state_delta\` (prefer \`deltas: [{ chapter: N, ... }]\`):
   - \`factOps.upsert\`: only facts explicitly established in chapter \`N\`. Use \`mode: "append"\` for parallel multi-valued facts (skills, items, memories, secrets, relationships) so prior active values with the same \`subject\` + \`predicate\` are not overwritten; keep default \`mode: "replace"\` for single-valued state (location, rank, status). Keep \`subject\` names canonical (check \`stateHealth.possibleSubjectDuplicates\`).
   - \`factOps.expire\`: must use the **exact** \`subject\` and \`predicate\` (plus \`object\` when multiple active facts share that key). If rejected with \`STATE_FACT_SELECTOR_UNMATCHED\` or \`STATE_FACT_SELECTOR_AMBIGUOUS\`, copy the exact key from the returned \`candidates\`.
   - \`hookOps.upsert\`: reuse existing \`hookId\`s (partial updates like \`{ hookId, status, notes }\` preserve original \`expectedPayoff\` and append progress notes by default; pass \`knownBy\` / \`revealAfterChapter\` to track who knows a secret and gate premature payoffs; pass \`replaceExpectedPayoff: true\` / \`replaceNotes: true\` / \`replaceKnownBy: true\` only to intentionally overwrite); resolve overdue hooks flagged in \`stateHealth.staleHooks\`; submit brand-new promises via \`newHookCandidates\`.
   - \`chapterSummary\`: concise single-row summary for \`chapter_summaries.md\`.

## 3. Authoring & Editing (Preferred Zero-LLM Mode)

- **Write the next chapter**: Draft the prose yourself, honoring \`author_intent.md\`, \`current_focus.md\`, \`book_rules.md\`, and \`book.chapterWordCount\`, aiming safely above \`book.minChapterLength\` (if set) so length-guard retries do not bloat context, then commit prose + \`runtimeStateDelta\` atomically via \`inkos_commit_chapter\`.
- **Spot-fix an existing chapter**: Read exact text with \`inkos_read_chapter\`, then apply all local edits in one atomic \`inkos_patch_chapter\` call (preserves untouched prose and archives the previous version). Pass \`runtimeStateDelta\` if modifying the latest chapter's facts/hooks, or replay downstream chapters with \`inkos_apply_state_delta(deltas: [...])\`.
- **Replace a whole chapter**: Use \`inkos_replace_chapter\`.
- **Update long-term direction or specs**: Use \`inkos_update_truth_file\` (for \`author_intent.md\`, \`current_focus.md\`, outlines, role cards, etc.) and \`inkos_update_book_config\` (for \`chapterWordCount\`, \`targetChapters\`, length bounds — pass \`0\` to clear bounds). Never overwrite derived projection markdown files directly.
- **Export manuscript**: Use \`inkos_export_book\` (\`txt\`, \`md\`, or \`epub\`).

## 3b. Continuation & Dropped-Novel Rescue Workflow (Zero-API-Key Fast Import)

When continuing an unfinished or dropped novel (including truncating before a bad ending):

1. **Preview & import raw chapters deterministically**: Call \`inkos_import_manuscript\` with \`dryRun: true\` first to verify splitting (\`第X章/回\`, \`卷X 第Y章\`, \`楔子/序章\`, \`001 标题\`, or \`splitPattern\`), then call again with \`dryRun: false\`. Use \`maxChapter: N\` to truncate before a bad ending — trailing chapters are automatically archived to \`story/discarded_reference.md\` (non-canonical reference, inspectable via \`inkos_read_story_file\` to salvage useful lore without polluting canon).
2. **Author continuation canon & style voice profile**: Using the returned \`sampleStylePassages\` and key chapters, write \`story/style_guide.md\` (explicitly preserving the original author's narrative distance, cadence, character speech tics, forms of address, anti-AI-cliché guardrails, and 3–5 short verbatim exemplar snippets), \`story/book_rules.md\`, \`story/outline/story_frame.md\`, \`story/outline/volume_map.md\`, and \`story/roles/*\` via \`inkos_update_truth_file\`.
3. **Bootstrap milestone state in one atomic call**: Instead of replaying N sequential deltas, call \`inkos_bootstrap_imported_state(throughChapter: N, facts, hooks, chapterSummaries)\` to jump live state + \`story/snapshots/N\` straight to chapter \`N\` (validates Schema v2 and clears projection gaps).
4. **Continue seamlessly**: Call \`inkos_get_book_context(recentChapterCount: 3, includeStyleAnchors: true, includeHookEvidence: true, view: "writer")\` so the host writes chapter \`N + 1\` locked onto the original prose cadence and unresolved promises, then commit with \`inkos_commit_chapter\`.

## 4. Tool Invocation & Stability Hygiene

- **Tool names**: This skill uses bare tool names. Hosts usually add their own prefix (for example \`mcp__inkos__inkos_*\` or \`mcp_inkos_inkos_*\`); call whichever form the host lists.
- **Deferred or lazy tools**: If the host loads MCP tools on demand, load the tool's schema first, then call it with exactly the parameters in that schema. If the host calls MCP tools through a generic wrapper, put every InkOS parameter (including \`projectRoot\` and \`title\`) inside the wrapper's arguments object, and keep the host's own fields out of it.
- **Avoid mixing deeply nested payloads with parallel batches**: Run \`inkos_apply_state_delta\` and \`inkos_update_truth_file(fileName: "book_rules.md", ...)\` in their own turn instead of bundling them with many parallel tool calls. For plain markdown truth files (role cards, focus, volume map), keep batches to ~3–5 calls per turn.
- **Nested-argument corruption fallback**: If a call returns \`CORRUPTED_NESTED_ARGUMENT\`, do **not** retry the identical call with nested objects — pass \`runtimeStateDelta\`, \`deltas\`, \`delta\`, \`patches\`, or \`bookRulesData\` as a **JSON-encoded string** (the InkOS MCP server accepts both native objects/arrays and JSON strings).
- **Context management**: Keep writing through a volume/arc uninterrupted while the host's context window allows; suggest compacting the conversation at natural volume/arc boundaries, after chapters and docs are committed. After a compaction, call \`inkos_get_book_context\` again before writing.
- **Rejected batches**: If the host rejects a turn with several tool calls (for example an HTTP 400 invalid-argument error), check what was already saved with \`inkos_get_book_context\`, then make the remaining calls one at a time instead of repeating the same batch.

## 5. Optional InkOS LLM Pipeline Delegation

Only when the user explicitly wants InkOS's own configured LLM agents (Writer / Reviser / ContinuityAuditor / Settler) to run, call \`inkos_pipeline_write_chapters\`, \`inkos_pipeline_revise_chapter\`, \`inkos_pipeline_review_chapter\`, or \`inkos_pipeline_resync_state\`.
`;

// CLAUDE_CONFIG_DIR relocates both .claude.json and the skills directory.
export function defaultClaudeConfigPath(home = homedir(), configDir = process.env.CLAUDE_CONFIG_DIR): string {
  return join(configDir?.trim() || home, ".claude.json");
}

export function defaultClaudeSkillDir(home = homedir(), configDir = process.env.CLAUDE_CONFIG_DIR): string {
  return join(configDir?.trim() || join(home, ".claude"), "skills", "inkos-writing");
}

export function buildClaudeMcpServerEntry(options: BuildClaudeConfigOptions = {}): ClaudeMcpServerEntry {
  // Same launch command as Antigravity, without its host-specific eager `tools` map.
  const { command, args } = buildAntigravityMcpServerEntry({
    projectRoot: options.projectRoot,
    noPipeline: options.noPipeline,
    useBin: options.useBin,
    nodePath: options.nodePath,
    cliEntryPath: options.cliEntryPath,
    toolLoading: "lazy",
  });
  // On Windows the global `inkos` bin is a .cmd shim, which needs cmd.exe to launch.
  if (options.useBin && (options.platform ?? process.platform) === "win32") {
    return { type: "stdio", command: "cmd", args: ["/c", command, ...args] };
  }
  return { type: "stdio", command, args };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function mergeClaudeMcpConfig(
  existingContent: string | null,
  serverName: string,
  entry: ClaudeMcpServerEntry,
): string {
  let root: Record<string, unknown> = {};
  if (existingContent !== null && existingContent.trim() !== "") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(existingContent);
    } catch (error) {
      throw new Error(
        `Existing Claude Code config is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!isPlainObject(parsed)) {
      throw new Error("Existing Claude Code config must contain a top-level JSON object.");
    }
    root = parsed;
  }

  const existingServers = root.mcpServers;
  if (existingServers !== undefined && !isPlainObject(existingServers)) {
    throw new Error('Existing Claude Code config "mcpServers" field must be an object.');
  }

  const merged = {
    ...root,
    mcpServers: { ...existingServers, [serverName]: entry },
  };
  return `${JSON.stringify(merged, null, 2)}\n`;
}

async function ignoreMissing<T>(operation: Promise<T>): Promise<T | null> {
  try {
    return await operation;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

// ~/.claude.json also holds Claude Code's own state and is read by running sessions,
// so swap it in with a rename instead of truncating it in place.
async function replaceFile(path: string, content: string): Promise<void> {
  const target = (await ignoreMissing(realpath(path))) ?? path;
  const mode = (await ignoreMissing(stat(target)))?.mode ?? 0o600;
  const tempPath = `${target}.inkos-${process.pid}.tmp`;
  try {
    await writeFile(tempPath, content, { encoding: "utf-8", mode: mode & 0o777 });
    await rename(tempPath, target);
  } catch (error) {
    await rm(tempPath, { force: true });
    throw error;
  }
}

export async function installClaudeIntegration(options: InstallClaudeOptions = {}): Promise<InstallClaudeResult> {
  const serverName = options.serverName?.trim() || DEFAULT_CLAUDE_MCP_SERVER_NAME;
  const configPath = resolve(options.configPath?.trim() || defaultClaudeConfigPath());
  const entry = buildClaudeMcpServerEntry(options);

  await mkdir(dirname(configPath), { recursive: true });
  const existingContent = await ignoreMissing(readFile(configPath, "utf-8"));
  await replaceFile(configPath, mergeClaudeMcpConfig(existingContent, serverName, entry));

  let skillPath: string | undefined;
  if (options.installSkill !== false) {
    const skillDir = resolve(options.skillDir?.trim() || defaultClaudeSkillDir());
    await mkdir(skillDir, { recursive: true });
    skillPath = join(skillDir, "SKILL.md");
    await writeFile(skillPath, CLAUDE_INKOS_SKILL_MD, "utf-8");
  }

  return {
    serverName,
    configPath,
    entry,
    ...(skillPath ? { skillPath } : {}),
  };
}
