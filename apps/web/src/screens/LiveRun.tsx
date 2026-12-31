import type { RunEvent } from "@dejaml/contracts";
import { useMemo, useState } from "react";

import { ResearchCampus } from "../components/campus/ResearchCampus";
import { LabView } from "../components/lab/LabView";
import { ActivityStream } from "../components/live/ActivityStream";
import { AgentRoster } from "../components/live/AgentRoster";
import { BlindingPanel } from "../components/live/BlindingPanel";
import { Completion, RESULTS } from "../components/live/Completion";
import { useNow } from "../components/live/format";
import { LabPanel } from "../components/live/LabPanel";
import { RunHeader } from "../components/live/RunHeader";
import type { EventLog } from "../lib/event-log";
import { campusModel } from "../lib/campus";
import { findingsFor } from "../lib/lab";
import { FINISHED, useFinishAlert } from "../lib/finish-alert";
import { analyzeRun } from "../lib/live-run";
import type { ConnectionState, ReportSummary, ReviewedCase, RunInfo, WorkingCopy } from "../lib/run-client";

/**
 * Older recordings (made before studies were blinded) carry their comparison in
 * a Result Verifier event instead of a server report. That event is the
 * recording's own end-of-study comparison, so it counts as revealed.
 */
function recordedSummary(events: readonly RunEvent[]): ReportSummary | null {
  const findings = findingsFor(events);
  if (!findings) return null;
  const { assessment } = findings;
  return {
    revealed: true,
    blinding: null,
    paperValue: assessment.paperValue,
    observedValue: assessment.observedValue,
    signedDifference: assessment.signedDifference,
    tolerance: assessment.tolerance,
    unit: findings.unit,
    verdict: assessment.verdict,
    checks: assessment.checks,
    hypotheses: assessment.discrepancyHypotheses,
    reviews: [],
  };
}

export type LiveRunLayout = "lab" | "campus" | "dashboard";

const LAYOUT_KEY = "dejaml.liveRunLayout";

const LAYOUTS: ReadonlyArray<{ id: LiveRunLayout; name: string }> = [
  { id: "lab", name: "Lab" },
  { id: "campus", name: "Campus" },
  { id: "dashboard", name: "Dashboard" },
];

/** The layout this browser last chose; the lab when nothing (or no storage) remembers one. */
function rememberedLayout(): LiveRunLayout {
  try {
    const saved = window.localStorage.getItem(LAYOUT_KEY);
    return LAYOUTS.find((item) => item.id === saved)?.id ?? "lab";
  } catch {
    return "lab";
  }
}

/**
 * The Live Run Dashboard: one persistent screen from the moment a study is
 * created until it ends. Earlier agents, evidence, and labs stay visible as
 * later stages begin; nothing is replaced when the study moves on.
 */
export function LiveRun({
  runId,
  log,
  connection,
  info = null,
  reviewedCases = [],
  report = null,
  workingCopy = null,
  replay = false,
  reportHref,
  onDownload,
  onCancel,
  onNewStudy,
  pastStudies = false,
  initialLayout,
}: {
  runId: string;
  log: EventLog;
  connection: ConnectionState;
  info?: RunInfo | null;
  reviewedCases?: readonly ReviewedCase[];
  report?: ReportSummary | null;
  workingCopy?: WorkingCopy | null;
  replay?: boolean;
  reportHref: string | null;
  onDownload: () => void;
  onCancel?: () => void;
  onNewStudy?: (() => void) | undefined;
  /** Offer the past studies page once this study has ended. */
  pastStudies?: boolean;
  initialLayout?: LiveRunLayout;
}) {
  const view = useMemo(() => analyzeRun(log.events), [log.events]);
  const legacy = useMemo(() => (view.native ? null : recordedSummary(log.events)), [view.native, log.events]);
  const summary = report ?? legacy;
  const campus = useMemo(() => campusModel(view, summary), [view, summary]);
  const [layout, setLayout] = useState<LiveRunLayout>(() => initialLayout ?? rememberedLayout());
  const chooseLayout = (next: LiveRunLayout) => {
    setLayout(next);
    try {
      window.localStorage.setItem(LAYOUT_KEY, next);
    } catch {
      // Storage is a convenience: without it the choice lasts for this page.
    }
  };
  const ended = view.finished || view.result !== null;
  const now = useNow(!ended);
  const [following, setFollowing] = useState(true);
  const [agentFilter, setAgentFilter] = useState<string | null>(null);
  const [chosenLab, setChosenLab] = useState<string | null>(null);
  const [highlight, setHighlight] = useState<string | null>(null);
  const [cancelRequested, setCancelRequested] = useState(false);

  const reviewed = reviewedCases.find((item) => item.caseId === view.caseId) ?? null;
  const fileName = info?.fileName ?? view.paperFileName;
  const title = reviewed?.paperTitle ?? info?.title ?? fileName ?? "New study";
  const finishedLabel = view.finished ? (RESULTS[view.result?.status ?? ""]?.label ?? FINISHED) : null;
  const alert = useFinishAlert({ title, result: finishedLabel, started: log.events.length > 0, enabled: !replay });
  const claim = view.claim;
  // The claim without its value: the paper's number is sealed and shown only in the Blinding panel after the reveal.
  const subtitle = claim
    ? `Claim under test: ${claim.method} on ${claim.dataset}${claim.split ? ` (${claim.split})` : ""}, ${claim.metric}${claim.unit ? ` (${claim.unit})` : ""}${view.caseId ? ` · reviewed case ${view.caseId}` : ""}`
    : fileName && fileName !== title
      ? fileName
      : null;

  const engineerWaiting = view.cards.find((card) => card.role === "lab_engineer" && card.placeholder)?.waitingReason;
  const labWaiting =
    engineerWaiting ?? "No lab yet. Labs are created after the plan is approved and the lab image and dependencies are prepared.";
  const cancel = onCancel
    ? () => {
        setCancelRequested(true);
        onCancel();
      }
    : undefined;
  const reviewers = view.cards.filter((card) => card.role === "independent_reviewer" && !card.placeholder);
  const showCompletion = ended || summary !== null;

  const completion = showCompletion ? (
    <Completion
      view={view}
      report={summary}
      workingCopy={workingCopy}
      reportHref={reportHref}
      onDownload={onDownload}
      onNewStudy={onNewStudy}
      reviewers={reviewers}
    />
  ) : null;

  return (
    <div className="live-run stack" data-mode={replay ? "replay" : "live"} data-last-sequence={log.lastSequence} data-testid="live-run">
      <RunHeader
        runId={runId}
        title={title}
        subtitle={subtitle}
        view={view}
        connection={replay ? "replay" : view.finished && connection === "closed" ? "complete" : connection}
        now={now}
        alert={replay ? null : alert}
        pastStudies={pastStudies}
        following={following}
        onToggleFollow={() => setFollowing((current) => !current)}
        onCancel={cancel}
        cancelling={cancelRequested || view.cancelling}
      />
      <div className="view-switch" role="group" aria-label="Layout">
        {LAYOUTS.map(({ id, name }) => (
          <button key={id} type="button" aria-pressed={layout === id} onClick={() => chooseLayout(id)}>
            {name}
          </button>
        ))}
      </div>
      {layout === "lab" ? (
        <LabView view={view} campus={campus} now={now}>
          {completion}
        </LabView>
      ) : null}
      {layout === "campus" ? <ResearchCampus model={campus} /> : null}
      {layout === "dashboard" && (view.native || view.blinding.present) ? (
        <BlindingPanel blinding={view.blinding} ended={ended} finalStatus={view.result?.status ?? null} />
      ) : null}
      {layout === "lab" ? null : completion}
      {layout === "dashboard" ? (
        <div className="dashboard-grid">
          <AgentRoster
            cards={view.cards}
            debuggerNote={view.debuggerNote}
            now={now}
            selectedKey={agentFilter}
            onSelect={(key) => setAgentFilter((current) => (current === key ? null : key))}
          />
          <ActivityStream
            items={view.stream}
            cards={view.cards}
            agentFilter={agentFilter}
            onAgentFilter={setAgentFilter}
            following={following}
            onFollowChange={setFollowing}
            onShowInLab={(labId, reference) => {
              setChosenLab(labId);
              setHighlight(reference);
            }}
          />
          <LabPanel
            labs={view.labs}
            now={now}
            selectedLabId={chosenLab}
            onSelectLab={(labId) => {
              setChosenLab(labId);
              setHighlight(null);
            }}
            droppedOutputLines={log.droppedOutputLines}
            highlight={highlight}
            preparation={view.preparation}
            waitingText={labWaiting}
            onCancel={cancel}
            cancellable={!ended && !cancelRequested && view.labs.some((lab) => lab.state !== "removed" && lab.state !== "cleanup_failed")}
          />
        </div>
      ) : null}
    </div>
  );
}
