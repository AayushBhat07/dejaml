import type { RunEvent, WorkStage } from "@dejaml/contracts";

import { redact } from "../redact";
import { applyAgentEvent, roleDone, roster } from "./agents";
import { finishBlinding, newBlinding } from "./blinding";
import { applyLabEvent } from "./labs";
import { applyLegacyEvent, legacyStageSteps } from "./legacy";
import { record } from "./payload";
import { STAGE_NAMES, stageSteps } from "./stages";
import type { EventRow, RunState } from "./state";
import { addToStream } from "./stream";
import { applyStudyEvent } from "./study-facts";
import type { RunView } from "./types";

/**
 * Everything the Live Run Dashboard shows is derived here from the run's
 * public event stream, in one pass, in sequence order. Nothing is invented:
 * a card, a lab, or a stage exists only because an event said so, and a
 * waiting role says what it waits for according to the study's real
 * dependency order. Model prose is never shown: `agent_turn` carries only
 * tool names, tokens and cost, and the dashboard shows only the tool names.
 *
 * The study is blinded: the paper's reported value is sealed before any agent
 * starts and revealed only after the observation and the blind review are
 * locked. Nothing here reads a paper value from anywhere but the
 * `target_revealed` event, so a view built from a stream that stops before that
 * event (a reload, a replay, a reconnect) never holds one.
 */

export { type Blinding, BLINDING_PHASES, type BlindingPhaseId, equivalenceLabel } from "./blinding";
export { ROLE_LABELS, roleLabel, shortAgentId } from "./roles";
export { CATEGORY_LABELS } from "./stream";
export { elapsedBetween, formatElapsed } from "./time";
export * from "./types";

/** Derives the whole dashboard from the event stream. */
export function analyzeRun(events: readonly RunEvent[]): RunView {
  const run = newRun(events);
  for (const event of events) {
    const row: EventRow = {
      event,
      payload: record(event.publicPayload),
      agentKey: null,
      lab: null,
      text: redact(event.summary, 400),
      detail: null,
    };
    applyAgentEvent(run, row);
    applyLabEvent(run, row);
    applyStudyEvent(run, row);
    applyLegacyEvent(run, row);
    addToStream(run, row);
  }
  for (const item of run.stream) if (item.agentKey && run.aliases.has(item.agentKey)) item.agentKey = run.aliases.get(item.agentKey)!;

  const { native, view, startedStages, latestStage } = run;
  const ended = view.finished || view.result !== null;
  const { cards, debuggerNote } = roster(run, events, ended);
  finishBlinding(run.blinding, ended);
  const stages = native ? stageSteps(startedStages, run.failedStages, latestStage, view) : legacyStageSteps(events, view);
  const currentStage = ended
    ? view.result
      ? `Finished: ${view.result.status.replaceAll("_", " ")}`
      : `Finished${view.runStatus ? `: ${view.runStatus.replaceAll("_", " ")}` : ""}`
    : native
      ? startedStages.has("analyzing_paper") && latestStage === "analyzing_repository" && !roleDone(run.cards.values(), "paper_analyst")
        ? "Analyzing the paper and the repository"
        : latestStage
          ? (STAGE_NAMES[latestStage as WorkStage] ?? latestStage.replaceAll("_", " "))
          : "Starting the study"
      : (stages.find((step) => step.state === "current")?.label ?? "Starting the study");

  return {
    ...view,
    cards,
    debuggerNote,
    labs: [...run.labs.values()],
    stream: run.stream,
    stages,
    currentStage,
    preparation: run.preparation,
  };
}

function newRun(events: readonly RunEvent[]): RunState {
  const native = events.some((event) => event.type === "agent_started" || event.type === "study_team");
  const blinding = newBlinding();
  return {
    native,
    cards: new Map(),
    byLabel: new Map(),
    aliases: new Map(),
    labs: new Map(),
    labLabel: new Map(),
    stream: [],
    startedStages: new Set(),
    failedStages: new Set(),
    latestStage: null,
    executingRound: 1,
    preparation: { image: null, wheels: null, dataset: null, failure: null },
    blinding,
    view: {
      native,
      provider: null,
      model: null,
      caseId: null,
      claim: null,
      blinding,
      paperFileName: null,
      startedAt: events[0]?.timestamp ?? null,
      endedAt: null,
      finished: false,
      result: null,
      runStatus: null,
      verdict: null,
      cleanup: null,
      cancelling: false,
    },
  };
}
