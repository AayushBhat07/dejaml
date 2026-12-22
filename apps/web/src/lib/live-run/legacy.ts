import type { RunEvent } from "@dejaml/contracts";

import { newCard } from "./agents";
import type { EventRow, RunState } from "./state";
import type { AgentCard, Role, RunView, StageStep } from "./types";

/** Recordings from before the native agents: one card per role, following its own events. */

export const LEGACY_ROLES: readonly Role[] = [
  "paper_analyst",
  "code_analyst",
  "lead_researcher",
  "lab_engineer",
  "result_verifier",
  "audit_agent",
];

function legacyCard(run: RunState, role: Role): AgentCard {
  const { cards } = run;
  const key = `role:${role}`;
  let card = cards.get(key);
  if (!card) {
    card = newCard(key, role, { toolCalls: null });
    cards.set(key, card);
  }
  return card;
}

export function applyLegacyEvent(run: RunState, row: EventRow): void {
  const { event } = row;
  const { native } = run;
  if (!native && LEGACY_ROLES.includes(event.actor)) {
    const card = legacyCard(run, event.actor);
    row.agentKey = card.key;
    card.startedAt = card.startedAt ?? event.timestamp;
    card.activity = row.text;
    if (event.status === "failed") {
      card.status = "failed";
      card.failures += 1;
      card.endedAt = event.timestamp;
    } else if (event.status === "warning") {
      card.warnings += 1;
      if (card.status === "waiting") card.status = "running";
    } else if (event.status === "completed" && card.status !== "failed" && event.actor !== "lab_engineer") {
      card.status = "done";
      card.endedAt = event.timestamp;
    } else if (card.status !== "failed") {
      card.status = event.actor === "lab_engineer" && event.type === "attempt" ? "using_tool" : "running";
    }
    if (event.actor === "lab_engineer" && event.type === "lab_cleanup") {
      card.status = event.status === "completed" ? "done" : "failed";
      card.endedAt = event.timestamp;
    }
    if (event.actor === "lab_engineer" && event.type === "attempt")
      card.toolCalls = (card.toolCalls ?? 0) + (event.status === "started" ? 1 : 0);
  }
}

export function legacyWaitingReason(role: Role, context: { ended: boolean; done: (role: Role) => boolean }): string {
  if (context.ended) return "Did not start.";
  switch (role) {
    case "paper_analyst":
      return "Starts soon.";
    case "code_analyst":
      return "Starts once the repository is acquired.";
    case "lead_researcher":
      return "Waiting for the Paper Analyst and the Code Analyst to finish.";
    case "lab_engineer":
      return "Waiting for an approved plan.";
    case "result_verifier":
      return "Waiting for the lab's attempt to finish.";
    default:
      return "Waiting.";
  }
}

/** Older recordings have no stage events; their roles stand in for the stages. */
export function legacyStageSteps(events: readonly RunEvent[], view: Pick<RunView, "finished">): StageStep[] {
  const steps: Array<{ id: string; label: string; actors: Role[] }> = [
    { id: "analyzing", label: "Analyze", actors: ["paper_analyst", "code_analyst"] },
    { id: "planning", label: "Plan", actors: ["lead_researcher"] },
    { id: "executing", label: "Execute", actors: ["lab_engineer"] },
    { id: "comparing", label: "Compare", actors: ["result_verifier", "audit_agent"] },
  ];
  const reached = steps.map((step) => events.some((event) => step.actors.includes(event.actor)));
  const last = reached.lastIndexOf(true);
  const complete = view.finished || events.some((event) => event.type === "comparison_completed");
  return steps.map((step, index) => ({
    id: step.id,
    label: step.label,
    state: reached[index] && (index < last || complete) ? "done" : reached[index] ? "current" : "upcoming",
  }));
}
