import { RunEventSchema, type RunEvent } from "@dejaml/contracts";

import recordedRun from "../../../../fixtures/events/urban-land-cover-success.json";
import recordedRunMeta from "../../../../fixtures/events/urban-land-cover-success.meta.json";

export type RunHandle = { runId: string };

/**
 * The model the agents use for one study: a provider and model the server
 * offers. Keys live only in the server's environment; the browser never sends one.
 */
export type ModelSettings = { providerId: string; model: string };

export type StudyOptions = {
  model?: ModelSettings;
  /** A GitHub repository to use when the paper does not link one. */
  repositoryUrl?: string;
  /**
   * A reviewed case on this server, by id only. The server holds the case's
   * claim, repository, and policy; the browser never sends a command, an
   * expected value, or any other part of a case.
   */
  reviewedCaseId?: string;
};

/** A provider the server's administrator configured with a server-held key. */
export type ProviderOption = { id: string; label: string; models: string[] };

/**
 * A reviewed case as the server publishes it: which paper and claim it covers
 * and whether it can run. Never the paper's reported value (it is sealed until
 * the run's observation and blind review are locked), its page or location, an
 * observed value, a tolerance, a command, or any policy detail.
 */
export type ReviewedCase = {
  caseId: string;
  title: string;
  paperTitle: string;
  /** SHA-256 of the exact PDF the case was reviewed against. */
  paperSha256: string;
  claim: {
    method: string;
    dataset: string;
    split: string;
    metric: { name: string; unit: "fraction" | "percent" | "score" };
  };
  repository: { url: string; commitSha: string };
  available: boolean;
};

export type ServerConfig = {
  providers: ProviderOption[];
  reviewedCases?: ReviewedCase[];
  /** The server offers the free up-front runnability check (and refuses open studies it says won't run). */
  runnabilityCheck?: boolean;
  /** The server fetches papers from arXiv links. */
  arxivLinks?: boolean;
  /** The server lists its studies (off on shared servers, which have no accounts). */
  pastStudies?: boolean;
};

/** One signal from the up-front runnability check. */
export type RunnabilityFinding = {
  id: string;
  label: string;
  status: "ok" | "warn" | "block";
  detail: string;
  evidence: string[];
};

/** The up-front runnability check's answer: static signals only, no model, no lab, no cost. */
export type RunnabilityReport = {
  verdict: "likely" | "uncertain" | "blocked";
  summary: string;
  repository: { url: string; commitSha: string; source: "paper" | "form"; fileCount: number } | null;
  findings: RunnabilityFinding[];
  signals: { runtime: { bucket: "minutes" | "under_an_hour" | "hours" | "unknown" } } | null;
};

/** What the page knows about its live connection. */
export type ConnectionState = "connecting" | "live" | "reconnecting" | "closed";

/** Public facts about a run that are not in its events (the uploaded file's name). */
export type RunInfo = { fileName: string | null; title?: string | null };

/** One line of the past studies page; a value is present only after that study's own reveal. */
export type PastStudy = {
  runId: string;
  title: string;
  arxivId: string | null;
  claim: string | null;
  startedAt: string;
  finishedAt: string | null;
  result: string | null;
  comparison: { paper: number; observed: number; unit: string | null } | null;
};

export type PastStudiesPage = { studies: PastStudy[]; more: boolean };

/** The report's blinding record: the sealed commitment and, once revealed, its verification. */
export type ReportBlinding = {
  sealed: boolean;
  revealed: boolean;
  commitment: string | null;
  sealedAt: string | null;
  /** The reveal recomputed the sealed commitment and it matched. */
  verified: boolean | null;
  observationVerified: boolean | null;
  comparison: {
    observed: number | null;
    reported: number | null;
    absoluteDelta: number | null;
    tolerance: number | null;
    withinTolerance: boolean | null;
    rule: string | null;
    blindVerdicts: string[];
  } | null;
  errors: string[];
};

/**
 * The parts of the server's final report the dashboard shows; read only after
 * the study finished. `paperValue`, `tolerance` and `signedDifference` are null
 * unless the report says the sealed target was revealed.
 */
export type ReportSummary = {
  /** The sealed target was revealed (and so the paper value may be shown). */
  revealed: boolean;
  blinding: ReportBlinding | null;
  paperValue: number | null;
  observedValue: number | null;
  signedDifference: number | null;
  tolerance: number | null;
  unit: "fraction" | "percent" | "score" | null;
  verdict: string | null;
  checks: Array<{ name: string; passed: boolean; explanation: string }>;
  hypotheses: string[];
  reviews: Array<{ engineer: string; verdict: string; equivalence: string | null; summary: string | null; concerns: string[] }>;
  /** Parts of the authors' code that this run's wrapper redid instead of calling, in the Reviewer's words; absent in older reports. */
  rewrittenCode?: string[];
  /** What the study cost and how long it took (#16); absent in older reports. */
  costTime?: CostTime | null;
  /** The representative engineer's runs of the approved command and their 95% prediction interval (#12). */
  runs?: RunSpreadSummary | null;
  /** What the online workshop changed, when the study needed one (6.14). */
  workshop?: WorkshopSummary | null;
  /** The paper's settings next to the code; null when the study did not compare them (6.16). */
  settings?: SettingSummary[] | null;
  /** Every claim the study named, in the order it tried them; null when there was only one (6.21). */
  claims?: ClaimSummary[] | null;
  /** Whose tolerance was used and why, once revealed. */
  toleranceNote?: string | null;
  /** Reruns with one listed difference changed each, after a result that was not reproduced (6.16). */
  sideTests?: SideTestsSummary | null;
};

export type SideTestsSummary = {
  tests: Array<{
    id: string;
    statement: string;
    why: string;
    value: number | null;
    withinTolerance: boolean | null;
    problem: string | null;
    /** What was changed, as removed and added lines. */
    change: string;
  }>;
  untested: string[];
  skipped: string | null;
};

export type ClaimSummary = {
  method: string;
  dataset: string;
  metric: string;
  state: "tested" | "could_not_run" | "not_tried";
  reasons: string[];
};

export type SettingSummary = {
  id: string;
  statement: string;
  page: number | null;
  status: "matches" | "differs" | "not_found";
  path: string | null;
  line: number | null;
  excerpt: string | null;
  note: string;
};

export type CostTime = {
  wallMs: number | null;
  labMs: number | null;
  costUsd: number | null;
  unpricedAgents: string[];
  inputTokens: number;
  outputTokens: number;
  modelCalls: number;
};

export type RunSpreadSummary = { values: number[]; mean: number | null; halfWidth: number | null; failed?: number };

export type WorkshopSummary = {
  outcome: string;
  reasons: string[];
  summary: string | null;
  changes: Array<{ path: string; kind: string; what: string; why: string }>;
  dataSources?: Array<{
    name: string;
    source: string;
    sameAsPaper: boolean;
    shape: string;
    paperShape: string | null;
    shapeMatches: boolean | null;
  }>;
  diff: string;
  scripts?: Array<{ purpose: string; exitCode: number | null; script: string }>;
  modelFiles: string[];
  packages: number;
  dataFiles: number;
  dataBytes: number;
  sites: Array<{ host: string; allowed: boolean; bytesDown: number }>;
  /** The first repair, when its offline run was not accepted and the workshop opened again. */
  earlier?: { reason: string; measured: number[]; summary: string | null; diff: string } | null;
};

/** A zip with the code, data, packages and command of a measured study. */
export type WorkingCopy = { url: string; bytes: number };

/** Where replayed events came from, so the UI can label them honestly. */
export type ReplaySource = { kind: "prepared" } | { kind: "recorded"; runId: string; recordedAt: string };

export function replaySourceFrom(meta: unknown): ReplaySource {
  const value = (meta ?? {}) as Record<string, unknown>;
  return value.source === "recorded" && typeof value.runId === "string" && typeof value.recordedAt === "string"
    ? { kind: "recorded", runId: value.runId, recordedAt: value.recordedAt }
    : { kind: "prepared" };
}

export type RunSubscription = {
  onEvent: (event: RunEvent) => void;
  onError?: (message: string) => void;
  /** Connection changes: connecting, live, reconnecting, or closed. */
  onStatus?: (state: ConnectionState) => void;
};

export interface RunClient {
  readonly mode: "live" | "replay";
  /** Set in replay mode. */
  readonly replaySource?: ReplaySource;
  createRun(paper: File, options?: StudyOptions): Promise<RunHandle>;
  /** What the server needs before a study can start; null in replay mode. */
  config?(): Promise<ServerConfig | null>;
  /** The free up-front check of whether a paper is likely to run here (live mode). */
  checkRunnability?(paper: File, repositoryUrl?: string): Promise<RunnabilityReport>;
  /** Downloads the paper an arXiv link names, through the server (live mode). */
  arxivPaper?(link: string): Promise<File>;
  /** The server's studies, newest first (live mode). */
  pastStudies?(offset: number): Promise<PastStudiesPage>;
  /** Replays events after `afterSequence`, then streams new ones. Returns an unsubscribe function. */
  subscribe(runId: string, afterSequence: number, subscription: RunSubscription): () => void;
  cancel(runId: string): Promise<void>;
  /** Server-generated report URL, or null when the report is built in the browser. */
  reportUrl(runId: string): string | null;
  /** The run's public facts (live mode). */
  runInfo?(runId: string): Promise<RunInfo | null>;
  /** Reads the finished study's report for the completion section (live mode). */
  reportSummary?(runId: string): Promise<ReportSummary | null>;
  /** The finished study's downloadable working copy, or null when it has none (live mode). */
  workingCopy?(runId: string): Promise<WorkingCopy | null>;
}

const record = (value: unknown): Record<string, unknown> => (value && typeof value === "object" ? (value as Record<string, unknown>) : {});
const num = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);
const text = (value: unknown): string | null => (typeof value === "string" ? value : null);

const bool = (value: unknown): boolean | null => (typeof value === "boolean" ? value : null);
const texts = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []);

function summarizeBlinding(raw: unknown): ReportBlinding | null {
  if (!raw || typeof raw !== "object") return null;
  const blinding = record(raw);
  const reveal = blinding.reveal && typeof blinding.reveal === "object" ? record(blinding.reveal) : null;
  const comparison = blinding.comparison && typeof blinding.comparison === "object" ? record(blinding.comparison) : null;
  const revealed = blinding.revealed === true;
  return {
    sealed: blinding.sealed === true,
    revealed,
    commitment: text(blinding.commitment),
    sealedAt: text(blinding.sealedAt),
    verified: reveal ? bool(reveal.verified) : null,
    observationVerified: reveal ? bool(reveal.observationVerified) : null,
    // A comparison holds the paper value: read only once the report says it was revealed.
    comparison:
      revealed && comparison
        ? {
            observed: num(comparison.observed),
            reported: num(comparison.reported),
            absoluteDelta: num(comparison.absoluteDelta),
            tolerance: num(comparison.tolerance),
            withinTolerance: bool(comparison.withinTolerance),
            rule: text(comparison.rule),
            blindVerdicts: texts(comparison.blindVerdicts),
          }
        : null,
    errors: texts(blinding.errors),
  };
}

/**
 * Picks the public comparison fields from a server report; anything else in it
 * is ignored. The paper value, tolerance and difference are read only from a
 * report whose blinding section says the target was revealed.
 */
export function summarizeReport(raw: unknown): ReportSummary | null {
  const report = record(raw);
  if (Object.keys(report).length === 0) return null;
  const assessment = record(report.assessment);
  const study = record(report.study);
  const result = record(study.result);
  const unit = record(record(study.contract).metric).unit ?? record(report.metric).unit;
  const engineers = Array.isArray(study.engineers) ? study.engineers.map(record) : [];
  const blinding = summarizeBlinding(study.blinding);
  const revealed = blinding?.revealed === true;
  const paperValue = revealed ? (num(result.paperValue) ?? num(assessment.paperValue) ?? blinding.comparison?.reported ?? null) : null;
  const observedValue = num(result.observedValue) ?? num(assessment.observedValue);
  return {
    revealed,
    blinding,
    paperValue,
    observedValue,
    signedDifference:
      paperValue === null
        ? null
        : (num(assessment.signedDifference) ?? (observedValue !== null ? Math.round((observedValue - paperValue) * 1e6) / 1e6 : null)),
    tolerance: revealed ? (num(result.tolerance) ?? num(assessment.tolerance) ?? blinding.comparison?.tolerance ?? null) : null,
    unit: unit === "fraction" || unit === "percent" || unit === "score" ? unit : null,
    verdict: text(assessment.verdict),
    checks: (Array.isArray(assessment.checks) ? assessment.checks.map(record) : []).map((check) => ({
      name: String(check.name ?? ""),
      passed: check.passed === true,
      explanation: String(check.explanation ?? ""),
    })),
    hypotheses: (Array.isArray(assessment.discrepancyHypotheses) ? assessment.discrepancyHypotheses : []).filter(
      (item): item is string => typeof item === "string",
    ),
    costTime: costTimeFrom(study),
    runs: runsFrom(result),
    workshop: workshopFrom(record(study.workshop)),
    rewrittenCode: [...new Set(engineers.flatMap((engineer) => texts(record(engineer.review).rewrittenCode)))],
    settings: settingsFrom(study.settings),
    claims: claimsFrom(study.claims),
    sideTests: revealed ? sideTestsFrom(study.sideTests) : null,
    toleranceNote: revealed ? text(result.toleranceNote) : null,
    reviews: engineers.flatMap((engineer) => {
      const review = record(engineer.review);
      if (typeof review.verdict !== "string") return [];
      return [
        {
          engineer: String(engineer.label ?? ""),
          verdict: review.verdict,
          equivalence: text(review.equivalence),
          summary: text(review.summary),
          concerns: (Array.isArray(review.concerns) ? review.concerns : []).filter((item): item is string => typeof item === "string"),
        },
      ];
    }),
  };
}

function costTimeFrom(study: Record<string, unknown>): CostTime | null {
  if (!study.usage && !study.timing) return null;
  const usage = record(study.usage);
  const timing = record(study.timing);
  return {
    wallMs: num(timing.wallMs),
    labMs: num(timing.labMs),
    costUsd: num(usage.costUsd),
    unpricedAgents: texts(usage.unpricedAgents),
    inputTokens: num(usage.inputTokens) ?? 0,
    outputTokens: num(usage.outputTokens) ?? 0,
    modelCalls: num(usage.providerAttempts) ?? 0,
  };
}

function claimsFrom(claims: unknown): ClaimSummary[] | null {
  if (!Array.isArray(claims) || claims.length < 2) return null;
  return claims.map(record).map((item) => ({
    method: String(item.method ?? ""),
    dataset: String(item.dataset ?? ""),
    metric: String(record(item.metric).name ?? ""),
    state: item.state === "tested" || item.state === "could_not_run" ? item.state : "not_tried",
    reasons: texts(item.reasons),
  }));
}

function settingsFrom(settings: unknown): SettingSummary[] | null {
  if (!Array.isArray(settings) || settings.length === 0) return null;
  return settings.map(record).map((item) => ({
    id: String(item.id ?? ""),
    statement: String(item.statement ?? ""),
    page: num(item.page),
    status: item.status === "matches" || item.status === "differs" ? item.status : "not_found",
    path: text(item.path),
    line: num(item.line),
    excerpt: text(item.excerpt),
    note: String(item.note ?? ""),
  }));
}

function sideTestsFrom(value: unknown): SideTestsSummary | null {
  const sideTests = record(value);
  if (!Array.isArray(sideTests.tests)) return null;
  const lines = (sign: string, content: unknown): string =>
    (text(content) ?? "")
      .split("\n")
      .map((line) => `${sign} ${line}`)
      .join("\n");
  return {
    tests: sideTests.tests.map(record).map((item) => ({
      id: String(item.id ?? ""),
      statement: String(item.statement ?? ""),
      why: String(item.why ?? ""),
      value: num(item.value),
      withinTolerance: bool(item.withinTolerance),
      problem: text(item.problem),
      change: [
        ...(Array.isArray(item.edits) ? item.edits.map(record) : []).map(
          (edit) => `${String(edit.path)}\n${lines("-", edit.find)}\n${lines("+", edit.replace)}`,
        ),
        ...(Array.isArray(item.argv) ? [`command: ${texts(item.argv).join(" ")}`] : []),
      ].join("\n"),
    })),
    untested: texts(sideTests.untested),
    skipped: text(sideTests.skipped),
  };
}

function workshopFrom(workshop: Record<string, unknown>): WorkshopSummary | null {
  const outcome = text(workshop.outcome);
  if (!outcome) return null;
  const list = (value: unknown): Record<string, unknown>[] => (Array.isArray(value) ? value.map(record) : []);
  const data = record(workshop.data);
  const earlier = record(workshop.earlier);
  const first = record(earlier.record);
  return {
    outcome,
    reasons: texts(workshop.reasons),
    summary: text(workshop.summary),
    changes: list(workshop.changes).map((item) => ({
      path: String(item.path ?? ""),
      kind: String(item.kind ?? ""),
      what: String(item.what ?? ""),
      why: String(item.why ?? ""),
    })),
    dataSources: list(workshop.dataSources).map((item) => ({
      name: String(item.name ?? ""),
      source: String(item.source ?? ""),
      sameAsPaper: item.sameAsPaper === true,
      shape: String(item.shape ?? ""),
      paperShape: text(item.paperShape),
      shapeMatches: typeof item.shapeMatches === "boolean" ? item.shapeMatches : null,
    })),
    diff: text(workshop.diff) ?? "",
    scripts: list(workshop.scripts).map((item) => ({
      purpose: String(item.purpose ?? ""),
      exitCode: num(item.exitCode),
      script: String(item.script ?? ""),
    })),
    modelFiles: texts(workshop.modelFiles),
    packages: Array.isArray(workshop.packages) ? workshop.packages.length : 0,
    dataFiles: num(data.fileCount) ?? 0,
    dataBytes: num(data.bytes) ?? 0,
    sites: list(workshop.sites).map((item) => ({
      host: String(item.host ?? ""),
      allowed: item.allowed === true,
      bytesDown: num(item.bytesDown) ?? 0,
    })),
    earlier: text(earlier.reason)
      ? {
          reason: text(earlier.reason)!,
          measured: (Array.isArray(earlier.measured) ? earlier.measured : []).map(num).filter((value): value is number => value !== null),
          summary: text(first.summary),
          diff: text(first.diff) ?? "",
        }
      : null,
  };
}

function runsFrom(result: Record<string, unknown>): RunSpreadSummary | null {
  const values = Array.isArray(result.observedValues)
    ? result.observedValues.map(num).filter((value): value is number => value !== null)
    : [];
  if (values.length === 0) return null;
  return { values, mean: num(result.observedMean), halfWidth: num(result.intervalHalfWidth), failed: num(result.failedRepeats) ?? 0 };
}

/** Reconnect delays after the browser gives up on a stream: 1 s, 2 s, 4 s, then at most 15 s. */
export const RECONNECT_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 15_000];

/** Talks to the Run API described in ARCHITECTURE.md section 6.2. */
const REPORT_ATTEMPTS = 20;
const REPORT_RETRY_MS = 500;

export class HttpRunClient implements RunClient {
  readonly mode = "live" as const;
  readonly #base: string;

  constructor(base = "/api") {
    this.#base = base;
  }

  async config(): Promise<ServerConfig | null> {
    const response = await fetch(`${this.#base}/config`).catch(() => null);
    return response?.ok ? ((await response.json()) as ServerConfig) : null;
  }

  async checkRunnability(paper: File, repositoryUrl?: string): Promise<RunnabilityReport> {
    const body = new FormData();
    body.append("paper", paper, paper.name);
    if (repositoryUrl) body.append("repositoryUrl", repositoryUrl);
    const response = await fetch(`${this.#base}/runnability`, { method: "POST", body });
    if (!response.ok) {
      const detail = (await response.json().catch(() => null)) as { error?: string } | null;
      throw new Error(detail?.error ?? `The check failed (${response.status}).`);
    }
    return (await response.json()) as RunnabilityReport;
  }

  async arxivPaper(link: string): Promise<File> {
    const response = await fetch(`${this.#base}/arxiv`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ link }),
    });
    if (!response.ok) {
      const detail = (await response.json().catch(() => null)) as { error?: string } | null;
      throw new Error(detail?.error ?? `The paper could not be fetched (${response.status}).`);
    }
    const name = response.headers.get("x-dejaml-file-name") ?? "arxiv-paper.pdf";
    return new File([await response.arrayBuffer()], name, { type: "application/pdf" });
  }

  async pastStudies(offset: number): Promise<PastStudiesPage> {
    const response = await fetch(`${this.#base}/runs?offset=${offset}`);
    if (!response.ok) throw new Error(`The studies could not be loaded (${response.status}).`);
    return (await response.json()) as PastStudiesPage;
  }

  async createRun(paper: File, options: StudyOptions = {}): Promise<RunHandle> {
    const body = new FormData();
    body.append("paper", paper, paper.name);
    if (options.model) {
      body.append("providerId", options.model.providerId);
      body.append("modelName", options.model.model);
    }
    // A reviewed case names its own repository on the server; only its id is sent.
    if (options.reviewedCaseId) body.append("reviewedCaseId", options.reviewedCaseId);
    else if (options.repositoryUrl) body.append("repositoryUrl", options.repositoryUrl);
    const response = await fetch(`${this.#base}/runs`, { method: "POST", body });
    if (!response.ok) {
      const detail = (await response.json().catch(() => null)) as { error?: string } | null;
      throw new Error(detail?.error ?? `The server refused the paper (${response.status}).`);
    }
    const created = (await response.json()) as { runId?: unknown };
    if (typeof created.runId !== "string") throw new Error("The server did not return a run ID.");
    return { runId: created.runId };
  }

  /**
   * Streams a run's events over SSE. The server sends each event with its
   * sequence as the SSE id, so the browser's own reconnect resumes with
   * `Last-Event-ID`. If the browser gives up (the stream is closed for good),
   * the page opens a new stream with `?after=` the last sequence it received,
   * with backoff. An event at or below that sequence is never delivered twice.
   */
  subscribe(runId: string, afterSequence: number, subscription: RunSubscription): () => void {
    let last = afterSequence;
    let source: EventSource | null = null;
    let retry: ReturnType<typeof setTimeout> | null = null;
    let failures = 0;
    let stopped = false;
    const open = (): void => {
      if (stopped) return;
      subscription.onStatus?.(failures === 0 ? "connecting" : "reconnecting");
      const current = new EventSource(`${this.#base}/runs/${encodeURIComponent(runId)}/events?after=${last}`);
      source = current;
      current.onopen = () => {
        failures = 0;
        subscription.onStatus?.("live");
      };
      current.onmessage = (message: MessageEvent<string>) => {
        let data: unknown = null;
        try {
          data = JSON.parse(message.data);
        } catch {
          data = null;
        }
        const parsed = RunEventSchema.safeParse(data);
        if (!parsed.success) {
          subscription.onError?.("The server sent an event this page does not understand.");
          return;
        }
        if (parsed.data.sequence <= last) return;
        last = parsed.data.sequence;
        subscription.onEvent(parsed.data);
      };
      current.onerror = () => {
        if (stopped) return;
        subscription.onStatus?.("reconnecting");
        // CONNECTING: the browser retries by itself and sends Last-Event-ID. CLOSED: it gave up, so reopen after `last`.
        if (current.readyState !== EventSource.CLOSED) return;
        current.close();
        const delay = RECONNECT_DELAYS_MS[Math.min(failures, RECONNECT_DELAYS_MS.length - 1)]!;
        failures += 1;
        retry = setTimeout(open, delay);
      };
    };
    open();
    return () => {
      stopped = true;
      if (retry) clearTimeout(retry);
      source?.close();
      subscription.onStatus?.("closed");
    };
  }

  async cancel(runId: string): Promise<void> {
    await fetch(`${this.#base}/runs/${encodeURIComponent(runId)}/cancel`, { method: "POST" });
  }

  reportUrl(runId: string): string {
    return `${this.#base}/runs/${encodeURIComponent(runId)}/report`;
  }

  async runInfo(runId: string): Promise<RunInfo | null> {
    const response = await fetch(`${this.#base}/runs/${encodeURIComponent(runId)}`).catch(() => null);
    if (!response?.ok) return null;
    const snapshot = record(await response.json().catch(() => null));
    const input = record(snapshot.input);
    return { fileName: text(input.fileName), title: text(input.title) };
  }

  async reportSummary(runId: string): Promise<ReportSummary | null> {
    // The page hears that the study finished just before the report is saved (409 until then), so it asks again for a while.
    for (let attempt = 1; ; attempt += 1) {
      const response = await fetch(this.reportUrl(runId)).catch(() => null);
      if (response?.ok) return summarizeReport(await response.json().catch(() => null));
      if (response?.status !== 409 || attempt === REPORT_ATTEMPTS) return null;
      await new Promise((resolve) => setTimeout(resolve, REPORT_RETRY_MS));
    }
  }

  async workingCopy(runId: string): Promise<WorkingCopy | null> {
    const url = `${this.#base}/runs/${encodeURIComponent(runId)}/working-copy`;
    const response = await fetch(url, { method: "HEAD" }).catch(() => null);
    return response?.ok ? { url, bytes: Number(response.headers.get("content-length") ?? 0) } : null;
  }
}

/**
 * Replays the recorded curated run from fixtures/events. The UI labels this
 * mode explicitly so a replay is never presented as a live experiment.
 */
export class ReplayRunClient implements RunClient {
  readonly mode = "replay" as const;
  readonly #events: RunEvent[];
  readonly #intervalMs: number;
  readonly #cancelled = new Set<string>();
  readonly #onCancel = new Map<string, () => void>();

  readonly replaySource: ReplaySource;

  constructor(intervalMs = 900, events: unknown = recordedRun, source: ReplaySource = replaySourceFrom(recordedRunMeta)) {
    this.#events = RunEventSchema.array().parse(events);
    this.#intervalMs = intervalMs;
    this.replaySource = source;
  }

  async createRun(_paper: File, _options?: StudyOptions): Promise<RunHandle> {
    return { runId: `replay_${Date.now().toString(36)}` };
  }

  subscribe(runId: string, afterSequence: number, subscription: RunSubscription): () => void {
    subscription.onStatus?.("live");
    const pending = this.#events.filter((event) => event.sequence > afterSequence);
    let index = 0;
    let lastSequence = afterSequence;
    const emit = (event: RunEvent) => {
      lastSequence = event.sequence;
      subscription.onEvent({ ...event, runId, timestamp: new Date().toISOString() });
    };
    const timer = setInterval(() => {
      const next = pending[index];
      if (!next || this.#cancelled.has(runId)) {
        clearInterval(timer);
        return;
      }
      index += 1;
      emit(next);
    }, this.#intervalMs);
    this.#onCancel.set(runId, () => {
      clearInterval(timer);
      const template = pending[0] ?? this.#events[0]!;
      const labStarted = pending.slice(0, index).some((event) => event.actor === "lab_engineer");
      // Mirrors what the Lab Manager emits when a running attempt is cancelled.
      const tail: Array<Pick<RunEvent, "type" | "status" | "summary" | "publicPayload">> = [
        { type: "lab_cancel", status: "progress", summary: "Cancellation requested", publicPayload: {} },
        ...(labStarted
          ? [
              {
                type: "attempt",
                status: "failed" as const,
                summary: "Attempt cancelled; the lab process tree was terminated",
                publicPayload: { cancelled: true, timedOut: false, exitCode: null },
              },
              { type: "lab_cleanup", status: "completed" as const, summary: "Disposable lab removed", publicPayload: {} },
            ]
          : []),
      ];
      for (const item of tail) {
        emit({
          ...template,
          ...item,
          id: `replay_cancel_${lastSequence + 1}`,
          sequence: lastSequence + 1,
          actor: "lab_engineer",
          evidence: [],
        });
      }
    });
    return () => {
      clearInterval(timer);
      this.#onCancel.delete(runId);
    };
  }

  async cancel(runId: string): Promise<void> {
    if (this.#cancelled.has(runId)) return;
    this.#cancelled.add(runId);
    this.#onCancel.get(runId)?.();
  }

  reportUrl(): null {
    return null;
  }
}

export function defaultRunClient(): RunClient {
  return import.meta.env.VITE_DEJAML_API === "live" ? new HttpRunClient() : new ReplayRunClient();
}
