import { launch } from "../agents.js";
import { recordComparison, reveal } from "../blinding-session.js";
import { INTERVAL_RULE } from "../blinding.js";
import { type SupervisorVerdict, SupervisorVerdictSchema } from "../roles.js";
import { describeDifference, fewerRuns, runsLeftToCode } from "../paper-code.js";
import { willSideTest } from "../side-tests.js";
import { runStage, skipThrough } from "../stage-runner.js";
import type { DecideStageOutput, Study, StudyConclusion } from "../state.js";
import { applySupervisor, decideStatus, distinctRuns, type RevealedComparison, type StatusDecision } from "../verdict.js";

/** Reveals the target, compares by code, and lets the Supervisor only lower the status. */
export async function concludeStudy(study: Study): Promise<StudyConclusion> {
  const { board, stopReasons, policyViolations } = study;
  await skipThrough(study, "deciding", stopReasons[0] ?? policyViolations[0] ?? "not needed");
  const out = await runStage<DecideStageOutput>(study, "deciding", async () => {
    reveal(study);
    const computed = decide(study, false);
    recordComparison(study, computed);
    let proposal: SupervisorVerdict | null = null;
    const handle = await launch(study, "supervisor", {
      stage: "deciding",
      label: "supervisor-verdict",
      objective: "Propose the final status the evidence supports.",
      inputs: {
        resultKind: "verdict",
        computedStatus: computed.status,
        reasons: computed.reasons,
        // Code runs the repeats and the board has no entry for them, so without this the Supervisor counts one run.
        measuredRuns: (study.execOut?.engineers ?? []).map((engineer) => ({
          engineer: engineer.label,
          officialRun: { receiptId: engineer.official?.receiptId ?? null, value: engineer.value },
          repeatRuns: (engineer.repeats ?? []).map(({ receiptId, value, problem }) => ({ receiptId, value, problem })),
          repeatsSkipped: engineer.repeatsSkipped ?? null,
        })),
        ...(willSideTest(study, computed.status)
          ? {
              sideTests:
                "Code reruns the listed paper-against-code differences one at a time after your verdict and shows the numbers next to it. Judge without them, and do not write that they were not run.",
            }
          : {}),
      },
      schema: SupervisorVerdictSchema,
    });
    const outcome = await handle.done;
    if (outcome.status === "completed" && outcome.result) proposal = outcome.result;
    const applied = applySupervisor(computed.status, proposal?.proposedStatus ?? null);
    const reasons = [...computed.reasons];
    if (applied.overridden) reasons.push(`the Supervisor made the result more cautious: ${proposal!.rationale}`);
    board.post({
      kind: "status_decision",
      authorAgentId: null,
      authorRole: "system",
      payload: { status: applied.status, computedStatus: computed.status, reasons, supervisorProposal: proposal },
    });
    return {
      status: applied.status,
      computedStatus: computed.status,
      reasons,
      supervisor: proposal ? { proposedStatus: proposal.proposedStatus, rationale: proposal.rationale, applied: applied.overridden } : null,
    };
  });
  if (!study.revealed) reveal(study);
  return {
    decision: { ...decide(study, false), reasons: out.reasons },
    finalStatus: out.status,
    supervisor: out.supervisor,
  };
}

export function decide(study: Study, isCancelled: boolean): StatusDecision {
  const { target, ctx, stopReasons, policyViolations } = study;
  const engineers = study.execOut?.engineers ?? [];
  let comparisonTarget: RevealedComparison | null = study.revealed
    ? {
        reportedValue: study.revealed.reportedValue,
        tolerance: study.revealed.tolerance,
        interval: study.revealed.comparisonRule === INTERVAL_RULE,
      }
    : null;
  const seeded = Boolean(study.planOut?.plan?.seed);
  const extra: string[] = [];
  if (
    study.revealed &&
    ctx.contract &&
    (ctx.contract.reportedValue !== study.revealed.reportedValue || ctx.contract.metric.unit !== study.revealed.metric.unit)
  ) {
    // The approved claim must be the sealed one; otherwise nothing is compared.
    extra.push("the approved claim is not the sealed target");
    comparisonTarget = null;
  }
  const decision = decideStatus({
    cancelled: isCancelled,
    failure: study.infrastructureFailure,
    policyViolations,
    stopReasons: [...stopReasons, ...extra],
    contract: ctx.contract,
    revealed: comparisonTarget,
    adapter: Boolean(study.planOut?.plan?.adapter),
    repaired: study.planOut?.workshop?.outcome === "frozen" ? (study.planOut.workshop.files.length ? "code" : "setup") : null,
    codeDiffers: [
      ...(study.planOut?.settingChecks ?? []).filter((item) => item.status === "differs").map(describeDifference),
      ...[...new Set(engineers.map((item) => fewerRuns(runsLeftToCode(study), distinctRuns(item, seeded))))].filter(
        (item) => item !== null,
      ),
    ],
    outcomes: engineers,
    engineersLaunched: engineers.length,
  });
  // A reviewed target states the most favourable status its evidence can honestly support.
  if (target?.maximumVerdict === "partially_reproduced" && decision.status === "reproduced") {
    return {
      ...decision,
      status: "partially_reproduced",
      reasons: [...decision.reasons, `the reviewed target ${target.caseId} allows at most partially reproduced`],
    };
  }
  return decision;
}
