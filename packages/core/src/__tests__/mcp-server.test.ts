import { describe, it, expect, afterEach } from "vitest";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import {
  StateManager,
  createInitialRuntimeState,
  createInkosMcpServer,
  loadWorkManifest,
  syncWorkSourceArtifacts,
  type BookConfig,
  type ChapterMeta,
  type JsonRpcResponse,
} from "../index.js";

const tempDirs: string[] = [];

async function createTempBookFixture(bookId = "bodyshop2047") {
  const projectRoot = await mkdtemp(join(tmpdir(), "inkos-mcp-test-"));
  tempDirs.push(projectRoot);

  const state = new StateManager(projectRoot);
  const now = new Date().toISOString();
  const bookConfig: BookConfig = {
    id: bookId,
    title: "BodyShop 2047",
    platform: "custom",
    genre: "scifi",
    status: "outlining",
    targetChapters: 200,
    chapterWordCount: 3000,
    language: "zh",
    createdAt: now,
    updatedAt: now,
  };
  await state.saveBookConfig(bookId, bookConfig);
  await state.ensureControlDocuments(bookId);

  const bookDir = state.bookDir(bookId);
  await writeFile(join(bookDir, "story", "book_rules.md"), "# 书规\n\n- 保持赛博朋克写实基调\n", "utf-8");
  await writeFile(
    join(bookDir, "story", "book_rules.json"),
    `${JSON.stringify({ version: "2", worldRules: ["赛博义体需登记"], characterRules: [], plotRules: [] }, null, 2)}\n`,
    "utf-8",
  );
  await writeFile(join(bookDir, "story", "outline", "story_frame.md"), "# 故事框架\n\n核心主线：重返岗位。\n", "utf-8");
  await writeFile(join(bookDir, "story", "outline", "volume_map.md"), "# 卷纲\n\n第一卷：第5格。\n", "utf-8");
  await mkdir(join(bookDir, "chapters"), { recursive: true });
  await state.saveChapterIndex(bookId, []);
  await createInitialRuntimeState({ bookDir, language: "zh" });
  await state.snapshotState(bookId, 0);
  await syncWorkSourceArtifacts({ projectRoot, workId: bookId, accept: true });

  return { projectRoot, bookId, bookDir, state };
}

function parseToolPayload(response: JsonRpcResponse | null): {
  readonly isError: boolean;
  readonly payload: Record<string, unknown>;
} {
  expect(response).not.toBeNull();
  expect(response!.error).toBeUndefined();
  const result = response!.result as {
    readonly isError?: boolean;
    readonly content: ReadonlyArray<{ readonly type: string; readonly text: string }>;
  };
  return {
    isError: Boolean(result.isError),
    payload: JSON.parse(result.content[0]!.text) as Record<string, unknown>,
  };
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("InkOS MCP Server", () => {
  it("handles MCP protocol lifecycle, tool filtering, resources, and prompts", async () => {
    const { projectRoot, bookId } = await createTempBookFixture();
    const server = createInkosMcpServer({
      defaultProjectRoot: projectRoot,
      serverVersion: "2.0.0-test",
      includePipelineTools: false,
    });

    const init = await server.handleMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "antigravity", version: "1.0" } },
    });
    expect(init?.error).toBeUndefined();
    expect((init?.result as Record<string, unknown>).protocolVersion).toBe("2025-03-26");
    expect(((init?.result as Record<string, unknown>).serverInfo as Record<string, unknown>).name).toBe("inkos");

    const notified = await server.handleMessage({ jsonrpc: "2.0", method: "notifications/initialized" });
    expect(notified).toBeNull();

    const pong = await server.handleMessage({ jsonrpc: "2.0", id: 2, method: "ping" });
    expect(pong?.result).toEqual({});

    const listed = await server.handleMessage({ jsonrpc: "2.0", id: 3, method: "tools/list" });
    const toolNames = ((listed?.result as { tools: Array<{ name: string }> }).tools).map((t) => t.name);
    expect(toolNames).toContain("inkos_list_works");
    expect(toolNames).toContain("inkos_commit_chapter");
    expect(toolNames).toContain("inkos_apply_state_delta");
    expect(toolNames).not.toContain("inkos_pipeline_write_chapters");

    const worksResource = await server.handleMessage({
      jsonrpc: "2.0",
      id: 4,
      method: "resources/read",
      params: { uri: "inkos://works" },
    });
    const resourceText = ((worksResource?.result as { contents: Array<{ text: string }> }).contents[0]!.text);
    expect(JSON.parse(resourceText).works[0].id).toBe(bookId);

    const promptRes = await server.handleMessage({
      jsonrpc: "2.0",
      id: 5,
      method: "prompts/get",
      params: { name: "continue-chapter", arguments: { bookId, direction: "推进复职线" } },
    });
    const promptMsg = (promptRes?.result as { messages: Array<{ content: { text: string } }> }).messages[0]!.content.text;
    expect(promptMsg).toContain(bookId);
    expect(promptMsg).toContain("推进复职线");

    const parseErr = await server.handleMessage("{invalid-json");
    expect(parseErr?.error?.code).toBe(-32700);

    const missingMethod = await server.handleMessage({ jsonrpc: "2.0", id: 6, method: "unknown/method" });
    expect(missingMethod?.error?.code).toBe(-32601);
  });

  it("supports end-to-end zero-LLM chapter authoring, multi-patch spot-fix, state gap repair, config/truth updates, export, and rollback", async () => {
    const { projectRoot, bookId, bookDir, state } = await createTempBookFixture();
    const server = createInkosMcpServer({
      defaultProjectRoot: projectRoot,
      includePipelineTools: false,
    });

    const callTool = async (name: string, args: Record<string, unknown>) =>
      parseToolPayload(await server.handleMessage({
        jsonrpc: "2.0",
        id: name,
        method: "tools/call",
        params: { name, arguments: args },
      }));

    // 1. Update book config & truth files
    const cfgUpdate = await callTool("inkos_update_book_config", {
      bookId,
      chapterWordCount: 5000,
      targetChapters: 60,
      title: "BodyShop 2047 修订版",
    });
    expect(cfgUpdate.isError).toBe(false);
    expect((cfgUpdate.payload.book as BookConfig).chapterWordCount).toBe(5000);
    expect((await loadWorkManifest(projectRoot, bookId)).title).toBe("BodyShop 2047 修订版");

    const truthOk = await callTool("inkos_update_truth_file", {
      bookId,
      fileName: "author_intent.md",
      content: "# 作者意图\n\n走复职与公开胜利主线，每章约 5000 字。",
    });
    expect(truthOk.isError).toBe(false);

    const derivedRejected = await callTool("inkos_update_truth_file", {
      bookId,
      fileName: "current_state.md",
      content: "illegal direct overwrite",
    });
    expect(derivedRejected.isError).toBe(true);
    expect(derivedRejected.payload.code).toBe("DERIVED_PROJECTION_READ_ONLY");

    // 2. Commit chapter 1 atomically with RuntimeStateDelta
    const ch1Commit = await callTool("inkos_commit_chapter", {
      bookId,
      chapterNumber: 1,
      title: "入职第一天",
      content: "周一早上，林川在第五格办公桌坐下。前主管联系人一栏空白。丽贝卡右手拿着听筒，左手递来活页夹。",
      runtimeStateDelta: {
        chapter: 1,
        factOps: {
          upsert: [
            { subject: "林川", predicate: "工位", object: "第五格办公桌" },
            { subject: "核实表", predicate: "前主管联系人一栏", object: "空白" },
          ],
          expire: [],
        },
        newHookCandidates: [
          {
            type: "mystery",
            expectedPayoff: "near-term",
            notes: "旧邮箱里隐藏着前主管名字。",
          },
        ],
        chapterSummary: {
          title: "入职第一天",
          characters: "林川, 丽贝卡",
          events: "林川入职第五格办公桌，发现核实表前主管联系人一栏空白。",
          stateChanges: "林川开始调查前主管线索。",
          hookActivity: "埋下旧邮箱伏笔。",
          mood: "克制悬疑",
          chapterType: "opening",
        },
      },
    });
    expect(ch1Commit.isError).toBe(false);
    expect(ch1Commit.payload.chapterNumber).toBe(1);
    expect((ch1Commit.payload.stateProjection as Record<string, unknown>).lastAppliedChapter).toBe(1);
    expect((await state.loadBookConfig(bookId)).status).toBe("active");

    // Verify snapshot 1 and context pack (including structured bookRules)
    const rulesUpdate = await callTool("inkos_update_truth_file", {
      bookId,
      fileName: "book_rules.md",
      content: "# 本书规则\n\n冷峻职场悬疑，禁止超自然元素。",
      bookRulesData: {
        genreLock: { primary: "职场悬疑", forbidden: ["超自然元素", "后宫"] },
        prohibitions: ["不得无铺垫翻盘"],
        enableFullCastTracking: true,
        allowedDeviations: ["允许双线插叙"],
      },
    });
    expect(rulesUpdate.isError).toBe(false);

    const ctx = await callTool("inkos_get_book_context", { bookId, recentChapterCount: 1 });
    expect(ctx.isError).toBe(false);
    expect((ctx.payload.progress as Record<string, unknown>).nextChapterNumber).toBe(2);
    expect((ctx.payload.progress as Record<string, unknown>).pendingProjectionChapter).toBeNull();
    expect((ctx.payload.controlDocuments as Record<string, unknown>).authorIntent).toContain("复职与公开胜利");
    expect((ctx.payload.bookRules as Record<string, unknown>)).toMatchObject({
      genreLock: { primary: "职场悬疑", forbidden: ["超自然元素", "后宫"] },
      prohibitions: ["不得无铺垫翻盘"],
      allowedDeviations: ["允许双线插叙"],
    });

    // 3. Simulate a degraded chapter 2 (prose saved on disk, state projection stuck at chapter 1)
    const now = new Date().toISOString();
    await writeFile(
      join(bookDir, "chapters", "0002_第5格.md"),
      "# 第2章 第5格\n\n丽贝卡右手正接着电话，左手推活页夹，另一只手写便签。\n他从旧邮箱查出珍·帕克斯顿并填好了核实表。\n够了。我签了。\n",
      "utf-8",
    );
    const ch1Index = await state.loadChapterIndex(bookId);
    const degradedIndex: ChapterMeta[] = [
      ...ch1Index,
      {
        number: 2,
        title: "第5格",
        wordCount: 55,
        createdAt: now,
        updatedAt: now,
        provenance: "generated",
        observations: [
          { code: "state-reconciliation:fact-96", summary: "前主管联系人一栏空白应过期", evidence: [], category: "execution" },
        ],
        pendingStateProjection: {
          status: "degraded",
          lastAppliedChapter: 1,
          missingStages: ["state-projection"],
          code: "STATE_PROJECTION_UNRESOLVED",
        },
      },
    ];
    await state.saveChapterIndex(bookId, degradedIndex);
    await syncWorkSourceArtifacts({ projectRoot, workId: bookId, accept: true });

    // Committing chapter 3 must be blocked by STATE_PROJECTION_GAP
    const blockedCh3 = await callTool("inkos_commit_chapter", {
      bookId,
      chapterNumber: 3,
      title: "不可跳过",
      content: "这章不应该落盘。",
      runtimeStateDelta: { chapter: 3, chapterSummary: { events: "noop" } },
    });
    expect(blockedCh3.isError).toBe(true);
    expect(blockedCh3.payload.code).toBe("STATE_PROJECTION_GAP");

    // 4. Multi-patch exact spot-fix on chapter 2 in a single atomic call
    const patched = await callTool("inkos_patch_chapter", {
      bookId,
      chapterNumber: 2,
      patches: [
        {
          targetText: "丽贝卡右手正接着电话，左手推活页夹，另一只手写便签。",
          replacementText: "丽贝卡把听筒夹在耳侧，左手推过活页夹，右手在便签上写字。",
        },
        {
          targetText: "够了。我签了。",
          replacementText: "够了。你签的。",
        },
      ],
    });
    expect(patched.isError).toBe(false);
    expect(patched.payload.patchCount).toBe(2);

    const ch2Read = await callTool("inkos_read_chapter", { bookId, chapterNumber: 2, includeVersions: true });
    expect(ch2Read.isError).toBe(false);
    expect(ch2Read.payload.content).toContain("听筒夹在耳侧");
    expect(ch2Read.payload.content).toContain("够了。你签的。");
    expect((ch2Read.payload.versions as unknown[]).length).toBe(1);

    // 5. Repair chapter 2 state projection: wrong expire selector returns candidates, exact selector succeeds
    const badDelta = await callTool("inkos_apply_state_delta", {
      bookId,
      delta: {
        chapter: 2,
        factOps: {
          upsert: [],
          expire: [{ subject: "核实表", predicate: "不存在的键" }],
        },
        chapterSummary: { events: "查出前主管珍·帕克斯顿。" },
      },
    });
    expect(badDelta.isError).toBe(true);
    expect(badDelta.payload.code).toBe("STATE_FACT_SELECTOR_UNMATCHED");
    expect((badDelta.payload.details as { candidates: unknown[] }).candidates.length).toBeGreaterThan(0);

    const fixedDelta = await callTool("inkos_apply_state_delta", {
      bookId,
      delta: {
        chapter: 2,
        factOps: {
          upsert: [{ subject: "核实表", predicate: "前主管联系人", object: "珍·帕克斯顿" }],
          expire: [{ subject: "核实表", predicate: "前主管联系人一栏" }],
        },
        hookOps: { resolve: ["hook"] },
        chapterSummary: {
          title: "第5格",
          characters: "林川, 丽贝卡",
          events: "林川从旧邮箱查出珍·帕克斯顿并补填核实表。",
          stateChanges: "核实表前主管联系人已填完，旧空白事实过期。",
          hookActivity: "解决旧邮箱伏笔。",
          mood: "推进",
          chapterType: "investigation",
        },
      },
    });
    expect(fixedDelta.isError).toBe(false);
    expect(fixedDelta.payload.lastAppliedChapter).toBe(2);

    const inspected = await callTool("inkos_inspect_state", { bookId, includeHistoricalFacts: true });
    expect(inspected.isError).toBe(false);
    expect(inspected.payload.pendingProjectionChapter).toBeNull();
    expect((inspected.payload.historicalFacts as Array<{ predicate: string; validUntilChapter: number }>).some(
      (f) => f.predicate === "前主管联系人一栏" && f.validUntilChapter === 1,
    )).toBe(true);

    // 6. Export manuscript & verify rollback guard + rollback
    const exported = await callTool("inkos_export_book", { bookId, format: "md" });
    expect(exported.isError).toBe(false);
    expect(exported.payload.chaptersExported).toBe(2);
    const exportedContent = await readFile(exported.payload.outputPath as string, "utf-8");
    expect(exportedContent).toContain("听筒夹在耳侧");

    const rollbackDenied = await callTool("inkos_rollback_book", { bookId, targetChapter: 1, confirm: false });
    expect(rollbackDenied.isError).toBe(true);
    expect(rollbackDenied.payload.code).toBe("CONFIRMATION_REQUIRED");

    const rolledBack = await callTool("inkos_rollback_book", { bookId, targetChapter: 1, confirm: true });
    expect(rolledBack.isError).toBe(false);
    expect(rolledBack.payload.discardedChapters).toEqual([2]);

    // 7. Replace chapter 1 with new title (old file superseded) + rename entity across book
    const replaced = await callTool("inkos_replace_chapter", {
      bookId,
      chapterNumber: 1,
      title: "重返第五格",
      content: "周一清晨，林川坐在第五格办公桌前翻阅档案。丽贝卡站在门口。",
    });
    expect(replaced.isError).toBe(false);
    expect(replaced.payload.fileName).toBe("0001_重返第五格.md");

    const renamed = await callTool("inkos_rename_entity", {
      bookId,
      oldValue: "丽贝卡",
      newValue: "蕾贝卡",
    });
    expect(renamed.isError).toBe(false);
    const ch1AfterRename = await callTool("inkos_read_chapter", { bookId, chapterNumber: 1 });
    expect(ch1AfterRename.payload.content).toContain("蕾贝卡");
  });

  it("supports multi-chapter state delta replay and reports graceful fallback when InkOS LLM pipeline is unavailable", async () => {
    const { projectRoot, bookId } = await createTempBookFixture();
    const server = createInkosMcpServer({
      defaultProjectRoot: projectRoot,
      includePipelineTools: true,
      resolvePipeline: async () => {
        throw new Error("Missing API key");
      },
    });

    const callTool = async (name: string, args: Record<string, unknown>) =>
      parseToolPayload(await server.handleMessage({
        jsonrpc: "2.0",
        id: name,
        method: "tools/call",
        params: { name, arguments: args },
      }));

    // Commit chapters 1 and 2
    const c1 = await callTool("inkos_commit_chapter", {
      bookId,
      chapterNumber: 1,
      title: "开端",
      content: "林川拿到门禁卡。",
      runtimeStateDelta: {
        chapter: 1,
        factOps: { upsert: [{ subject: "林川", predicate: "持有", object: "旧门禁卡" }], expire: [] },
        chapterSummary: { events: "拿到旧门禁卡" },
      },
    });
    expect(c1.isError).toBe(false);

    const c2 = await callTool("inkos_commit_chapter", {
      bookId,
      chapterNumber: 2,
      title: "进入",
      content: "林川刷卡进入档案室。",
      runtimeStateDelta: {
        chapter: 2,
        factOps: { upsert: [{ subject: "林川", predicate: "位置", object: "档案室" }], expire: [] },
        chapterSummary: { events: "进入档案室" },
      },
    });
    expect(c2.isError).toBe(false);

    // Replay chapters 1..2 deterministically with updated facts
    const replayed = await callTool("inkos_apply_state_delta", {
      bookId,
      deltas: [
        {
          chapter: 1,
          factOps: { upsert: [{ subject: "林川", predicate: "持有", object: "临时通行证" }], expire: [] },
          chapterSummary: { events: "拿到临时通行证" },
        },
        {
          chapter: 2,
          factOps: {
            upsert: [{ subject: "林川", predicate: "位置", object: "地下档案库" }],
            expire: [{ subject: "林川", predicate: "持有", object: "临时通行证" }],
          },
          chapterSummary: { events: "通行证失效，进入地下档案库" },
        },
      ],
    });
    expect(replayed.isError).toBe(false);
    expect(replayed.payload.appliedChapters).toEqual([1, 2]);
    expect(replayed.payload.lastAppliedChapter).toBe(2);

    const stateAfter = await callTool("inkos_inspect_state", { bookId });
    expect(stateAfter.payload.activeFacts).toEqual([
      expect.objectContaining({ subject: "林川", predicate: "位置", object: "地下档案库" }),
    ]);

    // Optional InkOS pipeline tool returns helpful INKOS_LLM_UNAVAILABLE error
    const pipelineErr = await callTool("inkos_pipeline_write_chapters", { bookId, chapterCount: 1 });
    expect(pipelineErr.isError).toBe(true);
    expect(pipelineErr.payload.code).toBe("INKOS_LLM_UNAVAILABLE");
    expect(String(pipelineErr.payload.error)).toContain("inkos_commit_chapter");
  });

  it("speaks newline-delimited JSON-RPC over stdio streams including CRLF framing", async () => {
    const { projectRoot, bookId } = await createTempBookFixture();
    const server = createInkosMcpServer({ defaultProjectRoot: projectRoot, includePipelineTools: false });
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const chunks: string[] = [];
    stdout.setEncoding("utf-8");
    stdout.on("data", (chunk: string) => chunks.push(chunk));

    const serving = server.serveStdio({ stdin, stdout });
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } })}\r\n`);
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\r\n`);
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "inkos_list_works", arguments: {} } })}\r\n`);
    stdin.end();
    await serving;

    const lines = chunks.join("").trim().split("\n").map((line) => JSON.parse(line) as JsonRpcResponse);
    expect(lines).toHaveLength(2);
    expect(lines[0]!.id).toBe(1);
    expect(lines[1]!.id).toBe(2);
    const listPayload = parseToolPayload(lines[1]!).payload;
    expect((listPayload.works as Array<{ id: string }>)[0]!.id).toBe(bookId);
  });

  it("exposes strict Gemini-compatible schemas without type arrays or untyped objects", () => {
    const server = createInkosMcpServer({ defaultProjectRoot: process.cwd(), includePipelineTools: true });
    const tools = server.listTools();
    expect(tools.length).toBeGreaterThanOrEqual(18);

    const walk = (node: unknown, path: string): void => {
      if (!node || typeof node !== "object") return;
      const obj = node as Record<string, unknown>;
      if ("type" in obj) {
        expect(Array.isArray(obj.type), `${path} must not use JSON Schema type array`).toBe(false);
        if (obj.type === "object") {
          expect(obj.properties && typeof obj.properties === "object", `${path} must define typed properties`).toBe(true);
        }
      }
      for (const forbidden of ["oneOf", "anyOf", "allOf", "$ref"]) {
        expect(obj[forbidden], `${path} must not use ${forbidden}`).toBeUndefined();
      }
      if (obj.properties && typeof obj.properties === "object") {
        for (const [k, v] of Object.entries(obj.properties as Record<string, unknown>)) {
          walk(v, `${path}.${k}`);
        }
      }
      if (obj.items) {
        walk(obj.items, `${path}[]`);
      }
    };

    for (const tool of tools) {
      walk(tool.inputSchema, tool.name);
    }
  });

  it("accepts JSON-stringified nested payloads and rejects corrupted null/primitive nested arguments", async () => {
    const { projectRoot, bookId, state } = await createTempBookFixture();
    const server = createInkosMcpServer({ defaultProjectRoot: projectRoot, includePipelineTools: false });
    const callTool = async (name: string, args: Record<string, unknown>) =>
      parseToolPayload(await server.handleMessage({
        jsonrpc: "2.0",
        id: name,
        method: "tools/call",
        params: { name, arguments: args },
      }));

    // 1. bookRulesData: null -> CORRUPTED_NESTED_ARGUMENT; JSON string -> succeeds
    const corruptedRules = await callTool("inkos_update_truth_file", {
      bookId,
      fileName: "book_rules.md",
      content: "# 书规\n",
      bookRulesData: null,
    });
    expect(corruptedRules.isError).toBe(true);
    expect(corruptedRules.payload.code).toBe("CORRUPTED_NESTED_ARGUMENT");

    const stringRules = await callTool("inkos_update_truth_file", {
      bookId,
      fileName: "book_rules.md",
      content: "# 书规\n\n- 严守信息边界\n",
      bookRulesData: JSON.stringify({
        version: "2",
        prohibitions: ["严守信息边界"],
        enableFullCastTracking: true,
        allowedDeviations: [],
      }),
    });
    expect(stringRules.isError).toBe(false);

    // 2. runtimeStateDelta: null -> CORRUPTED_NESTED_ARGUMENT (must NOT silently commit empty delta)
    const corruptedCommit = await callTool("inkos_commit_chapter", {
      bookId,
      chapterNumber: 1,
      title: "失真测试",
      content: "测试正文。",
      runtimeStateDelta: null,
    });
    expect(corruptedCommit.isError).toBe(true);
    expect(corruptedCommit.payload.code).toBe("CORRUPTED_NESTED_ARGUMENT");
    expect(await state.loadChapterIndex(bookId)).toHaveLength(0);

    // 3. runtimeStateDelta as JSON string -> succeeds
    const stringCommit = await callTool("inkos_commit_chapter", {
      bookId,
      chapterNumber: 1,
      title: "开篇",
      content: "林川走进第五格工位。",
      runtimeStateDelta: JSON.stringify({
        chapter: 1,
        factOps: { upsert: [{ subject: "林川", predicate: "位置", object: "第五格" }], expire: [] },
        chapterSummary: { events: "林川进入第五格工位" },
      }),
    });
    expect(stringCommit.isError).toBe(false);

    // 4. patches / runtimeStateDelta corruption + JSON string fallback
    const corruptedPatches = await callTool("inkos_patch_chapter", {
      bookId,
      chapterNumber: 1,
      patches: [null],
    });
    expect(corruptedPatches.isError).toBe(true);
    expect(corruptedPatches.payload.code).toBe("CORRUPTED_NESTED_ARGUMENT");

    const stringPatch = await callTool("inkos_patch_chapter", {
      bookId,
      chapterNumber: 1,
      patches: JSON.stringify([{ targetText: "第五格工位", replacementText: "五号工位" }]),
      runtimeStateDelta: JSON.stringify({
        chapter: 1,
        factOps: { upsert: [{ subject: "林川", predicate: "位置", object: "五号工位" }], expire: [] },
        chapterSummary: { events: "林川进入五号工位" },
      }),
    });
    expect(stringPatch.isError).toBe(false);

    // 5. deltas corruption ([null, null], [1, 2, 3], []) -> CORRUPTED_NESTED_ARGUMENT
    for (const bad of [[null, null], [1, 2, 3], []]) {
      const res = await callTool("inkos_apply_state_delta", { bookId, deltas: bad });
      expect(res.isError).toBe(true);
      expect(res.payload.code).toBe("CORRUPTED_NESTED_ARGUMENT");
    }

    // 6. delta & deltas as JSON strings -> succeed
    const stringDelta = await callTool("inkos_apply_state_delta", {
      bookId,
      delta: JSON.stringify({
        chapter: 1,
        factOps: { upsert: [{ subject: "林川", predicate: "位置", object: "档案桌" }], expire: [] },
        chapterSummary: { events: "转移至档案桌" },
      }),
    });
    expect(stringDelta.isError).toBe(false);

    const stringDeltas = await callTool("inkos_apply_state_delta", {
      bookId,
      deltas: JSON.stringify([
        {
          chapter: 1,
          factOps: { upsert: [{ subject: "林川", predicate: "位置", object: "大厅" }], expire: [] },
          chapterSummary: { events: "回到大厅" },
        },
      ]),
    });
    expect(stringDeltas.isError).toBe(false);

    // 7. minChapterLength/maxChapterLength clear via 0 and reject negative
    const setBounds = await callTool("inkos_update_book_config", {
      bookId,
      minChapterLength: 2000,
      maxChapterLength: 8000,
    });
    expect(setBounds.isError).toBe(false);
    expect((setBounds.payload.book as BookConfig).minChapterLength).toBe(2000);

    const clearBounds = await callTool("inkos_update_book_config", {
      bookId,
      minChapterLength: 0,
      maxChapterLength: 0,
    });
    expect(clearBounds.isError).toBe(false);
    expect((clearBounds.payload.book as BookConfig).minChapterLength).toBeUndefined();
    expect((clearBounds.payload.book as BookConfig).maxChapterLength).toBeUndefined();

    const negBounds = await callTool("inkos_update_book_config", {
      bookId,
      minChapterLength: -10,
    });
    expect(negBounds.isError).toBe(true);
    expect(negBounds.payload.code).toBe("INVALID_ARGUMENTS");
  });
});
