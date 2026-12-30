import type { HookRecord } from "../models/runtime-state.js";
import { extractExpectedPayoffMaxChapter, normalizeSubjectBaseName } from "./state-health.js";

export type ContextViewMode = "director" | "writer";

export interface ProjectedHookView {
  readonly hookId: string;
  readonly startChapter: number;
  readonly type: string;
  readonly status: HookRecord["status"];
  readonly lastAdvancedChapter: number;
  readonly expectedPayoff: string | null;
  readonly payoffWithheldReason?: "deferred" | "reveal_gate" | "future_payoff_chapter" | "pov_unaware";
  readonly notes: string;
  readonly dependsOn?: ReadonlyArray<string>;
  readonly paysOffInArc?: string;
  readonly knownBy?: ReadonlyArray<string>;
  readonly revealAfterChapter?: number;
}

export interface EpistemicBoundaryItem {
  readonly hookId: string;
  readonly type: string;
  readonly status: HookRecord["status"];
  readonly knownBy: ReadonlyArray<string>;
  readonly revealAfterChapter?: number;
  readonly surfaceNotes: string;
}

export interface EpistemicGuardSummary {
  readonly view: ContextViewMode;
  readonly currentChapter: number;
  readonly pov: string | null;
  readonly withheldPayoffCount: number;
  readonly withheldHookIds: ReadonlyArray<string>;
  readonly povKnownHookIds: ReadonlyArray<string>;
  readonly povUnawareBoundaries: ReadonlyArray<EpistemicBoundaryItem>;
  readonly generalBoundaries: ReadonlyArray<EpistemicBoundaryItem>;
}

function povMatchesKnownBy(pov: string, knownBy: ReadonlyArray<string>): boolean {
  const normPov = normalizeSubjectBaseName(pov).toLowerCase();
  if (!normPov) return false;
  return knownBy.some((entry) => {
    const normEntry = normalizeSubjectBaseName(entry).toLowerCase();
    return normEntry === normPov
      || entry.trim().toLowerCase() === pov.trim().toLowerCase();
  });
}

export function evaluateHookEpistemicView(
  hook: HookRecord,
  options: {
    readonly currentChapter: number;
    readonly view: ContextViewMode;
    readonly pov?: string;
    readonly referencedHookIds?: ReadonlySet<string>;
  },
): {
  readonly projected: ProjectedHookView;
  readonly povAware?: boolean;
} {
  const isClosed = hook.status === "resolved" || hook.status === "superseded";
  const isScheduledNow = options.referencedHookIds?.has(hook.hookId) === true;
  const pov = options.pov?.trim() || null;
  const hasKnownBy = hook.knownBy !== undefined;
  const povAware = pov && hasKnownBy
    ? povMatchesKnownBy(pov, hook.knownBy!)
    : undefined;

  let withheldReason: ProjectedHookView["payoffWithheldReason"];
  if (options.view === "writer" && !isClosed && !isScheduledNow) {
    if (hook.status === "deferred") {
      withheldReason = "deferred";
    } else if (hook.revealAfterChapter !== undefined && options.currentChapter < hook.revealAfterChapter) {
      withheldReason = "reveal_gate";
    } else if (pov && hasKnownBy && !povAware) {
      withheldReason = "pov_unaware";
    } else {
      const payoffChapter = extractExpectedPayoffMaxChapter(hook.expectedPayoff);
      if (payoffChapter !== null && payoffChapter > options.currentChapter + 1) {
        withheldReason = "future_payoff_chapter";
      }
    }
  }

  return {
    projected: {
      hookId: hook.hookId,
      startChapter: hook.startChapter,
      type: hook.type,
      status: hook.status,
      lastAdvancedChapter: hook.lastAdvancedChapter,
      expectedPayoff: withheldReason ? null : hook.expectedPayoff,
      ...(withheldReason ? { payoffWithheldReason: withheldReason } : {}),
      notes: hook.notes,
      ...(hook.dependsOn !== undefined ? { dependsOn: hook.dependsOn } : {}),
      ...(hook.paysOffInArc !== undefined ? { paysOffInArc: hook.paysOffInArc } : {}),
      ...(hook.knownBy !== undefined ? { knownBy: hook.knownBy } : {}),
      ...(hook.revealAfterChapter !== undefined ? { revealAfterChapter: hook.revealAfterChapter } : {}),
    },
    povAware,
  };
}

export function projectHooksForEpistemicView(
  hooks: ReadonlyArray<HookRecord>,
  options: {
    readonly currentChapter: number;
    readonly view: ContextViewMode;
    readonly pov?: string;
    readonly referencedHookIds?: ReadonlySet<string>;
  },
): {
  readonly hooks: ProjectedHookView[];
  readonly epistemicGuard: EpistemicGuardSummary;
} {
  const pov = options.pov?.trim() || null;
  const projectedHooks: ProjectedHookView[] = [];
  const withheldHookIds: string[] = [];
  const povKnownHookIds: string[] = [];
  const povUnawareBoundaries: EpistemicBoundaryItem[] = [];
  const generalBoundaries: EpistemicBoundaryItem[] = [];

  for (const hook of hooks) {
    const { projected, povAware } = evaluateHookEpistemicView(hook, options);
    projectedHooks.push(projected);

    if (projected.payoffWithheldReason) {
      withheldHookIds.push(hook.hookId);
    }

    const isActive = hook.status !== "resolved" && hook.status !== "superseded";
    if (isActive && hook.knownBy !== undefined) {
      const boundary: EpistemicBoundaryItem = {
        hookId: hook.hookId,
        type: hook.type,
        status: hook.status,
        knownBy: hook.knownBy,
        ...(hook.revealAfterChapter !== undefined ? { revealAfterChapter: hook.revealAfterChapter } : {}),
        surfaceNotes: hook.notes,
      };
      if (pov) {
        if (povAware) {
          povKnownHookIds.push(hook.hookId);
        } else {
          povUnawareBoundaries.push(boundary);
        }
      } else {
        generalBoundaries.push(boundary);
      }
    }
  }

  return {
    hooks: projectedHooks,
    epistemicGuard: {
      view: options.view,
      currentChapter: options.currentChapter,
      pov,
      withheldPayoffCount: withheldHookIds.length,
      withheldHookIds,
      povKnownHookIds,
      povUnawareBoundaries,
      generalBoundaries,
    },
  };
}
