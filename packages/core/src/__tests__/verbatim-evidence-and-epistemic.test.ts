import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ComposerAgent } from "../agents/composer.js";
import { syncWorkSourceArtifacts } from "../harness/source-sync.js";
import { createLLMClient } from "../llm/provider.js";
import { commitHostChapter, getBookContext, inspectBookState } from "../mcp/operations.js";
import type { BookConfig } from "../models/book.js";
import { projectHooksForEpistemicView } from "../state/epistemic-guard.js";
import { StateManager } from "../state/manager.js";
import { createInitialRuntimeState, saveRuntimeStateSnapshot } from "../state/runtime-state-store.js";
import { applyRuntimeStateDelta, type RuntimeStateSnapshot } from "../state/state-reducer.js";
import { collectHookVerbatimEvidence, extractAdjacentProseEvidence } from "../utils/verbatim-evidence.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("Group 2: verbatim prose evidence anchoring and lightweight epistemic spoiler guard", () => {
  it("extracts adjacent verbatim prose excerpts from seed and latest chapters for Chinese and English hooks", async () => {
    const bookDir = await makeTempDir("inkos-g2-verbatim-");
    await mkdir(join(bookDir, "chapters"), { recursive: true });
    await writeFile(
      join(bookDir, "chapters", "0007_铭旌.md"),
      [
        "# 第7章 铭旌",
        "",
        "灵停在武英殿后头一间空屋里，香烛齐全。",
        "",
        "铭旌底下要包一根竹轴，绢边要折上去两寸，缝住。折进去的那两寸，谁也看不见，要等到绢烂了才看得见。",
        "",
        "苏州顾氏女明婳，年二十一，尚仪局女史。死于建文四年六月十三日。代朕死。",
        "",
        "写完，他把绢边折上去，从针线匣里拣了一根针缝住。",
      ].join("\n"),
      "utf-8",
    );
    await writeFile(
      join(bookDir, "chapters", "0072_命妇.md"),
      [
        "# 第72章 命妇",
        "",
        "叶尚宫推过来一只黑漆匣子。",
        "",
        "“这里头是七把钥匙。”她说，“一把是印匣的，一把是后苑角门的，锁是旧的，要往左边别一别。还有两把，我也不晓得是开哪里的，前头的人传给我，我就收着，如今传给你。”",
      ].join("\n"),
      "utf-8",
    );

    const single = await extractAdjacentProseEvidence({
      bookDir,
      chapterNumber: 7,
      queryTexts: ["铭旌折边里的小字", "代朕死"],
      maxChars: 300,
    });
    expect(single).not.toBeNull();
    expect(single!.fileName).toBe("0007_铭旌.md");
    expect(single!.excerpt).toContain("折上去两寸");
    expect(single!.excerpt).toContain("代朕死");

    const batch = await collectHookVerbatimEvidence({
      bookDir,
      hooks: [
        {
          hookId: "hook-2",
          startChapter: 7,
          type: "信物/身后名",
          status: "progressing",
          lastAdvancedChapter: 7,
          expectedPayoff: "铭旌折边里的小字重见天日",
          notes: "折边里藏着代朕死三字",
        },
        {
          hookId: "hook-9",
          startChapter: 72,
          type: "两把无主钥匙",
          status: "open",
          lastAdvancedChapter: 72,
          expectedPayoff: "鱼吕之乱中开久闭之门",
          notes: "叶尚宫传下七把钥匙，其中两把不知开哪里",
        },
      ],
      hookIds: ["hook-2", "hook-9"],
    });
    expect(batch).toHaveLength(2);
    expect(batch.find((e) => e.hookId === "hook-9")!.excerpt).toContain("七把钥匙");
    expect(batch.find((e) => e.hookId === "hook-9")!.excerpt).toContain("往左边别一别");
  });

  it("withholds future, deferred, and POV-unaware hook payoffs in writer view while preserving director view and merging knownBy", () => {
    const baseSnapshot: RuntimeStateSnapshot = {
      manifest: { schemaVersion: 2, language: "zh", lastAppliedChapter: 170, projectionVersion: 1 },
      currentState: { chapter: 170, facts: [] },
      hooks: {
        hooks: [
          {
            hookId: "hook-17",
            startChapter: 170,
            type: "物件/把柄",
            status: "open",
            lastAdvancedChapter: 170,
            expectedPayoff: "第194、195章鱼吕案翻出",
            notes: "小吕鞋底供状已被调包为空白药纸",
            knownBy: ["顾明婳", "王氏"],
            revealAfterChapter: 194,
          },
          {
            hookId: "hook-22",
            startChapter: 169,
            type: "殉葬/册子",
            status: "open",
            lastAdvancedChapter: 169,
            expectedPayoff: "第234章仁宗即位后",
            notes: "殉葬册后头空着六十格",
          },
          {
            hookId: "hook-deferred",
            startChapter: 50,
            type: "远期暗线",
            status: "deferred",
            lastAdvancedChapter: 50,
            expectedPayoff: "终局才揭晓",
            notes: "暂缓",
          },
          {
            hookId: "hook-now",
            startChapter: 168,
            type: "近期危机",
            status: "open",
            lastAdvancedChapter: 170,
            expectedPayoff: "第171章当堂对质",
            notes: "已摆上台面",
          },
        ],
      },
      chapterSummaries: { rows: [] },
    };

    // 1. Writer view for 小吕 at Ch 171 withholds hook-17 (reveal_gate), hook-22 (future_payoff_chapter), and hook-deferred (deferred),
    // while keeping hook-now visible and flagging hook-17 in povUnawareBoundaries.
    const writerForXiaoLv = projectHooksForEpistemicView(baseSnapshot.hooks.hooks, {
      currentChapter: 171,
      view: "writer",
      pov: "小吕",
    });
    expect(writerForXiaoLv.hooks.find((h) => h.hookId === "hook-17")!.expectedPayoff).toBeNull();
    expect(writerForXiaoLv.hooks.find((h) => h.hookId === "hook-22")!.expectedPayoff).toBeNull();
    expect(writerForXiaoLv.hooks.find((h) => h.hookId === "hook-22")!.payoffWithheldReason).toBe("future_payoff_chapter");
    expect(writerForXiaoLv.hooks.find((h) => h.hookId === "hook-deferred")!.expectedPayoff).toBeNull();
    expect(writerForXiaoLv.hooks.find((h) => h.hookId === "hook-now")!.expectedPayoff).toBe("第171章当堂对质");
    expect(writerForXiaoLv.epistemicGuard.povUnawareBoundaries.map((b) => b.hookId)).toEqual(["hook-17"]);
    expect(writerForXiaoLv.epistemicGuard.povKnownHookIds).toEqual([]);

    // 2. Writer view for 顾明婳 when hook-17 is explicitly scheduled in referencedHookIds reveals expectedPayoff and marks her POV-aware
    const writerForGu = projectHooksForEpistemicView(baseSnapshot.hooks.hooks, {
      currentChapter: 171,
      view: "writer",
      pov: "顾明婳（掌印）",
      referencedHookIds: new Set(["hook-17"]),
    });
    expect(writerForGu.hooks.find((h) => h.hookId === "hook-17")!.expectedPayoff).toBe("第194、195章鱼吕案翻出");
    expect(writerForGu.epistemicGuard.povKnownHookIds).toEqual(["hook-17"]);
    expect(writerForGu.epistemicGuard.povUnawareBoundaries).toEqual([]);

    // 3. Advancing hook-17 with knownBy:["沈微澜"] merges with ["顾明婳", "王氏"] instead of replacing
    const merged = applyRuntimeStateDelta({
      snapshot: baseSnapshot,
      delta: {
        chapter: 171,
        factOps: { upsert: [], expire: [] },
        hookOps: {
          upsert: [{
            hookId: "hook-17",
            startChapter: 170,
            type: "物件/把柄",
            status: "progressing",
            lastAdvancedChapter: 171,
            expectedPayoff: "",
            notes: "第171章：沈微澜亦知调包之事",
            knownBy: ["沈微澜"],
          }],
          mention: [],
          resolve: [],
          defer: [],
        },
        newHookCandidates: [],
      },
    });
    expect(merged.hooks.hooks.find((h) => h.hookId === "hook-17")!.knownBy).toEqual(["顾明婳", "王氏", "沈微澜"]);
  });

  it("injects verbatim seed evidence and strips unreferenced future payoffs in Composer and MCP getBookContext/inspectBookState", async () => {
    const projectRoot = await makeTempDir("inkos-g2-e2e-");
    const state = new StateManager(projectRoot);
    const bookId = "epistemic-demo";
    const now = new Date().toISOString();
    const book: BookConfig = {
      id: bookId,
      title: "秘史测试",
      platform: "other",
      genre: "历史架空",
      status: "active",
      targetChapters: 50,
      chapterWordCount: 3000,
      language: "zh",
      createdAt: now,
      updatedAt: now,
    };
    await state.saveBookConfig(bookId, book);
    await state.ensureControlDocuments(bookId);
    await state.saveChapterIndex(bookId, []);
    const bookDir = state.bookDir(bookId);
    await createInitialRuntimeState({ bookDir, language: "zh" });
    await syncWorkSourceArtifacts({ projectRoot, workId: bookId, accept: true });

    await commitHostChapter(projectRoot, {
      bookId,
      chapterNumber: 1,
      title: "遗箧",
      content: "奉先殿左侧的铁匣里有一把铜钥匙，锁孔偏左三分，顾明婳独自把钥匙藏进了衣袖暗袋。",
      ignoreLengthBounds: true,
      runtimeStateDelta: {
        chapter: 1,
        newHookCandidates: [
          {
            type: "铜钥匙",
            expectedPayoff: "第30章用以开启水门送孤",
            notes: "铜钥匙锁孔偏左三分，藏入衣袖暗袋",
            knownBy: ["顾明婳"],
            revealAfterChapter: 25,
          },
        ],
        chapterSummary: {
          title: "遗箧",
          characters: "顾明婳",
          events: "顾明婳在奉先殿得铜钥匙并藏入暗袋。",
          stateChanges: "",
          hookActivity: "新埋铜钥匙伏笔",
          mood: "紧张",
          chapterType: "开篇",
        },
      },
    });

    // 1. MCP getBookContext in writer view for POV 朱棣 withholds Ch 30 payoff, emits epistemicGuard, and attaches verbatim Ch 1 prose
    const writerCtx = await getBookContext(projectRoot, {
      bookId,
      view: "writer",
      pov: "朱棣",
      includeHookEvidence: true,
      recentChapterCount: 0,
    });
    expect(writerCtx.runtimeState!.hooks[0]!.expectedPayoff).toBeNull();
    expect(writerCtx.epistemicGuard!.povUnawareBoundaries.map((b) => b.hookId)).toEqual(["hook"]);
    expect(writerCtx.runtimeState!.hookVerbatimEvidence).toHaveLength(1);
    expect(writerCtx.runtimeState!.hookVerbatimEvidence![0]!.excerpt).toContain("锁孔偏左三分");

    // 2. MCP inspectBookState supports director view + explicit evidenceHookIds
    const directorInspect = await inspectBookState(projectRoot, {
      bookId,
      view: "director",
      evidenceHookIds: ["hook"],
    });
    expect(directorInspect.hooks[0]!.expectedPayoff).toBe("第30章用以开启水门送孤");
    expect(directorInspect.hookVerbatimEvidence).toHaveLength(1);

    // 3. ComposerAgent (complete fast-path) attaches verbatim evidence for threadRefs AND epistemic boundaries,
    // and strips unreferenced future hook payoff from background hookEntries
    const client = createLLMClient({
      service: "custom",
      provider: "openai",
      configSource: "studio",
      model: "fixture",
      apiKey: "fixture",
      baseUrl: "http://127.0.0.1:1/v1",
      apiFormat: "chat",
      stream: false,
      thinkingBudget: 0,
      temperature: 0,
    });
    const composer = new ComposerAgent({ client, model: "fixture", projectRoot });
    const composedUnref = await composer.composeChapter({
      book,
      bookDir,
      chapterNumber: 2,
      plan: {
        intent: { chapter: 2, goal: "日常巡视六局" },
        memo: { chapter: 2, goal: "日常巡视六局", body: "推进日常", threadRefs: [] },
        intentMarkdown: "日常",
        runtimePath: "runtime/chapter-2.intent.md",
        plannerInputs: [],
      },
      contextBudget: { contextWindowTokens: 100000, reservedOutputTokens: 1000 },
    });
    const bgHook = composedUnref.contextPackage.selectedContext.find((e) => e.source === "story/pending_hooks.md#hook")!;
    expect(bgHook.excerpt).not.toContain("第30章用以开启水门送孤");
    expect(bgHook.excerpt).toContain("远期底牌已隐藏");
    const boundaryEntry = composedUnref.contextPackage.selectedContext.find((e) => e.source === "runtime/epistemic_boundaries")!;
    expect(boundaryEntry.excerpt).toContain("仅【顾明婳】知情");

    const composedRef = await composer.composeChapter({
      book,
      bookDir,
      chapterNumber: 2,
      plan: {
        intent: { chapter: 2, goal: "回查铜钥匙" },
        memo: { chapter: 2, goal: "回查铜钥匙", body: "回查铜钥匙", threadRefs: ["hook"] },
        intentMarkdown: "回查",
        runtimePath: "runtime/chapter-2.intent.md",
        plannerInputs: [],
      },
      contextBudget: { contextWindowTokens: 100000, reservedOutputTokens: 1000 },
    });
    const refEntry = composedRef.contextPackage.selectedContext.find((e) => e.source === "runtime/referenced_hook#hook")!;
    expect(refEntry.excerpt).toContain("起源章原文证据");
    expect(refEntry.excerpt).toContain("锁孔偏左三分");
  });
});
