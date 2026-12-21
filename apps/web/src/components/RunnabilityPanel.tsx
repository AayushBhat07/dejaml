import { Badge, type Tone } from "./Badge";
import type { RunnabilityReport } from "../lib/run-client";

const VERDICT: Record<RunnabilityReport["verdict"], { tone: Tone; label: string }> = {
  likely: { tone: "positive", label: "Likely to run" },
  uncertain: { tone: "warning", label: "Might run" },
  blocked: { tone: "negative", label: "Won't run" },
};

const STATUS: Record<RunnabilityReport["findings"][number]["status"], { tone: Tone; label: string }> = {
  ok: { tone: "positive", label: "OK" },
  warn: { tone: "warning", label: "Check" },
  block: { tone: "negative", label: "Blocks" },
};

/**
 * The free up-front check, shown before a study starts: a verdict and the
 * signals behind it (code language, GPU need, dataset, runtime). No model has
 * been called and nothing has run yet.
 */
export function RunnabilityPanel({
  report,
  checking,
  error,
  onRecheck,
}: {
  report: RunnabilityReport | null;
  checking: boolean;
  error: string | null;
  onRecheck?: () => void;
}) {
  return (
    <section className="runnability stack-tight" aria-label="Runnability check" data-testid="runnability">
      <div className="row runnability-head">
        <strong>Will it run?</strong>
        {checking ? <span className="muted small">Checking the paper and its code…</span> : null}
        {!checking && report ? (
          <span data-testid="runnability-verdict">
            <Badge tone={VERDICT[report.verdict].tone}>{VERDICT[report.verdict].label}</Badge>
          </span>
        ) : null}
        {!checking && onRecheck && (report || error) ? (
          <button className="button secondary" type="button" onClick={onRecheck}>
            Check again
          </button>
        ) : null}
      </div>
      {error && !checking ? (
        <p className="muted small" role="status">
          The check could not finish ({error}). You can still start; the server checks again.
        </p>
      ) : null}
      {report && !checking ? (
        <>
          <p className="small" data-testid="runnability-summary">
            {report.summary}
          </p>
          {report.repository ? (
            <p className="muted small mono">
              {report.repository.url.replace(/^https:\/\//u, "")} @ {report.repository.commitSha.slice(0, 12)}
              {report.repository.source === "form" ? " (from the repository field)" : " (linked in the paper)"}
            </p>
          ) : null}
          <ul className="runnability-findings">
            {report.findings.map((finding) => (
              <li key={finding.id} data-status={finding.status}>
                <Badge tone={STATUS[finding.status].tone}>{STATUS[finding.status].label}</Badge> <strong>{finding.label}:</strong>{" "}
                {finding.detail}
                {finding.evidence.length > 0 ? <span className="muted small"> ({finding.evidence.slice(0, 3).join("; ")})</span> : null}
              </li>
            ))}
          </ul>
          <p className="muted small">A free static check: no model was called and no code was run.</p>
        </>
      ) : null}
    </section>
  );
}
