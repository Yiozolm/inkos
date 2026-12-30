import {
  ChapterSummariesStateSchema,
  CurrentStateStateSchema,
  HooksStateSchema,
  RuntimeStateDeltaSchema,
  StateManifestSchema,
  type HookRecord,
  type HookUpsertInput,
  type ChapterSummariesState,
  type CurrentStateState,
  type HooksState,
  type RuntimeStateDelta,
  type StateManifest,
} from "../models/runtime-state.js";
import { validateRuntimeState } from "./state-validator.js";

export interface RuntimeStateSnapshot {
  readonly manifest: StateManifest;
  readonly currentState: CurrentStateState;
  readonly hooks: HooksState;
  readonly chapterSummaries: ChapterSummariesState;
}

export function applyRuntimeStateDelta(params: {
  readonly snapshot: RuntimeStateSnapshot;
  readonly delta: RuntimeStateDelta;
  readonly allowReapply?: boolean;
}): RuntimeStateSnapshot {
  const snapshot = {
    manifest: StateManifestSchema.parse(params.snapshot.manifest),
    currentState: CurrentStateStateSchema.parse(params.snapshot.currentState),
    hooks: HooksStateSchema.parse(params.snapshot.hooks),
    chapterSummaries: ChapterSummariesStateSchema.parse(params.snapshot.chapterSummaries),
  };
  const delta = RuntimeStateDeltaSchema.parse(params.delta);
  const allowReapply = params.allowReapply ?? false;

  if (delta.chapter > snapshot.manifest.lastAppliedChapter + 1) {
    throw Object.assign(new Error("The previous chapter has no applied state projection."), {
      code: "STATE_PROJECTION_GAP", lastAppliedChapter: snapshot.manifest.lastAppliedChapter, requestedChapter: delta.chapter,
      firstPendingChapter: snapshot.manifest.lastAppliedChapter + 1,
    });
  }
  if (allowReapply ? delta.chapter < snapshot.manifest.lastAppliedChapter : delta.chapter <= snapshot.manifest.lastAppliedChapter) {
    throw new Error(`delta chapter ${delta.chapter} goes backwards`);
  }

  if (delta.chapterSummary && delta.chapterSummary.chapter !== delta.chapter) {
    throw new Error(`chapter summary ${delta.chapterSummary.chapter} does not match delta chapter ${delta.chapter}`);
  }

  if (
    delta.chapterSummary
    && snapshot.chapterSummaries.rows.some((row) => row.chapter === delta.chapterSummary?.chapter)
    && !allowReapply
  ) {
    throw new Error(`duplicate summary row for chapter ${delta.chapterSummary.chapter}`);
  }

  const hooks = applyHookOps(snapshot.hooks, delta);
  const currentState = applyFactOps(snapshot.currentState, delta);
  const chapterSummaries = applySummaryDelta(snapshot.chapterSummaries, delta, allowReapply);

  const next: RuntimeStateSnapshot = {
    manifest: {
      ...snapshot.manifest,
      lastAppliedChapter: delta.chapter,
    },
    currentState,
    hooks,
    chapterSummaries,
  };

  const issues = validateRuntimeState(next);
  if (issues.length > 0) {
    throw new Error(issues.map((issue) => `${issue.code}: ${issue.message}`).join("; "));
  }

  return next;
}

function applyHookOps(hooksState: HooksState, delta: RuntimeStateDelta): HooksState {
  const hooksById = new Map(hooksState.hooks.map((hook) => [hook.hookId, { ...hook }]));

  for (const hook of delta.hookOps.upsert) {
    const sameHook = hooksById.get(hook.hookId);
    if (sameHook) {
      hooksById.set(sameHook.hookId, mergeHookRecord(sameHook, hook));
      continue;
    }

    hooksById.set(hook.hookId, toStoredHookRecord(hook));
  }

  for (const hookId of delta.hookOps.resolve) {
    const existing = hooksById.get(hookId);
    if (!existing) {
      throw new Error(`cannot resolve unknown hook ${hookId}`);
    }
    if (existing.status === "superseded") throw Object.assign(new Error(`Cannot resolve superseded hook ${hookId}`), { code: "HOOK_SUPERSEDED" });
    hooksById.set(hookId, {
      ...existing,
      status: "resolved",
      lastAdvancedChapter: Math.max(existing.lastAdvancedChapter, delta.chapter),
    });
  }

  for (const hookId of delta.hookOps.defer) {
    const existing = hooksById.get(hookId);
    if (!existing) {
      throw new Error(`cannot defer unknown hook ${hookId}`);
    }
    if (existing.status === "superseded") throw Object.assign(new Error(`Cannot defer superseded hook ${hookId}`), { code: "HOOK_SUPERSEDED" });
    hooksById.set(hookId, {
      ...existing,
      status: "deferred",
      // Postponing a promise is not evidence that its narrative advanced.
      // Keep the last supported advancement rather than inventing one here.
    });
  }

  return {
    hooks: [...hooksById.values()].sort((left, right) => (
      left.startChapter - right.startChapter
      || left.lastAdvancedChapter - right.lastAdvancedChapter
      || left.hookId.localeCompare(right.hookId)
    )),
  };
}

const MAX_HOOK_NOTE_LINES = 6;

function toStoredHookRecord(hook: HookUpsertInput): HookRecord {
  const { replaceExpectedPayoff: _rp, replaceNotes: _rn, replaceKnownBy: _rk, ...stored } = hook;
  const knownBy = stored.knownBy ? normalizeUniqueNames(stored.knownBy) : undefined;
  return {
    ...stored,
    type: stored.type.trim(),
    expectedPayoff: stored.expectedPayoff.trim(),
    notes: stored.notes.trim(),
    ...(knownBy !== undefined ? { knownBy } : {}),
  };
}

function normalizeUniqueNames(names: ReadonlyArray<string>): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of names) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

function mergeHookKnownBy(
  existing: ReadonlyArray<string> | undefined,
  incoming: ReadonlyArray<string> | undefined,
  forceReplace?: boolean,
): string[] | undefined {
  if (incoming === undefined) return existing ? [...existing] : undefined;
  const next = normalizeUniqueNames(incoming);
  if (forceReplace || existing === undefined) return next;
  return normalizeUniqueNames([...existing, ...next]);
}

function normalizePayoffForComparison(text: string): string {
  return text.trim().replace(/[。！？!?.]+$/u, "").trim();
}

function mergeHookExpectedPayoff(existing: string, incoming: string, forceReplace?: boolean): string {
  const prev = existing.trim();
  const next = incoming.trim();
  if (forceReplace) return next || prev;
  if (!prev) return next;
  if (!next) return prev;
  const normPrev = normalizePayoffForComparison(prev);
  const normNext = normalizePayoffForComparison(next);
  if (normNext === normPrev) return next;
  // Allow additive refinements that preserve the original payoff contract;
  // protect against casual short overwrites unless replaceExpectedPayoff is explicitly true.
  if (normPrev && normNext.includes(normPrev)) return next;
  return prev;
}

function mergeHookNotes(existing: string, incoming: string, forceReplace?: boolean): string {
  const prev = existing.trim();
  const next = incoming.trim();
  if (forceReplace) return next || prev;
  if (!prev) return next;
  if (!next) return prev;
  if (next.includes(prev)) return next;

  const prevLines = prev.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  const seen = new Set(prevLines);
  const nextLines = next.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  const merged = [...prevLines];
  for (const line of nextLines) {
    if (!seen.has(line)) {
      seen.add(line);
      merged.push(line);
    }
  }
  if (merged.length <= MAX_HOOK_NOTE_LINES) {
    return merged.join("\n");
  }
  // Keep the founding premise line plus the most recent progress lines.
  return [merged[0]!, ...merged.slice(-(MAX_HOOK_NOTE_LINES - 1))].join("\n");
}

function mergeHookRecord(existing: HookRecord, incoming: HookUpsertInput): HookRecord {
  if (existing.status === "superseded") return existing;
  if (incoming.status === "superseded") {
    if (existing.status === "resolved") throw Object.assign(new Error(`Cannot withdraw resolved history ${existing.hookId}`), { code: "HOOK_RESOLVED_HISTORY" });
    if (!incoming.notes.trim()) throw Object.assign(new Error(`Withdrawal authority is required for ${existing.hookId}`), { code: "HOOK_WITHDRAWAL_REASON_REQUIRED" });
    return { ...existing, status: "superseded", notes: `${existing.notes}\n${incoming.notes.trim()}`.trim() };
  }
  const advanced = Math.max(existing.lastAdvancedChapter, incoming.lastAdvancedChapter);
  const dependsOn = incoming.dependsOn ?? existing.dependsOn;
  const paysOffInArc = incoming.paysOffInArc?.trim() || existing.paysOffInArc;
  const knownBy = mergeHookKnownBy(existing.knownBy, incoming.knownBy, incoming.replaceKnownBy);
  const revealAfterChapter = incoming.revealAfterChapter ?? existing.revealAfterChapter;

  return {
    hookId: existing.hookId,
    startChapter: Math.min(existing.startChapter, incoming.startChapter),
    type: incoming.type.trim() || existing.type,
    status: existing.status === "resolved" ? "resolved" : incoming.status,
    lastAdvancedChapter: advanced,
    expectedPayoff: mergeHookExpectedPayoff(existing.expectedPayoff, incoming.expectedPayoff, incoming.replaceExpectedPayoff),
    notes: mergeHookNotes(existing.notes, incoming.notes, incoming.replaceNotes),
    ...(dependsOn !== undefined ? { dependsOn } : {}),
    ...(paysOffInArc !== undefined ? { paysOffInArc } : {}),
    ...(knownBy !== undefined ? { knownBy } : {}),
    ...(revealAfterChapter !== undefined ? { revealAfterChapter } : {}),
  };
}

function applyFactOps(
  currentState: CurrentStateState,
  delta: RuntimeStateDelta,
): CurrentStateState {
  const nextFacts = currentState.facts.map((fact) => ({ ...fact }));
  const active = (fact: CurrentStateState["facts"][number]) => (
    fact.validUntilChapter === null || fact.validUntilChapter >= delta.chapter
  );
  const sameKey = (
    fact: CurrentStateState["facts"][number],
    selector: { readonly subject: string; readonly predicate: string; readonly object?: string },
  ) => fact.subject === selector.subject.trim()
    && fact.predicate === selector.predicate.trim()
    && (selector.object === undefined || fact.object === selector.object.trim());

  for (const selector of delta.factOps.expire) {
    for (const fact of nextFacts) {
      if (active(fact) && sameKey(fact, selector)) fact.validUntilChapter = Math.max(0, delta.chapter - 1);
    }
  }

  for (const input of delta.factOps.upsert) {
    const fact = {
      subject: input.subject.trim(),
      predicate: input.predicate.trim(),
      object: input.object.trim(),
    };
    const exact = nextFacts.some((candidate) => active(candidate) && sameKey(candidate, fact));
    if (exact) continue;
    if (input.mode !== "append") {
      for (const candidate of nextFacts) {
        if (active(candidate) && candidate.subject === fact.subject && candidate.predicate === fact.predicate) {
          candidate.validUntilChapter = Math.max(0, delta.chapter - 1);
        }
      }
    }
    nextFacts.push({
      ...fact,
      validFromChapter: delta.chapter,
      validUntilChapter: null,
      sourceChapter: delta.chapter,
    });
  }

  return {
    chapter: delta.chapter,
    facts: nextFacts.sort((left, right) => (
      left.predicate.localeCompare(right.predicate)
      || left.object.localeCompare(right.object)
    )),
  };
}

function applySummaryDelta(
  state: ChapterSummariesState,
  delta: RuntimeStateDelta,
  allowReapply = false,
): ChapterSummariesState {
  if (!delta.chapterSummary) {
    return {
      rows: [...state.rows].sort((left, right) => left.chapter - right.chapter),
    };
  }

  return {
    rows: [
      ...(allowReapply ? state.rows.filter((row) => row.chapter !== delta.chapterSummary!.chapter) : state.rows),
      delta.chapterSummary,
    ].sort((left, right) => left.chapter - right.chapter),
  };
}
