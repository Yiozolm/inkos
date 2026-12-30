import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createSettlementTools } from "../agents/settler-tool.js";
import { syncWorkSourceArtifacts } from "../harness/source-sync.js";
import {
  applyHostStateDeltas,
  commitHostChapter,
  getBookContext,
  inspectBookState,
} from "../mcp/operations.js";
import type { BookConfig } from "../models/book.js";
import { StateManager } from "../state/manager.js";
import {
  createInitialRuntimeState,
  saveRuntimeStateSnapshot,
} from "../state/runtime-state-store.js";
import {
  analyzeRuntimeStateHealth,
  extractExpectedPayoffMaxChapter,
  normalizeSubjectBaseName,
} from "../state/state-health.js";
import {
  applyRuntimeStateDelta,
  type RuntimeStateSnapshot,
} from "../state/state-reducer.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeBaselineSnapshot(): RuntimeStateSnapshot {
  return {
    manifest: { schemaVersion: 2, language: "zh", lastAppliedChapter: 10, projectionVersion: 1 },
    currentState: {
      chapter: 10,
      facts: [
        {
          subject: "鱼氏",
          predicate: "才能",
          object: "听过的声音皆能摹仿；看人只看影子",
          validFromChapter: 8,
          validUntilChapter: null,
          sourceChapter: 8,
        },
        {
          subject: "顾明婳",
          predicate: "位置",
          object: "南京尚宫局",
          validFromChapter: 5,
          validUntilChapter: null,
          sourceChapter: 5,
        },
      ],
    },
    hooks: {
      hooks: [
        {
          hookId: "H03",
          startChapter: 0,
          type: "身体异变/深宫群芳",
          status: "progressing",
          lastAdvancedChapter: 8,
          expectedPayoff: "第一卷纠葛沈微澜，第二卷与王贵妃共生，第四卷引爆鱼吕之乱",
          notes: "第8章：确立隐秘共生",
          paysOffInArc: "第一卷至第四卷",
        },
        {
          hookId: "hook-17",
          startChapter: 5,
          type: "物件/把柄",
          status: "open",
          lastAdvancedChapter: 5,
          expectedPayoff: "第12—14章前后翻案",
          notes: "鞋底供状已调包",
        },
      ],
    },
    chapterSummaries: { rows: [] },
  };
}

describe("Group 1: state fidelity, hook anti-clobber, multi-valued SPO, and MCP context denoising", () => {
  it("preserves original hook expectedPayoff and appends notes unless explicit replace flags are passed", () => {
    const baseline = makeBaselineSnapshot();

    // Casual update tries to shrink expectedPayoff and pass a short chapter note
    const step1 = applyRuntimeStateDelta({
      snapshot: baseline,
      delta: {
        chapter: 11,
        factOps: { upsert: [], expire: [] },
        hookOps: {
          upsert: [{
            hookId: "H03",
            startChapter: 0,
            type: "身体异变/深宫群芳",
            status: "progressing",
            lastAdvancedChapter: 11,
            expectedPayoff: "朱棣若起疑，三人俱死",
            notes: "第11章：三人作别",
          }],
          mention: [],
          resolve: [],
          defer: [],
        },
        newHookCandidates: [],
      },
    });
    const h03AfterStep1 = step1.hooks.hooks.find((h) => h.hookId === "H03")!;
    // Original multi-arc expectedPayoff is protected against accidental shrinking
    expect(h03AfterStep1.expectedPayoff).toBe("第一卷纠葛沈微澜，第二卷与王贵妃共生，第四卷引爆鱼吕之乱");
    // New progress note is appended instead of wiping earlier notes
    expect(h03AfterStep1.notes).toBe("第8章：确立隐秘共生\n第11章：三人作别");
    expect(h03AfterStep1.paysOffInArc).toBe("第一卷至第四卷");

    // Additive refinement of expectedPayoff (superset) is accepted automatically
    const step2 = applyRuntimeStateDelta({
      snapshot: step1,
      delta: {
        chapter: 12,
        factOps: { upsert: [], expire: [] },
        hookOps: {
          upsert: [{
            hookId: "H03",
            startChapter: 0,
            type: "身体异变/深宫群芳",
            status: "progressing",
            lastAdvancedChapter: 12,
            expectedPayoff: "第一卷纠葛沈微澜，第二卷与王贵妃共生，第四卷引爆鱼吕之乱，并牵连朝鲜诸女",
            notes: "第12章：再添一层羁绊",
          }],
          mention: [],
          resolve: [],
          defer: [],
        },
        newHookCandidates: [],
      },
    });
    const h03AfterStep2 = step2.hooks.hooks.find((h) => h.hookId === "H03")!;
    expect(h03AfterStep2.expectedPayoff).toContain("并牵连朝鲜诸女");
    expect(h03AfterStep2.notes).toBe("第8章：确立隐秘共生\n第11章：三人作别\n第12章：再添一层羁绊");

    // Explicit replaceExpectedPayoff / replaceNotes overrides intentionally
    const step3 = applyRuntimeStateDelta({
      snapshot: step2,
      delta: {
        chapter: 13,
        factOps: { upsert: [], expire: [] },
        hookOps: {
          upsert: [{
            hookId: "H03",
            startChapter: 0,
            type: "身体异变/深宫群芳",
            status: "progressing",
            lastAdvancedChapter: 13,
            expectedPayoff: "新版精简终局收束",
            notes: "重写后的单行备注",
            replaceExpectedPayoff: true,
            replaceNotes: true,
          }],
          mention: [],
          resolve: [],
          defer: [],
        },
        newHookCandidates: [],
      },
    });
    const h03AfterStep3 = step3.hooks.hooks.find((h) => h.hookId === "H03")!;
    expect(h03AfterStep3.expectedPayoff).toBe("新版精简终局收束");
    expect(h03AfterStep3.notes).toBe("重写后的单行备注");
  });

  it("supports mode: 'append' for multi-valued SPO facts while keeping default 'replace' and guarding ambiguous expire", async () => {
    const baseline = makeBaselineSnapshot();

    const next = applyRuntimeStateDelta({
      snapshot: baseline,
      delta: {
        chapter: 11,
        factOps: {
          upsert: [
            // Append keeps prior 鱼氏/才能 active alongside the new one
            { subject: "鱼氏", predicate: "才能", object: "记得吕氏临终每一句话并能复述", mode: "append" },
            // Default replace expires old 顾明婳/位置
            { subject: "顾明婳", predicate: "位置", object: "北京西宫" },
          ],
          expire: [],
        },
        hookOps: { upsert: [], mention: [], resolve: [], defer: [] },
        newHookCandidates: [],
      },
    });

    const activeYuSkills = next.currentState.facts.filter(
      (f) => f.subject === "鱼氏" && f.predicate === "才能" && f.validUntilChapter === null,
    );
    expect(activeYuSkills).toHaveLength(2);
    expect(activeYuSkills.map((f) => f.object)).toContain("听过的声音皆能摹仿；看人只看影子");
    expect(activeYuSkills.map((f) => f.object)).toContain("记得吕氏临终每一句话并能复述");

    const guLocations = next.currentState.facts.filter(
      (f) => f.subject === "顾明婳" && f.predicate === "位置",
    );
    expect(guLocations.find((f) => f.object === "南京尚宫局")?.validUntilChapter).toBe(10);
    expect(guLocations.find((f) => f.object === "北京西宫")?.validUntilChapter).toBeNull();

    // Settler tool rejects ambiguous object-less expire when 2 active facts share (subject, predicate)
    const settlement = createSettlementTools(
      new Set(["H03"]),
      false,
      next.currentState.facts.filter((f) => f.validUntilChapter === null),
    );
    const expireTool = settlement.tools.find((t) => t.name === "expire_chapter_fact")!;
    await expect(
      expireTool.execute("ambig", { subject: "鱼氏", predicate: "才能" }),
    ).rejects.toMatchObject({ code: "STATE_FACT_SELECTOR_AMBIGUOUS" });

    // Providing exact object succeeds and expires only that one fact
    await expect(
      expireTool.execute("exact", {
        subject: "鱼氏",
        predicate: "才能",
        object: "记得吕氏临终每一句话并能复述",
      }),
    ).resolves.toBeDefined();
  });

  it("detects overdue/inactive hooks and parenthetical subject duplicates in analyzeRuntimeStateHealth", () => {
    expect(extractExpectedPayoffMaxChapter("第172—174章")).toBe(174);
    expect(extractExpectedPayoffMaxChapter("第四卷鱼吕案（194、195章前后）")).toBe(195);
    expect(extractExpectedPayoffMaxChapter("第234章仁宗即位后")).toBe(234);
    expect(extractExpectedPayoffMaxChapter("chapters 180-203")).toBe(203);
    expect(normalizeSubjectBaseName("顾明婳（朱允炆）")).toBe("顾明婳");
    expect(normalizeSubjectBaseName("孙盈 (孙氏)")).toBe("孙盈");

    const snapshot: RuntimeStateSnapshot = {
      ...makeBaselineSnapshot(),
      manifest: { schemaVersion: 2, language: "zh", lastAppliedChapter: 50, projectionVersion: 1 },
      currentState: {
        chapter: 50,
        facts: [
          ...makeBaselineSnapshot().currentState.facts,
          { subject: "顾明婳（朱允炆）", predicate: "差事", object: "清理六局旧档", validFromChapter: 6, validUntilChapter: null, sourceChapter: 6 },
          { subject: "顾明婳（体内）", predicate: "状态", object: "意识沉寂", validFromChapter: 34, validUntilChapter: null, sourceChapter: 34 },
        ],
      },
    };
    const health = analyzeRuntimeStateHealth(snapshot, { currentChapter: 50 });
    expect(health.staleHooks.map((h) => [h.hookId, h.reason])).toEqual([
      ["hook-17", "past_expected_payoff"],
      ["H03", "inactive"],
    ]);
    expect(health.staleHooks[0]!.overdueByChapters).toBe(36);
    expect(health.possibleSubjectDuplicates).toHaveLength(1);
    expect(health.possibleSubjectDuplicates[0]!.baseName).toBe("顾明婳");
    expect(health.possibleSubjectDuplicates[0]!.variants).toHaveLength(3);
  });

  it("supports partial hookOps.upsert, ambiguous expire guard, windowed context, and filtered state inspection in MCP operations", async () => {
    const projectRoot = await makeTempDir("inkos-g1-mcp-");
    const state = new StateManager(projectRoot);
    const bookId = "long-book";
    const now = new Date().toISOString();
    const book: BookConfig = {
      id: bookId,
      title: "长篇测试",
      platform: "other",
      genre: "历史架空",
      status: "active",
      targetChapters: 250,
      chapterWordCount: 3000,
      language: "zh",
      createdAt: now,
      updatedAt: now,
    };
    await state.saveBookConfig(bookId, book);
    await state.ensureControlDocuments(bookId);
    await state.saveChapterIndex(bookId, []);
    const bookDir = state.bookDir(bookId);
    const initial = await createInitialRuntimeState({
      bookDir,
      language: "zh",
      hooks: [{
        hookId: "H01",
        startChapter: 0,
        type: "主线",
        status: "open",
        lastAdvancedChapter: 0,
        expectedPayoff: "第50章揭晓最终真凶",
        notes: "第0章：埋下起点",
      }],
    });
    // Seed 150 active facts + 50 summaries to exercise windowing & filtering
    const seededSnapshot = {
      ...initial,
      manifest: { ...initial.manifest, lastAppliedChapter: 50 },
      currentState: {
        chapter: 50,
        facts: [
          ...Array.from({ length: 148 }, (_, i) => ({
            subject: `配角${i + 1}`,
            predicate: "状态",
            object: `第${(i % 50) + 1}章记录`,
            validFromChapter: (i % 50) + 1,
            validUntilChapter: null,
            sourceChapter: (i % 50) + 1,
          })),
          { subject: "鱼氏", predicate: "才能", object: "摹仿人声", validFromChapter: 1, validUntilChapter: null, sourceChapter: 1 },
          { subject: "鱼氏", predicate: "才能", object: "复述临终之言", validFromChapter: 2, validUntilChapter: null, sourceChapter: 2 },
        ],
      },
      chapterSummaries: {
        rows: Array.from({ length: 50 }, (_, i) => ({
          chapter: i + 1,
          title: `第${i + 1}章`,
          characters: "顾明婳",
          events: `第${i + 1}章事件`,
          stateChanges: "",
          hookActivity: "",
          mood: "克制",
          chapterType: "推进",
        })),
      },
    };
    await saveRuntimeStateSnapshot(bookDir, seededSnapshot);
    await cp(join(bookDir, "story", "state"), join(bookDir, "story", "snapshots", "50", "state"), { recursive: true });
    await mkdir(join(bookDir, "chapters"), { recursive: true });
    await Promise.all(
      Array.from({ length: 50 }, (_, i) => {
        const num = i + 1;
        const fileName = `${String(num).padStart(4, "0")}_第${num}章.md`;
        return writeFile(join(bookDir, "chapters", fileName), `# 第${num}章\n\n正文。\n`, "utf-8");
      }),
    );
    await state.saveChapterIndex(
      bookId,
      Array.from({ length: 50 }, (_, i) => ({
        number: i + 1,
        title: `第${i + 1}章`,
        wordCount: 3200,
        createdAt: now,
        updatedAt: now,
        observations: [],
        provenance: "generated" as const,
      })),
    );
    await syncWorkSourceArtifacts({ projectRoot, workId: bookId, accept: true });

    // 1. Default getBookContext denoises to 120 active facts & 40 summaries, reporting window metadata + stateHealth
    const ctx = await getBookContext(projectRoot, { bookId, recentChapterCount: 0 });
    expect(ctx.runtimeState!.activeFactWindow.truncated).toBe(true);
    expect(ctx.runtimeState!.activeFactWindow.returned).toBe(120);
    expect(ctx.runtimeState!.activeFactWindow.totalActive).toBe(150);
    expect(ctx.runtimeState!.activeFactWindow.omittedSubjectCounts?.length).toBeGreaterThan(0);
    expect(ctx.runtimeState!.summaryWindowInfo.truncated).toBe(true);
    expect(ctx.runtimeState!.summaryWindowInfo.returned).toBe(40);
    expect(ctx.runtimeState!.summaryWindowInfo.earliestIncludedChapter).toBe(11);
    expect(ctx.stateHealth!.staleHooks[0]!.hookId).toBe("H01");

    // 2. Targeted subject filter in getBookContext and inspectBookState pulls old facts directly
    const filteredCtx = await getBookContext(projectRoot, { bookId, factSubjects: ["鱼氏"], recentChapterCount: 0 });
    expect(filteredCtx.runtimeState!.activeFacts).toHaveLength(2);
    const inspected = await inspectBookState(projectRoot, {
      bookId,
      subject: "鱼氏",
      summaryFromChapter: 45,
      summaryToChapter: 47,
    });
    expect(inspected.activeFacts).toHaveLength(2);
    expect(inspected.totalActiveFactCount).toBe(150);
    expect(inspected.chapterSummaries.map((r) => r.chapter)).toEqual([45, 46, 47]);

    // 3. Commit chapter 51 using partial hookOps.upsert + mode:"append" fact, and verify ambiguous expire is rejected
    await expect(
      commitHostChapter(projectRoot, {
        bookId,
        chapterNumber: 51,
        title: "试探",
        content: "第五十一章正文内容。".repeat(200),
        ignoreLengthBounds: true,
        runtimeStateDelta: {
          chapter: 51,
          factOps: { upsert: [], expire: [{ subject: "鱼氏", predicate: "才能" }] },
          chapterSummary: { events: "测试歧义拦截" },
        },
      }),
    ).rejects.toMatchObject({ code: "STATE_FACT_SELECTOR_AMBIGUOUS" });

    const committed = await commitHostChapter(projectRoot, {
      bookId,
      chapterNumber: 51,
      title: "试探",
      content: "第五十一章正文内容。".repeat(200),
      ignoreLengthBounds: true,
      runtimeStateDelta: {
        chapter: 51,
        factOps: {
          upsert: [
            { subject: "鱼氏", predicate: "才能", object: "辨认微弱脚步声", mode: "append" },
          ],
          expire: [
            { subject: "鱼氏", predicate: "才能", object: "复述临终之言" },
          ],
        },
        hookOps: {
          // Partial upsert: omits startChapter/type/expectedPayoff — preserves original expectedPayoff and appends notes!
          upsert: [{
            hookId: "H01",
            status: "progressing",
            notes: "第51章：新线索浮出水面",
          }],
        },
        chapterSummary: { events: "第51章推进主线并更新鱼氏才能。" },
      },
    });
    expect(committed.chapterNumber).toBe(51);

    const afterCommit = await inspectBookState(projectRoot, { bookId, subject: "鱼氏" });
    expect(afterCommit.activeFacts.map((f) => f.object).sort()).toEqual(["摹仿人声", "辨认微弱脚步声"]);
    const h01 = afterCommit.hooks.find((h) => h.hookId === "H01")!;
    expect(h01.expectedPayoff).toBe("第50章揭晓最终真凶");
    expect(h01.notes).toBe("第0章：埋下起点\n第51章：新线索浮出水面");
    expect(h01.lastAdvancedChapter).toBe(51);

    // 4. applyHostStateDeltas also supports partial hook upsert cleanly
    await applyHostStateDeltas(projectRoot, {
      bookId,
      deltas: [{
        chapter: 51,
        hookOps: { upsert: [{ hookId: "H01", status: "resolved", notes: "第51章：主线落定" }] },
        chapterSummary: { events: "重放第51章结算。" },
      }],
    });
    const afterReplay = await inspectBookState(projectRoot, { bookId });
    const h01Replay = afterReplay.hooks.find((h) => h.hookId === "H01")!;
    expect(h01Replay.status).toBe("resolved");
    expect(h01Replay.expectedPayoff).toBe("第50章揭晓最终真凶");
    expect(h01Replay.notes).toContain("第51章：主线落定");
  });
});
