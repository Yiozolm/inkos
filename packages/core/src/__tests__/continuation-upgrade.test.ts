import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { splitChaptersDetailed, readChapterHeading } from "../utils/chapter-splitter.js";
import { compileStyleGuide, sampleStyleReferenceText } from "../agents/style-guide.js";
import { ComposerAgent } from "../agents/composer.js";
import { createLLMClient } from "../llm/provider.js";
import { createInitialRuntimeState } from "../state/runtime-state-store.js";
import { createInkosMcpServer } from "../mcp/server.js";

async function tempProjectRoot(prefix = "inkos-continuation-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  await writeFile(join(dir, "inkos.json"), JSON.stringify({ name: "continuation-test", version: "2.0.0" }, null, 2), "utf-8");
  return dir;
}

describe("Enhanced manuscript chapter splitter", () => {
  it("parses volume-prefixed, bracketed, and prologue headings and supports cutoff slicing", () => {
    const raw = [
      "这是一段卷前简介，讲述江南旧事的源头。",
      "",
      "楔子：霜夜借灯",
      "冬月里的灯笼吹了一夜，渡口只剩一只孤舟。",
      "",
      "卷一 第一章 青石渡",
      "沈青松背着旧匣走进雾里，腰间铜牌叮当轻响。",
      "",
      "【第2章】断桥",
      "桥头石碑缺了半角，写着永乐年间的旧刻。",
      "",
      "正文 第三章 烂尾开端",
      "这里开始剧情突然跑偏，主角莫名飞升。",
      "",
      "第四章 崩坏终局",
      "强行大结局，草草收尾。",
    ].join("\n");

    expect(readChapterHeading("楔子：霜夜借灯")).toEqual({ number: 0, title: "楔子：霜夜借灯", language: "zh" });
    expect(readChapterHeading("卷一 第一章 青石渡")).toEqual({ number: 1, title: "青石渡", language: "zh" });
    expect(readChapterHeading("【第2章】断桥")).toEqual({ number: 2, title: "断桥", language: "zh" });
    // Prose sentences beginning with "第三回..." or "引子..." must never trigger false chapter splits
    expect(readChapterHeading("第三回，她吹岔了，吹得低了一点。")).toBeUndefined();
    expect(readChapterHeading("第三回他亲自端了来，跪在膳桌跟前。")).toBeUndefined();
    expect(readChapterHeading("引子烧完了，他退回院中。")).toBeUndefined();

    const detailed = splitChaptersDetailed(raw, { includePreamble: false, maxChapter: 3 });
    expect(detailed.detectedStrategy).toBe("standard-headings");
    expect(detailed.totalDetected).toBe(5);
    expect(detailed.preamble).toContain("卷前简介");
    expect(detailed.chapters.map((c) => c.title)).toEqual(["楔子：霜夜借灯", "青石渡", "断桥"]);
    expect(detailed.discardedAfterCutoff.map((c) => c.title)).toEqual(["烂尾开端", "崩坏终局"]);

    const withPreamble = splitChaptersDetailed(raw, { includePreamble: true, maxChapter: 2 });
    expect(withPreamble.chapters.map((c) => c.title)).toEqual(["楔子", "楔子：霜夜借灯"]);
  });

  it("supports numeric-heading fallback only for genuine multi-chapter bodies and never splits short lists", () => {
    const longBody = "雨夜的渡口灯火微明，石阶上积着半寸冷水，船夫把缆绳绕在铁桩上三圈半。".repeat(8);
    const numericNovel = [
      "001 启程",
      longBody,
      "",
      "002 雾锁江心",
      longBody,
      "",
      "003 夜泊",
      longBody,
    ].join("\n");

    const split = splitChaptersDetailed(numericNovel);
    expect(split.detectedStrategy).toBe("numeric-headings");
    expect(split.chapters).toHaveLength(3);
    expect(split.chapters.map((c) => c.title)).toEqual(["启程", "雾锁江心", "夜泊"]);

    const numberedListOnly = [
      "1. 买米",
      "去东市。",
      "2. 买油",
      "去西市。",
    ].join("\n");
    const listResult = splitChaptersDetailed(numberedListOnly);
    expect(listResult.detectedStrategy).toBe("none");
    expect(listResult.chapters).toHaveLength(0);
  });
});

describe("Continuation style sampling and continuation mode", () => {
  it("stratifies opening, midpoint, and pre-continuation tail chapters within budget", () => {
    const chapters = Array.from({ length: 30 }, (_, idx) => ({
      number: idx + 1,
      title: `第${idx + 1}节`,
      content: `第${idx + 1}章正文段落。\n` + `江南烟雨浸润石板，风声穿过廊柱，人物低声交谈不疾不徐。`.repeat(35),
    }));

    const sampled = sampleStyleReferenceText({ chapters, maxChars: 6_000, language: "zh" });
    expect(sampled.sampled).toBe(true);
    expect(sampled.totalChapters).toBe(30);
    expect(sampled.sampledChapterNumbers).toContain(1);
    expect(sampled.sampledChapterNumbers).toContain(16);
    expect(sampled.sampledChapterNumbers).toContain(28);
    expect(sampled.sampledChapterNumbers).toContain(29);
    expect(sampled.sampledChapterNumbers).toContain(30);
    expect(sampled.text).toContain("## 开篇文风样本");
    expect(sampled.text).toContain("## 中段节奏样本");
    expect(sampled.text).toContain("## 续写衔接前段样本");
    expect(sampled.charCount).toBeLessThanOrEqual(7_000);
  });

  it("compiles style guide in continuation mode without imitation's anti-source-phrase restriction", async () => {
    const root = await tempProjectRoot("inkos-style-cont-");
    let capturedSystemPrompt = "";
    let capturedUserPrompt = "";
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf-8"));
      capturedSystemPrompt = body.messages
        .filter((m: { role: string }) => m.role === "system")
        .map((m: { content: string }) => m.content)
        .join("\n");
      capturedUserPrompt = body.messages
        .filter((m: { role: string }) => m.role === "user")
        .map((m: { content: string }) => m.content)
        .join("\n");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        choices: [{
          finish_reason: "stop",
          message: { content: "# 原线续写文风与声纹指南\n\n保持克制白描与短句对话节奏。" },
        }],
      }));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");

    try {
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
      });
      const guide = await compileStyleGuide({
        client,
        model: "fixture",
        projectRoot: root,
        mode: "continuation",
        language: "zh",
        sourceName: "断桥残卷",
        chapters: [
          { number: 1, title: "青石渡", content: "“阿松，灯油不多了。”老船夫抬起半边眉毛，敲了敲烟袋锅。" },
          { number: 2, title: "断桥", content: "沈青松没有回话，只把铜牌往袖口里拢了半寸。" },
        ],
      });
      expect(guide).toContain("原线续写文风与声纹指南");
      expect(capturedSystemPrompt).toContain("原线续写必须严格延续原作");
      expect(capturedSystemPrompt).not.toContain("Do not reuse source names, distinctive phrases");
      expect(capturedUserPrompt).toContain("老船夫抬起半边眉毛");
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("Composer immediate preceding chapter prose continuity", () => {
  it("injects chapter N-1 (protected) and N-2 tail (compressible) in composeChapter but not in selectTaskContext", async () => {
    const root = await tempProjectRoot("inkos-composer-prev-");
    const bookDir = join(root, "works", "cont", "source");
    try {
      await createInitialRuntimeState({ bookDir, language: "zh" });
      await mkdir(join(bookDir, "chapters"), { recursive: true });
      await writeFile(
        join(bookDir, "chapters", "0001_雨夜.md"),
        "# 第1章 雨夜\n\n沈青松把铜牌放在门槛上，听见远处更鼓响了三声。\n",
        "utf-8",
      );
      await writeFile(
        join(bookDir, "chapters", "0002_渡口.md"),
        "# 第2章 渡口\n\n老船夫低声说：“明日卯时开船，过时不候。”雾气漫过他的草鞋。\n",
        "utf-8",
      );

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
      });
      const composer = new ComposerAgent({ client, model: "fixture", projectRoot: root });
      const book = {
        id: "cont",
        title: "续章测试",
        genre: "历史",
        platform: "other" as const,
        status: "active" as const,
        targetChapters: 20,
        chapterWordCount: 3000,
        language: "zh" as const,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      const plan = {
        intent: { chapter: 3, goal: "卯时登船离渡" },
        memo: { chapter: 3, goal: "卯时登船离渡", body: "紧接渡口对白，写出卯时起锚的寒意。", threadRefs: [] },
        intentMarkdown: "卯时登船离渡",
        runtimePath: "runtime/chapter-0003.intent.md",
        plannerInputs: [],
      };

      const composed = await composer.composeChapter({
        book,
        bookDir,
        chapterNumber: 3,
        plan,
        contextBudget: { contextWindowTokens: 100_000, reservedOutputTokens: 2_000 },
      });
      const prev1 = composed.contextPackage.selectedContext.find((e) => e.source === "runtime/previous_chapter#2");
      const prev2 = composed.contextPackage.selectedContext.find((e) => e.source === "runtime/previous_chapter#1");
      expect(prev1).toBeDefined();
      expect(prev1?.protection).toBe("protected");
      expect(prev1?.excerpt).toContain("明日卯时开船");
      expect(prev2).toBeDefined();
      expect(prev2?.protection).toBe("compressible");
      expect(prev2?.excerpt).toContain("铜牌放在门槛上");

      const taskContext = await composer.selectTaskContext({
        bookDir,
        chapterNumber: 3,
        goal: "卯时登船离渡",
        language: "zh",
        contextBudget: { contextWindowTokens: 100_000, reservedOutputTokens: 2_000 },
      });
      expect(taskContext.selectedContext.some((e) => e.source.startsWith("runtime/previous_chapter#"))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("MCP zero-LLM fast manuscript import & milestone bootstrap workflow", () => {
  it("imports with cutoff truncation, archives discarded chapters, bootstraps state at N, and commits N+1 seamlessly", async () => {
    const root = await tempProjectRoot("inkos-mcp-cont-");
    try {
      const manuscriptPath = join(root, "dropped_novel.txt");
      const rawNovel = [
        "第1章 青石渡",
        "冬月寒风吹过青石渡，沈青松从怀里摸出一枚缺了右角的铜牌，低声说道：“此去京师，不回头。”老船夫点起松油灯，映出他袖口里那半页泛黄的账册。",
        "",
        "第2章 暗潮",
        "船至淮安，漕帮管事周三爷登船盘查，却在看见缺角铜牌时脸色骤变，悄悄将一把铁钥匙塞进沈青松掌心，嘱咐他切莫告诉同行的林阿九。",
        "",
        "第3章 断桥雨",
        "暴雨冲垮断桥，沈青松与林阿九困在破庙之中，铁钥匙上隐约露出“永乐七年”四个小字，门外马蹄声由远及近。",
        "",
        "第4章 烂尾突转",
        "突然天降陨石，沈青松获得系统一键无敌。",
        "",
        "第5章 草率完结",
        "全书完。",
      ].join("\n");
      await writeFile(manuscriptPath, rawNovel, "utf-8");

      const server = createInkosMcpServer({ defaultProjectRoot: root, includePipelineTools: false });
      const callTool = async (name: string, args: Record<string, unknown>) => {
        const res = await server.handleMessage({
          jsonrpc: "2.0",
          id: Math.floor(Math.random() * 100000),
          method: "tools/call",
          params: { name, arguments: args },
        });
        const result = res?.result as { content: Array<{ text: string }>; isError?: boolean };
        return {
          isError: Boolean(result?.isError),
          payload: JSON.parse(result.content[0]!.text),
        };
      };

      // 1. Dry-run preview with maxChapter: 3 cutoff
      const preview = await callTool("inkos_import_manuscript", {
        sourcePath: manuscriptPath,
        title: "断桥残卷",
        maxChapter: 3,
        dryRun: true,
      });
      expect(preview.isError).toBe(false);
      expect(preview.payload.selectedCount).toBe(3);
      expect(preview.payload.discardedCount).toBe(2);
      expect(preview.payload.discardedTitles.map((d: { title: string }) => d.title)).toEqual(["烂尾突转", "草率完结"]);
      expect(preview.payload.sampleStylePassages.text).toContain("缺了右角的铜牌");

      // 2. Real deterministic import with cutoff + discarded reference archive
      const imported = await callTool("inkos_import_manuscript", {
        sourcePath: manuscriptPath,
        bookId: "duanqiao",
        title: "断桥残卷",
        genre: "历史悬疑",
        maxChapter: 3,
        archiveDiscardedAfterCutoff: true,
        continuationDirection: "舍弃第4–5章天降系统烂尾，沿第3章断桥马蹄声写实推进漕运旧案。",
      });
      expect(imported.isError).toBe(false);
      expect(imported.payload.importedCount).toBe(3);
      expect(imported.payload.discardedCount).toBe(2);
      expect(imported.payload.discardedReferencePath).toBe("story/discarded_reference.md");
      expect(imported.payload.nextChapterNumber).toBe(4);

      const discardedFile = await readFile(join(root, "works", "duanqiao", "source", "story", "discarded_reference.md"), "utf-8");
      expect(discardedFile).toContain("烂尾突转");
      expect(discardedFile).toContain("非正典参考");

      // Reject re-importing into a book that already has chapters
      const dupImport = await callTool("inkos_import_manuscript", {
        sourcePath: manuscriptPath,
        bookId: "duanqiao",
        maxChapter: 3,
      });
      expect(dupImport.isError).toBe(true);
      expect(dupImport.payload.code).toBe("BOOK_ALREADY_HAS_CHAPTERS");

      // 3. Bootstrap milestone runtime state straight to Chapter 3 (using JSON-string arrays to verify lazy fallback too!)
      const bootstrapped = await callTool("inkos_bootstrap_imported_state", {
        bookId: "duanqiao",
        throughChapter: 3,
        facts: JSON.stringify([
          { subject: "沈青松", predicate: "持有物", object: "缺右角铜牌与半页泛黄账册", validFromChapter: 1, sourceChapter: 1 },
          { subject: "沈青松", predicate: "持有物", object: "周三爷暗塞的刻有永乐七年铁钥匙", validFromChapter: 2, sourceChapter: 2 },
          { subject: "沈青松", predicate: "位置", object: "断桥破庙，门外马蹄声逼近", validFromChapter: 3, sourceChapter: 3 },
        ]),
        hooks: JSON.stringify([
          {
            hookId: "H01",
            startChapter: 2,
            lastAdvancedChapter: 3,
            type: "信物/漕运旧案",
            status: "progressing",
            expectedPayoff: "第10章开启淮安水闸密库揭晓漕银失踪真相",
            notes: "第2章周三爷塞入铁钥匙嘱莫告林阿九；第3章破庙中露出永乐七年字样",
            knownBy: ["沈青松", "周三爷"],
          },
        ]),
        chapterSummaries: JSON.stringify([
          { chapter: 1, events: "沈青松携缺角铜牌与半页账册自青石渡北上。" },
          { chapter: 2, events: "淮安盘查，周三爷见铜牌变色暗塞铁钥匙。" },
          { chapter: 3, events: "暴雨困破庙，钥匙现永乐七年字样，门外马蹄迫近。" },
        ]),
      });
      expect(bootstrapped.isError).toBe(false);
      expect(bootstrapped.payload.throughChapter).toBe(3);
      expect(bootstrapped.payload.nextChapterNumber).toBe(4);
      expect(bootstrapped.payload.stateHealth.factCounts.active).toBe(3);

      // 4. Read context with styleAnchors + verbatim hook evidence + writer epistemic view for POV 林阿九
      const ctx = await callTool("inkos_get_book_context", {
        bookId: "duanqiao",
        recentChapterCount: 2,
        includeStyleAnchors: true,
        includeHookEvidence: true,
        view: "writer",
        pov: "林阿九",
      });
      expect(ctx.isError).toBe(false);
      expect(ctx.payload.progress.pendingProjectionChapter).toBeNull();
      expect(ctx.payload.progress.hasDiscardedReference).toBe(true);
      expect(ctx.payload.recentChapters).toHaveLength(2);
      expect(ctx.payload.styleAnchors.sampledChapterNumbers).toEqual([1, 2, 3]);
      expect(ctx.payload.runtimeState.hooks[0].expectedPayoff).toBeNull();
      expect(ctx.payload.epistemicGuard.povUnawareBoundaries.length).toBeGreaterThan(0);
      expect(ctx.payload.runtimeState.hookVerbatimEvidence.some((e: { hookId: string }) => e.hookId === "H01")).toBe(true);

      // 5. Commit continued Chapter 4 immediately with zero STATE_PROJECTION_GAP
      const ch4 = await callTool("inkos_commit_chapter", {
        bookId: "duanqiao",
        chapterNumber: 4,
        title: "马蹄入庙",
        ignoreLengthBounds: true,
        content: "门外马蹄在庙阶前骤停，雨水顺着铁甲滴落青砖。沈青松将铁钥匙收进贴身暗袋，迎着来人抬起灯笼。",
        runtimeStateDelta: {
          chapter: 4,
          factOps: {
            upsert: [{ subject: "沈青松", predicate: "处境", object: "在破庙正面遭遇夜间铁甲骑兵盘查", mode: "replace" }],
            expire: [],
          },
          hookOps: {
            upsert: [{ hookId: "H01", status: "progressing", notes: "第4章沈青松在骑兵进门前藏妥铁钥匙" }],
            mention: [],
            resolve: [],
            defer: [],
          },
          newHookCandidates: [],
          chapterSummary: {
            chapter: 4,
            title: "马蹄入庙",
            characters: "沈青松、林阿九、夜骑",
            events: "铁甲夜骑闯入破庙盘查，沈青松藏妥铁钥匙冷静应对。",
            stateChanges: "沈青松遭遇夜骑盘查",
            hookActivity: "H01 推进",
            mood: "紧绷",
            chapterType: "续写/冲突",
          },
        },
      });
      expect(ch4.isError).toBe(false);
      expect(ch4.payload.chapterNumber).toBe(4);
      expect(ch4.payload.stateProjection.lastAppliedChapter).toBe(4);
      expect(ch4.payload.stateProjection.activeFactCount).toBe(4);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
