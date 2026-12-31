import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";

import type { PaperDocument, RepositoryCandidate } from "@dejaml/contracts";
import { ingestPdf, PaperIntakeError } from "@dejaml/paper-intake";
import { discoverDependencies } from "@dejaml/prep";
import {
  acquireGithubRepository,
  canonicalizeGithubRepositoryUrl,
  cleanupAcquiredRepository,
  confirmRepositories,
  discoverGithubRepositories,
  RepositoryIntakeError,
  type RepositoryReceipt,
} from "@dejaml/repository-intake";

import {
  assessSignals,
  type Finding,
  reportsNumbers,
  type RepoSnapshot,
  type RunnabilitySignals,
  summaryOf,
  type Verdict,
  verdictOf,
} from "./signals.js";

export type RunnabilityReport = {
  schemaVersion: 1;
  verdict: Verdict;
  summary: string;
  paper: { sha256: string; pages: number } | null;
  repository: {
    url: string;
    commitSha: string;
    /** Where the URL came from: the paper's text or the person's form field. */
    source: "paper" | "form";
    fileCount: number;
    totalBytes: number;
  } | null;
  findings: Finding[];
  signals: RunnabilitySignals | null;
  checkedAt: string;
  /** No model is called and no lab is built: the check is free. */
  costUsd: 0;
};

export type RunnabilityInput = { fileName: string; data: Uint8Array; repositoryUrl?: string; signal?: AbortSignal };

export type RunnabilityDependencies = {
  /** Directory for the temporary checkout; removed after the check. */
  workRoot: string;
  datasetAllowedHosts: readonly string[];
  labTimeoutSeconds: number;
  acquire?: typeof acquireGithubRepository;
  fetch?: typeof fetch;
  now?: () => Date;
};

export type RunnabilityChecker = (input: RunnabilityInput) => Promise<RunnabilityReport>;

/** Files worth reading for signals: code, notebooks, configs and docs, each capped. */
const SCAN = /\.(py|ipynb|md|ya?ml|json|cfg|toml|ini|sh|txt)$|(^|\/)readme$/iu;
const MAX_SCAN_FILES = 600;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_SCAN_BYTES = 12 * 1024 * 1024;

const BLOCKING_REPOSITORY_CODES = new Set([
  "invalid_repository_url",
  "repository_unavailable",
  "private_repository",
  "repository_too_large",
  "checkout_too_large",
  "unsafe_symlink",
]);

async function snapshot(receipt: RepositoryReceipt): Promise<RepoSnapshot> {
  const files = receipt.manifest.filter((entry) => entry.sha256 !== null).map((entry) => ({ path: entry.path, bytes: entry.bytes }));
  const texts = new Map<string, string>();
  let scanned = 0;
  for (const file of files) {
    if (texts.size >= MAX_SCAN_FILES || scanned >= MAX_SCAN_BYTES) break;
    if (!SCAN.test(file.path) || file.bytes > MAX_FILE_BYTES) continue;
    const absolute = join(receipt.destination, file.path);
    // The manifest lists regular files only; check again so a link is never followed.
    const info = await lstat(absolute).catch(() => null);
    if (!info?.isFile()) continue;
    texts.set(file.path, await readFile(absolute, "utf8"));
    scanned += file.bytes;
  }
  const dependencies = await discoverDependencies(receipt.destination).catch(() => null);
  return { files, texts, dependencies };
}

function finish(
  findings: Finding[],
  rest: Pick<RunnabilityReport, "paper" | "repository" | "signals">,
  now: () => Date,
): RunnabilityReport {
  const verdict = verdictOf(findings);
  return {
    schemaVersion: 1,
    verdict,
    summary: summaryOf(verdict, findings),
    findings,
    ...rest,
    checkedAt: now().toISOString(),
    costUsd: 0,
  };
}

/** Phrases a paper uses next to its own code, as opposed to code it cites. */
const OWN_CODE =
  /\b(our (code|implementation)|(code|implementation|source)\b[^.]{0,60}\b((is |are )?(publicly )?(available|released)|can be found))/iu;

/** "The code for our experiments can be found on GitHub.⁵ … ⁵ https://github.com/…": the phrase points at the link through its footnote number. */
function ownFootnote(before: string): boolean {
  const note = /(?:^|\s)(\d{1,2}) ?(?:https?:\s?\/\/)?(?:www\.)?$/iu.exec(before)?.[1];
  return (
    note !== undefined &&
    new RegExp(`${OWN_CODE.source}[^.]{0,60}\\.? ?${note}(?!\\d)`, "iu").test(before.slice(0, before.lastIndexOf(note)))
  );
}

/** The authors' own repository first (named next to "our code is available"), then the most cited. */
export function rankCandidates(paper: PaperDocument, candidates: RepositoryCandidate[]): RepositoryCandidate[] {
  const own = (candidate: RepositoryCandidate): boolean =>
    candidate.occurrences.some(({ pageNumber }) => {
      const text = paper.pages.find((page) => page.pageNumber === pageNumber)?.text.replace(/\s+/gu, " ") ?? "";
      // The text may break the link at a space, or show another one (`pageLinks` found it behind the words).
      const parts = ["github.com/", `${candidate.owner}/`, ...candidate.name.split(/(?<=-)/u)].map((part) => part.replaceAll(".", "\\."));
      const at = text.search(new RegExp(parts.join("\\s?"), "iu"));
      return at >= 0 && (OWN_CODE.test(text.slice(Math.max(0, at - 160), at)) || ownFootnote(text.slice(0, at)));
    });
  return [...candidates].sort((a, b) => Number(own(b)) - Number(own(a)) || b.occurrences.length - a.occurrences.length);
}

/**
 * Runs the up-front check: reads the PDF, finds the repository (the form's URL
 * wins over links in the paper), pins and fetches it the same guarded way a
 * study does, scans it statically and deletes the checkout. Nothing from the
 * repository is executed and no model is called.
 */
export async function checkRunnability(input: RunnabilityInput, dependencies: RunnabilityDependencies): Promise<RunnabilityReport> {
  const now = dependencies.now ?? (() => new Date());
  const findings: Finding[] = [];

  let paper: PaperDocument;
  try {
    paper = await ingestPdf({ fileName: input.fileName, data: input.data });
  } catch (error) {
    const reason =
      error instanceof PaperIntakeError
        ? error.code === "text_unavailable"
          ? "The PDF has no readable text (a scanned paper?)."
          : `The PDF could not be read: ${error.message}.`
        : "The PDF could not be read.";
    findings.push({ id: "paper", label: "Paper", status: "block", detail: reason, evidence: [] });
    return finish(findings, { paper: null, repository: null, signals: null }, now);
  }
  const paperInfo = { sha256: createHash("sha256").update(input.data).digest("hex"), pages: paper.pageCount };
  const numbers = reportsNumbers(paper.pages);
  findings.push({
    id: "paper",
    label: "Paper",
    status: numbers ? "ok" : "warn",
    detail: numbers
      ? `Readable text on ${paper.pageCount} page(s).`
      : "No table or sentence gives a result as a number. If the results are only in charts, there is nothing to compare a rerun with.",
    evidence: [],
  });

  let repositoryUrl: string | null = null;
  let source: "paper" | "form" = "paper";
  if (input.repositoryUrl) {
    try {
      repositoryUrl = canonicalizeGithubRepositoryUrl(input.repositoryUrl).repositoryUrl;
      source = "form";
    } catch {
      findings.push({
        id: "repository",
        label: "Repository",
        status: "block",
        detail: "The repository must be a public GitHub repository URL.",
        evidence: [],
      });
      return finish(findings, { paper: paperInfo, repository: null, signals: null }, now);
    }
  } else {
    const candidates = rankCandidates(
      paper,
      await confirmRepositories(discoverGithubRepositories(paper), {
        ...(dependencies.fetch ? { fetch: dependencies.fetch } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
      }),
    );
    if (candidates.length === 0) {
      findings.push({
        id: "repository",
        label: "Repository",
        status: "block",
        detail: "The paper links no GitHub repository. Name one in the repository field if the code is public.",
        evidence: [],
      });
      return finish(findings, { paper: paperInfo, repository: null, signals: null }, now);
    }
    repositoryUrl = candidates[0]!.repositoryUrl;
    if (candidates.length > 1) {
      findings.push({
        id: "repository",
        label: "Repository",
        status: "warn",
        detail: `The paper links ${candidates.length} repositories; this check looked at the one the paper presents as its own, else the most cited. Name the right one in the repository field if it differs.`,
        evidence: candidates.map((item) => `${item.repositoryUrl} (page ${item.occurrences.map((o) => o.pageNumber).join(", ")})`),
      });
    }
  }

  const acquire = dependencies.acquire ?? acquireGithubRepository;
  let receipt: RepositoryReceipt;
  try {
    receipt = await acquire({
      repositoryUrl,
      destinationRoot: dependencies.workRoot,
      ...(input.signal ? { signal: input.signal } : {}),
    });
  } catch (error) {
    const code = error instanceof RepositoryIntakeError ? error.code : null;
    const message = error instanceof Error ? error.message : String(error);
    findings.push({
      id: "repository",
      label: "Repository",
      status: code && BLOCKING_REPOSITORY_CODES.has(code) ? "block" : "warn",
      detail:
        code && BLOCKING_REPOSITORY_CODES.has(code)
          ? `${repositoryUrl} can't be used: ${message}.`
          : `${repositoryUrl} could not be fetched for the check (${message}). The code was not inspected.`,
      evidence: [repositoryUrl],
    });
    return finish(findings, { paper: paperInfo, repository: null, signals: null }, now);
  }

  try {
    const repo = await snapshot(receipt);
    if (!findings.some((item) => item.id === "repository")) {
      findings.push({
        id: "repository",
        label: "Repository",
        status: "ok",
        detail: `Public, ${receipt.fileCount} files, pinned at ${receipt.commitSha.slice(0, 12)}.`,
        evidence: [receipt.repositoryUrl],
      });
    }
    const assessed = assessSignals({
      pages: paper.pages,
      repo,
      datasetAllowedHosts: dependencies.datasetAllowedHosts,
      labTimeoutSeconds: dependencies.labTimeoutSeconds,
    });
    findings.push(...assessed.findings);
    return finish(
      findings,
      {
        paper: paperInfo,
        repository: {
          url: receipt.repositoryUrl,
          commitSha: receipt.commitSha,
          source,
          fileCount: receipt.fileCount,
          totalBytes: receipt.totalBytes,
        },
        signals: assessed.signals,
      },
      now,
    );
  } finally {
    await cleanupAcquiredRepository({ destination: receipt.destination, destinationRoot: dependencies.workRoot }).catch(() => undefined);
  }
}

/**
 * Remembers recent reports by paper hash and repository field, so the server's
 * own check at Start reuses the one the page just showed instead of fetching
 * the repository again.
 */
export function cachedChecker(check: RunnabilityChecker, ttlMs = 30 * 60_000, now = () => Date.now()): RunnabilityChecker {
  const cache = new Map<string, { at: number; report: RunnabilityReport }>();
  return async (input) => {
    const key = `${createHash("sha256").update(input.data).digest("hex")}|${input.repositoryUrl ?? ""}`;
    const hit = cache.get(key);
    if (hit && now() - hit.at < ttlMs) return hit.report;
    const report = await check(input);
    // A repository that couldn't be fetched may be a passing network problem: don't remember it.
    if (report.repository || report.verdict === "blocked") cache.set(key, { at: now(), report });
    if (cache.size > 64) cache.delete(cache.keys().next().value!);
    return report;
  };
}
