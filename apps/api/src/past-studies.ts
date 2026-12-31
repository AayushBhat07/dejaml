import type { RunEvent } from "@dejaml/contracts";
import type { RunSnapshot, RunStore } from "@dejaml/run-store";

/** One line of the past studies page. Values appear only after the study's own reveal. */
export type PastStudy = {
  runId: string;
  /** The paper's title when it is known (arXiv link or reviewed case), else the uploaded file's name. */
  title: string;
  arxivId: string | null;
  claim: string | null;
  startedAt: string;
  /** Null while the study is still going. */
  finishedAt: string | null;
  /** The verdict, or how the study ended without one; null while it is still going. */
  result: string | null;
  comparison: { paper: number; observed: number; unit: string | null } | null;
};

const record = (value: unknown): Record<string, unknown> => (value && typeof value === "object" ? (value as Record<string, unknown>) : {});
const text = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);
const num = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);

const FACT_EVENTS = ["reviewed_target", "target_revealed", "deterministic_comparison", "study_result", "run_finished"];
/** Only these verdicts rest on an accepted measurement; a rejected number is not shown as a result. */
const MEASURED = new Set(["reproduced", "partially_reproduced", "not_reproduced"]);

/** The title of a reviewed case's paper, by case ID. */
type CaseTitle = (caseId: string) => string | undefined;

export function summarizeStudy(run: RunSnapshot, finished: boolean, facts: readonly RunEvent[], caseTitle: CaseTitle): PastStudy {
  const payload = (type: string): Record<string, unknown> => record(facts.findLast((event) => event.type === type)?.publicPayload);
  const reviewed = payload("reviewed_target");
  const claim = record(reviewed.claim);
  const revealed = payload("target_revealed");
  const metric = record(revealed.metric);
  const comparison = record(payload("deterministic_comparison").comparison);
  const result = finished ? (text(payload("study_result").status) ?? text(payload("run_finished").verdict) ?? run.status) : null;
  const paper = num(comparison.reported);
  const observed = num(comparison.observed);
  const metricName = text(record(claim.metric).name) ?? text(metric.name);
  return {
    runId: run.id,
    title: text(run.input.title) ?? caseTitle(text(reviewed.caseId) ?? "") ?? text(run.input.fileName) ?? "Untitled paper",
    arxivId: text(run.input.arxivId),
    claim: [metricName, text(claim.dataset)].filter(Boolean).join(" on ") || null,
    startedAt: run.createdAt,
    finishedAt: finished ? run.updatedAt : null,
    result,
    comparison:
      result && MEASURED.has(result) && revealed.verified === true && paper !== null && observed !== null
        ? { paper, observed, unit: text(metric.unit) }
        : null,
  };
}

/** A page of studies, newest first. */
export function listPastStudies(
  store: RunStore,
  offset: number,
  limit: number,
  caseTitle: CaseTitle,
): { studies: PastStudy[]; more: boolean } {
  const runs = store.listRuns({ offset, limit: limit + 1 });
  return {
    studies: runs
      .slice(0, limit)
      .map((run) => summarizeStudy(run, store.isTerminal(run.id), store.listEventsOfTypes(run.id, FACT_EVENTS), caseTitle)),
    more: runs.length > limit,
  };
}
