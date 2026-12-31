import { ensurePhase, isSealed } from "../blinding-session.js";
import { PreparationFailure } from "../context.js";
import { restoreLabs } from "../engineer-lab.js";
import { runEngineer } from "../engineer-run.js";
import { canReplan, checkpoint, replan } from "../replan.js";
import { runStage, skipThrough } from "../stage-runner.js";
import type { EarlierEdits, EngineerRecord, ExecuteStageOutput, Study } from "../state.js";

/** An execution round in which at least one engineer measured the claim with the approved command. */
export type Measured = { round: number; measured: EngineerRecord[] };

export async function execute(study: Study): Promise<Measured | "replan" | "stop"> {
  const { runId, config, stages, event, ctx, blinding, stopReasons } = study;
  const contract = ctx.contract!;
  const adapter = study.planOut?.plan?.adapter ?? null;
  const labImage = study.prepOut!.labImage!;
  const before = stages.stage(runId, "executing");
  const nextRound = before.attempt + 1;
  // A stage that runs again still holds the output of the round it replaces.
  const replaced = before.output as ExecuteStageOutput | null;
  const earlierEdits: EarlierEdits = [
    ...(replaced?.earlierEdits ?? []),
    ...(replaced?.engineers ?? []).flatMap((item) =>
      item.edits.length ? [{ round: replaced!.round, engineer: item.label, edits: item.edits }] : [],
    ),
  ];
  const execOut = await runStage<ExecuteStageOutput>(study, "executing", async () => {
    const count = Math.max(1, Math.min(3, config.engineers));
    try {
      const engineers = await Promise.all(
        Array.from({ length: count }, (_, index) => runEngineer(study, `engineer-${index + 1}`, nextRound, contract, adapter, labImage)),
      );
      return { round: nextRound, engineers, earlierEdits, failure: null };
    } catch (error) {
      if (!(error instanceof PreparationFailure)) throw error;
      return {
        round: nextRound,
        engineers: [],
        earlierEdits,
        failure: { code: error.code, outcome: error.outcome, message: error.message },
      };
    }
  });
  study.execOut = execOut;
  restoreLabs(study, execOut.engineers);
  const round = stages.stage(runId, "executing").attempt;
  if (isSealed(study)) {
    const measuredCount = execOut.engineers.filter((item) => item.official?.exitCode === 0 && item.metric?.ok).length;
    if (!blinding.find(runId, "execution_completed", round)) {
      ensurePhase(study, "execution_completed", round, {
        record: {
          engineers: execOut.engineers.length,
          measured: measuredCount,
          officialRuns: execOut.engineers.filter((item) => item.official).length,
        },
      });
      event(
        "execution_completed",
        "completed",
        `Execution round ${round} finished: ${measuredCount} of ${execOut.engineers.length} engineers measured`,
        {
          round,
          engineers: execOut.engineers.length,
          measured: measuredCount,
        },
      );
    }
  }
  if (execOut.failure) {
    if (execOut.failure.outcome === "replan" && canReplan(study, "dependency_failure_replan")) {
      await replan(study, "dependency_failure_replan", `Lab setup failed with ${execOut.failure.code}: ${execOut.failure.message}`, {
        failure: execOut.failure,
      });
      return "replan";
    }
    if (execOut.failure.outcome === "failed") study.infrastructureFailure = `lab setup failed: ${execOut.failure.message}`;
    else stopReasons.push(`lab setup failed (${execOut.failure.code}): ${execOut.failure.message}`);
    return "stop";
  }
  const measured = execOut.engineers.filter((item) => item.official?.exitCode === 0 && item.metric?.ok);
  const requests = execOut.engineers.flatMap((item) => (item.dependencyRequest ? [item.dependencyRequest] : []));
  if (measured.length === 0) {
    const decision = await checkpoint(
      study,
      "after_execution",
      {
        engineers: execOut.engineers.map((item) => ({
          label: item.label,
          status: item.submission?.status ?? item.agentStatus,
          official: item.official ? { exitCode: item.official.exitCode, timedOut: item.official.timedOut } : null,
          metric: item.metric,
          failureReason: item.submission?.failureReason ?? item.agentReason,
        })),
        dependencyRequests: requests,
      },
      requests.length ? ["dependency_failure_replan", "execution_failed_replan"] : ["execution_failed_replan"],
    );
    if (decision?.action === "replan" && decision.reason !== "none" && canReplan(study, decision.reason)) {
      await replan(study, decision.reason, decision.guidance, { dependencyRequests: requests });
      return "replan";
    }
    stopReasons.push(
      decision?.action === "stop"
        ? `the Supervisor stopped the study: ${decision.guidance.slice(0, 500)}`
        : "no engineer measured the claim with the approved command",
    );
    await skipThrough(study, "deciding", "nothing was measured");
    return "stop";
  }
  return { round, measured };
}
