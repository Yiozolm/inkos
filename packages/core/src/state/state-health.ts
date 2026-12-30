import type { HookRecord } from "../models/runtime-state.js";
import type { RuntimeStateSnapshot } from "./state-reducer.js";

export interface StaleHookAlert {
  readonly hookId: string;
  readonly status: HookRecord["status"];
  readonly startChapter: number;
  readonly lastAdvancedChapter: number;
  readonly expectedPayoff: string;
  readonly reason: "past_expected_payoff" | "inactive";
  readonly expectedPayoffMaxChapter?: number;
  readonly overdueByChapters?: number;
  readonly inactiveForChapters: number;
}

export interface SubjectDuplicateGroup {
  readonly baseName: string;
  readonly variants: ReadonlyArray<{
    readonly subject: string;
    readonly activeFactCount: number;
  }>;
}

export interface RuntimeStateHealthReport {
  readonly currentChapter: number;
  readonly factCounts: {
    readonly active: number;
    readonly expired: number;
    readonly total: number;
    readonly expiredRatio: number;
  };
  readonly hookCounts: {
    readonly open: number;
    readonly progressing: number;
    readonly deferred: number;
    readonly resolved: number;
    readonly superseded: number;
    readonly total: number;
  };
  readonly staleHooks: ReadonlyArray<StaleHookAlert>;
  readonly possibleSubjectDuplicates: ReadonlyArray<SubjectDuplicateGroup>;
  readonly topSubjects: ReadonlyArray<{ readonly subject: string; readonly count: number }>;
}

const DEFAULT_STALE_INACTIVE_THRESHOLD = 30;

/**
 * Extract explicit chapter-number targets from hook expectedPayoff text such as:
 * "第172—174章", "194、195章前后", "204—205章", "第234章仁宗即位后",
 * "chapter 195", "chapters 180-203", "ch. 45".
 */
export function extractExpectedPayoffMaxChapter(expectedPayoff: string): number | null {
  const text = expectedPayoff.trim();
  if (!text) return null;
  const numbers: number[] = [];

  // Chinese ranges/lists ending in 章: 第172—174章, 194、195章, 204-205章, 第234章
  const zhPattern = /(?:第\s*)?(\d{1,4})(?:\s*[—–\-~～、,，到至]\s*(\d{1,4}))*\s*章/gu;
  for (const match of text.matchAll(zhPattern)) {
    for (const numMatch of match[0].matchAll(/\d{1,4}/gu)) {
      const value = Number.parseInt(numMatch[0], 10);
      if (Number.isFinite(value) && value >= 1) numbers.push(value);
    }
  }

  // English chapter references: chapter 12, chapters 18-20, ch 45, ch. 10-15
  const enPattern = /\b(?:chapters?|ch\.?)\s*(\d{1,4})(?:\s*(?:[-–—~]|to|and|,)\s*(\d{1,4}))*/giu;
  for (const match of text.matchAll(enPattern)) {
    for (const numMatch of match[0].matchAll(/\d{1,4}/gu)) {
      const value = Number.parseInt(numMatch[0], 10);
      if (Number.isFinite(value) && value >= 1) numbers.push(value);
    }
  }

  if (numbers.length === 0) return null;
  return Math.max(...numbers);
}

export function normalizeSubjectBaseName(subject: string): string {
  return subject
    .trim()
    .replace(/\s*[（(][^）)]*[）)]\s*$/u, "")
    .trim();
}

export function analyzeRuntimeStateHealth(
  snapshot: RuntimeStateSnapshot,
  options: {
    readonly currentChapter?: number;
    readonly staleInactiveThreshold?: number;
  } = {},
): RuntimeStateHealthReport {
  const currentChapter = options.currentChapter ?? snapshot.manifest.lastAppliedChapter;
  const inactiveThreshold = Math.max(1, options.staleInactiveThreshold ?? DEFAULT_STALE_INACTIVE_THRESHOLD);

  const activeFacts = snapshot.currentState.facts.filter((fact) => fact.validUntilChapter === null);
  const totalFacts = snapshot.currentState.facts.length;
  const expiredFacts = totalFacts - activeFacts.length;

  const hookCounts = {
    open: 0,
    progressing: 0,
    deferred: 0,
    resolved: 0,
    superseded: 0,
    total: snapshot.hooks.hooks.length,
  };
  const staleHooks: StaleHookAlert[] = [];

  for (const hook of snapshot.hooks.hooks) {
    hookCounts[hook.status] += 1;
    if (hook.status !== "open" && hook.status !== "progressing") continue;
    const inactiveForChapters = Math.max(0, currentChapter - hook.lastAdvancedChapter);
    const maxPayoffChapter = extractExpectedPayoffMaxChapter(hook.expectedPayoff);
    if (maxPayoffChapter !== null && currentChapter > maxPayoffChapter) {
      staleHooks.push({
        hookId: hook.hookId,
        status: hook.status,
        startChapter: hook.startChapter,
        lastAdvancedChapter: hook.lastAdvancedChapter,
        expectedPayoff: hook.expectedPayoff,
        reason: "past_expected_payoff",
        expectedPayoffMaxChapter: maxPayoffChapter,
        overdueByChapters: currentChapter - maxPayoffChapter,
        inactiveForChapters,
      });
    } else if (inactiveForChapters >= inactiveThreshold) {
      staleHooks.push({
        hookId: hook.hookId,
        status: hook.status,
        startChapter: hook.startChapter,
        lastAdvancedChapter: hook.lastAdvancedChapter,
        expectedPayoff: hook.expectedPayoff,
        reason: "inactive",
        inactiveForChapters,
      });
    }
  }

  staleHooks.sort((left, right) => {
    if (left.reason !== right.reason) {
      return left.reason === "past_expected_payoff" ? -1 : 1;
    }
    return (right.overdueByChapters ?? 0) - (left.overdueByChapters ?? 0)
      || right.inactiveForChapters - left.inactiveForChapters
      || left.hookId.localeCompare(right.hookId);
  });

  const subjectCounts = new Map<string, number>();
  for (const fact of activeFacts) {
    subjectCounts.set(fact.subject, (subjectCounts.get(fact.subject) ?? 0) + 1);
  }

  const byBase = new Map<string, Array<{ readonly subject: string; readonly activeFactCount: number }>>();
  for (const [subject, count] of subjectCounts.entries()) {
    const base = normalizeSubjectBaseName(subject);
    if (!base) continue;
    const list = byBase.get(base) ?? [];
    list.push({ subject, activeFactCount: count });
    byBase.set(base, list);
  }

  const possibleSubjectDuplicates: SubjectDuplicateGroup[] = [];
  for (const [baseName, variants] of byBase.entries()) {
    if (variants.length < 2) continue;
    possibleSubjectDuplicates.push({
      baseName,
      variants: [...variants].sort((a, b) => b.activeFactCount - a.activeFactCount || a.subject.localeCompare(b.subject)),
    });
  }
  possibleSubjectDuplicates.sort((a, b) => {
    const totalA = a.variants.reduce((sum, item) => sum + item.activeFactCount, 0);
    const totalB = b.variants.reduce((sum, item) => sum + item.activeFactCount, 0);
    return totalB - totalA || a.baseName.localeCompare(b.baseName);
  });

  const topSubjects = [...subjectCounts.entries()]
    .map(([subject, count]) => ({ subject, count }))
    .sort((a, b) => b.count - a.count || a.subject.localeCompare(b.subject))
    .slice(0, 20);

  return {
    currentChapter,
    factCounts: {
      active: activeFacts.length,
      expired: expiredFacts,
      total: totalFacts,
      expiredRatio: totalFacts > 0 ? Number((expiredFacts / totalFacts).toFixed(3)) : 0,
    },
    hookCounts,
    staleHooks,
    possibleSubjectDuplicates,
    topSubjects,
  };
}
