import { Badge, type Tone } from "../Badge";
import { equivalenceLabel, type AgentCard, type CleanupSummary, type LabCard, type RunView } from "../../lib/live-run";
import type {
  ClaimSummary,
  CostTime,
  ReportSummary,
  RunSpreadSummary,
  SettingSummary,
  SideTestsSummary,
  WorkingCopy,
  WorkshopSummary,
} from "../../lib/run-client";
import { formatMetricValue } from "./format";

export const RESULTS: Record<string, { label: string; tone: Tone; explanation: string }> = {
  reproduced: {
    label: "Reproduced",
    tone: "positive",
    explanation: "Independent engineers agree, reviewers approved, and nothing in the method was changed.",
  },
  partially_reproduced: {
    label: "Partially reproduced",
    tone: "accent",
    explanation: "The number matches, with declared deviations such as newer library versions or a wrapper script.",
  },
  not_reproduced: {
    label: "Not reproduced",
    tone: "warning",
    explanation: "A faithful run was agreed and reviewed, and it lands outside the tolerance.",
  },
  inconclusive: { label: "Inconclusive", tone: "neutral", explanation: "The evidence does not support a verdict either way." },
  policy_blocked: {
    label: "Policy blocked",
    tone: "negative",
    explanation: "A safety policy stopped the study before it could measure the claim.",
  },
  failed: {
    label: "Failed",
    tone: "negative",
    explanation: "The study's infrastructure failed, so nothing about the paper was concluded.",
  },
  cancelled: { label: "Cancelled", tone: "neutral", explanation: "The study was cancelled; its agents and labs were stopped and removed." },
  // Older recordings decide with the Result Verifier's verdict.
  reproduced_within_tolerance: {
    label: "Reproduced within tolerance",
    tone: "positive",
    explanation: "The rerun landed within the case's tolerance of the published number.",
  },
  different_result: {
    label: "Different result",
    tone: "warning",
    explanation: "The rerun is comparable with the paper but lands outside the case's tolerance.",
  },
};

const REVIEW_VERDICTS: Record<string, { label: string; tone: Tone }> = {
  approve: { label: "Approved", tone: "positive" },
  reject: { label: "Rejected", tone: "negative" },
};

function Stat({ label, value, unit, testId }: { label: string; value: string; unit?: string; testId: string }) {
  return (
    <div className="stat">
      <span className="muted small">{label}</span>
      <span className="stat-value" data-testid={testId}>
        {value}
        {unit ? <span className="stat-unit"> {unit}</span> : null}
      </span>
    </div>
  );
}

function CleanupLine({ cleanup, labs }: { cleanup: CleanupSummary | null; labs: readonly LabCard[] }) {
  if (cleanup) {
    const items = [
      `${cleanup.labsRemoved} of ${cleanup.labsTotal} lab${cleanup.labsTotal === 1 ? "" : "s"} verified absent`,
      cleanup.dependenciesRemoved === null ? null : cleanup.dependenciesRemoved ? "prepared wheels removed" : "prepared wheels NOT removed",
      cleanup.datasetsRemoved === null ? null : cleanup.datasetsRemoved ? "datasets removed" : "datasets NOT removed",
      cleanup.workDirRemoved === null ? null : cleanup.workDirRemoved ? "work directory removed" : "work directory NOT removed",
      cleanup.leftovers > 0 ? `${cleanup.leftovers} leftover container(s) or network(s)` : "no leftover containers or networks",
      cleanup.liveAgents > 0 ? `${cleanup.liveAgents} agent(s) still running` : "no agent still running",
    ].filter((item): item is string => item !== null);
    return (
      <div className="stack-tight" data-testid="cleanup-verification">
        <p className="small">
          <Badge tone={cleanup.verified ? "positive" : "negative"}>{cleanup.verified ? "Cleanup verified" : "Cleanup not verified"}</Badge>{" "}
          {cleanup.summary}
        </p>
        <ul className="scope-list small">
          {items.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
      </div>
    );
  }
  const cleaned = labs.filter((lab) => lab.cleanup);
  if (cleaned.length === 0) return <Badge tone="neutral">Cleanup pending</Badge>;
  const clean = cleaned.every((lab) => lab.cleanup?.clean);
  return (
    <p className="small" data-testid="cleanup-verification">
      <Badge tone={clean ? "positive" : "negative"}>{clean ? "Lab removed" : "Cleanup failed"}</Badge> {cleaned.at(-1)?.cleanup?.summary}
    </p>
  );
}

function duration(ms: number | null): string {
  if (ms === null) return "–";
  if (ms < 60_000) return `${Math.round(ms / 1000)} s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return minutes < 60 ? `${minutes} min ${seconds} s` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

function dollars(value: number | null): string {
  if (value === null) return "unknown";
  return value < 0.01 && value > 0 ? "< $0.01" : `$${value.toFixed(2)}`;
}

/** What the study cost and how long it took (#16). */
function CostTimeBlock({ costTime }: { costTime: CostTime }) {
  return (
    <div className="stack-tight" data-testid="cost-time">
      <h3 className="lab-subhead">Cost and time</h3>
      <div className="comparison">
        <Stat label="Total time" value={duration(costTime.wallMs)} testId="cost-wall" />
        <Stat label="Lab time" value={duration(costTime.labMs)} testId="cost-lab" />
        <Stat label="Model cost" value={dollars(costTime.costUsd)} testId="cost-usd" />
        <Stat
          label="Tokens in / out"
          value={`${costTime.inputTokens.toLocaleString("en-US")} / ${costTime.outputTokens.toLocaleString("en-US")}`}
          testId="cost-tokens"
        />
        <Stat label="Model calls" value={String(costTime.modelCalls)} testId="cost-calls" />
      </div>
      {costTime.unpricedAgents.length ? (
        <p className="muted small" data-testid="cost-unpriced">
          Price unknown for {costTime.unpricedAgents.join(", ")}
          {costTime.costUsd === null ? "." : "; the cost above leaves them out."}
        </p>
      ) : null}
    </div>
  );
}

const REPAIR_KINDS: Record<string, string> = {
  dependency: "Package version",
  path: "File path",
  outdated_api: "Outdated library call",
  gpu_to_cpu: "GPU to CPU",
  data_location: "Data location",
  output: "Saving the metric",
  seed_option: "Seed option",
};

function megabytes(bytes: number): string {
  return bytes < 1_048_576 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1_048_576).toFixed(1)} MB`;
}

/** What the online workshop changed, downloaded and reached before the offline run (6.14). */
function WorkshopBlock({ workshop, measured }: { workshop: WorkshopSummary; measured: boolean }) {
  const frozen = workshop.outcome === "frozen";
  return (
    <div className="stack-tight" data-testid="workshop">
      <h3 className="lab-subhead">Online workshop</h3>
      <p className="small">
        <Badge tone={frozen ? "accent" : "warning"}>
          {!frozen ? "Could not be repaired" : measured ? "Repaired, then run offline" : "Repaired, but not measured"}
        </Badge>{" "}
        {frozen ? workshop.summary : workshop.reasons.join("; ")}
      </p>
      {frozen ? (
        <>
          <p className="muted small">
            {workshop.packages} packages, {workshop.dataFiles} data file{workshop.dataFiles === 1 ? "" : "s"}
            {workshop.dataFiles ? ` (${megabytes(workshop.dataBytes)})` : ""}, all fixed by hash{measured ? " before the measured run" : ""}
            .
          </p>
          {workshop.changes.length ? (
            <ul className="scope-list small" data-testid="workshop-changes">
              {workshop.changes.map((change) => (
                <li key={change.path}>
                  <span className="mono">{change.path}</span> · {REPAIR_KINDS[change.kind] ?? change.kind}: {change.what}{" "}
                  <span className="muted">({change.why})</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="small">No file of the paper&apos;s code was changed.</p>
          )}
          {workshop.dataSources?.length ? (
            <ul className="scope-list small" data-testid="workshop-data-sources">
              {workshop.dataSources.map((item) => (
                <li key={`${item.name} ${item.source}`}>
                  Data: {item.name} from {item.source}
                  {item.sameAsPaper ? "" : ", not the source the paper names"}. It has {item.shape}
                  {item.paperShape
                    ? `; the paper says ${item.paperShape}${item.shapeMatches === false ? ", which does not match" : ""}.`
                    : "; the paper gives no size."}
                </li>
              ))}
            </ul>
          ) : null}
          {workshop.modelFiles.length ? (
            <p className="small">Files that look like trained models: {workshop.modelFiles.join(", ")}</p>
          ) : null}
          {workshop.diff ? (
            <details className="small">
              <summary>Every code change</summary>
              <pre className="mono" style={{ overflow: "auto", maxHeight: "24rem" }}>
                {workshop.diff}
              </pre>
            </details>
          ) : null}
        </>
      ) : null}
      {workshop.scripts?.length ? (
        <details className="small" data-testid="workshop-scripts">
          <summary>Every script it ran</summary>
          <pre className="mono" style={{ overflow: "auto", maxHeight: "24rem" }}>
            {workshop.scripts
              .map((item, index) => `# ${index + 1}. ${item.purpose} (exit ${String(item.exitCode)})\n${item.script}`)
              .join("\n\n")}
          </pre>
        </details>
      ) : null}
      {workshop.earlier ? (
        <details className="small" data-testid="workshop-earlier">
          <summary>
            This was its second try. The first{" "}
            {workshop.earlier.measured.length ? `measured ${workshop.earlier.measured.join(", ")} and ` : ""}
            was not accepted.
          </summary>
          <p>{workshop.earlier.reason}</p>
          {workshop.earlier.summary ? <p className="muted">{workshop.earlier.summary}</p> : null}
          {workshop.earlier.diff ? (
            <pre className="mono" style={{ overflow: "auto", maxHeight: "24rem" }}>
              {workshop.earlier.diff}
            </pre>
          ) : null}
        </details>
      ) : null}
      {workshop.sites.length ? (
        <details className="small">
          <summary>Sites it reached</summary>
          <ul className="scope-list">
            {workshop.sites.map((site) => (
              <li key={`${site.host}-${String(site.allowed)}`}>
                <span className="mono">{site.host}</span> {site.allowed ? megabytes(site.bytesDown) : "refused"}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </div>
  );
}

const SETTING_STATES = {
  differs: { label: "Differs", tone: "warning" },
  matches: { label: "Matches", tone: "positive" },
  not_found: { label: "Not found", tone: "neutral" },
} as const satisfies Record<SettingSummary["status"], { label: string; tone: Tone }>;

const CLAIM_STATES: Record<ClaimSummary["state"], { label: string; tone: Tone }> = {
  tested: { label: "Tested", tone: "accent" },
  could_not_run: { label: "Could not run", tone: "warning" },
  not_tried: { label: "Not tried", tone: "neutral" },
};

/** The claims an open study could test, and why it moved past any of them (6.21). */
function ClaimsBlock({ claims }: { claims: ClaimSummary[] }) {
  return (
    <div className="stack-tight" data-testid="claims">
      <h3 className="lab-subhead">Claims from this paper</h3>
      <p className="small">
        The next claim is tried only when the one before could not run at all.{" "}
        <span className="muted">All were sealed at the start, and a claim that ran is never replaced.</span>
      </p>
      <ol className="scope-list small">
        {claims.map((item, index) => (
          <li key={index}>
            <Badge tone={CLAIM_STATES[item.state].tone}>{CLAIM_STATES[item.state].label}</Badge> {item.method} on {item.dataset},{" "}
            {item.metric}
            {item.state === "could_not_run"
              ? item.reasons.map((reason) => (
                  <div key={reason} className="muted">
                    {reason}
                  </div>
                ))
              : null}
          </li>
        ))}
      </ol>
    </div>
  );
}

/** What the paper says next to what its code does, differences first (6.16). */
function SettingsBlock({ settings }: { settings: SettingSummary[] }) {
  const count = (status: SettingSummary["status"]) => settings.filter((item) => item.status === status).length;
  const differs = count("differs");
  const order = Object.keys(SETTING_STATES);
  return (
    <div className="stack-tight" data-testid="paper-code">
      <h3 className="lab-subhead">Paper compared with its code</h3>
      <p className="small">
        {differs
          ? `The code does not do what the paper says in ${differs} of ${settings.length} settings.`
          : `No difference was found in ${settings.length} setting${settings.length === 1 ? "" : "s"}.`}{" "}
        {count("not_found") ? `${count("not_found")} could not be found in the code. ` : ""}
        <span className="muted">Compared before the run, without knowing the result.</span>
      </p>
      <ul className="scope-list small">
        {[...settings]
          .sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status))
          .map((item) => (
            <li key={item.id}>
              <Badge tone={SETTING_STATES[item.status].tone}>{SETTING_STATES[item.status].label}</Badge> {item.statement}
              {item.page ? <span className="muted"> (page {item.page})</span> : null}
              <div className="muted">
                {item.path ? (
                  <span className="mono">
                    {item.path}
                    {item.line ? `:${item.line}` : ""}
                  </span>
                ) : null}{" "}
                {item.note}
              </div>
              {item.status === "differs" && item.excerpt ? (
                <pre className="mono" style={{ overflow: "auto" }}>
                  {item.excerpt}
                </pre>
              ) : null}
            </li>
          ))}
      </ul>
    </div>
  );
}

/** One rerun per listed difference, each with only that difference changed; the result above stays (6.16). */
function SideTestsBlock({ sideTests }: { sideTests: SideTestsSummary }) {
  const { tests, untested, skipped } = sideTests;
  const explained = tests.filter((item) => item.withinTolerance).length;
  return (
    <div className="stack-tight" data-testid="side-tests">
      <h3 className="lab-subhead">Side tests: is a difference the reason?</h3>
      <p className="small">
        {skipped
          ? `No side test ran: ${skipped}.`
          : explained
            ? `Following the paper in one setting brings the number within tolerance in ${explained} of ${tests.length} side test${tests.length === 1 ? "" : "s"}, which points to the reason for the gap.`
            : "No single difference that was tested explains the gap."}{" "}
        <span className="muted">Each is one offline run with one setting changed. They do not change the result.</span>
      </p>
      <ul className="scope-list small">
        {tests.map((item) => (
          <li key={item.id}>
            <Badge tone={item.value === null ? "neutral" : item.withinTolerance ? "positive" : "warning"}>
              {item.value === null ? "No number" : item.withinTolerance ? "Within tolerance" : "Still outside"}
            </Badge>{" "}
            {item.value === null ? null : <strong>{item.value} </strong>}
            {item.statement}
            <div className="muted">{item.problem ? `${item.why} (${item.problem})` : item.why}</div>
            {item.change ? (
              <pre className="mono" style={{ overflow: "auto" }}>
                {item.change}
              </pre>
            ) : null}
          </li>
        ))}
      </ul>
      {!skipped && untested.length ? <p className="muted small">Not tested: {untested.join("; ")}.</p> : null}
    </div>
  );
}

/** The official command's runs as dots, with the 95% prediction interval around their mean and the paper's value once revealed (#12). */
function RunsBlock({ runs, paperValue, unit }: { runs: RunSpreadSummary; paperValue: number | null; unit: string | null }) {
  const mean = runs.mean ?? runs.values[0]!;
  const half = runs.halfWidth ?? 0;
  const points = [...runs.values, mean - half, mean + half, ...(paperValue === null ? [] : [paperValue])];
  const low = Math.min(...points);
  const high = Math.max(...points);
  const pad = (high - low || Math.abs(mean) || 1) * 0.1;
  const x = (value: number): number => 10 + ((value - (low - pad)) / (high - low + 2 * pad)) * 280;
  return (
    <div className="stack-tight" data-testid="run-spread">
      <h3 className="lab-subhead">
        {runs.values.length === 1 ? "One run of the approved command" : `${runs.values.length} runs of the approved command`}
      </h3>
      {runs.failed ? (
        <p className="small" data-testid="run-failed">
          {runs.failed === 1 ? "1 repeat run" : `${runs.failed} repeat runs`} failed and gave no number, so how much the result varies is{" "}
          {runs.values.length === 1 ? "unknown" : "less certain"}.
        </p>
      ) : null}
      <svg viewBox="0 0 300 40" width="100%" height="40" role="img" aria-label="Runs, their 95% prediction interval and the paper's value">
        {half > 0 ? (
          <rect
            x={x(mean - half)}
            y={12}
            width={x(mean + half) - x(mean - half)}
            height={16}
            rx={3}
            fill="currentColor"
            opacity={0.12}
            data-testid="run-interval"
          />
        ) : null}
        <line x1={10} x2={290} y1={20} y2={20} stroke="currentColor" opacity={0.3} />
        {runs.values.map((value, index) => (
          <circle key={`${index}-${value}`} cx={x(value)} cy={20} r={4} fill="currentColor" data-testid="run-dot" />
        ))}
        {paperValue !== null ? (
          <line
            x1={x(paperValue)}
            x2={x(paperValue)}
            y1={6}
            y2={34}
            stroke="currentColor"
            strokeWidth={2}
            strokeDasharray="3 2"
            data-testid="run-paper"
          />
        ) : null}
      </svg>
      <p className="muted small" data-testid="run-spread-text">
        {runs.values.map((value) => formatMetricValue(value, unit)).join(", ")}
        {runs.values.length > 1 ? ` · mean ${formatMetricValue(mean, unit)}` : ""}
        {half > 0
          ? ` · 95% prediction interval ±${formatMetricValue(half, null)}`
          : runs.values.length > 1
            ? " · no spread between runs"
            : ""}
        {paperValue !== null ? ` · dashed line: the paper's ${formatMetricValue(paperValue, unit)}` : ""}
      </p>
    </div>
  );
}

export function Completion({
  view,
  report,
  workingCopy = null,
  reportHref,
  onDownload,
  onNewStudy,
  reviewers,
}: {
  view: RunView;
  report: ReportSummary | null;
  workingCopy?: WorkingCopy | null;
  reportHref: string | null;
  onDownload: () => void;
  onNewStudy?: (() => void) | undefined;
  reviewers: readonly AgentCard[];
}) {
  const statusKey = view.result?.status ?? report?.verdict ?? view.verdict ?? null;
  const result = statusKey
    ? (RESULTS[statusKey] ?? { label: statusKey.replaceAll("_", " "), tone: "neutral" as Tone, explanation: "" })
    : null;
  const { reveal, comparison, observation } = view.blinding;
  // The paper value comes only from the reveal event, or from a report that says the target was revealed.
  const revealedReport = report?.revealed === true ? report : null;
  const unit = reveal?.metric?.unit ?? report?.unit ?? observation?.metric?.unit ?? (view.claim?.unit || null);
  const paperValue = reveal?.reportedValue ?? revealedReport?.paperValue ?? null;
  const lockedObserved = observation?.observed.find((item) => item.value !== null)?.value ?? null;
  const observed = report?.observedValue ?? comparison?.observed ?? lockedObserved;
  const delta =
    paperValue === null
      ? null
      : (revealedReport?.signedDifference ?? (observed !== null ? Math.round((observed - paperValue) * 1e6) / 1e6 : null));
  const tolerance = reveal?.tolerance ?? revealedReport?.tolerance ?? null;
  const sealed = paperValue === null && view.blinding.sealed !== null;
  // The server lists its reasons here too; only an explanation that adds something is a hypothesis.
  const hypotheses = (report?.hypotheses ?? []).filter((text) => !view.result?.reasons.includes(text));
  const unitWord = unit === "percent" ? "points" : "";
  return (
    <section className="card completion stack" aria-labelledby="completion-title" data-result={statusKey ?? "pending"}>
      <div className="row space-between">
        <div className="row-tight">
          <h2 id="completion-title">Result</h2>
          {result ? <Badge tone={result.tone}>{result.label}</Badge> : <Badge>Deciding…</Badge>}
        </div>
        <div className="row-tight">
          {onNewStudy ? (
            <button className="button secondary" type="button" onClick={onNewStudy}>
              New study
            </button>
          ) : null}
          {reportHref ? (
            <a className="button secondary" href={reportHref} download>
              Download report
            </a>
          ) : (
            <button className="button secondary" type="button" onClick={onDownload}>
              Download report
            </button>
          )}
          {workingCopy ? (
            <a className="button secondary" href={workingCopy.url} download>
              Download working copy
            </a>
          ) : null}
        </div>
      </div>
      {result?.explanation ? <p className="muted small">{result.explanation}</p> : null}
      {workingCopy ? (
        <p className="muted small" data-testid="working-copy">
          The working copy ({megabytes(workingCopy.bytes)} zip) has the authors&apos; code, the data, every fix and the exact packages. With
          Docker, one command runs it on your computer.
        </p>
      ) : null}
      <div className="comparison">
        <Stat label="Paper reports" value={sealed ? "Sealed" : formatMetricValue(paperValue, unit)} testId="paper-value" />
        <Stat label="We observed" value={formatMetricValue(observed, unit)} testId="observed-value" />
        <Stat
          label="Difference"
          value={delta === null ? "–" : `${delta > 0 ? "+" : ""}${Number(delta.toPrecision(3))}`}
          unit={delta === null ? "" : unitWord}
          testId="delta-value"
        />
        <Stat
          label="Tolerance"
          value={tolerance === null ? "–" : `±${tolerance}`}
          unit={tolerance ? unitWord : ""}
          testId="tolerance-value"
        />
      </div>
      {report?.toleranceNote && !sealed ? (
        <p className="muted small" data-testid="tolerance-note">
          Tolerance: {report.toleranceNote}.
        </p>
      ) : null}
      {report?.runs ? <RunsBlock runs={report.runs} paperValue={sealed ? null : paperValue} unit={unit} /> : null}
      {report?.claims ? <ClaimsBlock claims={report.claims} /> : null}
      {report?.settings ? <SettingsBlock settings={report.settings} /> : null}
      {report?.sideTests && !sealed ? <SideTestsBlock sideTests={report.sideTests} /> : null}
      {report?.workshop ? <WorkshopBlock workshop={report.workshop} measured={Boolean(report.runs)} /> : null}
      {report?.costTime ? <CostTimeBlock costTime={report.costTime} /> : null}
      {!report && view.native ? (
        <p className="muted small">The measured value and its comparison are read from the server's report once the study finishes.</p>
      ) : null}
      {view.result?.reasons.length ? (
        <div className="stack-tight">
          <h3 className="lab-subhead">Why this status</h3>
          <ul className="scope-list small" data-testid="result-reasons">
            {view.result.reasons.map((reason) => (
              <li key={reason}>{reason}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {report?.rewrittenCode?.length ? (
        <div className="stack-tight" data-testid="rewritten-code">
          <h3 className="lab-subhead">Part of the authors' code was rewritten</h3>
          <p className="small">This number does not come only from the authors' own code. An agent rewrote:</p>
          <ul className="scope-list small">
            {report.rewrittenCode.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </div>
      ) : null}
      <div className="completion-grid">
        <div className="stack-tight">
          <h3 className="lab-subhead">Independent Reviewer verdicts</h3>
          {report?.reviews.length ? (
            <ul className="review-list small" data-testid="review-verdicts">
              {report.reviews.map((review) => {
                const verdict = REVIEW_VERDICTS[review.verdict] ?? { label: review.verdict, tone: "neutral" as Tone };
                return (
                  <li key={review.engineer}>
                    <span className="mono">{review.engineer}</span> <Badge tone={verdict.tone}>{verdict.label}</Badge>
                    {review.equivalence ? (
                      <span className="muted" data-testid="review-equivalence">
                        {" "}
                        · {equivalenceLabel(review.equivalence)}
                      </span>
                    ) : null}
                    {review.summary ? <p className="muted">{review.summary}</p> : null}
                    {review.concerns.length ? (
                      <ul className="scope-list">
                        {review.concerns.map((concern) => (
                          <li key={concern}>{concern}</li>
                        ))}
                      </ul>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          ) : reviewers.length ? (
            <ul className="review-list small" data-testid="review-verdicts">
              {reviewers.map((card) => (
                <li key={card.key}>
                  <span className="mono">{card.label ?? card.role}</span>{" "}
                  <Badge tone={card.status === "done" ? "positive" : card.status === "failed" ? "negative" : "neutral"}>
                    {card.status === "done" ? "Review submitted" : card.status}
                  </Badge>
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted small">No Independent Reviewer ran in this study.</p>
          )}
        </div>
        <div className="stack-tight">
          <h3 className="lab-subhead">Cleanup</h3>
          <CleanupLine cleanup={view.cleanup} labs={view.labs} />
        </div>
      </div>
      {report?.checks.length ? (
        <div className="stack-tight">
          <h3 className="lab-subhead">Comparability checks</h3>
          <ul className="checks">
            {report.checks.map((check) => (
              <li key={check.name} data-passed={check.passed}>
                <span className="check-mark" aria-label={check.passed ? "passed" : "not met"}>
                  {check.passed ? "✓" : "!"}
                </span>
                <span className="small">{check.explanation}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {hypotheses.length ? (
        <div className="stack-tight">
          <h3 className="lab-subhead">Why the numbers may differ</h3>
          <ul className="hypotheses small">
            {hypotheses.map((text) => (
              <li key={text}>
                <Badge>Hypothesis</Badge> {text.replace(/^Hypothesis:\s*/u, "")}
              </li>
            ))}
          </ul>
          <p className="muted small">These are untested explanations, not conclusions.</p>
        </div>
      ) : null}
    </section>
  );
}
