import type { StageRetryReason } from "@dejaml/contracts";

import { ensurePhase, loadSealed, sealedView, withhold } from "./blinding-session.js";
import { executionClaim, type ExecutionClaim } from "./blinding.js";
import { checkExcerpt, quoteProblem } from "./contract.js";
import type { OpenClaim, OpenPaperClaimResult } from "./paper-code.js";
import { releasePrepared } from "./prepared-files.js";
import type { PaperClaimResult } from "./roles.js";
import type { Study } from "./state.js";
import type { StatusDecision } from "./verdict.js";

/**
 * Open studies only (6.21). The Paper Analyst may name up to three claims to
 * fall back on. Every claim is sealed before any blind agent starts, and the
 * study moves to the next one only while no official run has happened, so a
 * measured result is never swapped for a better one.
 */

/** A claim starts only in the first half of the study's time, so that it can finish. */
const LATEST_START = 0.5;

/** The analyst's claims in rank order. A fallback is dropped or trimmed when a quote is wrong; it never costs the first claim. */
export function usableClaims(
  result: PaperClaimResult | OpenPaperClaimResult | null,
  pages: ReadonlyArray<{ pageNumber: number; text: string }>,
): OpenClaim[] {
  if (result?.status !== "ready" || !result.claim) return [];
  const claims: OpenClaim[] = [result.claim];
  const key = ({ method, dataset, split, metric }: OpenClaim) => JSON.stringify([method, dataset, split, metric.name]).toLowerCase();
  for (const claim of "otherClaims" in result ? result.otherClaims : []) {
    if (checkExcerpt(claim, pages) !== null || claims.some((item) => key(item) === key(claim))) continue;
    const spread = claim.reportedSpread;
    claims.push({
      ...claim,
      settings: claim.settings.filter((setting) => quoteProblem(setting, pages) === null),
      reportedSpread: spread && quoteProblem(spread, pages, spread.value) === null ? spread : null,
    });
  }
  return claims;
}

/** Which claim the study is on, counted from 0; read from the blinding ledger so that a restart keeps it. */
export function activeClaim(study: Study): number {
  return study.blinding.records(study.runId).filter((item) => item.phase === "next_claim").length;
}

/** Points the study at its active claim. */
export function useActiveClaim(study: Study): void {
  const claim = study.claims[activeClaim(study)];
  if (claim && study.paperOut?.result) study.paperOut = { ...study.paperOut, result: { ...study.paperOut.result, claim } };
}

/** Why planning ran again for the active claim, oldest first. */
export function replanReasons(study: Study): StageRetryReason[] {
  const reasons = study.stages
    .transitions(study.runId)
    .filter((item) => item.stage === "reconciling" && item.to === "invalidated")
    .map((item) => item.reason as StageRetryReason);
  return reasons.slice(reasons.lastIndexOf("next_claim") + 1);
}

/** The board's re-plan notes about the active claim. */
export function replanNotes(study: Study): Array<Record<string, unknown>> {
  const active = activeClaim(study);
  return study.board
    .list(["note"])
    .filter((entry) => entry.authorRole === "system" && entry.payload.replan !== undefined && (entry.payload.claim ?? 0) === active)
    .map((entry) => entry.payload);
}

/** True when an official run started, in any round: from then on the claim stays. */
function ranOfficially(study: Study): boolean {
  return study.blinding
    .records(study.runId)
    .some((item) => item.phase === "observation_locked" || (item.phase === "execution_completed" && item.record.officialRuns !== 0));
}

export function canTryNextClaim(study: Study): boolean {
  return (
    activeClaim(study) + 1 < study.claims.length &&
    !study.infrastructureFailure &&
    !study.signal.aborted &&
    study.stopReasons.length + study.policyViolations.length > 0 &&
    !ranOfficially(study) &&
    Date.now() - study.startedAt < study.config.maxStudyMs * LATEST_START
  );
}

/** Records why the active claim could not run and sends the study back to planning with the next one. */
export async function tryNextClaim(study: Study): Promise<void> {
  const { runId, stages, blinding, board, event, ctx, stopReasons, policyViolations } = study;
  const from = activeClaim(study);
  const to = from + 1;
  const reasons = withhold(study, [...policyViolations, ...stopReasons]).map((reason) => reason.slice(0, 1_000));
  await releasePrepared(study);
  // Before the ledger moves on: a crash in between plans the old claim again, never the new claim with the old plan.
  stages.invalidate(runId, "reconciling", "next_claim");
  const { commitment } = blinding.sealedTargets(runId)[to]!;
  ensurePhase(study, "next_claim", to, { commitment, record: { from, to, reasons } });
  useActiveClaim(study);
  loadSealed(study);
  stopReasons.length = 0;
  policyViolations.length = 0;
  ctx.contract = null;
  ctx.planDigest = null;
  ctx.repaired = null;
  study.planOut = null;
  study.policyOut = null;
  study.prepOut = null;
  study.execOut = null;
  study.reviewOut = null;
  const claim = executionClaim(study.claims[to]!, sealedView(study));
  board.post({
    kind: "paper_claim",
    authorAgentId: study.paperOut!.agentId,
    authorRole: "paper_analyst",
    payload: { status: "ready", claim, missingFields: withhold(study, study.claims[to]!.missingFields), replacesClaim: from + 1 },
  });
  event("next_claim", "warning", `Claim ${to} of ${study.claims.length} could not run; trying the paper's next claim`, {
    claim: to + 1,
    claims: study.claims.length,
    commitment,
    metric: claim.metric.name,
    reasons,
  });
}

export type ClaimReport = {
  method: string;
  dataset: string;
  metric: ExecutionClaim["metric"];
  /** The commitment made before any blind agent started. */
  commitment: string | null;
  /** `tested`: an official run started. `could_not_run`: stopped before one. `not_tried`: the study ended first. */
  state: "tested" | "could_not_run" | "not_tried";
  reasons: string[];
};

/** Every claim the study named, in rank order; null when there was only one. The values of claims that were not tested stay sealed. */
export function claimReports(study: Study, decision: StatusDecision): ClaimReport[] | null {
  if (study.claims.length < 2) return null;
  const active = activeClaim(study);
  const sealed = study.blinding.sealedTargets(study.runId);
  const moves = study.blinding.records(study.runId).filter((item) => item.phase === "next_claim");
  const stops = [...study.policyViolations, ...study.stopReasons];
  return study.claims.map((claim, index) => {
    const { method, dataset, metric } = executionClaim(claim, sealedView(study));
    const state = index > active ? "not_tried" : index === active && ranOfficially(study) ? "tested" : "could_not_run";
    const reasons =
      index < active
        ? (moves[index]!.record.reasons as string[])
        : state === "could_not_run"
          ? stops.length
            ? stops
            : decision.reasons
          : [];
    return { method, dataset, metric, commitment: sealed[index]?.commitment ?? null, state, reasons: withhold(study, reasons) };
  });
}
