import type { RunEvent } from "@dejaml/contracts";

import { redact } from "../redact";
import { LEGACY_ROLES, legacyWaitingReason } from "./legacy";
import { num, record, str, strings } from "./payload";
import { roleLabel, shortAgentId } from "./roles";
import type { EventRow, RunState } from "./state";
import { type AgentCard, type Role, TERMINAL_AGENT_STATUSES } from "./types";

/** Roster order: the study's dependency order, with the Supervisor first because it spans the whole study. */
const NATIVE_ROLES: readonly Role[] = [
  "supervisor",
  "paper_analyst",
  "repository_analyst",
  "reproduction_planner",
  "lab_engineer",
  "debugger",
  "independent_reviewer",
];

export function newCard(key: string, role: Role, partial: Partial<AgentCard> = {}): AgentCard {
  return {
    key,
    agentId: null,
    role,
    label: null,
    status: "waiting",
    startedAt: null,
    endedAt: null,
    activity: "",
    waitingReason: null,
    toolCalls: 0,
    turns: 0,
    tokens: null,
    warnings: 0,
    failures: 0,
    failureReason: null,
    parentAgentId: null,
    placeholder: false,
    ...partial,
  };
}

export function engineerCard(run: RunState, label: string, timestamp: string, labCreatedAt?: string): AgentCard {
  const { cards, byLabel } = run;
  const key = byLabel.get(label);
  const existing = key ? cards.get(key) : undefined;
  if (existing && !TERMINAL_AGENT_STATUSES.has(existing.status)) return existing;
  // A finished engineer keeps the lab it worked in; only a lab made after it finished is a new round.
  if (existing?.endedAt && labCreatedAt && labCreatedAt <= existing.endedAt) return existing;
  // Before its agent starts, the orchestrator sets the engineer's lab up; the card waits and says so.
  const placeholderKey = `engineer:${label}:${timestamp}`;
  const card = newCard(placeholderKey, "lab_engineer", {
    label,
    placeholder: true,
    toolCalls: 0,
    waitingReason: "The orchestrator is setting up this engineer's sealed lab",
  });
  cards.set(placeholderKey, card);
  byLabel.set(label, placeholderKey);
  return card;
}

/** Agent lifecycle: native runtime events carry the agent id. */
export function applyAgentEvent(run: RunState, row: EventRow): void {
  const { event, payload } = row;
  const { cards, byLabel, aliases, view, native } = run;
  const agentId = str(payload.agentId);
  if (native && agentId && event.type.startsWith("agent_")) {
    row.agentKey = agentId;
    let card = cards.get(agentId);
    if (event.type === "agent_started" || !card) {
      const role = (str(payload.role) as Role | null) ?? event.actor;
      const label = str(payload.label);
      let carried = { warnings: 0, failures: 0 };
      if (role === "lab_engineer" && label) {
        const previous = byLabel.get(label);
        const placeholder = previous ? cards.get(previous) : undefined;
        if (placeholder?.placeholder) {
          carried = { warnings: placeholder.warnings, failures: placeholder.failures };
          cards.delete(placeholder.key);
          aliases.set(placeholder.key, agentId);
        }
      }
      card =
        card ??
        newCard(agentId, role, {
          agentId,
          label,
          status: "running",
          startedAt: event.timestamp,
          activity: "Started",
          parentAgentId: str(payload.parentAgentId),
          ...carried,
        });
      cards.set(agentId, card);
      if (label) byLabel.set(label, agentId);
      if (role === "debugger" && card.parentAgentId) {
        const parent = cards.get(card.parentAgentId);
        if (parent && !TERMINAL_AGENT_STATUSES.has(parent.status)) {
          parent.status = "blocked";
          parent.waitingReason = `Waiting for ${label ?? "a Debugger"} to diagnose a failure`;
          parent.activity = "Asked a Debugger for help";
        }
      }
      if (event.type === "agent_started") {
        const provider = str(payload.provider);
        const model = str(payload.model);
        if (provider && !view.provider) view.provider = provider;
        if (model && !view.model) view.model = model;
        row.detail = card.parentAgentId ? `requested by ${shortAgentId(card.parentAgentId)}` : null;
      }
    }
    switch (event.type) {
      case "agent_resumed":
        card.status = card.role === "independent_reviewer" ? "reviewing" : "running";
        card.activity = "Resumed from its saved conversation";
        break;
      case "agent_turn": {
        const tools = strings(payload.tools);
        const tokens = record(payload.tokens);
        card.turns = num(payload.iteration) ?? card.turns + 1;
        card.toolCalls = (card.toolCalls ?? 0) + tools.length;
        card.tokens = {
          input: (card.tokens?.input ?? 0) + (num(tokens.input) ?? 0),
          output: (card.tokens?.output ?? 0) + (num(tokens.output) ?? 0),
        };
        card.waitingReason = null;
        if (tools.includes("lab_run_official")) {
          for (const lab of run.labs.values()) if (lab.label === card.label && lab.state !== "removed") lab.officialRequested = true;
        }
        if (tools.length === 0) {
          card.status = "running";
          card.activity = `Turn ${card.turns}: no tool call`;
        } else if (tools.includes("finish")) {
          card.status = "running";
          card.activity = "Submitting its result";
        } else if (tools.includes("give_up")) {
          card.status = "running";
          card.activity = "Stopping: the task cannot be done with the evidence available";
        } else if (tools.includes("request_debugging")) {
          card.status = "blocked";
          card.activity = "Asked a Debugger for help";
          card.waitingReason = "Waiting for a Debugger's diagnosis";
        } else {
          card.status = "using_tool";
          card.activity = `Using ${tools.join(", ")}`;
        }
        if (card.role === "independent_reviewer" && (card.status === "running" || card.status === "using_tool")) card.status = "reviewing";
        row.detail = tools.length ? `tools: ${tools.join(", ")}` : null;
        // The turn's model text is not shown: only tool names and the public summary.
        row.text = redact(`${roleLabel(card.role)} turn ${card.turns}: ${tools.length ? tools.join(", ") : "no tool call"}`, 400);
        break;
      }
      case "agent_finished": {
        const status = str(payload.status);
        const usage = record(payload.usage);
        card.status = status === "completed" ? "done" : status === "cancelled" ? "cancelled" : "failed";
        card.endedAt = event.timestamp;
        card.waitingReason = null;
        card.toolCalls = num(usage.toolCalls) ?? card.toolCalls;
        if (num(usage.inputTokens) !== null || num(usage.outputTokens) !== null) {
          card.tokens = { input: num(usage.inputTokens) ?? 0, output: num(usage.outputTokens) ?? 0 };
        }
        const reason = str(payload.reason);
        card.failureReason = card.status === "done" ? null : reason ? redact(reason, 300) : null;
        card.activity =
          card.status === "done" ? "Finished and handed back its result" : card.status === "cancelled" ? "Cancelled" : "Stopped";
        if (card.status === "failed") card.failures += 1;
        if (card.role === "debugger" && card.parentAgentId) {
          const parent = cards.get(card.parentAgentId);
          if (parent?.status === "blocked") {
            parent.status = "using_tool";
            parent.waitingReason = null;
            parent.activity = card.status === "done" ? "Reading the Debugger's diagnosis" : "The Debugger did not finish";
          }
        }
        break;
      }
      default:
        break;
    }
    if (event.status === "warning" && event.type !== "agent_finished") card.warnings += 1;
  }
}

/** Whether every agent of a role that started has ended (false when none started). */
export function roleDone(cards: Iterable<AgentCard>, role: Role): boolean {
  const own = [...cards].filter((card) => card.role === role);
  return own.length > 0 && own.every((card) => TERMINAL_AGENT_STATUSES.has(card.status));
}

/** The roster in the study's order. A role with no agent yet stays visible and says why it waits. */
export function roster(run: RunState, events: readonly RunEvent[], ended: boolean): { cards: AgentCard[]; debuggerNote: string | null } {
  const { cards, startedStages, native } = run;
  const all = [...cards.values()];
  const roles = native ? NATIVE_ROLES : LEGACY_ROLES.filter((role) => role !== "audit_agent" || all.some((card) => card.role === role));
  const of = (role: Role) => all.filter((card) => card.role === role);
  const done = (role: Role) => roleDone(all, role);
  const planApproved = events.some((event) => event.type === "plan_approved");
  const ordered: AgentCard[] = [];
  let debuggerNote: string | null = null;
  for (const role of roles) {
    const instances = of(role).sort(
      (a, b) => (a.startedAt ?? "").localeCompare(b.startedAt ?? "") || (a.label ?? "").localeCompare(b.label ?? ""),
    );
    if (instances.length > 0) {
      ordered.push(...instances);
      continue;
    }
    if (role === "debugger") {
      debuggerNote = ended
        ? "No Debugger was needed in this study."
        : "No Debugger yet. One appears only if a Lab Engineer asks for help with a failure.";
      continue;
    }
    ordered.push(
      newCard(`role:${role}`, role, {
        placeholder: true,
        toolCalls: native ? 0 : null,
        waitingReason: native
          ? nativeWaitingReason(role, { ended, done, of, planApproved, startedStages })
          : legacyWaitingReason(role, { ended, done }),
      }),
    );
  }
  return { cards: ordered, debuggerNote };
}

type ReasonContext = {
  ended: boolean;
  done: (role: Role) => boolean;
  of: (role: Role) => AgentCard[];
  planApproved: boolean;
  startedStages: ReadonlySet<string>;
};

function nativeWaitingReason(role: Role, context: ReasonContext): string {
  const { ended, done, of } = context;
  const notDone = (roles: Role[]) => roles.filter((item) => !done(item)).map(roleLabel);
  switch (role) {
    case "supervisor":
      return ended
        ? "Was not called: no checkpoint or final decision needed it."
        : "Waits for checkpoints: it is called if execution or review needs a decision, and to propose the final status. It can only make the result more cautious.";
    case "paper_analyst":
    case "repository_analyst":
      return ended
        ? "Did not start: the study ended before analysis."
        : `Starts once the paper is ingested, at the same time as the ${role === "paper_analyst" ? "Repository Analyst" : "Paper Analyst"}.`;
    case "reproduction_planner": {
      if (ended) return "Did not start: the study stopped before planning.";
      const missing = notDone(["paper_analyst", "repository_analyst"]);
      return missing.length ? `Waiting for the ${missing.join(" and the ")} to finish.` : "Both analyses are in; planning starts next.";
    }
    case "lab_engineer":
      if (ended)
        return context.planApproved
          ? "Did not start: the plan was approved, but the study ended before the lab was ready."
          : "Did not start: no plan was approved for execution.";
      if (context.planApproved) return "The plan is approved; waiting for the lab image and dependency preparation.";
      return of("reproduction_planner").length
        ? "Waiting for an approved plan: the Planner's plan must pass policy review first."
        : "Waiting for an approved plan.";
    case "independent_reviewer": {
      if (ended) return "Did not start: no engineer submitted a measurement to review.";
      const engineers = of("lab_engineer").filter((card) => !card.placeholder);
      const working = engineers.filter((card) => !TERMINAL_AGENT_STATUSES.has(card.status)).length;
      return working > 0
        ? `Waiting for execution evidence: ${working} Lab Engineer${working === 1 ? " is" : "s are"} still working.`
        : "Waiting for execution evidence from the Lab Engineers.";
    }
    default:
      return ended ? "Did not start." : "Waiting.";
  }
}
