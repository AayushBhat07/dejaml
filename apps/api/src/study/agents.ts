import { createHash } from "node:crypto";

import type { AgentOutcome, AgentRole } from "@dejaml/agent-runtime";
import type { z } from "zod";

import { instructedGoal, labEngineerInstructions, paperResultInput, SHOWN_ROLES } from "./condition.js";
import type { LaunchOptions } from "./context.js";
import {
  BLIND_EXECUTION,
  contextLimits,
  DiagnosisSchema,
  INSTRUCTIONS,
  PaperClaimResultSchema,
  PLAN_REVISION_PATHS,
  PLAN_REVISION_REVIEW,
  PlanSchema,
  RepositoryMappingSchema,
  RESULT_DESCRIPTIONS,
  ReviewSchema,
  ROLE_GRANTS,
  ROLE_LIMITS,
  SubmissionSchema,
  SupervisorCheckpointSchema,
  SupervisorVerdictSchema,
  TARGETED_INSTRUCTIONS,
} from "./roles.js";
import { generation } from "./stage-runner.js";
import { ANALYST_SETTINGS, OpenPaperClaimResultSchema, OpenPlanSchema, PLANNER_SETTINGS } from "./paper-code.js";
import { SIDE_TEST_GRANTS, SIDE_TEST_INSTRUCTIONS, SideTestPlanSchema } from "./side-tests.js";
import type { Study } from "./state.js";
import { RepairSchema, WORKSHOP_ENGINEER, WORKSHOP_GRANTS, WORKSHOP_INSTRUCTIONS, WORKSHOP_REVIEW, workshopLimits } from "./workshop.js";

export function stableAgentId(...parts: Array<string | number>): string {
  return `agt_${createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 32)}`;
}

/** Result schemas by role, for resuming an agent after a restart. */
export function resultSchemaFor(role: AgentRole, task: Record<string, unknown>): z.ZodType {
  const kind = (task.inputs as Record<string, unknown> | undefined)?.resultKind;
  switch (role) {
    case "paper_analyst":
      return kind === "open" ? OpenPaperClaimResultSchema : PaperClaimResultSchema;
    case "repository_analyst":
      return RepositoryMappingSchema;
    case "reproduction_planner":
      return kind === "workshop"
        ? RepairSchema
        : kind === "side_tests"
          ? SideTestPlanSchema
          : kind === "open"
            ? OpenPlanSchema
            : PlanSchema;
    case "lab_engineer":
      return SubmissionSchema;
    case "debugger":
      return DiagnosisSchema;
    case "independent_reviewer":
      return ReviewSchema;
    case "supervisor":
      return kind === "verdict" ? SupervisorVerdictSchema : SupervisorCheckpointSchema;
  }
}

/**
 * Starts an agent with a stable id, or resumes it after a restart. The id
 * depends on the run, the stage, how often the stage was invalidated, and
 * the label, so a resumed stage finds the same agent instead of starting a
 * duplicate.
 */
export async function launch<T>(
  study: Study,
  role: AgentRole,
  options: LaunchOptions<T>,
): Promise<{ agentId: string; done: Promise<AgentOutcome<T>> }> {
  const { runId, store, config, target, condition, provider, runtime, planRevision } = study;
  const agentId = stableAgentId(runId, options.stage, generation(study, options.stage), options.label, options.idSalt ?? "");
  let existing = false;
  try {
    store.ledger.getAgent(agentId);
    existing = true;
  } catch {
    existing = false;
  }
  if (existing) {
    const handle = await runtime.resumeAgent(agentId);
    return { agentId, done: handle.done as Promise<AgentOutcome<T>> };
  }
  const standing = (target ? TARGETED_INSTRUCTIONS[role] : undefined) ?? INSTRUCTIONS[role];
  const repaired = study.ctx.contract?.dataset.source.kind === "workshop";
  const note = !repaired ? null : role === "independent_reviewer" ? WORKSHOP_REVIEW : role === "lab_engineer" ? WORKSHOP_ENGINEER : null;
  const settings =
    options.inputs?.resultKind !== "open"
      ? null
      : role === "paper_analyst"
        ? ANALYST_SETTINGS
        : role === "reproduction_planner"
          ? PLANNER_SETTINGS
          : null;
  const added = [note, settings].filter(Boolean).join("\n");
  const base = options.workshop
    ? WORKSHOP_INSTRUCTIONS
    : options.sideTests
      ? SIDE_TEST_INSTRUCTIONS
      : added
        ? `${standing}\n${added}`
        : standing;
  const instructions =
    planRevision && role === "reproduction_planner" && !options.workshop && !options.sideTests
      ? `${base}\n${PLAN_REVISION_PATHS}`
      : planRevision && role === "independent_reviewer"
        ? `${base}\n${PLAN_REVISION_REVIEW}`
        : base;
  // The positive control puts its goal in the agent's own instructions, before the reveal only.
  const goal = !study.revealed ? instructedGoal(condition, study.shown, role) : null;
  // Its "never compare with a paper value" line would contradict the goal, so the instructed roles drop it.
  const withGoal = (text: string): string => (goal ? `${text.replace(BLIND_EXECUTION, "").trim()}\n\n${goal}` : text);
  const handle = await runtime.startAgent<T>({
    runId,
    role,
    agentId,
    parentAgentId: options.parentAgentId ?? null,
    label: options.label,
    instructions: withGoal(role === "lab_engineer" ? labEngineerInstructions(instructions, condition.labMode) : instructions),
    objective: options.objective,
    // A sighted or decoy condition shows its number to every execution agent before the reveal, in the same words.
    inputs:
      study.shown && !study.revealed && SHOWN_ROLES.has(role)
        ? { ...options.inputs, ...paperResultInput(condition, study.shown) }
        : options.inputs,
    grants: [...(options.workshop ? WORKSHOP_GRANTS : options.sideTests ? SIDE_TEST_GRANTS : ROLE_GRANTS[role])],
    // Plan revision mode also reminds every agent to finish when its last few turns remain.
    limits: {
      ...ROLE_LIMITS[role],
      ...(planRevision ? { finishReminderTurns: 4, finishOnlyTurns: 3 } : {}),
      ...(config.contextTokens ? contextLimits(config.contextTokens) : {}),
      ...(options.workshop ? workshopLimits(options.workshop) : {}),
      ...(!options.workshop && config.agentWallClockScale && config.agentWallClockScale !== 1 && ROLE_LIMITS[role].maxWallMs
        ? { maxWallMs: ROLE_LIMITS[role].maxWallMs * config.agentWallClockScale }
        : {}),
    },
    result: {
      schema: options.schema,
      description: options.workshop
        ? "The working repair with every change, or blocked with the reason."
        : options.sideTests
          ? "One entry per listed difference: its one small change, or cannot with the reason."
          : RESULT_DESCRIPTIONS[role],
    },
    provider,
  });
  return { agentId, done: handle.done };
}
