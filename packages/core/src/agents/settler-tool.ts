import type { AgentTool } from "@mariozechner/pi-agent-core";
import type { CurrentStateFact, RuntimeStateDelta, StateFactSelector } from "../models/runtime-state.js";
import { RecordedInputs } from "../agent/recorded-inputs.js";
import { Type } from "@sinclair/typebox";

const HookRecordToolSchema = Type.Object({
  hookId: Type.String(),
  startChapter: Type.Integer({ minimum: 0 }),
  type: Type.String(),
  status: Type.Union([
    Type.Literal("open"),
    Type.Literal("progressing"),
    Type.Literal("deferred"),
    Type.Literal("resolved"),
    Type.Literal("superseded"),
  ]),
  lastAdvancedChapter: Type.Integer({ minimum: 0 }),
  expectedPayoff: Type.String(),
  notes: Type.String(),
  dependsOn: Type.Optional(Type.Array(Type.String())),
  paysOffInArc: Type.Optional(Type.String()),
});

const ChapterSummaryToolSchema = Type.Object({
  title: Type.String(),
  characters: Type.String(),
  events: Type.String(),
  stateChanges: Type.String(),
  hookActivity: Type.String(),
  mood: Type.String(),
  chapterType: Type.String(),
});

const StateFactToolSchema = Type.Object({
  subject: Type.String({ minLength: 1, description: "Stable entity or scope the fact describes." }),
  predicate: Type.String({ minLength: 1, description: "Natural-language relation or state name." }),
  object: Type.String({ minLength: 1, description: "Value explicitly established by the chapter." }),
});

const StateFactSelectorToolSchema = Type.Object({
  subject: Type.String({ minLength: 1 }),
  predicate: Type.String({ minLength: 1 }),
  object: Type.Optional(Type.String({ minLength: 1 })),
});

const CandidateSchema = Type.Object({
  type: Type.String({minLength:1}), expectedPayoff: Type.String({minLength:1}), notes: Type.String(),
});

export const SettlementSelectionSchema = Type.Object({
  postSettlement: Type.String({description:"Account of what changed in this chapter."}),
  ...ChapterSummaryToolSchema.properties,
  changeIds: Type.Array(Type.Integer({minimum:1}), {uniqueItems:true,
    description:"Receipt numbers of the chapter changes to apply, in order. Omit withdrawn changes."}),
}, {additionalProperties:false});

type Changes = Pick<RuntimeStateDelta, "factOps" | "hookOps" | "newHookCandidates">;

type ActiveBaselineFact = Pick<CurrentStateFact, "subject" | "predicate" | "object">;

function matchesActiveFact(fact: ActiveBaselineFact, selector: StateFactSelector): boolean {
  const subject = selector.subject.trim();
  const predicate = selector.predicate.trim();
  const object = selector.object?.trim();
  return fact.subject === subject
    && fact.predicate === predicate
    && (object === undefined || fact.object === object);
}

function candidateActiveFacts(
  activeFacts: ReadonlyArray<ActiveBaselineFact>,
  selector: StateFactSelector,
): ActiveBaselineFact[] {
  const subject = selector.subject.trim().toLowerCase();
  const predicate = selector.predicate.trim().toLowerCase();
  const object = selector.object?.trim().toLowerCase();
  const scored = activeFacts.map((fact) => {
    const fSubject = fact.subject.toLowerCase();
    const fPredicate = fact.predicate.toLowerCase();
    const fObject = fact.object.toLowerCase();
    let score = 0;
    if (fSubject === subject) score += 8;
    else if (subject && (fSubject.includes(subject) || subject.includes(fSubject))) score += 4;
    if (fPredicate === predicate) score += 6;
    else if (predicate && (fPredicate.includes(predicate) || predicate.includes(fPredicate))) score += 3;
    if (object && (fObject === object || fObject.includes(object) || object.includes(fObject))) score += 2;
    return { fact: { subject: fact.subject, predicate: fact.predicate, object: fact.object }, score };
  });
  const relevant = scored.filter((item) => item.score > 0).sort((a, b) => b.score - a.score);
  const selected = relevant.length > 0 ? relevant : scored;
  return selected.slice(0, 12).map((item) => item.fact);
}

/** Record one grounded operation per call; review and select a whole chapter at once. */
export function createSettlementTools(
  knownHookIds: ReadonlySet<string>,
  allowNewHooks: boolean,
  activeBaselineFacts?: ReadonlyArray<ActiveBaselineFact>,
) {
  const recorded = new RecordedInputs<(changes: Changes) => void>();
  function existingHook(id: string) {
    if (!knownHookIds.has(id)) {
      throw Object.assign(new Error(`No hook with this ID exists in the settlement baseline: ${id}`),
        {code:"STATE_HOOK_ID_UNKNOWN",hookId:id});
    }
  }
  const tools: AgentTool[] = [
    recorded.tool("record_chapter_fact","Record a fact established by this chapter.",StateFactToolSchema,
      fact=>changes=>changes.factOps.upsert.push(fact)),
    recorded.tool("expire_chapter_fact","Identify a prior active fact superseded or ended by this chapter. subject and predicate (and object if supplied) must match an active baseline fact exactly.",StateFactSelectorToolSchema,
      selector=>{
        if (activeBaselineFacts !== undefined && !activeBaselineFacts.some((fact) => matchesActiveFact(fact, selector))) {
          const details = {
            code: "STATE_FACT_SELECTOR_UNMATCHED",
            selector: {
              subject: selector.subject.trim(),
              predicate: selector.predicate.trim(),
              ...(selector.object !== undefined ? { object: selector.object.trim() } : {}),
            },
            candidates: candidateActiveFacts(activeBaselineFacts, selector),
            instruction: "expire_chapter_fact must match an active baseline fact using its exact subject and predicate (and object if supplied). Copy the exact keys from candidates and resubmit.",
          };
          throw Object.assign(new Error(JSON.stringify(details)), details);
        }
        return changes=>changes.factOps.expire.push(selector);
      }),
    recorded.tool("update_existing_hook","Record a full update to a registered hook. A superseded premise needs explicit withdrawal authority in its notes.",HookRecordToolSchema,
      hook=>{existingHook(hook.hookId);return changes=>changes.hookOps.upsert.push(hook);}),
    recorded.tool("record_hook_transition","Record how this chapter mentions, resolves or defers a registered hook.",
      Type.Object({hookId:Type.String(),operation:Type.Union([Type.Literal("mention"),Type.Literal("resolve"),Type.Literal("defer")])}),
      input=>{existingHook(input.hookId);return changes=>changes.hookOps[input.operation].push(input.hookId);}),
  ];
  if (allowNewHooks) {
    tools.push(recorded.tool("propose_new_hook","Record a new unresolved promise. The host assigns its ID.",CandidateSchema,
      candidate=>changes=>changes.newHookCandidates.push(candidate)));
  }
  function selectedChanges(ids: readonly number[]): Changes {
    const changes:Changes={factOps:{upsert:[],expire:[]},hookOps:{upsert:[],mention:[],resolve:[],defer:[]},newHookCandidates:[]};
    for(const apply of recorded.select(ids,"STATE_CHANGE_RECEIPT_UNKNOWN")) apply(changes);
    return changes;
  }
  return {tools,selectedChanges};
}
