import type { StageRetryReason } from "@dejaml/contracts";

import { launch } from "./agents.js";
import { withhold } from "./blinding-session.js";
import { releasePrepared } from "./prepared-files.js";
import { type SupervisorCheckpoint, SupervisorCheckpointSchema } from "./roles.js";
import { inWorkshop } from "./stages/workshop.js";
import type { Study } from "./state.js";

export function canReplan(study: Study, reason: StageRetryReason): boolean {
  const { runId, stages, config } = study;
  const reasons = stages
    .transitions(runId)
    .filter((item) => item.stage === "reconciling" && item.to === "invalidated")
    .map((item) => item.reason as StageRetryReason);
  // A repaired paper may go back to the workshop once, whatever the reason: each visit is long.
  if (inWorkshop(study)) return config.maxReplans > 0 && reasons.at(-1) === "workshop_repair";
  const used = new Set(reasons);
  return !used.has(reason) && used.size < config.maxReplans;
}

/** What each re-plan asked for, read from the board so that a restart keeps it. */
export function replanGuidance(study: Study): Array<Record<string, unknown>> {
  return study.board
    .list(["note"])
    .filter((entry) => entry.authorRole === "system" && entry.payload.replan !== undefined)
    .map(({ payload }) => ({ reason: payload.replan, guidance: payload.guidance, evidence: payload.evidence }));
}

export async function replan(study: Study, reason: StageRetryReason, guidance: string, evidence: Record<string, unknown>): Promise<void> {
  const { runId, stages, event, ctx, board } = study;
  board.post({
    kind: "note",
    authorAgentId: null,
    authorRole: "system",
    payload: withhold(study, { replan: reason, guidance: guidance.slice(0, 2_000), evidence }),
  });
  await releasePrepared(study);
  stages.invalidate(runId, "reconciling", reason);
  ctx.contract = null;
  ctx.planDigest = null;
  event("replan", "warning", `Re-planning (${reason.replaceAll("_", " ")})`, { reason });
}

export async function checkpoint(
  study: Study,
  name: string,
  evidence: Record<string, unknown>,
  allowed: StageRetryReason[],
): Promise<SupervisorCheckpoint | null> {
  const { runId, stages, board } = study;
  study.checkpointCount += 1;
  const available = allowed.filter((reason) => canReplan(study, reason));
  const handle = await launch(study, "supervisor", {
    stage: name === "after_review" ? "reviewing" : "executing",
    label: `supervisor-${name}`,
    idSalt: `${study.checkpointCount}:${stages.stage(runId, name === "after_review" ? "reviewing" : "executing").attempt}`,
    objective: `Checkpoint ${name.replaceAll("_", " ")}: decide whether the study continues, re-plans once with a typed reason, or stops.`,
    inputs: { resultKind: "checkpoint", checkpoint: name, evidence: withhold(study, evidence), replanReasonsAvailable: available },
    schema: SupervisorCheckpointSchema,
  });
  const outcome = await handle.done;
  const decision = outcome.status === "completed" ? (outcome.result ?? null) : null;
  board.post({
    kind: "supervisor_decision",
    authorAgentId: handle.agentId,
    authorRole: "supervisor",
    payload: {
      checkpoint: name,
      action: decision?.action ?? "none",
      reason: decision?.reason ?? null,
      guidance: decision?.guidance ?? outcome.reason ?? "",
    },
  });
  return decision;
}
