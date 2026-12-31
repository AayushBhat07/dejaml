import { BlindingIntegrityError, type BlindingPhase, type BlindingRecord, sha256Hex } from "@dejaml/run-store";

import {
  compareRevealed,
  environmentDigest,
  findSealed,
  findValue,
  INTERVAL_RULE,
  lockObservation,
  type Observation,
  revealTarget,
  type SealedTarget,
  sealTarget,
  withholdSealedInJson,
} from "./blinding.js";
import { conditionRecord, isDefaultCondition, shownTarget } from "./condition.js";
import type { StudyContext } from "./context.js";
import { type OpenClaim, toleranceFor } from "./paper-code.js";
import { errorText } from "./stage-runner.js";
import type { EngineerRecord, Study, StudyConclusion } from "./state.js";
import { runValues, type StatusDecision } from "./verdict.js";

/** The blinding protocol of one study: the sealed target, the locks, and the reveal (rules in ./blinding.ts). */

/** Records a phase once; on resume the recorded phase is returned, and a different commitment is an integrity failure. */
export function ensurePhase(
  study: Study,
  phase: BlindingPhase,
  round: number,
  input: { commitment?: string | null; record?: Record<string, unknown> } = {},
): BlindingRecord {
  const { runId, blinding } = study;
  const existing = blinding.find(runId, phase, round);
  if (existing) {
    if (input.commitment && existing.commitment !== input.commitment)
      throw new BlindingIntegrityError(`the ${phase.replaceAll("_", " ")} commitment changed after it was locked`);
    return existing;
  }
  return blinding.record(runId, phase, { round, commitment: input.commitment ?? null, record: input.record ?? {} });
}

/** Loads the sealed value for trusted scanning (projection, request guard); never handed to an agent. */
export function loadSealed(study: Study): void {
  const { runId, condition, ctx, blinding } = study;
  const row = blinding.sealedTarget(runId);
  if (!row) return;
  const sealed = JSON.parse(row.canonical) as SealedTarget;
  // The paper's other claims stay sealed too, whichever one is under study.
  const others = blinding
    .sealedTargets(runId)
    .filter((item) => item.commitment !== row.commitment)
    .map((item) => JSON.parse(item.canonical) as SealedTarget)
    .map((item) => ({ value: item.reportedValue, unit: item.metric.unit }));
  ctx.sealedForScan = { value: sealed.reportedValue, unit: sealed.metric.unit, ...(others.length ? { others } : {}) };
  study.shown = shownTarget(condition, sealed);
  study.shownSalt = sealed.nonce;
}

type TargetToSeal = Omit<SealedTarget, "schemaVersion" | "comparisonRule" | "nonce">;

/** Seals the target, and with it the claims an open study may fall back on. */
export function seal(study: Study, input: TargetToSeal, fallbacks: TargetToSeal[] = []): void {
  const { runId, event, blinding } = study;
  if (blinding.sealedTarget(runId)) return loadSealed(study);
  const sealed = sealTarget(input);
  const others = fallbacks.map((item) => sealTarget(item)).map(({ canonical, commitment }) => ({ canonical, commitment }));
  const record = blinding.seal(runId, {
    canonical: sealed.canonical,
    commitment: sealed.commitment,
    fallbacks: others,
    record: { caseId: input.caseId, metric: input.metric.name, unit: input.metric.unit, comparisonRule: sealed.target.comparisonRule },
  });
  event("target_sealed", "completed", "Paper target sealed: the reported value stays hidden until the experiment and review are locked", {
    caseId: input.caseId,
    commitment: sealed.commitment,
    metric: input.metric.name,
    sealedAt: record.at,
    ...(others.length ? { fallbackCommitments: others.map((item) => item.commitment) } : {}),
  });
  loadSealed(study);
}

/** Seals the Paper Analyst's own claims, the first one under study and the rest in rank order. */
export function sealFromClaims(study: Study, claims: OpenClaim[]): void {
  const [first, ...rest] = claims.map((claim) => ({
    caseId: null,
    caseVersion: null,
    paperSha256: study.input.paper.file.sha256,
    claimLocator: { page: claim.page, location: claim.location },
    metric: claim.metric,
    reportedValue: claim.reportedValue,
    tolerance: toleranceFor(claim).value,
  }));
  if (first) seal(study, first, rest);
}

export function agentsStarted(study: Study): void {
  const { runId, condition, event, blinding } = study;
  if (blinding.find(runId, "agents_started")) return;
  const conditionFacts = conditionRecord(condition, study.shown, study.shownSalt);
  ensurePhase(study, "agents_started", 0, {
    record: {
      blindRoles: ["repository_analyst", "reproduction_planner", "lab_engineer", "debugger", "independent_reviewer", "supervisor"],
      ...(isDefaultCondition(condition) ? {} : { condition: conditionFacts }),
    },
  });
  event(
    "agents_started",
    "started",
    condition.targetVisibility === "blind"
      ? "Blind agents start: none of them is told the paper's value"
      : `Agents start under the ${condition.targetVisibility.replaceAll("_", " ")} research condition`,
    isDefaultCondition(condition) ? {} : { condition: conditionFacts },
  );
}

/** The sealed value for withholding, when one is sealed. */
export function sealedView(study: Study): StudyContext["sealedForScan"] {
  return study.ctx.sealedForScan;
}

export function isSealed(study: Study): boolean {
  return study.blinding.sealedTarget(study.runId) !== null;
}

/** Any JSON with every form of the sealed value withheld (unchanged when nothing is sealed). */
export function withhold<T>(study: Study, json: T): T {
  const { sealedForScan } = study.ctx;
  return sealedForScan ? withholdSealedInJson(sealedForScan, json) : json;
}

/** A text carries the sealed value or the number the condition shows; a plan or adapter must carry neither. */
export function carriesTargetValue(study: Study, text: string): boolean {
  const sealed = sealedView(study);
  if (sealed && findSealed(sealed, text)) return true;
  return study.shown !== null && findValue(study.shown.value, study.shown.unit, text) !== null;
}

/** The observation of one execution round: everything the measurement depends on, and nothing about the target. */
export function buildObservation(study: Study, round: number, engineers: EngineerRecord[]): Observation {
  const { runId, ctx } = study;
  const contract = ctx.contract!;
  const environment = {
    labImageId: study.prepOut?.labImage?.imageId ?? null,
    labImageDigest: study.prepOut?.labImage?.digest ?? null,
    dependencyManifestSha256: study.prepOut?.dependencies?.manifestSha256 ?? null,
    platform: contract.environment.platform.containerPlatform,
  };
  return {
    schemaVersion: 1,
    runId,
    round,
    metric: { name: contract.metric.name, unit: contract.metric.unit, parser: contract.metricParser },
    planDigest: ctx.planDigest ?? "",
    repository: {
      url: contract.repository.url,
      commitSha: contract.repository.commitSha,
      manifestSha256: ctx.repository?.receipt.manifestSha256 ?? study.repoOut?.repository?.manifestSha256 ?? null,
      projectionSha256: ctx.projection?.sha256 ?? null,
    },
    environment: { ...environment, digest: environmentDigest(environment) },
    datasets: (study.prepOut?.datasets ?? []).map((item) => ({ name: item.name, sha256: item.sha256 })),
    engineers: engineers.map((item) => ({
      engineerAgentId: item.engineerAgentId,
      label: item.label,
      receiptId: item.official?.receiptId ?? null,
      exitCode: item.official?.exitCode ?? null,
      timedOut: item.official?.timedOut ?? false,
      stdoutSha256: item.official?.stdoutSha256 ?? null,
      stderrSha256: item.commands.find((command) => command.receiptId === item.official?.receiptId)?.stderrSha256 ?? null,
      artifacts: item.artifacts.map((artifact) => ({ path: artifact.path, sha256: artifact.sha256 })),
      metricOk: item.metric?.ok === true,
      metricSource: item.metric?.ok ? item.metric.source : null,
      rawValue: item.metric?.ok ? item.metric.value : null,
      observedValue: item.value,
      problem: item.metric && !item.metric.ok ? item.metric.reason : null,
      ...(item.repeats
        ? {
            repeats: item.repeats.map((repeat) => ({
              index: repeat.index,
              seed: repeat.seed,
              receiptId: repeat.receiptId,
              exitCode: repeat.exitCode,
              timedOut: repeat.timedOut,
              stdoutSha256: repeat.stdoutSha256,
              observedValue: repeat.value,
              problem: repeat.problem,
            })),
          }
        : {}),
    })),
  };
}

/**
 * The reveal: only after both locks, never on a cancelled or stopped study.
 * Code recomputes the commitment of the sealed payload and of the locked
 * observation; a mismatch is a typed integrity failure. Repeating it is a
 * no-op that verifies again.
 */
export function reveal(study: Study): void {
  const { runId, input, event, blinding } = study;
  if (!isSealed(study) || study.signal.aborted || input.signal.aborted) return;
  const already = blinding.find(runId, "target_revealed");
  const last = blinding.last(runId);
  if (!already && last?.phase !== "blind_review_locked") return;
  const row = blinding.sealedTarget(runId)!;
  const opened = revealTarget({ canonical: row.canonical, commitment: row.commitment });
  const observationRecord = blinding.find(runId, "observation_locked", last?.round);
  const observation = (observationRecord?.record as { observation?: Observation } | undefined)?.observation ?? null;
  const observationVerified =
    observation !== null && observationRecord !== null && lockObservation(observation).commitment === observationRecord.commitment;
  if (!observationVerified) throw new BlindingIntegrityError("the locked observation does not match its commitment");
  if (!already) {
    blinding.record(runId, "target_revealed", {
      round: last!.round,
      commitment: row.commitment,
      record: { canonical: row.canonical, recomputedCommitment: sha256Hex(row.canonical), verified: true, observationVerified },
    });
    event(
      "target_revealed",
      "completed",
      "Paper target revealed: its commitment was verified after the observation and blind review were locked",
      {
        commitment: row.commitment,
        verified: true,
        reportedValue: opened.reportedValue,
        tolerance: opened.tolerance,
        metric: opened.metric,
        claimLocator: opened.claimLocator,
      },
    );
  }
  study.revealed = opened;
}

export function recordComparison(study: Study, computed: StatusDecision): void {
  const { runId, event, blinding } = study;
  if (!study.revealed || blinding.find(runId, "deterministic_comparison")) return;
  const representative = computed.representative;
  const comparison =
    representative?.value !== null && representative?.value !== undefined
      ? compareRevealed(study.revealed, study.revealed.comparisonRule === INTERVAL_RULE ? runValues(representative) : representative.value)
      : null;
  const record = {
    comparison,
    computedStatus: computed.status,
    blindVerdicts: (study.reviewOut?.reviews ?? []).map((item) => item.review?.equivalence ?? item.status),
  };
  ensurePhase(study, "deterministic_comparison", blinding.last(runId)?.round ?? 0, { record });
  event(
    "deterministic_comparison",
    "completed",
    comparison
      ? `Code compared the locked observation with the revealed target: |${comparison.observed} − ${comparison.reported}| = ${comparison.absoluteDelta} (tolerance ${comparison.tolerance}${comparison.intervalHalfWidth ? `, 95% prediction interval ±${comparison.intervalHalfWidth} over ${comparison.observedValues?.length ?? 1} runs` : ""})`
      : "Code compared the evidence with the revealed target: no approved measurement to compare",
    record,
  );
}

export function recordFinalStatus(study: Study, { finalStatus, decision }: StudyConclusion): void {
  const { runId, event, blinding, blindingErrors } = study;
  if (!isSealed(study) || blinding.find(runId, "final_status")) return;
  try {
    ensurePhase(study, "final_status", blinding.last(runId)?.round ?? 0, {
      record: { status: finalStatus, sealed: !study.revealed, computedStatus: decision.status },
    });
    event(
      "final_status",
      "completed",
      study.revealed ? `Final status: ${finalStatus.replaceAll("_", " ")}` : "Final status recorded; the paper target stays sealed",
      {
        status: finalStatus,
        sealed: !study.revealed,
      },
    );
  } catch (error) {
    blindingErrors.push(errorText(error));
  }
}
