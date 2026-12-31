import { useCallback, useEffect, useRef, useState } from "react";

import { Badge } from "../components/Badge";
import { RESULTS } from "../components/live/Completion";
import { formatMetricValue } from "../components/live/format";
import type { PastStudiesPage, PastStudy } from "../lib/run-client";

const REFRESH_MS = 10_000;

function started(study: PastStudy): string {
  return new Date(study.startedAt).toLocaleString([], {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function took(study: PastStudy): string | null {
  if (!study.finishedAt) return null;
  const minutes = Math.round((Date.parse(study.finishedAt) - Date.parse(study.startedAt)) / 60_000);
  if (minutes < 1) return "under a minute";
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

function StudyRow({ study }: { study: PastStudy }) {
  const result =
    study.result === null ? null : (RESULTS[study.result] ?? { label: study.result.replaceAll("_", " "), tone: "neutral" as const });
  const duration = took(study);
  return (
    <li>
      <a className="study-row" href={`/?run=${encodeURIComponent(study.runId)}`}>
        <span className="study-paper">
          <strong>{study.title}</strong>
          <span className="muted small">{[study.arxivId ? `arXiv ${study.arxivId}` : null, study.claim].filter(Boolean).join(" · ")}</span>
        </span>
        <span className="study-verdict">
          {result ? <Badge tone={result.tone}>{result.label}</Badge> : <Badge tone="accent">Running</Badge>}
          {study.comparison ? (
            <span className="small">
              paper {formatMetricValue(study.comparison.paper, study.comparison.unit)}, ours{" "}
              {formatMetricValue(study.comparison.observed, study.comparison.unit)}
            </span>
          ) : null}
        </span>
        <span className="study-when muted small">
          <time dateTime={study.startedAt}>{started(study)}</time>
          {duration ? <span>took {duration}</span> : null}
        </span>
      </a>
    </li>
  );
}

/** Every study on this server, newest first, each a link to its own page. */
export function PastStudies({
  available,
  load,
}: {
  /** Null until the server has said whether it lists its studies. */
  available: boolean | null;
  load: (offset: number) => Promise<PastStudiesPage>;
}) {
  const [studies, setStudies] = useState<PastStudy[] | null>(null);
  const [more, setMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const latestLoad = useRef(load);
  latestLoad.current = load;
  const latestCount = useRef(0);
  latestCount.current = studies?.length ?? 0;

  const fetchPage = useCallback(async (offset: number) => {
    try {
      const page = await latestLoad.current(offset);
      const fresh = new Map(page.studies.map((study) => [study.runId, study]));
      setStudies((current) => {
        const known = (current ?? []).filter((study) => !fresh.has(study.runId));
        // Newest first whichever page arrived, so a refresh keeps the older pages already shown.
        return [...fresh.values(), ...known].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
      });
      // A refresh of the first page says nothing about what lies beyond the older pages already shown.
      if (offset > 0 || latestCount.current === 0) setMore(page.more);
      setError(null);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "The studies could not be loaded.");
    }
  }, []);
  useEffect(() => {
    if (available) void fetchPage(0);
  }, [available, fetchPage]);

  const running = studies?.some((study) => study.result === null) ?? false;
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => void fetchPage(0), REFRESH_MS);
    return () => clearInterval(timer);
  }, [running, fetchPage]);

  useEffect(() => {
    const before = document.title;
    document.title = "Past studies · DéjàML";
    return () => {
      document.title = before;
    };
  }, []);

  const older = async () => {
    setLoadingMore(true);
    await fetchPage(latestCount.current);
    setLoadingMore(false);
  };

  return (
    <section className="past-studies stack">
      <div className="row space-between">
        <h1>Past studies</h1>
        <a className="button" href="/#new-study">
          New study
        </a>
      </div>
      {available === false ? (
        <p className="muted">This server doesn't list its studies. Open a study with the address you saved when you started it.</p>
      ) : null}
      {error ? (
        <p className="error" role="alert">
          {error}{" "}
          <button className="button secondary small-button" type="button" onClick={() => void fetchPage(0)}>
            Try again
          </button>
        </p>
      ) : null}
      {available !== false && studies === null && !error ? <p className="muted">Loading…</p> : null}
      {studies?.length === 0 ? <p className="muted">No studies yet. The first one you run will show up here.</p> : null}
      {studies?.length ? (
        <ol className="study-list">
          {studies.map((study) => (
            <StudyRow key={study.runId} study={study} />
          ))}
        </ol>
      ) : null}
      {more ? (
        <div>
          <button className="button secondary" type="button" disabled={loadingMore} onClick={() => void older()}>
            {loadingMore ? "Loading…" : "Show older studies"}
          </button>
        </div>
      ) : null}
    </section>
  );
}
