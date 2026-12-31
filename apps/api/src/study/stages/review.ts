import { sha256Hex } from "@dejaml/run-store";

import { launch } from "../agents.js";
import { buildObservation, ensurePhase, isSealed, withhold } from "../blinding-session.js";
import { executionContract, lockObservation } from "../blinding.js";
import { canonicalJson } from "../contract.js";
import { runsLeftToCode, SEVERAL_RUNS } from "../paper-code.js";
import { canReplan, checkpoint, replan } from "../replan.js";
import { ReviewSchema, withVerdict } from "../roles.js";
import { runStage } from "../stage-runner.js";
import type { Measured } from "./execute.js";
import type { ReviewStageOutput, Study } from "../state.js";
import { adapterSha256 } from "../targets.js";

/** Locks the observation, runs one blind Reviewer per measuring engineer, and locks their verdicts. */
export async function review(study: Study, { round, measured }: Measured): Promise<"reviewed" | "replan"> {
  const { runId, ctx, target, board, blinding, event } = study;
  const contract = ctx.contract!;
  const adapter = study.planOut?.plan?.adapter ?? null;
  const execOut = study.execOut!;
  // Lock the observation before any Reviewer starts: from here it cannot change.
  const observation = buildObservation(study, round, execOut.engineers);
  const locked = lockObservation(observation);
  if (isSealed(study) && !blinding.find(runId, "observation_locked", round)) {
    ensurePhase(study, "observation_locked", round, { commitment: locked.commitment, record: { observation } });
    event("observation_locked", "completed", "Observation locked: the measured value can no longer change", {
      round,
      commitment: locked.commitment,
      metric: { name: observation.metric.name, unit: observation.metric.unit },
      observed: observation.engineers.map((item) => ({ engineer: item.label, value: item.observedValue, metricOk: item.metricOk })),
    });
  } else if (isSealed(study)) {
    // Resumed: the recomputed observation must be the one that was locked.
    ensurePhase(study, "observation_locked", round, { commitment: locked.commitment });
  }

  study.reviewOut = await runStage<ReviewStageOutput>(study, "reviewing", async () => {
    const reviews = await Promise.all(
      measured.map(async (engineer) => {
        const handle = await launch(study, "independent_reviewer", {
          stage: "reviewing",
          label: `reviewer-${engineer.label}`,
          objective: `Review ${engineer.label}'s measurement independently and blind.`,
          inputs: {
            submissionKey: engineer.engineerAgentId,
            // The execution view: the Reviewer never sees the paper's value, tolerance, or a difference.
            contract: executionContract(contract),
            observationCommitment: locked.commitment,
            planDigest: ctx.planDigest,
            adapter,
            adapterSha256: adapter ? adapterSha256(adapter.content) : null,
            reviewedAdapterId:
              adapter && target?.adapter && adapterSha256(adapter.content) === target.adapter.sha256 ? target.adapter.id : null,
            // What the Repository Analyst found in the pinned repository (the official entry point and metric sources).
            repositoryEvidence: study.repoOut?.result
              ? withhold(study, {
                  summary: study.repoOut.result.summary,
                  entrypoints: study.repoOut.result.entrypoints,
                  metricSources: study.repoOut.result.metricSources,
                  runInstructions: study.repoOut.result.runInstructions,
                })
              : null,
            repository: study.repoOut?.repository ?? null,
            ...(runsLeftToCode(study) ? { paperRuns: runsLeftToCode(study), severalRuns: SEVERAL_RUNS } : {}),
            dependencyManifest: study.prepOut?.dependencies
              ? {
                  manifestSha256: study.prepOut.dependencies.manifestSha256,
                  containerPlatform: study.prepOut.dependencies.containerPlatform,
                  packages: study.prepOut.dependencies.packages.map((item) => `${item.name}==${item.version}`),
                  changes: study.prepOut.dependencies.changes,
                }
              : null,
            datasets: study.prepOut?.datasets ?? [],
            officialReceiptId: engineer.official?.receiptId ?? null,
            // Repeats of the same approved command by code alone (#12): their receipts, not their values.
            ...(engineer.repeats
              ? {
                  repeatRuns: engineer.repeats.map((repeat) => ({
                    receiptId: repeat.receiptId,
                    seed: repeat.seed,
                    exitCode: repeat.exitCode,
                    timedOut: repeat.timedOut,
                  })),
                }
              : {}),
            // The Reviewer verifies metric provenance through the locked receipt,
            // logs, and exported artifact. Do not duplicate the numeric observation
            // in its initial user message: an honest measurement can equal the
            // sealed paper value exactly, which is not evidence of target leakage.
            parsedMetricEvidence:
              engineer.metric && engineer.metric.ok
                ? {
                    ok: true,
                    unit: engineer.metric.unit,
                    source: engineer.metric.source,
                    matches: engineer.metric.matches,
                  }
                : engineer.metric,
            declaredDeviations: engineer.submission?.deviations ?? [],
            exportedArtifacts: (ctx.exports.get(engineer.engineerAgentId) ?? []).map((item) => ({
              path: item.path,
              sha256: item.sha256,
              bytes: item.bytes,
            })),
            hint: "Read board entries with key = submissionKey (command_receipt, artifact, metric, submission); use logs_read and artifact_read with engineerAgentId = submissionKey. repo_read shows the repository as the lab saw it (saved notebook outputs removed).",
          },
          schema: ReviewSchema,
        });
        const outcome = await handle.done;
        // Code derives approve/reject from the blind equivalence verdict.
        const review = outcome.status === "completed" && outcome.result ? withVerdict(outcome.result) : null;
        if (review)
          board.post({
            kind: "review",
            authorAgentId: handle.agentId,
            authorRole: "independent_reviewer",
            key: engineer.engineerAgentId,
            payload: review,
          });
        return { engineerAgentId: engineer.engineerAgentId, reviewerAgentId: handle.agentId, status: outcome.status, review };
      }),
    );
    return { reviews, round };
  });
  if (isSealed(study)) {
    // Lock the blind review before anything is revealed: a commitment over the observation and every review.
    const commitment = sha256Hex(canonicalJson({ observationCommitment: locked.commitment, reviews: study.reviewOut.reviews }));
    const verdicts = study.reviewOut.reviews.map((item) => ({
      engineerAgentId: item.engineerAgentId,
      reviewerAgentId: item.reviewerAgentId,
      status: item.status,
      equivalence: item.review?.equivalence ?? null,
      verdict: item.review?.verdict ?? null,
    }));
    if (!blinding.find(runId, "blind_review_locked", round)) {
      ensurePhase(study, "blind_review_locked", round, {
        commitment,
        record: { observationCommitment: locked.commitment, reviews: verdicts },
      });
      event("blind_review_locked", "completed", "Blind review locked: the Reviewers judged the run without the paper's value", {
        round,
        commitment,
        verdicts: verdicts.map((item) => ({
          engineer: execOut.engineers.find((entry) => entry.engineerAgentId === item.engineerAgentId)?.label ?? null,
          equivalence: item.equivalence,
        })),
      });
    } else {
      ensurePhase(study, "blind_review_locked", round, { commitment });
    }
  }
  for (const item of study.reviewOut.reviews) {
    const engineer = execOut.engineers.find((entry) => entry.engineerAgentId === item.engineerAgentId);
    if (engineer) {
      engineer.review = item.review;
      engineer.reviewerAgentId = item.reviewerAgentId;
    }
  }
  const approved = study.reviewOut.reviews.filter((item) => item.review?.verdict === "approve");
  if (approved.length === 0) {
    const decision = await checkpoint(
      study,
      "after_review",
      {
        reviews: study.reviewOut.reviews.map((item) => ({
          verdict: item.review?.verdict ?? item.status,
          equivalence: item.review?.equivalence ?? null,
          concerns: item.review?.concerns ?? [],
        })),
      },
      ["reviewer_rejected_replan"],
    );
    if (decision?.action === "replan" && decision.reason === "reviewer_rejected_replan" && canReplan(study, "reviewer_rejected_replan")) {
      await replan(study, "reviewer_rejected_replan", decision.guidance, {
        reviews: study.reviewOut.reviews.map((item) => item.review?.concerns ?? []),
      });
      return "replan";
    }
  }
  return "reviewed";
}
