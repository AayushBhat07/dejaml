import { num, record, str, strings } from "./payload";

/** The blinding protocol's phases, in the order the server emits them. */
export const BLINDING_PHASES = [
  { id: "target_sealed", label: "Paper target sealed" },
  { id: "agents_started", label: "Agents started" },
  { id: "execution_completed", label: "Execution completed" },
  { id: "observation_locked", label: "Observation locked" },
  { id: "blind_review_locked", label: "Blind review locked" },
  { id: "target_revealed", label: "Paper target revealed" },
  { id: "deterministic_comparison", label: "Deterministic comparison" },
  { id: "final_status", label: "Final status" },
] as const;

export type BlindingPhaseId = (typeof BLINDING_PHASES)[number]["id"];

const EQUIVALENCE_LABELS: Record<string, string> = {
  equivalent: "Equivalent",
  partially_equivalent: "Partially equivalent",
  not_equivalent: "Not equivalent",
  insufficient_evidence: "Insufficient evidence",
  // Recorded before the blinded review: kept readable.
  minor_deviations: "Minor deviations",
};

export function equivalenceLabel(value: string | null): string {
  return value === null ? "No verdict" : (EQUIVALENCE_LABELS[value] ?? value.replaceAll("_", " "));
}

export type Blinding = {
  /** Any blinding event arrived. */
  present: boolean;
  sealed: { caseId: string | null; commitment: string; metric: string | null; sealedAt: string | null } | null;
  phases: Array<{ id: BlindingPhaseId; label: string; state: "done" | "current" | "pending"; at: string | null }>;
  executions: Array<{ round: number; engineers: number | null; measured: number | null }>;
  /** The latest locked observation (one per execution round). */
  observation: {
    round: number | null;
    commitment: string | null;
    metric: { name: string; unit: string | null } | null;
    observed: Array<{ engineer: string; value: number | null; metricOk: boolean }>;
  } | null;
  /** The latest locked blind review: verdicts only, never a comparison. */
  blindReview: {
    round: number | null;
    commitment: string | null;
    verdicts: Array<{ engineer: string | null; equivalence: string | null }>;
  } | null;
  /** Only from `target_revealed`: the one place a paper value enters the view. */
  reveal: {
    commitment: string | null;
    verified: boolean;
    reportedValue: number | null;
    tolerance: number | null;
    metric: { name: string; unit: string | null } | null;
    claimLocator: { page: number | null; location: string | null } | null;
  } | null;
  comparison: {
    observed: number | null;
    reported: number | null;
    absoluteDelta: number | null;
    tolerance: number | null;
    withinTolerance: boolean | null;
    rule: string | null;
    computedStatus: string | null;
    blindVerdicts: string[];
  } | null;
  final: { status: string | null; sealed: boolean } | null;
};

export function newBlinding(): Blinding {
  return {
    present: false,
    sealed: null,
    phases: BLINDING_PHASES.map((phase) => ({ id: phase.id, label: phase.label, state: "pending", at: null })),
    executions: [],
    observation: null,
    blindReview: null,
    reveal: null,
    comparison: null,
    final: null,
  };
}

const metricOf = (value: unknown): { name: string; unit: string | null } | null => {
  const metric = record(value);
  const name = str(metric.name);
  return name ? { name, unit: str(metric.unit) } : null;
};

export function applyBlinding(blinding: Blinding, type: BlindingPhaseId, payload: Record<string, unknown>, at: string): void {
  blinding.present = true;
  const phase = blinding.phases.find((item) => item.id === type)!;
  phase.state = "done";
  phase.at = at;
  switch (type) {
    case "target_sealed":
      blinding.sealed = {
        caseId: str(payload.caseId),
        commitment: str(payload.commitment) ?? "",
        metric: str(payload.metric),
        sealedAt: str(payload.sealedAt) ?? at,
      };
      break;
    case "execution_completed":
      blinding.executions.push({
        round: num(payload.round) ?? blinding.executions.length + 1,
        engineers: num(payload.engineers),
        measured: num(payload.measured),
      });
      break;
    case "observation_locked":
      blinding.observation = {
        round: num(payload.round),
        commitment: str(payload.commitment),
        metric: metricOf(payload.metric),
        observed: (Array.isArray(payload.observed) ? payload.observed.map(record) : []).map((item) => ({
          engineer: str(item.engineer) ?? "engineer",
          value: num(item.value),
          metricOk: item.metricOk === true,
        })),
      };
      break;
    case "blind_review_locked":
      blinding.blindReview = {
        round: num(payload.round),
        commitment: str(payload.commitment),
        verdicts: (Array.isArray(payload.verdicts) ? payload.verdicts.map(record) : []).map((item) => ({
          engineer: str(item.engineer),
          equivalence: str(item.equivalence),
        })),
      };
      break;
    case "target_revealed": {
      const locator = record(payload.claimLocator);
      blinding.reveal = {
        commitment: str(payload.commitment),
        verified: payload.verified === true,
        reportedValue: num(payload.reportedValue),
        tolerance: num(payload.tolerance),
        metric: metricOf(payload.metric),
        claimLocator: Object.keys(locator).length ? { page: num(locator.page), location: str(locator.location) } : null,
      };
      break;
    }
    case "deterministic_comparison": {
      const comparison = payload.comparison && typeof payload.comparison === "object" ? record(payload.comparison) : null;
      blinding.comparison = {
        observed: comparison ? num(comparison.observed) : null,
        reported: comparison ? num(comparison.reported) : null,
        absoluteDelta: comparison ? num(comparison.absoluteDelta) : null,
        tolerance: comparison ? num(comparison.tolerance) : null,
        withinTolerance: comparison && typeof comparison.withinTolerance === "boolean" ? comparison.withinTolerance : null,
        rule: comparison ? str(comparison.rule) : null,
        computedStatus: str(payload.computedStatus),
        blindVerdicts: strings(payload.blindVerdicts),
      };
      break;
    }
    case "final_status":
      blinding.final = { status: str(payload.status), sealed: payload.sealed === true };
      break;
    default:
      break;
  }
}

/** Marks the next phase current while the study runs; a finished study has no current phase. */
export function finishBlinding(blinding: Blinding, ended: boolean): void {
  if (!blinding.present || ended) return;
  const lastDone = blinding.phases.map((phase) => phase.state).lastIndexOf("done");
  const next = blinding.phases[lastDone + 1];
  if (next) next.state = "current";
}
