import type { ClaimContract, ResultStatus, RunStatus, TerminalStudyStage } from "@dejaml/contracts";

import { acceptanceBound, type RunSpread, runSpread, SPREAD_CAP_TOLERANCES, spreadTooWide } from "./interval.js";
import type { ParsedMetric } from "./metric.js";
import type { Review, Submission } from "./roles.js";

/**
 * The final status, computed from evidence. Agents propose; this code
 * decides. A measurement counts only when the approved official command ran
 * and exited 0, code parsed the metric from that run, an Independent Reviewer
 * approved it, and the independent engineers agree.
 */

export type OfficialRun = {
  receiptId: string;
  argv: string[];
  cwd: string;
  exitCode: number | null;
  timedOut: boolean;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  stdoutSha256: string;
};

/** One repeat of the approved command, run by code after the engineer's measured run (#12). */
export type RepeatRun = {
  index: number;
  seed: number | null;
  receiptId: string;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  stdoutSha256: string;
  /** The parsed value in the paper's unit, or null when the repeat measured nothing. */
  value: number | null;
  problem: string | null;
};

export type EngineerOutcome = {
  engineerAgentId: string;
  label: string;
  agentStatus: string;
  agentReason: string | null;
  submission: Submission | null;
  official: OfficialRun | null;
  metric: ParsedMetric | null;
  /** The parsed value in the paper's unit. */
  value: number | null;
  review: Review | null;
  reviewerAgentId: string | null;
  dependencyRequest: { requirements: string[]; reason: string } | null;
  /** Repeats of the approved command (#12); absent when none were run. */
  repeats?: RepeatRun[];
  /** Why some or all repeats were left out (time budget), when they were. */
  repeatsSkipped?: string;
};

/** Every measured value of one engineer: the official run first, then each measured repeat. */
export function runValues(outcome: EngineerOutcome): number[] {
  if (outcome.value === null) return [];
  return [outcome.value, ...(outcome.repeats ?? []).flatMap((repeat) => (repeat.value === null ? [] : [repeat.value]))];
}

/** How many different runs stand behind a result: identical unseeded repeats show only that the command is deterministic. */
export function distinctRuns(outcome: EngineerOutcome, seeded: boolean): number {
  const values = runValues(outcome);
  return seeded || new Set(values).size > 1 ? values.length : Math.min(1, values.length);
}

export type StatusDecision = {
  status: ResultStatus;
  reasons: string[];
  consensus: Consensus | null;
  representative: EngineerOutcome | null;
  absoluteDifference: number | null;
  equivalence: "equivalent" | "minor_deviations" | null;
  /** The representative engineer's runs and their spread (#12); null before a comparison. */
  spread?: (RunSpread & { values: number[] }) | null;
};

/**
 * The revealed, verified target: the only source of the paper's value and tolerance for the decision.
 * `interval` is true for a schema 2 target (#12): the representative engineer's runs are compared by their
 * mean, within the tolerance or the 95% prediction interval, whichever is wider.
 */
export type RevealedComparison = { reportedValue: number; tolerance: number; interval?: boolean };

export function rejection(outcome: EngineerOutcome): string | null {
  if (!outcome.official)
    return `the approved command never ran (${outcome.agentStatus}${outcome.agentReason ? `: ${outcome.agentReason}` : ""})`;
  if (outcome.official.timedOut) return "the approved command timed out";
  if (outcome.official.exitCode !== 0) return `the approved command exited with ${String(outcome.official.exitCode)}`;
  if (!outcome.metric?.ok)
    return `the metric could not be parsed from the official run: ${outcome.metric && !outcome.metric.ok ? outcome.metric.reason : "not parsed"}`;
  if (outcome.value === null) return "the metric could not be converted to the paper's unit";
  if (!outcome.review) return "not reviewed";
  if (outcome.review.equivalence === "not_equivalent") return "the blind Reviewer judged it not equivalent to the approved method";
  if (outcome.review.equivalence === "insufficient_evidence") return "the blind Reviewer found the evidence insufficient";
  if (outcome.review.verdict !== "approve") return `rejected by the blind Reviewer: ${outcome.review.summary}`;
  return null;
}

export function decideStatus(input: {
  cancelled: boolean;
  /** An infrastructure fault that stopped the study (image, lab, storage). */
  failure: string | null;
  policyViolations: string[];
  /** Why the study stopped before measuring, when it did. */
  stopReasons: string[];
  contract: ClaimContract | null;
  /**
   * The paper's value and tolerance, from the revealed and verified sealed
   * target. Null until the reveal: a study that stopped before it never
   * compares, and is at most inconclusive.
   */
  revealed: RevealedComparison | null;
  adapter: boolean;
  /** The online workshop changed the paper's code, or only its data and packages: at most partially reproduced either way. */
  repaired?: "code" | "setup" | null;
  /** Where the authors' code does not do what the paper says (open studies). */
  codeDiffers?: string[];
  outcomes: EngineerOutcome[];
  engineersLaunched: number;
}): StatusDecision {
  const reasons: string[] = [];
  const empty = (status: ResultStatus): StatusDecision => ({
    status,
    reasons,
    consensus: null,
    representative: null,
    absoluteDifference: null,
    equivalence: null,
  });
  if (input.cancelled) {
    reasons.push("the study was cancelled before it finished");
    return empty("cancelled");
  }
  if (input.failure) {
    reasons.push(input.failure);
    return empty("failed");
  }
  if (input.policyViolations.length) {
    reasons.push(...input.policyViolations.map((item) => `policy: ${item}`));
    return empty("policy_blocked");
  }
  if (!input.contract) {
    reasons.push(...(input.stopReasons.length ? input.stopReasons : ["no approved claim contract"]));
    return empty("inconclusive");
  }
  const contract = input.contract;
  const approved = input.outcomes.filter((outcome) => {
    const why = rejection(outcome);
    if (why) reasons.push(`${outcome.label}: ${why}`);
    return why === null;
  });
  if (approved.length === 0) {
    reasons.push(...input.stopReasons);
    if (input.engineersLaunched === 0) reasons.push("no engineer ran the approved command");
    return empty("inconclusive");
  }
  if (!input.revealed) {
    reasons.push("the paper's target was not revealed, so no comparison was made");
    return empty("inconclusive");
  }
  const { reportedValue, tolerance } = input.revealed;
  const interval = input.revealed.interval === true;
  // Schema 2: each engineer stands for the mean of its runs, and engineers agree within the widest bound any of them earned.
  const spreads = new Map(approved.map((outcome) => [outcome.label, runSpread(interval ? runValues(outcome) : [outcome.value!])]));
  const agreement = Math.max(tolerance, ...[...spreads.values()].map((spread) => spread.halfWidth));
  for (const outcome of approved) {
    const failedRepeats = (outcome.repeats ?? []).filter((repeat) => repeat.value === null);
    if (interval && failedRepeats.length)
      reasons.push(
        `${outcome.label}: ${failedRepeats.length} of ${outcome.repeats!.length} repeat run(s) measured nothing (${failedRepeats.map((repeat) => repeat.problem ?? "not measured").join("; ")})`,
      );
  }
  const launched = Math.max(input.engineersLaunched, approved.length);
  const required = launched === 1 ? 1 : Math.floor(launched / 2) + 1;
  const consensus = findConsensus(
    approved.map((outcome) => ({ agentName: outcome.label, value: spreads.get(outcome.label)!.mean })),
    agreement,
    required,
  );
  if (consensus.status !== "agreed") {
    reasons.push(
      consensus.status === "disagreed"
        ? `independent engineers disagree (spread ${String(consensus.spread)} ${contract.metric.unit})`
        : `only ${approved.length} of ${launched} engineers produced an approved measurement; ${required} must agree`,
    );
    return { status: "inconclusive", reasons, consensus, representative: null, absoluteDifference: null, equivalence: null, spread: null };
  }
  const representative = approved.find((outcome) => outcome.label === consensus.representative)!;
  const spread = { ...spreads.get(representative.label)!, values: interval ? runValues(representative) : [representative.value!] };
  const group = approved.filter((outcome) => consensus.agreeing.includes(outcome.label));
  const rewritten = [...new Set(group.flatMap((outcome) => outcome.review?.rewrittenCode ?? []))];
  if (rewritten.length) reasons.push(`part of the authors' code was rewritten for this run: ${rewritten.join("; ")}`);
  const deviations =
    rewritten.length > 0 ||
    input.adapter ||
    Boolean(input.repaired) ||
    (input.codeDiffers?.length ?? 0) > 0 ||
    contract.environment.compatibilityConstraints.length > 0 ||
    group.some((outcome) => outcome.review?.equivalence !== "equivalent" || (outcome.submission?.deviations.length ?? 0) > 0);
  const equivalence = deviations ? "minor_deviations" : "equivalent";
  const measuredValue = interval ? spread.mean : representative.value!;
  const absoluteDifference = round(Math.abs(measuredValue - reportedValue));
  const bound = interval ? acceptanceBound(tolerance, spread) : tolerance;
  const described =
    interval && spread.std > 0
      ? `the mean of ${spread.n} runs, ${measuredValue} (runs ${spread.values.join(", ")}; 95% prediction interval ±${spread.halfWidth})`
      : `the measured value ${measuredValue}`;
  if (interval && spreadTooWide(tolerance, spread)) {
    reasons.push(
      `the method's run-to-run spread is too large to confirm the claim: ${described} is wider than ${SPREAD_CAP_TOLERANCES} × the tolerance ${tolerance}`,
    );
    return { status: "inconclusive", reasons, consensus, representative, absoluteDifference, equivalence, spread };
  }
  const usedInterval = interval && spread.halfWidth > tolerance;
  const boundText = usedInterval
    ? `prediction interval ±${spread.halfWidth}, wider than the tolerance ${tolerance}`
    : `tolerance ${tolerance}`;
  if (absoluteDifference > bound + 1e-9) {
    reasons.push(`${described} differs from the paper's ${reportedValue} by ${absoluteDifference} ${contract.metric.unit} (${boundText})`);
    reasons.push(...(input.codeDiffers ?? []));
    return { status: "not_reproduced", reasons, consensus, representative, absoluteDifference, equivalence, spread };
  }
  if (usedInterval) reasons.push(`${described} is within ${absoluteDifference} of the paper's ${reportedValue} (${boundText})`);
  if (deviations) {
    const why = [
      input.adapter ? "an adapter wraps the official code" : null,
      rewritten.length ? "part of the authors' code was rewritten" : null,
      input.repaired === "code" ? "the code was repaired in the online workshop" : null,
      input.repaired === "setup" ? "its data and packages were prepared in the online workshop" : null,
      ...(input.codeDiffers ?? []),
      contract.environment.compatibilityConstraints.length ? "compatibility constraints changed package versions" : null,
      group.some((outcome) => (outcome.submission?.deviations.length ?? 0) > 0) ? "the engineer declared deviations" : null,
      group.some((outcome) => outcome.review?.equivalence === "partially_equivalent")
        ? "the blind Reviewer judged it partially equivalent"
        : null,
    ].filter(Boolean);
    reasons.push(`the value matches within ${usedInterval ? "the prediction interval" : "tolerance"}, with deviations: ${why.join("; ")}`);
    return { status: "partially_reproduced", reasons, consensus, representative, absoluteDifference, equivalence, spread };
  }
  reasons.push(
    `the approved official command reproduced the paper's value within ${usedInterval ? "the prediction interval" : "tolerance"}, reviewed blind as methodologically equivalent`,
  );
  return { status: "reproduced", reasons, consensus, representative, absoluteDifference, equivalence, spread };
}

function round(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

/** The Supervisor may only make the outcome more cautious, and only in these ways. */
export const DOWNGRADES: Record<ResultStatus, readonly ResultStatus[]> = {
  reproduced: ["partially_reproduced", "inconclusive"],
  partially_reproduced: ["inconclusive"],
  not_reproduced: ["inconclusive"],
  inconclusive: [],
  policy_blocked: [],
  failed: [],
  cancelled: [],
};

export function applySupervisor(computed: ResultStatus, proposed: ResultStatus | null): { status: ResultStatus; overridden: boolean } {
  if (proposed && DOWNGRADES[computed].includes(proposed)) return { status: proposed, overridden: true };
  return { status: computed, overridden: false };
}

export function terminalStageFor(status: ResultStatus): TerminalStudyStage {
  switch (status) {
    case "reproduced":
    case "partially_reproduced":
    case "not_reproduced":
      return "completed";
    default:
      return status;
  }
}

export function runStatusFor(status: ResultStatus): Extract<RunStatus, "completed" | "inconclusive" | "failed" | "cancelled"> {
  switch (status) {
    case "reproduced":
    case "partially_reproduced":
    case "not_reproduced":
      return "completed";
    case "failed":
    case "cancelled":
      return status;
    default:
      return "inconclusive";
  }
}

type ReplicaValue = { agentName: string; value: number };

export type Consensus = {
  status: "agreed" | "disagreed" | "insufficient";
  /** Replicas whose values fall within the tolerance of each other. */
  agreeing: string[];
  values: ReplicaValue[];
  spread: number | null;
  tolerance: number;
  required: number;
  /** The replica whose value is the median of the agreeing group. */
  representative: string | null;
};

/**
 * Finds the largest group of replica values that lie within `tolerance` of
 * each other. At least `required` replicas must agree for a verdict.
 */
export function findConsensus(values: ReplicaValue[], tolerance: number, required: number): Consensus {
  const sorted = [...values].sort((left, right) => left.value - right.value);
  let best: ReplicaValue[] = [];
  for (let start = 0; start < sorted.length; start += 1) {
    let end = start;
    while (end + 1 < sorted.length && sorted[end + 1]!.value - sorted[start]!.value <= tolerance + 1e-9) end += 1;
    const group = sorted.slice(start, end + 1);
    if (group.length > best.length) best = group;
  }
  const spread = sorted.length > 0 ? sorted.at(-1)!.value - sorted[0]!.value : null;
  const agreed = best.length >= required;
  return {
    status: values.length < required ? "insufficient" : agreed ? "agreed" : "disagreed",
    agreeing: agreed ? best.map((item) => item.agentName) : [],
    values,
    spread: spread === null ? null : Math.round(spread * 1e6) / 1e6,
    tolerance,
    required,
    representative: agreed ? best[Math.floor((best.length - 1) / 2)]!.agentName : null,
  };
}
