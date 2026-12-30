import { createServer } from "node:http";
import { once } from "node:events";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ComposerAgent } from "../agents/composer.js";
import { buildWriterSystemPrompt } from "../agents/writer-prompts.js";
import { assertSafeTruthFileName, createWriteTruthFileTool } from "../harness/tools/longform-edits.js";
import { executeEditTransaction } from "../interaction/edit-controller.js";
import { createLLMClient } from "../llm/provider.js";
import type { BookConfig } from "../models/book.js";
import { BookRulesSchema } from "../models/book-rules.js";
import type { ChapterMeta } from "../models/chapter.js";
import { StateManager } from "../state/manager.js";
import {
  buildRuntimeStateArtifactsFromSnapshot,
  createInitialRuntimeState,
  saveRuntimeStateSnapshot,
} from "../state/runtime-state-store.js";
import { retrieveMemorySelection } from "../utils/memory-retrieval.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("P0 longform hardening", () => {
  it("excludes expired historical facts from Composer current-state selection and batches oversized candidate sets", async () => {
    const root = await makeTempDir("inkos-p0-composer-");
    const bookDir = join(root, "works", "demo", "source");
    const receivedPrompts: string[] = [];
    let calls = 0;

    const server = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        messages: Array<{ content: string }>;
        tools: Array<{ function: { name: string } }>;
      };
      calls += 1;
      receivedPrompts.push(body.messages.map((m) => m.content).join("\n"));
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({
        choices: [{
          finish_reason: "tool_calls",
          message: {
            tool_calls: [{
              id: `sel-${calls}`,
              type: "function",
              function: {
                name: body.tools[0]!.function.name,
                arguments: JSON.stringify({ selectedIndices: [1] }),
              },
            }],
          },
        }],
      }));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");

    try {
      const initial = await createInitialRuntimeState({ bookDir, language: "en" });
      await saveRuntimeStateSnapshot(bookDir, {
        ...initial,
        manifest: { ...initial.manifest, lastAppliedChapter: 10 },
        currentState: {
          chapter: 10,
          facts: [
            {
              subject: "Hero",
              predicate: "location",
              object: "Old Village (expired)",
              validFromChapter: 1,
              validUntilChapter: 4,
              sourceChapter: 1,
            },
            {
              subject: "Hero",
              predicate: "location",
              object: "Harbor Tower (active)",
              validFromChapter: 5,
              validUntilChapter: null,
              sourceChapter: 5,
            },
            {
              subject: "Key",
              predicate: "holder",
              object: "Captain Lin (active)",
              validFromChapter: 6,
              validUntilChapter: null,
              sourceChapter: 6,
            },
          ],
        },
      });

      const client = createLLMClient({
        service: "custom",
        provider: "openai",
        configSource: "studio",
        model: "fixture",
        apiKey: "fixture",
        baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
        apiFormat: "chat",
        stream: false,
        thinkingBudget: 0,
        temperature: 0,
      });
      const composer = new ComposerAgent({ client, model: "fixture", projectRoot: root });

      const context = await composer.selectTaskContext({
        bookDir,
        chapterNumber: 11,
        goal: "Meet Captain Lin at Harbor Tower.",
        language: "en",
        contextBudget: { contextWindowTokens: 1001, reservedOutputTokens: 1000 },
      });

      const currentStateEntries = context.selectedContext.filter((entry) =>
        entry.source.startsWith("runtime/current_state#"),
      );
      expect(currentStateEntries).toHaveLength(1);
      expect(currentStateEntries[0]!.excerpt).toContain("Harbor Tower (active)");
      expect(receivedPrompts.join("\n")).not.toContain("Old Village (expired)");

      // Also verify selectOutlineSections batches oversized candidate lists when context window is small.
      const prevCalls = calls;
      const baseSmallClient = createLLMClient({
        service: "custom",
        provider: "openai",
        configSource: "studio",
        model: "fixture",
        apiKey: "fixture",
        baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
        apiFormat: "chat",
        stream: false,
        thinkingBudget: 0,
        temperature: 0,
      });
      const smallWindowClient = {
        ...baseSmallClient,
        _piModel: {
          ...baseSmallClient._piModel!,
          contextWindow: 3600,
        },
      };
      const batchingComposer = new ComposerAgent({ client: smallWindowClient, model: "fixture", projectRoot: root });
      const bigCandidates = Array.from({ length: 12 }, (_, idx) => ({
        source: `runtime/current_state#${idx + 1}`,
        heading: `Fact ${idx + 1}`,
        excerpt: `detail-${idx + 1} `.repeat(120),
      }));
      const selectedBatched = await batchingComposer.selectOutlineSections({
        fileName: "state/current_state.json",
        kind: "current-state",
        chapterNumber: 11,
        goal: "Pick relevant facts",
        outlineNode: "",
        language: "en",
        candidates: bigCandidates,
      });
      expect(calls - prevCalls).toBeGreaterThan(1);
      expect(selectedBatched.length).toBe(calls - prevCalls);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("caps unhit fallback candidates in retrieveMemorySelection while prioritizing volume summaries, recent chapters, and active hooks", async () => {
    const bookDir = await makeTempDir("inkos-p0-retrieval-");
    await createInitialRuntimeState({ bookDir, language: "en" });
    await writeFile(
      join(bookDir, "story", "volume_summaries.md"),
      "## Volume 1\nThe first arc established the harbor conspiracy.\n\n## Volume 2\nThe second arc exposed the council.\n",
      "utf-8",
    );
    await writeFile(
      join(bookDir, "story", "state", "chapter_summaries.json"),
      JSON.stringify({
        rows: Array.from({ length: 40 }, (_, i) => ({
          chapter: i + 1,
          title: `Chapter ${i + 1}`,
          characters: "Hero",
          events: `Routine patrol event number ${i + 1}.`,
          stateChanges: "",
          hookActivity: "",
          mood: "steady",
          chapterType: "plot",
        })),
      }, null, 2),
      "utf-8",
    );
    await writeFile(
      join(bookDir, "story", "state", "hooks.json"),
      JSON.stringify({
        hooks: Array.from({ length: 12 }, (_, i) => ({
          hookId: `hook-${i + 1}`,
          startChapter: i + 1,
          type: "mystery",
          status: "open",
          lastAdvancedChapter: i + 1,
          expectedPayoff: "later",
          notes: `Unmatched clue ${i + 1}`,
        })),
      }, null, 2),
      "utf-8",
    );

    let seenCandidateIds: string[] = [];
    const bounded = await retrieveMemorySelection({
      bookDir,
      chapterNumber: 41,
      goal: "xylophone quantum nebula",
      maxCandidates: 10,
      semanticSelector: async (req) => {
        seenCandidateIds = req.candidates.map((c) => c.id);
        return seenCandidateIds.slice(0, 3);
      },
    });
    expect(seenCandidateIds).toHaveLength(10);
    expect(bounded.retrievalTrace.candidates).toHaveLength(10);
    // Must include both volume summaries, newest chapters (40, 39...), and most recently advanced hooks (hook-12...)
    expect(seenCandidateIds).toContain("volume-summary:0");
    expect(seenCandidateIds).toContain("volume-summary:1");
    expect(seenCandidateIds).toContain("summary:40");
    expect(seenCandidateIds).toContain("hook:hook-12");
    expect(seenCandidateIds).not.toContain("summary:1");

    // Fast-path includeAllCandidates returns full corpus
    let fullIds: string[] = [];
    await retrieveMemorySelection({
      bookDir,
      chapterNumber: 41,
      goal: "xylophone quantum nebula",
      maxCandidates: 10,
      includeAllCandidates: true,
      semanticSelector: async (req) => {
        fullIds = req.candidates.map((c) => c.id);
        return [];
      },
    });
    expect(fullIds).toHaveLength(40 + 12 + 2);
  });

  it("rejects direct writes to derived projection markdown files across tool and edit-controller paths", async () => {
    for (const derived of ["current_state.md", "pending_hooks.md", "chapter_summaries.md", "current_state"]) {
      expect(() => assertSafeTruthFileName(derived)).toThrow(/derived projection/i);
    }

    const root = await makeTempDir("inkos-p0-derived-");
    const state = new StateManager(root);
    const now = new Date().toISOString();
    await state.saveBookConfig("demo", {
      id: "demo",
      title: "Demo",
      platform: "other",
      genre: "scifi",
      status: "active",
      targetChapters: 10,
      chapterWordCount: 3000,
      language: "zh",
      createdAt: now,
      updatedAt: now,
    });

    const tool = createWriteTruthFileTool(root, "demo");
    await expect(
      tool.execute("c1", { bookId: "demo", fileName: "current_state.md", content: "hacked" }),
    ).rejects.toMatchObject({ code: "DERIVED_PROJECTION_READ_ONLY" });

    await expect(
      executeEditTransaction(
        {
          bookDir: (id) => state.bookDir(id),
          loadChapterIndex: (id) => state.loadChapterIndex(id),
          saveChapterIndex: (id, index) => state.saveChapterIndex(id, index),
        },
        { kind: "truth-file-edit", bookId: "demo", fileName: "pending_hooks.md", instruction: "hacked" },
      ),
    ).rejects.toMatchObject({ code: "DERIVED_PROJECTION_READ_ONLY" });
  });

  it("marks pendingStateProjection atomically on manual chapter edits and keeps JSON valid during entity rename", async () => {
    const root = await makeTempDir("inkos-p0-edits-");
    const state = new StateManager(root);
    const bookDir = state.bookDir("demo");
    const now = new Date().toISOString();
    await state.saveBookConfig("demo", {
      id: "demo",
      title: "Demo",
      platform: "other",
      genre: "scifi",
      status: "active",
      targetChapters: 10,
      chapterWordCount: 3000,
      language: "zh",
      createdAt: now,
      updatedAt: now,
    });
    await mkdir(join(bookDir, "chapters"), { recursive: true });
    await mkdir(join(bookDir, "story", "runtime"), { recursive: true });
    await mkdir(join(bookDir, "story", "roles", "主要角色"), { recursive: true });
    await writeFile(join(bookDir, "chapters", "0001_开篇.md"), "# 第1章 开篇\n\n阿明走进港口仓库。\n", "utf-8");
    await writeFile(join(bookDir, "story", "runtime", "chapter-0001.trace.json"), "{}\n", "utf-8");
    await writeFile(join(bookDir, "story", "roles", "主要角色", "阿明.md"), "# 阿明\n主角。\n", "utf-8");

    const initial = await createInitialRuntimeState({ bookDir, language: "zh" });
    const settled = buildRuntimeStateArtifactsFromSnapshot({
      snapshot: initial,
      delta: {
        chapter: 1,
        factOps: { upsert: [{ subject: "阿明", predicate: "位置", object: "港口仓库" }], expire: [] },
        hookOps: { upsert: [], mention: [], resolve: [], defer: [] },
        newHookCandidates: [],
        chapterSummary: {
          chapter: 1,
          title: "开篇",
          characters: "阿明",
          events: "阿明进入港口仓库。",
          stateChanges: "",
          hookActivity: "",
          mood: "紧张",
          chapterType: "opening",
        },
      },
      language: "zh",
    });
    await saveRuntimeStateSnapshot(bookDir, settled.snapshot);

    const initialIndex: ChapterMeta[] = [{
      number: 1,
      title: "开篇",
      wordCount: 10,
      createdAt: now,
      updatedAt: now,
      observations: [],
      provenance: "generated",
    }];
    await state.saveChapterIndex("demo", initialIndex);

    const deps = {
      bookDir: (id: string) => state.bookDir(id),
      loadChapterIndex: (id: string) => state.loadChapterIndex(id),
      saveChapterIndex: (id: string, index: ReadonlyArray<ChapterMeta>) => state.saveChapterIndex(id, index),
    };

    // 1. Local chapter patch marks pendingStateProjection and clears stale runtime trace atomically
    await executeEditTransaction(deps, {
      kind: "chapter-local-edit",
      bookId: "demo",
      chapterNumber: 1,
      instruction: "改地点",
      targetText: "港口仓库",
      replacementText: "灯塔地下室",
    });
    const patchedIndex = await state.loadChapterIndex("demo");
    expect(patchedIndex[0]!.pendingStateProjection).toEqual({
      status: "degraded",
      lastAppliedChapter: 0,
      missingStages: ["state-projection"],
      code: "STATE_PROJECTION_SOURCE_CHANGED",
    });
    await expect(access(join(bookDir, "story", "runtime", "chapter-0001.trace.json"))).rejects.toThrow();

    // 2. Entity rename atomically updates content + renames role card on disk
    await executeEditTransaction(deps, {
      kind: "entity-rename",
      bookId: "demo",
      entityType: "protagonist",
      oldValue: "阿明",
      newValue: "林零明",
    });
    const currentStateJson = JSON.parse(
      await readFile(join(bookDir, "story", "state", "current_state.json"), "utf-8"),
    ) as { facts: Array<{ subject: string; object: string }> };
    expect(currentStateJson.facts[0]!.subject).toBe("林零明");
    await expect(access(join(bookDir, "story", "roles", "主要角色", "阿明.md"))).rejects.toThrow();
    const renamedRole = await readFile(join(bookDir, "story", "roles", "主要角色", "林零明.md"), "utf-8");
    expect(renamedRole).toContain("林零明");

    // 3. Entity rename containing JSON-special quotes preserves valid JSON syntax without corrupting keys
    await executeEditTransaction(deps, {
      kind: "entity-rename",
      bookId: "demo",
      entityType: "location",
      oldValue: "港口仓库",
      newValue: '灯塔"地下"室',
    });
    const escapedStateJson = JSON.parse(
      await readFile(join(bookDir, "story", "state", "current_state.json"), "utf-8"),
    ) as { facts: Array<{ subject: string; predicate: string; object: string }> };
    expect(escapedStateJson.facts[0]!.predicate).toBe("位置");
    expect(escapedStateJson.facts[0]!.object).toBe('灯塔"地下"室');
  });

  it("injects genreLock, standalone prohibitions, fanficMode, and allowedDeviations into writer prompts", () => {
    const now = new Date().toISOString();
    const book: BookConfig = {
      id: "demo",
      title: "Demo",
      platform: "other",
      genre: "mystery",
      status: "active",
      targetChapters: 50,
      chapterWordCount: 3000,
      language: "zh",
      createdAt: now,
      updatedAt: now,
    };
    const rules = BookRulesSchema.parse({
      version: "2",
      genreLock: { primary: "硬派悬疑", forbidden: ["系统金手指", "无脑后宫"] },
      prohibitions: ["禁止机械降神"],
      enableFullCastTracking: true,
      fanficMode: "alternate-universe",
      allowedDeviations: ["允许提前揭晓真凶身份"],
    });

    const zhPrompt = buildWriterSystemPrompt(book, rules, "正文规则", "冷峻克制", "zh");
    expect(zhPrompt).toContain("## 题材锁定");
    expect(zhPrompt).toContain("硬派悬疑");
    expect(zhPrompt).toContain("系统金手指；无脑后宫");
    expect(zhPrompt).toContain("## 本书禁忌");
    expect(zhPrompt).toContain("禁止机械降神");
    expect(zhPrompt).toContain("## 正典与允许偏离边界");
    expect(zhPrompt).toContain("alternate-universe");
    expect(zhPrompt).toContain("允许提前揭晓真凶身份");

    const enPrompt = buildWriterSystemPrompt(book, rules, "Body rules", "Dry prose", "en");
    expect(enPrompt).toContain("## Genre lock");
    expect(enPrompt).toContain("## Book prohibitions");
    expect(enPrompt).toContain("禁止机械降神");
    expect(enPrompt).toContain("## Canon & deviation boundaries");
  });
});
