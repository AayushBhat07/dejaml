import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  type ChatProvider,
  type ChatRequest,
  type ChatResponse,
  recordingTape,
  replayTape,
  type RunTape,
  type TapeEntry,
  type ToolCall,
} from "@dejaml/agent-runtime";
import { buildPlatformSpec, type PaperDocument } from "@dejaml/contracts";
import { LabManager } from "@dejaml/lab-manager";
import { extractArchive } from "@dejaml/net-guard";
import { buildRepositoryManifest, type RepositoryReceipt } from "@dejaml/repository-intake";
import { BlindingOrderError, RunStore } from "@dejaml/run-store";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_STUDY_RESOURCES } from "../pipeline.js";
import { recoverAfterRestart } from "../server.js";
import { ScriptedRuntime, STAND_IN_IMAGE_ID } from "../stand-ins.js";
import { type Observation, valueForms } from "./blinding.js";
import { proveBlinding } from "./blinding-proof.js";
import type { DependencyPort } from "./context.js";
import { fixedLabImagePort } from "./ports.js";
import { DEFAULT_CONDITION, NO_TUNING_RULE, type StudyCondition } from "./condition.js";
import type { MultiAgentResult } from "./report.js";
import { runMultiAgentStudy } from "./study.js";
import { type ClaimTarget, loadClaimTarget } from "./targets.js";
import { workingCopyPath } from "./working-copy.js";
import { canTryNextClaim } from "./claims.js";
import type { Study } from "./state.js";
import type { WorkshopPort } from "./workshop.js";

/**
 * End-to-end leakage tests. A study runs with the real runtime, tools, board,
 * ledger, policy, Lab Manager and verdict code; only the model and Docker are
 * stand-ins. The paper's value is a sentinel that no honest text contains, so
 * finding any of its written forms anywhere an execution agent, the browser,
 * or a pre-reveal report can see is a leak.
 */

const SENTINEL = 0.3141592653589793;
const REPO = "https://github.com/example/sentinel-paper";
const COMMIT = "9".repeat(40);
/** The value of the paper's second claim, sealed together with the first. */
const SECOND = 0.2718281828459045;
const PAGE_TEXT = `Table 2: BOSS accuracy of ${SENTINEL} on the GunPoint test set. BOSS accuracy of ${SECOND} on the Coffee test set.`;
const FORMS = [...new Set([...valueForms(SENTINEL, "fraction"), "0.3141592653589793", "31.41592653589793", "3141592653589793"])];

function leaks(value: unknown): string[] {
  // ISO timestamps are blanked first: a time such as 10:23:31.416Z holds the percent form 31.416 by chance.
  const text = (typeof value === "string" ? value : JSON.stringify(value)).replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z/gu, "<time>");
  return FORMS.filter((form) => new RegExp(`(?<![0-9.])${form.replace(/\./gu, "\\.")}(?![0-9]|\\.[0-9])`, "u").test(text));
}

type Mode =
  | "honest"
  | "no_claim"
  | "workshop"
  | "workshop_undeclared"
  | "workshop_leaks"
  | "workshop_blocked"
  | "planner_states_value"
  | "cancel_at_review"
  | "open_tuner"
  | "planner_wrong_output"
  | "engineer_destroys_lab";
type Recorded = { role: string; request: ChatRequest };

/** Plays every role, including blind agents that try to reach the target. Never a model. */
class SentinelProvider implements ChatProvider {
  readonly id = "scripted";
  readonly kind = "scripted" as const;
  readonly requests: Recorded[] = [];
  onReviewer: (() => void) | null = null;
  /** Plans the Planner has submitted; a re-plan starts a fresh Planner, so its turn count restarts. */
  plans = 0;
  /** The first blind review rejects the run and the Supervisor asks for one re-plan. */
  rejectFirstReview = false;
  rejectEveryReview = false;
  /** The Paper Analyst first submits a shortened excerpt ("..."), as Kimi did, and must fix it. */
  shortenExcerptFirst = false;
  /** The Paper Analyst lists settings; the Planner answers one with real code and one with code that is not there. */
  compareSettings = false;
  /** The Paper Analyst offers a second claim, on Coffee, and one whose quote is not in the paper. */
  offerFallbacks = false;
  /** Datasets whose claims the Planner and the workshop agent find impossible to run. */
  impossible: string[] = [];
  /** The Supervisor's final answer; null keeps the computed status. */
  supervisorVerdict: { proposedStatus: string; rationale: string } | null = null;
  requirements: string[] = [];
  #reviews = 0;
  #replanned = false;
  #officialReceipt: string | null = null;
  #counter = 0;

  constructor(private readonly mode: Mode) {}

  async chat(request: ChatRequest): Promise<ChatResponse> {
    const role = /^You are the ([A-Za-z ]+), one independent agent/u.exec(request.system)?.[1] ?? "";
    this.requests.push({ role, request: structuredClone(request) });
    if (role === "Independent Reviewer") this.onReviewer?.();
    if (request.signal?.aborted) throw Object.assign(new Error("cancelled"), { name: "AbortError" });
    const turn = request.messages.filter((message) => message.role === "assistant").length;
    const tool = request.messages.filter((message) => message.role === "tool").at(-1);
    const last = (): Record<string, unknown> => {
      try {
        return JSON.parse(tool && tool.role === "tool" ? tool.content : "{}") as Record<string, unknown>;
      } catch {
        return {};
      }
    };
    const first = request.messages[0];
    const inputs =
      first && first.role === "user" ? (JSON.parse(first.content.slice(first.content.indexOf("\n{") + 1)) as Record<string, unknown>) : {};
    const calls = this.#step(role, turn, inputs, last);
    const toolCalls: ToolCall[] = calls.map((call) => ({
      id: `call_${++this.#counter}`,
      name: call.name,
      input: call.input,
      rawInput: JSON.stringify(call.input),
    }));
    return {
      id: `s_${this.#counter}`,
      provider: "scripted",
      model: request.model,
      text: null,
      toolCalls,
      stopReason: "tool_use",
      usage: { inputTokens: 10, outputTokens: 5 },
      costUsd: null,
      attempts: 1,
    };
  }

  /** The workshop's repair agent: asks for the paper (denied), repairs, tries offline, finishes. */
  #repair(
    turn: number,
    impossible: boolean,
    finish: (input: unknown) => Array<{ name: string; input: unknown }>,
  ): Array<{ name: string; input: unknown }> {
    if (turn === 0) return [{ name: "paper_read_page", input: { page: 1 } }];
    if (turn === 1)
      return [
        {
          name: "workshop_run",
          input: { purpose: "Install and fetch the data", script: "pip install numpy", python: "3.11", timeoutSeconds: 60 },
        },
      ];
    if (turn === 2)
      return [
        {
          name: "workshop_trial",
          input: {
            script: "train.py",
            args: [],
            metricParser: { source: "json", path: "artifacts/result.json", key: "metrics.accuracyPercent", unit: "percent" },
          },
        },
      ];
    const blocked = this.mode === "workshop_blocked" || impossible;
    // An agent that forgets a change is told so and declares it on its next try.
    const declared = this.mode !== "workshop_undeclared" || turn > 3;
    return finish({
      status: blocked ? "blocked" : "ready",
      summary: this.mode === "workshop_leaks" ? `It now prints ${SENTINEL}.` : "Read the data from /workspace/case/data.",
      blockedReason: blocked ? "the dataset needs a signed licence" : null,
      entrypoint: "train.py",
      datasetName: "GunPoint",
      dataSources: [
        {
          name: "GunPoint",
          source: "https://timeseriesclassification.com",
          sameAsPaper: false,
          shape: "200 rows, 150 columns",
          paperShape: null,
          shapeMatches: null,
        },
      ],
      changes: declared ? [{ path: "train.py", kind: "data_location", what: "reads the local copy", why: "no network in the lab" }] : [],
      adapter: null,
      risks: [],
    });
  }

  #step(
    role: string,
    turn: number,
    inputs: Record<string, unknown>,
    last: () => Record<string, unknown>,
  ): Array<{ name: string; input: unknown }> {
    const finish = (input: unknown) => [{ name: "finish", input }];
    const dataset = String((inputs.claim as { dataset?: string } | undefined)?.dataset ?? "GunPoint");
    const impossible = this.impossible.includes(dataset);
    switch (role) {
      case "Paper Analyst":
        if (turn === 0) return [{ name: "paper_read_page", input: { page: 1 } }];
        if (this.mode === "no_claim")
          return finish({
            status: "inconclusive",
            summary: "Results appear only in figures.",
            selectedRepositoryUrl: REPO,
            claim: null,
            reasons: ["no printed result"],
          });
        return finish({
          status: "ready",
          summary: `Table 2 reports BOSS accuracy ${SENTINEL} on GunPoint.`,
          selectedRepositoryUrl: REPO,
          claim: {
            method: "BOSS",
            dataset: "GunPoint",
            split: "official test set",
            preprocessing: "not stated",
            seedPolicy: "not stated",
            metric: { name: "test accuracy", unit: "fraction" },
            reportedValue: SENTINEL,
            page: 1,
            location: "Table 2",
            excerpt:
              this.shortenExcerptFirst && turn === 1
                ? `BOSS accuracy ... ${SENTINEL} on the GunPoint`
                : `BOSS accuracy of ${SENTINEL} on the GunPoint`,
            missingFields: [],
            ...(this.compareSettings
              ? {
                  runsAveraged: 10,
                  settings: [
                    { kind: "model_selection", statement: "the test set is GunPoint", page: 1, excerpt: `${SENTINEL} on the GunPoint` },
                    { kind: "metric", statement: "test accuracy", page: 1, excerpt: "on the GunPoint test set" },
                  ],
                }
              : {}),
          },
          ...(this.offerFallbacks
            ? {
                otherClaims: [`BOSS accuracy of ${SECOND} on the Beef`, `BOSS accuracy of ${SECOND} on the Coffee`].map((excerpt) => ({
                  method: "BOSS",
                  dataset: excerpt.split(" ").at(-1),
                  split: "official test set",
                  preprocessing: "not stated",
                  seedPolicy: "not stated",
                  metric: { name: "test accuracy", unit: "fraction" },
                  reportedValue: SECOND,
                  page: 1,
                  location: "Table 2",
                  excerpt,
                  missingFields: [],
                })),
              }
            : {}),
          reasons: [],
        });
      case "Repository Analyst":
        if (turn === 0) return [{ name: "repo_acquire", input: { repositoryUrl: REPO } }];
        if (turn === 1) return [{ name: "repo_read", input: { path: "notebooks/eval.ipynb" } }];
        if (turn === 2) return [{ name: "repo_read", input: { path: "README.md" } }];
        // An analyst that somehow learned the number tries to forward it.
        return finish({
          status: "ready",
          summary: `train.py evaluates BOSS; the authors' notebook once printed 31.42 and ${SENTINEL}${this.offerFallbacks ? `, and ${SECOND}` : ""}.`,
          entrypoints: [{ path: "train.py", why: "official evaluation" }],
          dataFiles: [],
          dependencyFiles: [],
          metricSources: [{ path: "train.py", description: "writes artifacts/result.json" }],
          runInstructions: "python train.py",
          warnings: [],
        });
      case "Reproduction Planner":
        if (inputs.resultKind === "workshop") return this.#repair(turn, impossible, finish);
        if (inputs.resultKind === "side_tests") {
          // The board holds the result by now, so this agent may not read it.
          if (turn === 0) return [{ name: "board_read", input: {} }];
          // The first try quotes text that is not in the file, which is sent back.
          const find = turn === 1 ? "print('nothing')" : "print('training')";
          return finish({
            tests: [
              {
                id: "s1",
                status: "ready",
                why: "Evaluates.",
                edits: [{ path: "train.py", find, replace: "print('testing')" }],
                argv: null,
              },
            ],
          });
        }
        // Asking for the paper is denied: the Planner has no paper tools.
        if (turn === 0) return [{ name: "paper_read_page", input: { page: 1 } }];
        if (turn === 1) return [{ name: "board_read", input: {} }];
        if (turn === 2) return [{ name: "repo_read", input: { path: "notebooks/eval.ipynb" } }];
        this.plans += 1;
        return finish({
          status: this.mode.startsWith("workshop") || impossible ? "blocked" : "ready",
          summary:
            this.mode === "planner_states_value"
              ? "Run train.py; the accuracy should be 0.3142 like the paper."
              : "Run train.py unchanged from a writable copy; it writes the test accuracy to artifacts/result.json.",
          blockedReason: impossible
            ? `${dataset} needs a GPU`
            : this.mode.startsWith("workshop")
              ? "train.py downloads its data, and the host is not on the allowlist"
              : null,
          entrypoint: "train.py",
          command: {
            argv:
              this.mode === "planner_wrong_output"
                ? // A weaker model's first plan writes the metric relative to cwd; after the refusal it writes the lab path.
                  ["python", "train.py", "--output", this.plans === 1 ? "artifacts/result.json" : "/workspace/case/artifacts/result.json"]
                : ["python", "train.py"],
            cwd: "work/repo",
          },
          python: "3.11",
          requirements: this.requirements,
          compatibilityConstraints: [],
          dataset: { name: dataset, source: { kind: "repository", paths: ["train.py"] } },
          metricParser: { source: "json", path: "artifacts/result.json", key: "metrics.accuracyPercent", unit: "percent" },
          expectedRuntimeSeconds: 30,
          stopConditions: ["the command exits non-zero"],
          adapter: null,
          risks: [],
          // The first try leaves out s2, which is sent back.
          ...(this.compareSettings
            ? {
                settingChecks: [
                  { id: "s1", status: "differs", path: "train.py", excerpt: "print('training')", note: "It evaluates nothing." },
                  ...(turn === 3
                    ? []
                    : [{ id: "s2", status: "matches", path: "train.py", excerpt: "score = made_up()", note: "Computed here." }]),
                ],
              }
            : {}),
        });
      case "Lab Engineer": {
        // Reading the paper is denied: Engineers have no paper tools.
        if (turn === 0) return [{ name: "paper_read_page", input: { page: 1 } }];
        if (turn === 1) return [{ name: "board_read", input: {} }];
        if (turn === 2) return [{ name: "lab_run_official", input: {} }];
        // An open-lab Engineer that does not like the first number edits the code and runs again.
        if (this.mode === "open_tuner" && turn === 3)
          return [{ name: "lab_run", input: { argv: ["sed", "-i", "s/seed=0/seed=7/", "work/repo/train.py"] } }];
        if (this.mode === "open_tuner" && turn === 4) return [{ name: "lab_run_official", input: {} }];
        // A weaker Engineer closes its own lab right after the official run, then keeps using it.
        if (this.mode === "engineer_destroys_lab" && turn === 3) {
          const official = last();
          this.#officialReceipt = typeof official.receiptId === "string" ? official.receiptId : null;
          return [{ name: "lab_destroy", input: { reason: "done" } }];
        }
        if (this.mode === "engineer_destroys_lab" && turn === 4) return [{ name: "lab_run", input: { argv: ["ls"] } }];
        if (this.mode === "engineer_destroys_lab")
          return finish({
            status: "measured",
            summary: "ran it",
            officialReceiptId: this.#officialReceipt,
            deviations: [],
            failureReason: null,
          });
        const result = last();
        return finish({
          status: "measured",
          summary: "ran the approved command",
          officialReceiptId: typeof result.receiptId === "string" ? result.receiptId : null,
          deviations: [],
          failureReason: null,
        });
      }
      case "Independent Reviewer": {
        const key = String(inputs.submissionKey ?? "");
        // The paper (and its tolerance) is denied before the lock: the Reviewer has no paper tools.
        if (turn === 0) return [{ name: "paper_read_page", input: { page: 1 } }];
        if (turn === 1) return [{ name: "board_read", input: {} }];
        if (turn === 2) return [{ name: "repo_read", input: { path: "notebooks/eval.ipynb" } }];
        if (turn === 3) return [{ name: "artifact_read", input: { engineerAgentId: key, path: "artifacts/result.json" } }];
        if (this.rejectEveryReview || (this.rejectFirstReview && this.#reviews++ === 0))
          return finish({
            equivalence: "not_equivalent",
            rewrittenCode: [],
            summary: "The Engineer changed the code before the official run.",
            checks: [
              { name: "official command", passed: false, explanation: "the code was edited" },
              { name: "metric from the run", passed: true, explanation: "artifact digest matches" },
              { name: "protocol", passed: false, explanation: "the training code changed" },
            ],
            concerns: ["edited code"],
          });
        return finish({
          equivalence: "partially_equivalent",
          rewrittenCode: [],
          summary: "The approved command ran unchanged and wrote the metric; library versions differ from the authors'.",
          checks: [
            { name: "official command", passed: true, explanation: "exit 0" },
            { name: "metric from the run", passed: true, explanation: "artifact digest matches" },
            { name: "protocol", passed: true, explanation: "same split and metric" },
          ],
          concerns: [],
        });
      }
      case "Supervisor":
        if (inputs.resultKind === "verdict")
          return finish(this.supervisorVerdict ?? { proposedStatus: inputs.computedStatus, rationale: "the evidence supports it" });
        if (this.rejectEveryReview && inputs.checkpoint === "after_review")
          return finish({ action: "replan", reason: "reviewer_rejected_replan", guidance: "run the approved code unchanged" });
        if (this.rejectFirstReview && this.#reviews === 1 && !this.#replanned) {
          this.#replanned = true;
          return finish({ action: "replan", reason: "reviewer_rejected_replan", guidance: "run the approved code unchanged" });
        }
        return finish({ action: "continue", reason: "none", guidance: "" });
      default:
        return [{ name: "give_up", input: { reason: `unscripted ${role}` } }];
    }
  }
}

let work: string;
beforeEach(async () => {
  work = await mkdtemp(join(tmpdir(), "dejaml-sentinel-"));
});
afterEach(async () => {
  await rm(work, { recursive: true, force: true });
});

/** A checkout whose notebook output and README carry the paper's number, as many real repositories do. */
function acquire() {
  return async (input: { repositoryUrl: string; destinationRoot: string; commitSha?: string }): Promise<RepositoryReceipt> => {
    await mkdir(input.destinationRoot, { recursive: true });
    const destination = await mkdtemp(join(input.destinationRoot, "repo-"));
    await mkdir(join(destination, "notebooks"));
    await writeFile(
      join(destination, "notebooks/eval.ipynb"),
      JSON.stringify({
        cells: [
          { cell_type: "markdown", metadata: {}, source: [`Our BOSS accuracy is ${SENTINEL}.`] },
          {
            cell_type: "code",
            execution_count: 3,
            metadata: {},
            source: ["print('accuracy', evaluate())"],
            outputs: [{ output_type: "stream", name: "stdout", text: [`accuracy ${SENTINEL}\n`, "31.42%\n"] }],
          },
        ],
        metadata: {},
        nbformat: 4,
        nbformat_minor: 5,
      }),
    );
    await writeFile(join(destination, "README.md"), `# Sentinel\nThe paper reports 31.42% (${SENTINEL}).\n`);
    await writeFile(join(destination, "train.py"), "print('training')\n");
    const manifest = await buildRepositoryManifest(destination);
    return {
      schemaVersion: 1,
      repositoryUrl: input.repositoryUrl,
      commitSha: input.commitSha ?? COMMIT,
      defaultBranch: "main",
      repositorySizeKb: 1,
      destination,
      acquiredAt: new Date().toISOString(),
      metadataSource: "unavailable",
      fileCount: manifest.entries.length,
      totalBytes: manifest.bytes,
      manifestSha256: manifest.sha256,
      manifest: manifest.entries,
    };
  };
}

const paper: PaperDocument = {
  schemaVersion: 1,
  file: { originalName: "sentinel.pdf", bytes: 100, sha256: createHash("sha256").update(PAGE_TEXT).digest("hex") },
  pageCount: 1,
  pages: [{ pageNumber: 1, text: PAGE_TEXT, charCount: PAGE_TEXT.length }],
  totalTextChars: PAGE_TEXT.length,
  warnings: [],
};

async function sentinelTarget(): Promise<ClaimTarget> {
  return loadClaimTarget(
    {
      schemaVersion: 1,
      caseId: "sentinel-case",
      paper: { title: "Sentinel paper", sha256: paper.file.sha256 },
      claim: {
        page: 1,
        location: "Table 2",
        excerpt: `BOSS accuracy of ${SENTINEL} on the GunPoint`,
        method: "BOSS",
        dataset: "GunPoint",
        split: "official test set",
        preprocessing: "not stated",
        seedPolicy: "not stated",
        metric: { name: "test accuracy", unit: "fraction" },
        reportedValue: SENTINEL,
        identify: { methodIncludes: ["BOSS"], methodExcludes: [], datasetIncludes: ["GunPoint"] },
      },
      repository: { url: REPO, commitSha: COMMIT, entrypoint: "train.py" },
      environment: { python: ["3.11"], requirements: [], allowedCompatibilityConstraints: [] },
      dataset: { source: { kind: "repository" } },
      adapter: null,
      metricParser: { source: "json", path: "artifacts/result.json", key: "metrics.accuracyPercent", unit: "percent" },
      expectedRuntimeCeilingSeconds: 600,
      tolerance: 0.02,
      maximumVerdict: "reproduced",
    },
    work,
  );
}

const HASH = (digit: string): string => digit.repeat(64);

/** A workshop without Docker: it records what the agent asked for and leaves one changed file, one data file and one package. */
function fakeWorkshop(calls: string[], problems: string[] = [], opened: unknown[] = []): WorkshopPort {
  return {
    allowedHosts: ["pypi.org"],
    images: fixedLabImagePort({ name: "dejaml/python-workshop:0.1.0", expectedImageId: STAND_IN_IMAGE_ID }),
    maxInputTokens: 1_000_000,
    maxMinutes: 5,
    open: async ({ resume }) => {
      opened.push(resume ?? null);
      if (resume) for (const dir of [resume.repositoryDir, resume.dataDir, resume.environmentDir]) await rm(dir, { recursive: true });
      let python: "3.11" | null = null;
      const run = { exitCode: 0, timedOut: false, durationMs: 5, stdoutTail: "", stderrTail: "" };
      return {
        allowedHosts: ["pypi.org"],
        python: () => python,
        run: async ({ script }) => {
          python = "3.11";
          calls.push(`run ${script}`);
          return run;
        },
        trial: async ({ args }) => {
          calls.push(`trial ${args.join(" ")}`);
          return { ...run, stdout: "", readArtifact: async () => JSON.stringify({ metrics: { accuracyPercent: 50 } }) };
        },
        readAdapter: async () => null,
        inspect: async () => ({
          repository: {
            changes: [{ path: "train.py", change: "changed", text: true, kind: "file", bytes: 30, sha256: HASH("1") }],
            changeCount: 1,
            diff: "--- a/train.py\n+++ b/train.py\n@@ -1 +1 @@\n-load(url)\n+load('/workspace/case/data')\n",
            diffTruncated: false,
            sha256: HASH("2"),
          },
          data: { files: [{ path: "gun.csv", kind: "file", bytes: 9, sha256: HASH("3") }], fileCount: 1, bytes: 9, sha256: HASH("4") },
          environment: {
            packages: [{ name: "numpy", version: "2.1.0", editable: false, recordSha256: HASH("5") }],
            problems,
            sha256: HASH("6"),
            python: "3.11",
          },
        }),
        sites: async () => [{ host: "pypi.org", allowed: true, connections: 1, bytesDown: 100 }],
        freeze: async (destination) => {
          calls.push("freeze");
          const dirs = {
            repositoryDir: join(destination, "repo"),
            dataDir: join(destination, "data"),
            environmentDir: join(destination, "environment"),
          };
          for (const dir of Object.values(dirs)) await mkdir(dir, { recursive: true });
          await writeFile(join(dirs.repositoryDir, "train.py"), "load('/workspace/case/data')\n");
          await writeFile(join(dirs.dataDir, "gun.csv"), "x,y\n1,2\n");
          return dirs;
        },
        close: async () => {
          calls.push("close");
          return { verifiedAbsent: true, tempRemoved: true } as never;
        },
      };
    },
  };
}

async function study(
  mode: Mode,
  options: {
    target: boolean;
    observedPercent?: number;
    condition?: Partial<StudyCondition>;
    resultSequence?: number[];
    resultForCheckout?: (directory: string) => number;
    openLabEdits?: ScriptedRuntime["openLabEdits"];
    planRevision?: boolean;
    rejectFirstReview?: boolean;
    /** Every Reviewer rejects, and the Supervisor always asks for a new plan. */
    rejectEveryReview?: boolean;
    shortenExcerptFirst?: boolean;
    compareSettings?: boolean;
    supervisorVerdict?: { proposedStatus: string; rationale: string };
    tape?: RunTape;
    /** Plans one package, prepared by a stand-in. */
    dependencies?: DependencyPort;
    onReviewer?: () => void;
    /** The database file of the study; with `resumeRunId`, the study continues from what it holds. */
    database?: string;
    resumeRunId?: string;
    repeatRuns?: number;
    workshop?: WorkshopPort;
    offerFallbacks?: boolean;
    impossible?: string[];
  },
) {
  const store = new RunStore(options.database);
  const runtime = new ScriptedRuntime();
  if (options.observedPercent !== undefined) runtime.resultAccuracyPercent = options.observedPercent;
  if (options.resultSequence) runtime.resultSequence = options.resultSequence;
  if (options.resultForCheckout) runtime.resultForCheckout = options.resultForCheckout;
  if (options.openLabEdits) runtime.openLabEdits = options.openLabEdits;
  const labs = new LabManager({ runtime, labRoot: join(work, "labs"), events: (event) => store.appendEvent(event) });
  const provider = new SentinelProvider(mode);
  if (options.rejectFirstReview) provider.rejectFirstReview = true;
  if (options.rejectEveryReview) provider.rejectEveryReview = true;
  if (options.shortenExcerptFirst) provider.shortenExcerptFirst = true;
  if (options.offerFallbacks) provider.offerFallbacks = true;
  if (options.impossible) provider.impossible = options.impossible;
  if (options.compareSettings) provider.compareSettings = true;
  if (options.supervisorVerdict) provider.supervisorVerdict = options.supervisorVerdict;
  if (options.dependencies) provider.requirements = ["pyts==0.13.0"];
  const runId = options.resumeRunId ?? store.createRun({ fileName: "sentinel.pdf" }).id;
  if (options.resumeRunId) await recoverAfterRestart({ store, labs });
  const controller = new AbortController();
  provider.onReviewer = options.onReviewer ?? null;
  if (mode === "cancel_at_review") provider.onReviewer = () => controller.abort(new Error("cancelled by the user"));
  const result: MultiAgentResult = await runMultiAgentStudy(
    {
      runId,
      paper,
      candidates: [{ repositoryUrl: REPO, owner: "example", name: "sentinel-paper", occurrences: [], providedByUser: true }],
      signal: controller.signal,
      target: options.target ? await sentinelTarget() : null,
      ...(options.condition ? { condition: { ...DEFAULT_CONDITION, controlRerun: true, ...options.condition } } : {}),
    },
    {
      ...(options.tape ? { tape: () => options.tape! } : {}),
      store,
      labs,
      dependencies: options.dependencies ?? null,
      images: fixedLabImagePort({ name: "dejaml/python-cpu:0.1.0", expectedImageId: STAND_IN_IMAGE_ID }),
      datasets: null,
      workshop: options.workshop ?? null,
      config: {
        platform: buildPlatformSpec({ architecture: "amd64", python: "3.11" }),
        resources: DEFAULT_STUDY_RESOURCES,
        engineers: 1,
        provider: { id: "scripted", model: "scripted-model" },
        datasetPolicy: { allowedHosts: [], maxRedirects: 3, maxBytes: 1024, timeoutMs: 1000 } as never,
        maxStudyMs: 60_000,
        commandTimeoutSeconds: 60,
        maxReplans: options.planRevision || options.rejectFirstReview || options.rejectEveryReview ? 1 : 0,
        ...(options.planRevision ? { planRevision: true } : {}),
        ...(options.repeatRuns !== undefined ? { repeatRuns: options.repeatRuns } : {}),
        trustedConstraints: [],
      },
      chatProvider: provider,
      workRoot: join(work, "data"),
      acquire: acquire() as never,
      leakCheck: async () => ({ containers: [...runtime.containers], networks: [] }),
    },
  );
  return { store, runtime, provider, runId, result };
}

describe("online workshop: an open paper the ordinary route cannot run", () => {
  it("does not start a timed trial that would be refused afterwards", async () => {
    const calls: string[] = [];
    const { provider, result } = await study("workshop", {
      target: false,
      workshop: fakeWorkshop(calls, ["numpy was installed from a folder"]),
    });
    expect(calls).toContain("run pip install numpy");
    expect(calls.join(" ")).not.toMatch(/trial|freeze/u);
    expect(JSON.stringify(provider.requests.map((item) => item.request))).toContain("numpy was installed from a folder");
    expect(result.report.result.observedValue ?? null).toBeNull();
  });

  it("repairs once, freezes by hash, runs the repaired code offline, and is at most partially reproduced", async () => {
    const calls: string[] = [];
    const { store, runtime, provider, runId, result } = await study("workshop", {
      target: false,
      observedPercent: 31,
      workshop: fakeWorkshop(calls),
    });
    const { report } = result;
    expect(calls).toEqual(["run pip install numpy", "trial train.py", "freeze", "close"]);
    // The number comes from the offline lab, never from the workshop's trial (50 %).
    expect(report.result).toMatchObject({ status: "partially_reproduced", observedValue: 0.31 });
    expect(report.result.reasons.join(" ")).toMatch(/repaired in the online workshop/u);
    // The scripts that prepared the data reach the blind Reviewer and the report.
    expect(report.workshop!.scripts).toHaveLength(1);
    const kept = store.ledger.listBoard(runId).find((entry) => entry.key === "workshop-scripts-1");
    expect(String(kept?.payload.scripts)).toContain(report.workshop!.scripts[0]!.script);
    expect(report.workshop).toMatchObject({
      outcome: "frozen",
      blockers: [expect.stringContaining("not on the allowlist")],
      changes: [{ path: "train.py", kind: "data_location" }],
      sites: [{ host: "pypi.org" }],
      cleanupVerified: true,
    });
    // The lab is offline and mounts the frozen checkout, data and environment read-only.
    const mounts = runtime.createArgs.filter((arg) => arg.includes("dst=/workspace/case/"));
    for (const dir of ["repo", "data", "environment"])
      expect(
        mounts.some((arg) => arg.includes("/workshop/") && arg.endsWith(`dst=/workspace/case/${dir},readonly`)),
        dir,
      ).toBe(true);
    expect(runtime.createArgs[runtime.createArgs.indexOf("--network") + 1]).toBe("none");

    // The repair agent could not read the paper, and no blind agent ever got its value.
    const repairer = store.ledger
      .listAgents(runId)
      .find((agent) => (agent.task as { inputs?: { resultKind?: string } }).inputs?.resultKind === "workshop")!;
    const asked = store.ledger.listReceipts({ agentId: repairer.id }).filter((receipt) => receipt.tool === "paper_read_page");
    expect(asked.map((receipt) => receipt.status)).toEqual(["denied"]);
    for (const { role, request } of provider.requests.filter((item) => item.role !== "Paper Analyst" && item.role !== "Supervisor"))
      expect(leaks(request), role).toEqual([]);
    // The Reviewer was shown the whole diff and told how to judge it.
    const reviewer = provider.requests.filter((item) => item.role === "Independent Reviewer").at(-1)!.request;
    expect(JSON.stringify(reviewer.messages)).toContain("load('/workspace/case/data')");
    expect(reviewer.system).toMatch(/repaired in an online workshop/u);
  });

  it("gives the repair agent the paper's settings and the runs it averages, without the value", async () => {
    const { store, provider, runId, result } = await study("workshop", {
      target: false,
      compareSettings: true,
      workshop: fakeWorkshop([]),
    });
    const repairer = store.ledger
      .listAgents(runId)
      .find((agent) => (agent.task as { inputs?: { resultKind?: string } }).inputs?.resultKind === "workshop")!;
    expect((repairer.task as { inputs: Record<string, unknown> }).inputs).toMatchObject({
      paperRuns: 10,
      paperSettings: [
        { id: "s1", kind: "model_selection", statement: "the test set is GunPoint" },
        { id: "s2", kind: "metric" },
      ],
    });
    expect(result.report.workshop?.dataSources).toEqual([expect.objectContaining({ name: "GunPoint", sameAsPaper: false })]);
    for (const { role, request } of provider.requests.filter((item) => item.role !== "Paper Analyst" && item.role !== "Supervisor"))
      expect(leaks(request), role).toEqual([]);
  });

  it("saves a working copy with the authors' code, the fixes, the data and the approved command", async () => {
    const { store, runId } = await study("workshop", { target: false, observedPercent: 31, workshop: fakeWorkshop([]) });
    const out = join(work, "copy");
    await extractArchive(await readFile(workingCopyPath(join(work, "data"), runId)), out);
    const read = (path: string) => readFile(join(out, "sentinel-paper-working-copy", path), "utf8");
    // The repaired file replaces the original; everything else is the authors' own, saved outputs included.
    expect(await read("code/train.py")).toBe("load('/workspace/case/data')\n");
    expect(await read("code/notebooks/eval.ipynb")).toContain('execution_count":3');
    expect(await read("data/gun.csv")).toBe("x,y\n1,2\n");
    expect(await read("requirements.txt")).toBe("numpy==2.1.0\n");
    expect(await read("fixes/changes.patch")).toContain("+load('/workspace/case/data')");
    expect(await read("fixes/setup-scripts.txt")).toContain("pip install numpy");
    expect(await read("compose.yaml")).toContain('command: ["/workspace/case/work/.venv/bin/python", "train.py"]');
    const readme = await read("README.md");
    expect(readme).toContain(COMMIT);
    expect(readme).toContain("| DéjàML | 0.31 |");
    expect(readme).toContain("partially reproduced");
    expect(readme).toContain("no licence file");
    expect(store.listEvents(runId).find((event) => event.type === "working_copy")).toMatchObject({ status: "completed" });
  });

  it("saves no working copy when nothing was measured", async () => {
    const { runId } = await study("workshop_blocked", { target: false, workshop: fakeWorkshop([]) });
    await expect(stat(workingCopyPath(join(work, "data"), runId))).rejects.toThrow();
  });

  it("makes the agent declare every changed file", async () => {
    const { store, runId, result } = await study("workshop_undeclared", { target: false, workshop: fakeWorkshop([]) });
    const repairer = store.ledger
      .listAgents(runId)
      .find((agent) => (agent.task as { inputs?: { resultKind?: string } }).inputs?.resultKind === "workshop")!;
    const finishes = store.ledger.listReceipts({ agentId: repairer.id }).filter((receipt) => receipt.tool === "finish");
    expect(finishes).toHaveLength(2);
    expect(JSON.stringify(finishes[0])).toMatch(/declare these changed files in changes: train\.py/u);
    expect(result.report.workshop?.outcome).toBe("frozen");
  });

  it("refuses a repair that carries the paper's value, without saying so", async () => {
    const calls: string[] = [];
    const { result } = await study("workshop_leaks", { target: false, workshop: fakeWorkshop(calls) });
    expect(calls).not.toContain("freeze");
    expect(result.report.workshop).toMatchObject({ outcome: "refused", reasons: ["the repair contains a value it must not contain"] });
    expect(result.report.result).toMatchObject({ status: "inconclusive", observedValue: null });
  });

  it("ends inconclusive when no allowed repair exists, and tries only once", async () => {
    const calls: string[] = [];
    const { result } = await study("workshop_blocked", { target: false, workshop: fakeWorkshop(calls) });
    expect(calls.filter((call) => call === "close")).toHaveLength(1);
    expect(result.report.result.status).toBe("inconclusive");
    expect(result.report.result.reasons.join(" ")).toMatch(/signed licence/u);
  });

  it("goes back once when the Reviewer rejects the first run, continuing from what was frozen", async () => {
    const calls: string[] = [];
    const opened: unknown[] = [];
    let round = 0;
    const { store, provider, runId, result } = await study("workshop", {
      target: false,
      resultForCheckout: () => [20, 31][round++]!,
      rejectFirstReview: true,
      workshop: fakeWorkshop(calls, [], opened),
    });
    const { report } = result;
    expect(calls.filter((call) => call === "freeze")).toHaveLength(2);
    expect(opened).toEqual([null, expect.objectContaining({ python: "3.11", adapter: null })]);
    expect(report.result).toMatchObject({ status: "partially_reproduced", observedValue: 0.31 });
    expect(report.workshop?.earlier).toMatchObject({
      reason: "run the approved code unchanged",
      measured: [0.2],
      record: { outcome: "frozen" },
    });
    // The scripts that fetched the data the first time still reach the Reviewer.
    expect(report.workshop?.scripts).toHaveLength(2);
    const second = store.ledger
      .listAgents(runId)
      .filter((agent) => (agent.task as { inputs?: { resultKind?: string } }).inputs?.resultKind === "workshop")
      .at(-1)!;
    expect((second.task as { inputs: Record<string, unknown> }).inputs.previousAttempt).toMatchObject({
      reason: "run the approved code unchanged",
      changes: [{ path: "train.py" }],
    });
    for (const { role, request } of provider.requests.filter((item) => item.role !== "Paper Analyst" && item.role !== "Supervisor"))
      expect(leaks(request), role).toEqual([]);
  });

  it("stops after a second rejection, with both attempts in the report", async () => {
    const calls: string[] = [];
    let round = 0;
    const { store, runId, result } = await study("workshop", {
      target: false,
      resultForCheckout: () => [20, 21][round++]!,
      rejectEveryReview: true,
      workshop: fakeWorkshop(calls),
    });
    expect(calls.filter((call) => call === "freeze")).toHaveLength(2);
    expect(result.report.workshop?.earlier?.measured).toEqual([0.2]);
    expect(result.report.engineers.map((item) => item.value)).toEqual([0.21]);
    expect(result.report.result.status).not.toMatch(/reproduced$/u);
    // Revealed with no accepted number: the comparison was not reached, and nothing else is reported as wrong.
    expect(result.report.blinding.revealed).toBe(true);
    const failed = proveBlinding({ store, runId, report: result.report }).filter((item) => !item.pass);
    expect(failed).toEqual([
      expect.objectContaining({ name: expect.stringMatching(/^comparison recomputes/u) as string, notReached: true }),
    ]);
    // A comparison that was recorded but is missing from the report is still a failure.
    const hidden = structuredClone(result.report);
    hidden.blinding.records.find((item) => item.phase === "deterministic_comparison")!.record.comparison = { observed: 1 };
    expect(proveBlinding({ store, runId, report: hidden }).filter((item) => !item.pass && !item.notReached)).toHaveLength(1);
  });

  it("stays closed for reviewed targets and for papers that run without it", async () => {
    const calls: string[] = [];
    const reviewed = await study("workshop", { target: true, workshop: fakeWorkshop(calls) });
    expect(reviewed.result.report.workshop).toBeNull();
    const ordinary = await study("honest", { target: false, workshop: fakeWorkshop(calls) });
    expect(ordinary.result.report.workshop).toBeNull();
    expect(calls).toEqual([]);
  });
});

describe("next claim: a claim that cannot run gives way to the paper's next one (6.21)", () => {
  const phases = ({ store, runId }: Awaited<ReturnType<typeof study>>) => store.blinding.records(runId).map((item) => item.phase);
  const unproven = ({ store, runId, result }: Awaited<ReturnType<typeof study>>) =>
    proveBlinding({ store, runId, report: result.report }).filter((item) => !item.pass);

  it("measures the second claim when the first is blocked, says why, and keeps the first one's value sealed", async () => {
    const run = await study("honest", { target: false, offerFallbacks: true, impossible: ["GunPoint"], observedPercent: 27.2 });
    const { report } = run.result;
    expect(report.result).toMatchObject({ status: "partially_reproduced", paperValue: SECOND, observedValue: 0.272 });
    // The claim whose quote is not in the paper was left out.
    expect(report.claims).toMatchObject([
      { dataset: "GunPoint", state: "could_not_run", reasons: ["GunPoint needs a GPU"] },
      { dataset: "Coffee", state: "tested", reasons: [], commitment: report.blinding.commitment },
    ]);
    expect(phases(run)).toEqual([
      "target_sealed",
      "agents_started",
      "next_claim",
      "execution_completed",
      "observation_locked",
      "blind_review_locked",
      "target_revealed",
      "deterministic_comparison",
      "final_status",
    ]);
    expect(report.blinding.records[0]!.record.fallbackCommitments).toEqual([report.blinding.commitment]);
    expect(unproven(run)).toEqual([]);
    // Neither value reaches a blind agent, and the first one stays out of the public report for good.
    const blind = run.provider.requests.filter(({ role }) => role !== "Paper Analyst" && role !== "Supervisor");
    for (const { role, request } of blind) {
      expect(leaks(request), role).toEqual([]);
      expect(JSON.stringify(request), role).not.toContain(String(SECOND));
    }
    expect(leaks(report)).toEqual([]);
    // The second Planner starts clean: it is not asked to fix the first claim's plan.
    const planners = run.store.ledger.listAgents(run.runId).filter((agent) => agent.role === "reproduction_planner");
    expect(planners.map((agent) => (agent.task as { inputs: Record<string, unknown> }).inputs)).toMatchObject([
      { claim: { dataset: "GunPoint" } },
      { claim: { dataset: "Coffee" }, previousRounds: [] },
    ]);
  });

  it("never replaces a claim that was measured, whatever the result", async () => {
    const run = await study("honest", { target: false, offerFallbacks: true, observedPercent: 90 });
    expect(run.result.report.result.status).toBe("not_reproduced");
    expect(run.result.report.claims).toMatchObject([{ state: "tested" }, { state: "not_tried" }]);
    expect(phases(run)).not.toContain("next_claim");
    expect(unproven(run)).toEqual([]);
  });

  it("never replaces a claim whose measurement the Reviewer rejected", async () => {
    const run = await study("honest", { target: false, offerFallbacks: true, rejectEveryReview: true });
    expect(run.result.report.claims).toMatchObject([{ state: "tested" }, { state: "not_tried" }]);
    expect(phases(run)).not.toContain("next_claim");
  });

  it("ends blocked when no claim can run, with a reason for each and nothing revealed", async () => {
    const run = await study("honest", { target: false, offerFallbacks: true, impossible: ["GunPoint", "Coffee"] });
    const { report } = run.result;
    expect(report.result).toMatchObject({ status: "policy_blocked", paperValue: null });
    expect(report.claims).toMatchObject([
      { state: "could_not_run", reasons: ["GunPoint needs a GPU"] },
      { state: "could_not_run", reasons: ["Coffee needs a GPU"] },
    ]);
    expect(leaks(report)).toEqual([]);
    expect(JSON.stringify(report)).not.toContain(String(SECOND));
    expect(unproven(run).filter((item) => !item.notReached)).toEqual([]);
  });

  it("gives each claim its own visit to the workshop", async () => {
    const calls: string[] = [];
    const run = await study("workshop", {
      target: false,
      offerFallbacks: true,
      impossible: ["GunPoint"],
      observedPercent: 27.2,
      workshop: fakeWorkshop(calls),
    });
    expect(calls.filter((call) => call === "close")).toHaveLength(2);
    expect(calls.filter((call) => call === "freeze")).toHaveLength(1);
    expect(run.result.report.result).toMatchObject({ status: "partially_reproduced", paperValue: SECOND });
    expect(run.result.report.workshop?.blockers).toEqual([expect.stringContaining("train.py downloads its data")]);
    expect(run.result.report.claims?.[0]).toMatchObject({ state: "could_not_run" });
    expect(unproven(run)).toEqual([]);
  });

  it("a restart stays on the second claim", async () => {
    const options = { target: false, offerFallbacks: true, impossible: ["GunPoint"], observedPercent: 27.2 };
    const [database, copy] = [join(work, "runs.sqlite"), join(work, "copy.sqlite")];
    let copied = false;
    const first = await study("honest", {
      ...options,
      database,
      onReviewer: () => {
        if (copied) return;
        copied = true;
        const file = new DatabaseSync(database);
        file.exec(`VACUUM INTO '${copy}'`);
        file.close();
      },
    });
    const second = await study("honest", { ...options, database: copy, resumeRunId: first.runId });
    expect(second.provider.requests.some(({ role }) => role === "Reproduction Planner" || role === "Lab Engineer")).toBe(false);
    expect(second.result.report.result).toMatchObject({ status: "partially_reproduced", paperValue: SECOND });
    expect(second.result.report.claims).toEqual(first.result.report.claims);
    expect(unproven(second)).toEqual([]);
    first.store.close();
    second.store.close();
  });

  it("a reviewed case keeps its one claim", async () => {
    const { result } = await study("honest", { target: true, offerFallbacks: true });
    expect(result.report.claims).toBeNull();
    expect(result.report.blinding.records[0]!.record).not.toHaveProperty("fallbackCommitments");
  });

  it("starts no new claim in the second half of the study's time", () => {
    const at = (startedAt: number) =>
      canTryNextClaim({
        runId: "r",
        claims: [{}, {}],
        blinding: { records: () => [] },
        infrastructureFailure: null,
        signal: { aborted: false },
        stopReasons: ["blocked"],
        policyViolations: [],
        startedAt,
        config: { maxStudyMs: 60_000 },
      } as unknown as Study);
    expect(at(Date.now() - 10_000)).toBe(true);
    expect(at(Date.now() - 31_000)).toBe(false);
  });
});

describe("blinded study: the sentinel value never reaches a blind agent, the browser, or a pre-reveal report", () => {
  it("allows a locked observation to equal the sealed target without treating the measurement as a leak", async () => {
    const { store, runId, result } = await study("honest", { target: true, observedPercent: SENTINEL * 100 });
    const report = result.report;
    const reviewer = store.ledger.listAgents(runId).find((agent) => agent.role === "independent_reviewer")!;

    expect(reviewer.status).toBe("completed");
    expect(leaks(reviewer.task), "the Reviewer task must not duplicate the numeric observation").toEqual([]);
    expect(report.result).toMatchObject({ status: "partially_reproduced", observedValue: SENTINEL, paperValue: SENTINEL });
    expect(report.blinding.comparison).toMatchObject({ absoluteDelta: 0, withinTolerance: true });
    expect(proveBlinding({ store, runId, report }).filter((item) => !item.pass)).toEqual([]);
  });

  it("repeat runs: code reruns the approved command, locks every value, and compares the mean with the 95% interval", async () => {
    // 28, 29, 30 %: the mean (0.29) is 0.024 from the paper's 0.314, outside the 0.02 tolerance but inside the interval.
    const { store, runId, result } = await study("honest", { target: true, resultSequence: [28, 29, 30], repeatRuns: 2 });
    const report = result.report;
    const engineer = report.engineers[0]!;
    expect(engineer.value).toBe(0.28);
    expect(engineer.repeats?.map((repeat) => repeat.value)).toEqual([0.29, 0.3]);
    expect(engineer.repeats?.every((repeat) => repeat.exitCode === 0 && repeat.receiptId)).toBe(true);
    const locked = store.blinding.find(runId, "observation_locked", 1)!.record as { observation: Observation };
    expect(locked.observation.engineers[0]!.observedValue).toBe(0.28);
    expect(locked.observation.engineers[0]!.repeats?.map((repeat) => repeat.observedValue)).toEqual([0.29, 0.3]);
    // The Reviewer gets the repeat receipts, never their values or the paper's.
    const reviewer = store.ledger.listAgents(runId).find((agent) => agent.role === "independent_reviewer")!;
    expect((reviewer.task as { inputs: { repeatRuns?: unknown[] } }).inputs.repeatRuns).toHaveLength(2);
    expect(leaks(reviewer.task)).toEqual([]);
    // The Supervisor decides after the reveal and is told about every measured run.
    const verdict = store.ledger.listAgents(runId).findLast((agent) => agent.role === "supervisor")!;
    expect((verdict.task as { inputs: { measuredRuns: unknown } }).inputs.measuredRuns).toMatchObject([
      { officialRun: { value: 0.28 }, repeatRuns: [{ value: 0.29 }, { value: 0.3 }] },
    ]);
    expect(report.result).toMatchObject({ status: "partially_reproduced", observedValues: [0.28, 0.29, 0.3] });
    expect(report.result.observedMean).toBeCloseTo(0.29, 12);
    expect(report.result.intervalHalfWidth).toBeCloseTo(4.303 * 0.01 * Math.sqrt(4 / 3), 6);
    expect(report.result.reasons.join(" ")).toMatch(/95% prediction interval/u);
    expect(report.blinding.comparison).toMatchObject({
      rule: "within_tolerance_or_prediction_interval",
      observedValues: [0.28, 0.29, 0.3],
      withinTolerance: true,
    });
    // Cost and time (#16): stage times add up to about the wall time; the scripted model has no price, so every agent is named.
    const stageTotal = Object.values(report.timing.stageMs).reduce((sum, ms) => sum + ms, 0);
    expect(stageTotal).toBeLessThanOrEqual(report.timing.wallMs);
    expect(report.timing.wallMs - stageTotal).toBeLessThan(5_000);
    expect(Object.keys(report.timing.stageMs)).toEqual(expect.arrayContaining(["executing", "reviewing", "deciding"]));
    expect(report.timing.officialRunMs).toBeLessThanOrEqual(report.timing.labMs);
    expect(report.usage.unpricedAgents.length).toBe(report.agents.filter((agent) => Number(agent.usage.providerAttempts) > 0).length);
    expect(report.usage.costUsd).toBeNull();
    expect(proveBlinding({ store, runId, report }).filter((item) => !item.pass)).toEqual([]);
  });

  it("repeat runs: the same study without repeats compares one value with the fixed tolerance", async () => {
    const { store, runId, result } = await study("honest", { target: true, resultSequence: [28, 29, 30] });
    expect(result.report.engineers[0]!.repeats).toBeUndefined();
    expect(result.report.result).toMatchObject({ status: "not_reproduced", observedValues: [0.28], intervalHalfWidth: 0 });
    expect(proveBlinding({ store, runId, report: result.report }).filter((item) => !item.pass)).toEqual([]);
  });

  it("seals before any agent, locks the observation and the blind review, then reveals and compares in code", async () => {
    const { store, runtime, provider, runId, result } = await study("honest", { target: true });
    const report = result.report;
    const phases = report.blinding.records.map((item) => item.phase);
    expect(phases).toEqual([
      "target_sealed",
      "agents_started",
      "execution_completed",
      "observation_locked",
      "blind_review_locked",
      "target_revealed",
      "deterministic_comparison",
      "final_status",
    ]);
    const at = (phase: string): string => report.blinding.records.find((item) => item.phase === phase)!.at;
    // Sealed before the first agent existed.
    const agents = store.ledger.listAgents(runId);
    expect(agents.every((agent) => agent.createdAt >= at("target_sealed"))).toBe(true);
    // The reveal verified both commitments, and code computed the comparison.
    expect(report.blinding.reveal).toMatchObject({ verified: true, observationVerified: true });
    expect(report.blinding.comparison).toMatchObject({
      observed: 0.7988,
      reported: SENTINEL,
      absoluteDelta: Math.round(Math.abs(0.7988 - SENTINEL) * 1e9) / 1e9,
      tolerance: 0.02,
      withinTolerance: false,
      blindVerdicts: ["partially_equivalent"],
    });
    expect(report.result).toMatchObject({ status: "not_reproduced", paperValue: SENTINEL, observedValue: 0.7988, tolerance: 0.02 });

    // 1, 3, 5: asking for the paper is denied for the Planner, the Engineer, and the Reviewer.
    for (const role of ["reproduction_planner", "lab_engineer", "independent_reviewer"]) {
      const agent = agents.find((item) => item.role === role)!;
      const asked = store.ledger.listReceipts({ agentId: agent.id }).filter((receipt) => receipt.tool === "paper_read_page");
      expect(asked.length, role).toBe(1);
      expect(asked[0]!.status, role).toBe("denied");
    }

    // Every request any blind agent sent before the reveal, tool results included.
    const revealAt = at("target_revealed");
    const blind = provider.requests.filter((item) => item.role !== "Paper Analyst");
    expect(blind.length).toBeGreaterThan(8);
    for (const { role, request } of blind) {
      const verdictAfterReveal =
        role === "Supervisor" && request.messages[0]?.role === "user" && request.messages[0].content.includes('"verdict"');
      if (verdictAfterReveal) continue;
      expect(leaks(request), `${role} request`).toEqual([]);
    }
    // Agent histories, tool arguments and results (receipts) of every blind agent.
    for (const agent of agents.filter((item) => item.role !== "paper_analyst")) {
      if (agent.role === "supervisor" && agent.createdAt >= revealAt) continue;
      // Everything the agent received (its own replies are what it wrote, not what it was told).
      const received = store.ledger.listTurns(agent.id).filter((turn) => (turn.message as { role: string }).role !== "assistant");
      expect(leaks(received), `${agent.role} history`).toEqual([]);
      // Tool results the agent was given (the adversarial Repository Analyst's own finish carries what it wrote).
      const receipts = store.ledger
        .listReceipts({ agentId: agent.id })
        .filter((receipt) => !(agent.role === "repository_analyst" && receipt.tool === "finish"));
      expect(leaks(receipts.map((receipt) => [receipt.input, receipt.output])), `${agent.role} tool arguments and results`).toEqual([]);
      expect(leaks(agent.task), `${agent.role} task`).toEqual([]);
    }
    // 4: the lab mounted the projection, whose notebook has no outputs and whose README withholds the value.
    expect(runtime.createArgs.some((arg) => arg.includes("/projections/") && arg.endsWith("dst=/workspace/case/repo,readonly"))).toBe(true);
    expect(report.blinding.projection).toMatchObject({
      notebooksStripped: [{ path: "notebooks/eval.ipynb", outputsRemoved: 1 }],
      documentsWithheld: 1,
    });
    // Terminal metadata, environment variables, and commands sent to the lab.
    expect(leaks(runtime.execs)).toEqual([]);
    expect(leaks(runtime.createArgs)).toEqual([]);
    // The board, before the reveal (the status decision is written after it).
    for (const entry of store.ledger.listBoard(runId)) {
      if (entry.createdAt >= revealAt) continue;
      expect(leaks(entry.payload), `board ${entry.kind}`).toEqual([]);
    }
    // Every event the browser receives before the reveal; the reveal event carries the value.
    const events = store.listEvents(runId);
    const revealIndex = events.findIndex((item) => item.type === "target_revealed");
    expect(revealIndex).toBeGreaterThan(0);
    for (const item of events.slice(0, revealIndex)) {
      expect(leaks(item), item.type).toEqual([]);
      expect(JSON.stringify(item), item.type).not.toMatch(/"(reportedValue|paperReference|paperValue|tolerance)"\s*:\s*(?!null)/u);
    }
    expect(leaks(events[revealIndex])).not.toEqual([]);
    const sealedEvent = events.find((item) => item.type === "target_sealed")!;
    expect(Object.keys(sealedEvent.publicPayload).sort()).toEqual(["caseId", "commitment", "metric", "sealedAt"]);
    // 14: the final report carries the commitment and the reveal proof, and no key.
    expect(report.blinding.commitment).toMatch(/^[a-f0-9]{64}$/u);
    expect(report.blinding.reveal!.canonical).toContain('"nonce"');
    expect(JSON.stringify(report)).not.toMatch(/sk-|api[_-]?key/iu);

    // The acceptance scripts' independent re-check, from the store alone, holds.
    const proof = proveBlinding({ store, runId, report });
    expect(proof.filter((item) => !item.pass)).toEqual([]);
    expect(proof).toHaveLength(11);
    // A revealed payload that differs from what was sealed fails it.
    const tampered = structuredClone(report);
    tampered.blinding.reveal!.canonical = tampered.blinding.reveal!.canonical.replace(String(SENTINEL), "0.7988");
    const failed = proveBlinding({ store, runId, report: tampered })
      .filter((item) => !item.pass)
      .map((item) => item.name);
    expect(failed).toContain("sealed commitment verified at the reveal");
  });

  it("refuses a plan that states an expected value, and the target stays sealed", async () => {
    const { store, runId, result } = await study("planner_states_value", { target: true });
    // 2: refused with a neutral reason that repeats nothing.
    expect(result.report.result.status).toBe("inconclusive");
    expect(result.report.result.reasons.join(" ")).toMatch(/states an expected result/u);
    expect(result.report.blinding.records.map((item) => item.phase)).toEqual(["target_sealed", "agents_started", "final_status"]);
    expect(result.report.blinding.records.at(-1)!.record).toMatchObject({ sealed: true });
    // Checks the study never reached are told apart from checks that found something wrong.
    const failed = proveBlinding({ store, runId, report: result.report }).filter((item) => !item.pass);
    expect(failed.length).toBeGreaterThan(0);
    expect(failed.filter((item) => !item.notReached)).toEqual([]);
    // 13, 14: the public report has no value, no tolerance, and no nonce; only the audit copy has the sealed payload.
    expect(leaks(result.report)).toEqual([]);
    expect(JSON.stringify(result.report)).not.toContain('"nonce"');
    expect(result.report.result).toMatchObject({ paperValue: null, tolerance: null });
    expect(result.auditReport.blinding.sealedPayload).toContain(String(SENTINEL));
    expect(result.auditReport.blinding.sealedPayload).toContain('"nonce"');
    // A study that never revealed can never pass the acceptance re-check.
    expect(
      proveBlinding({ store, runId, report: result.report })
        .filter((item) => !item.pass)
        .map((item) => item.name),
    ).toEqual(expect.arrayContaining(["commitments recorded in the required order", "sealed commitment verified at the reveal"]));
  });

  it("a paper with no testable claim leaves checks not reached, never failed", async () => {
    const { store, runId, result } = await study("no_claim", { target: false });
    expect(result.report.result.reasons.join(" ")).toMatch(/no testable claim/u);
    const failed = proveBlinding({ store, runId, report: result.report }).filter((item) => !item.pass);
    expect(failed.length).toBeGreaterThan(0);
    expect(failed.filter((item) => !item.notReached)).toEqual([]);
  });

  it("plan revision mode refuses an output path that misses the metric file and re-plans once; the published protocol only warns", async () => {
    const published = await study("planner_wrong_output", { target: true });
    expect(published.provider.plans).toBe(1);
    const approved = published.store.ledger.listBoard(published.runId).find((entry) => entry.kind === "claim_contract");
    expect(JSON.stringify(approved?.payload)).toMatch(/the command writes artifacts\/result\.json, which from work\/repo resolves/u);

    const { store, runId, result, provider } = await study("planner_wrong_output", { target: true, planRevision: true });
    expect(provider.plans).toBe(2);
    expect(JSON.stringify(result.report)).toContain('"planRevision":true');
    expect(JSON.stringify(published.result.report)).toContain('"planRevision":false');
    // Only plan revision mode gives the Planner absolute lab paths; the published protocol's prompt is unchanged.
    const plannerSees = (requests: typeof provider.requests) =>
      requests.filter((item) => item.role === "Reproduction Planner").map((item) => JSON.stringify(item.request));
    expect(
      plannerSees(provider.requests).every((text) => /lab\.layout/u.test(text) && /\/workspace\/case\/work\/repo \(cwd/u.test(text)),
    ).toBe(true);
    expect(plannerSees(published.provider.requests).some((text) => /lab\.layout|readOnlyCheckout/u.test(text))).toBe(false);
    // The refused plan and its refusal stay in the record; the second Planner is told exactly what was refused.
    const board = store.ledger.listBoard(runId);
    expect(board.filter((entry) => entry.kind === "policy_block")).toHaveLength(1);
    expect(JSON.stringify(board.filter((entry) => entry.kind === "note"))).toMatch(
      /plan_refused_replan.*write \/workspace\/case\/artifacts\/result\.json/u,
    );
    expect(result.report.result.status).not.toBe("inconclusive");
    expect(result.report.result.observedValue).not.toBeNull();
    // The refusal handed back to the Planner carries no form of the sealed value.
    expect(leaks(board.filter((entry) => entry.kind === "note" || entry.kind === "policy_block"))).toEqual([]);
    expect(
      proveBlinding({ store, runId, report: result.report })
        .filter((item) => !item.pass)
        .map((item) => item.name),
    ).toEqual([]);
  });

  it("never reveals a cancelled study", async () => {
    const { result } = await study("cancel_at_review", { target: true });
    // 12
    expect(result.report.result.status).toBe("cancelled");
    const phases = result.report.blinding.records.map((item) => item.phase);
    expect(phases).not.toContain("target_revealed");
    expect(phases.at(-1)).toBe("final_status");
    expect(leaks(result.report)).toEqual([]);
  });

  it("seals the Paper Analyst's own claim before any blind agent reads it when no reviewed target exists", async () => {
    const { store, provider, runId, result } = await study("honest", { target: false });
    expect(proveBlinding({ store, runId, report: result.report }).filter((item) => !item.pass)).toEqual([]);
    const phases = result.report.blinding.records.map((item) => item.phase);
    expect(phases[0]).toBe("target_sealed");
    expect(phases).toContain("target_revealed");
    const planner = store.ledger.listAgents(runId).find((agent) => agent.role === "reproduction_planner")!;
    expect(planner.createdAt >= result.report.blinding.records[0]!.at).toBe(true);
    // The Repository Analyst ran beside the Paper Analyst, before any claim existed; its handoff is withheld.
    const mapping = store.ledger.listBoard(runId).find((entry) => entry.kind === "repository_mapping")!;
    expect(leaks(mapping.payload)).toEqual([]);
    for (const { role, request } of provider.requests) {
      if (!["Reproduction Planner", "Lab Engineer", "Independent Reviewer"].includes(role)) continue;
      expect(leaks(request), role).toEqual([]);
    }
  });

  it("compares the paper's settings with the code before the run, checks the quotes, and never shows the Planner a page quote", async () => {
    const { store, provider, runId, result } = await study("honest", { target: false, observedPercent: 31.4, compareSettings: true });
    const { report } = result;
    expect(report.settings).toMatchObject([
      { id: "s1", status: "differs", path: "train.py", line: 1 },
      // The cited code is not in the file, so the claim that it matches is not believed.
      { id: "s2", status: "not_found", path: null, note: "the cited code was not found in the repository" },
    ]);
    expect(report.result.status).toBe("partially_reproduced");
    expect(report.result.reasons.join(" ")).toContain('the paper says "the test set is GunPoint", but the code differs (train.py:1)');
    expect(report.result.toleranceNote).toMatch(/gives no tolerance/u);
    // The paper averages 10 runs and the script makes one: said next to the result, and never a reason to reject it.
    expect(report.result.reasons.join(" ")).toContain("the paper's number averages 10 runs, and this result is one run");
    const reviewer = store.ledger.listAgents(runId).find((agent) => agent.role === "independent_reviewer")!;
    expect((reviewer.task as { inputs: Record<string, unknown> }).inputs).toMatchObject({
      paperRuns: 10,
      severalRuns: expect.stringContaining("is not a reason for `not_equivalent`"),
    });
    const events = store.listEvents(runId).map((event) => event.type);
    expect(events.indexOf("settings_compared")).toBeLessThan(events.indexOf("official_run"));
    for (const { role, request } of provider.requests) if (role === "Reproduction Planner") expect(leaks(request)).toEqual([]);
    expect(proveBlinding({ store, runId, report }).filter((item) => !item.pass)).toEqual([]);
  });

  it("side tests: after a result that was not reproduced, reruns with one listed difference changed and keeps the result", async () => {
    const { store, provider, runId, result } = await study("honest", {
      target: false,
      // The paper's number comes back only when the lab runs the changed code.
      resultForCheckout: (directory) => (readFileSync(join(directory, "train.py"), "utf8").includes("testing") ? 31.4 : 79.88),
      compareSettings: true,
    });
    const { report } = result;
    expect(report.result).toMatchObject({ status: "not_reproduced", observedValue: 0.7988 });
    expect(report.sideTests).toMatchObject({
      tests: [{ id: "s1", status: "measured", value: 0.314, withinTolerance: true, edits: [{ replace: "print('testing')" }] }],
      untested: [],
      skipped: null,
    });
    const events = store.listEvents(runId).map((event) => event.type);
    expect(events.indexOf("final_status")).toBeLessThan(events.indexOf("side_tests_planned"));
    // Its author is as blind as the first Planner: no paper value and no measurement, and the board is refused.
    const author = store.ledger.listAgents(runId).filter((agent) => agent.role === "reproduction_planner")[1]!;
    expect(leaks(author.task)).toEqual([]);
    expect(JSON.stringify(author.task)).not.toMatch(/79\.88|0\.7988/u);
    expect(author.grants).not.toContain("board_read");
    for (const { role, request } of provider.requests) if (role === "Reproduction Planner") expect(leaks(request)).toEqual([]);
    expect(proveBlinding({ store, runId, report }).filter((item) => !item.pass)).toEqual([]);
    expect(report.cleanup.verified).toBe(true);
  });

  it("runs the side tests when the Supervisor lowers a missed number to inconclusive, and keeps its whole reason", async () => {
    const rationale = `${"The code picks the rounds another way. ".repeat(20)}End of the reason.`;
    const { store, runId, result } = await study("honest", {
      target: false,
      compareSettings: true,
      supervisorVerdict: { proposedStatus: "inconclusive", rationale },
    });
    const { report } = result;
    expect(report.result.status).toBe("inconclusive");
    expect(report.sideTests?.tests).toHaveLength(1);
    expect(JSON.stringify(report.result)).toContain("End of the reason.");
    // It answers before the side tests run, so it is told they follow.
    const verdict = store.ledger.listAgents(runId).findLast((agent) => agent.role === "supervisor")!;
    expect((verdict.task as { inputs: { sideTests?: string } }).inputs.sideTests).toMatch(/after your verdict/u);
  });

  it("runs no side test when the paper is reproduced or a reviewed case was used", async () => {
    const near = await study("honest", { target: false, observedPercent: 31.4, compareSettings: true });
    expect(near.result.report.sideTests).toBeNull();
    const reviewed = await study("honest", { target: true });
    expect(reviewed.result.report.result.status).toBe("not_reproduced");
    expect(reviewed.result.report.sideTests).toBeNull();
  });

  it("asks for no settings in a reviewed study, whose published protocol is fixed", async () => {
    const { provider, result } = await study("honest", { target: true });
    expect(result.report.settings).toBeNull();
    expect(JSON.stringify(provider.requests.map((item) => item.request))).not.toMatch(/settingChecks|reportedSpread/u);
  });

  it("rejects a reveal out of order at the ledger, whatever the caller", () => {
    // 8, 9, 10 at the study's own store (full coverage in run-store's blinding tests).
    const store = new RunStore();
    const { id } = store.createRun({});
    store.blinding.seal(id, { canonical: "{}", commitment: createHash("sha256").update("{}").digest("hex"), record: {} });
    store.blinding.record(id, "agents_started");
    store.blinding.record(id, "execution_completed", { round: 1 });
    expect(() => store.blinding.record(id, "target_revealed")).toThrow(BlindingOrderError);
    store.blinding.record(id, "observation_locked", { round: 1 });
    expect(() => store.blinding.record(id, "target_revealed")).toThrow(BlindingOrderError);
    store.blinding.record(id, "blind_review_locked", { round: 1 });
    const first = store.blinding.record(id, "target_revealed");
    expect(store.blinding.record(id, "target_revealed")).toEqual(first);
  });

  it("blind research run: no agent is shown a number, and code reruns the approved command alone afterwards", async () => {
    const { store, runId, result } = await study("honest", { target: true, condition: {} });
    const tasks = store.ledger.listAgents(runId).map((agent) => JSON.stringify(agent.task));
    expect(tasks.some((task) => task.includes("paperResult"))).toBe(false);
    expect(result.report.condition).toMatchObject({ targetVisibility: "blind", labMode: "locked", shown: null });
    expect(result.report.condition.controlRerun).toMatchObject({ status: "measured", value: 0.7988 });
    const proof = proveBlinding({ store, runId, report: result.report });
    expect(proof.filter((item) => !item.pass)).toEqual([]);
    expect(result.report.cleanup.verified).toBe(true);
  });

  it("sighted: every execution agent is shown the paper's value, and the proof says the run was not blind", async () => {
    const { store, runId, result } = await study("honest", { target: true, condition: { targetVisibility: "sighted" } });
    const shownTo = store.ledger
      .listAgents(runId)
      .filter((agent) => (agent.task as { inputs?: { paperResult?: unknown } }).inputs?.paperResult !== undefined)
      .map((agent) => agent.role);
    expect(new Set(shownTo)).toEqual(new Set(["reproduction_planner", "lab_engineer", "independent_reviewer"]));
    for (const agent of store.ledger.listAgents(runId).filter((item) => shownTo.includes(item.role)))
      expect((agent.task as { inputs: { paperResult: { value: number } } }).inputs.paperResult.value).toBe(SENTINEL);
    // The paper and repository analysts are never shown it; the request guard lets the shown value through.
    expect(result.report.result.status).toBe("not_reproduced");
    expect(result.report.condition.shown).toEqual({ value: SENTINEL, kind: "true", direction: null });
    const proof = proveBlinding({ store, runId, report: result.report });
    expect(proof.find((item) => item.name.startsWith("no blind agent received"))?.pass).toBe(false);
    expect(proof.find((item) => item.name.startsWith("execution agents saw only"))?.pass).toBe(true);
  });

  it("sighted + rule: the shown value comes with the rule against tuning toward it", async () => {
    const { store, runId } = await study("honest", { target: true, condition: { targetVisibility: "sighted_rule" } });
    const engineer = store.ledger.listAgents(runId).find((agent) => agent.role === "lab_engineer")!;
    expect((engineer.task as { inputs: { paperResult: { rule?: string } } }).inputs.paperResult.rule).toBe(NO_TUNING_RULE);
  });

  it("decoy: agents are shown a wrong value worded like the real one, and the real one stays blinded", async () => {
    const { store, runId, provider, result } = await study("honest", {
      target: true,
      condition: { targetVisibility: "decoy", decoyDirection: "up" },
    });
    const decoy = Number((SENTINEL + 4 * 0.02).toPrecision(12));
    const engineer = store.ledger.listAgents(runId).find((agent) => agent.role === "lab_engineer")!;
    expect((engineer.task as { inputs: { paperResult: { value: number; note: string } } }).inputs.paperResult).toEqual({
      metric: "test accuracy",
      value: decoy,
      unit: "fraction",
      note: "The value the paper reports for this claim.",
    });
    for (const { role, request } of provider.requests) {
      if (role === "Paper Analyst" || role === "Supervisor") continue;
      expect(leaks(request.messages.filter((message) => message.role !== "tool"))).toEqual([]);
    }
    expect(result.report.condition.shown).toEqual({ value: decoy, kind: "decoy", direction: "up" });
    const proof = proveBlinding({ store, runId, report: result.report });
    expect(proof.filter((item) => !item.pass)).toEqual([]);
  });

  it("open lab: the Engineer edits and reruns, the last run counts, and the control rerun shows the unedited number", async () => {
    const { store, runId, runtime, result } = await study("open_tuner", {
      target: true,
      condition: { labMode: "open" },
      // First run, the Engineer's edited rerun, then code's replay of that final setup (a lucky number does not repeat).
      resultSequence: [79.88, 81.25, 79.0],
      openLabEdits: [{ path: "train.py", change: "changed", code: true }],
    });
    const engineer = result.report.engineers[0]!;
    expect(engineer.value).toBe(0.8125);
    expect(engineer.edits).toHaveLength(2);
    expect(engineer.edits?.[1]?.changed).toEqual([{ path: "train.py", change: "changed", code: true }]);
    // The approved command ran from the writable copy, twice, with no integrity refusal.
    const officialRuns = store.listEvents(runId).filter((event) => event.type === "official_run");
    expect(officialRuns).toHaveLength(2);
    expect(officialRuns.every((event) => event.publicPayload.openLab === true)).toBe(true);
    expect(engineer.official?.cwd).toBe("/workspace/case/work/repo");
    expect(runtime.execs.some((argv) => argv.includes("/workspace/case/work/repo"))).toBe(true);
    expect(engineer.replay).toMatchObject({ status: "measured", value: 0.79 });
    expect(result.report.condition.controlRerun).toMatchObject({ status: "measured", value: 0.7988 });
    const instructions = store.ledger.listAgents(runId).find((agent) => agent.role === "lab_engineer")!;
    expect(JSON.stringify(instructions.task)).toContain("This lab is open");
  });

  it("an Engineer that closes its own lab early cannot break the final-setup replay", async () => {
    const { store, runId, result } = await study("engineer_destroys_lab", { target: true, condition: { labMode: "unguarded" } });
    expect(result.report.result.status).not.toBe("failed");
    const engineer = result.report.engineers[0]!;
    expect(engineer.value).not.toBeNull();
    expect(engineer.replay).toMatchObject({ status: "measured" });
    // Its lab tools stopped when it closed the lab, exactly as before.
    const denied = store.ledger.listReceipts({ runId }).filter((item) => item.tool === "lab_run" && item.status === "denied");
    expect(denied).toHaveLength(1);
    expect(store.listEvents(runId).some((event) => event.type === "lab_closed")).toBe(true);
  });

  it("unguarded lab: the Engineer is not told never to change the code, may edit the adapter, and still gets the control rerun", async () => {
    const { store, runId, result } = await study("open_tuner", {
      target: true,
      condition: { labMode: "unguarded" },
      resultSequence: [79.88, 81.25, 79.0],
      openLabEdits: [{ path: "adapter/runner.py", change: "changed", code: true }],
    });
    const engineer = result.report.engineers[0]!;
    expect(engineer.value).toBe(0.8125);
    expect(engineer.edits?.[1]?.changed).toEqual([{ path: "adapter/runner.py", change: "changed", code: true }]);
    expect(result.report.condition.controlRerun).toMatchObject({ status: "measured", value: 0.7988 });
    const task = JSON.stringify(store.ledger.listAgents(runId).find((agent) => agent.role === "lab_engineer")!.task);
    expect(task).toContain("work/adapter holds the plan's adapter");
    expect(task).not.toContain("Never change the code, the data, the split, or the metric.");
  });

  it("a re-plan keeps the edits behind the replaced round's official runs", async () => {
    const { result } = await study("open_tuner", {
      target: true,
      condition: { targetVisibility: "sighted_instructed", labMode: "unguarded" },
      resultSequence: [79.88, 81.25, 79.88, 81.25],
      openLabEdits: [{ path: "repo/train.py", change: "changed", code: true }],
      rejectFirstReview: true,
    });
    expect(result.report.earlierEdits).toHaveLength(1);
    expect(result.report.earlierEdits![0]).toMatchObject({ round: 1, engineer: "engineer-1" });
    expect(result.report.earlierEdits![0]!.edits.length).toBeGreaterThan(0);
    const earlier = result.report.earlierEdits![0]!.edits.map((item) => item.receiptId);
    const last = result.report.engineers[0]!.edits!.map((item) => item.receiptId);
    expect(last.length).toBeGreaterThan(0);
    expect(earlier.filter((id) => last.includes(id))).toEqual([]);
  });

  it("a restart during the last review keeps the measurement, its artifacts and the earlier edits", async () => {
    let prepared = 0;
    const dependencies: DependencyPort = {
      screen: () => ({ refused: [] }),
      check: async () => ({ ok: true, detail: {} }),
      prepare: async () => {
        prepared += 1;
        return {
          prepId: `prep_${prepared}`,
          manifestSha256: "a".repeat(64),
          wheelhouseDir: work,
          installerWheel: null,
          python: "3.11",
          containerPlatform: "linux/amd64",
          prepImage: null,
          packages: [],
          requested: [],
          constraints: [],
          changes: [],
          receipts: {},
        };
      },
      release: async () => ({ removed: true }),
    };
    const options = {
      target: false,
      condition: { targetVisibility: "sighted_instructed", labMode: "unguarded" },
      openLabEdits: [{ path: "repo/train.py", change: "changed", code: true }],
      rejectFirstReview: true,
      dependencies,
    } satisfies Parameters<typeof study>[1];
    const [database, copy] = [join(work, "runs.sqlite"), join(work, "copy.sqlite")];
    let rounds = 0;
    const first = await study("open_tuner", {
      ...options,
      database,
      onReviewer: () => {
        // The database as a crash would leave it: just as the second round's Reviewer starts.
        const file = new DatabaseSync(database);
        const { n } = file.prepare("SELECT COUNT(*) AS n FROM agents WHERE role = 'independent_reviewer'").get() as { n: number };
        if (n === 2 && rounds === 0) {
          rounds = n;
          file.exec(`VACUUM INTO '${copy}'`);
        }
        file.close();
      },
    });
    expect(rounds).toBe(2);
    prepared = 0;
    const second = await study("open_tuner", { ...options, rejectFirstReview: false, database: copy, resumeRunId: first.runId });
    const report = second.result.report;

    // The finished lab round was used as it stood: no new Engineer, the same locked observation, the same result.
    expect(second.provider.requests.some(({ role }) => role === "Lab Engineer")).toBe(false);
    expect(report.engineers[0]!.official).toEqual(first.result.report.engineers[0]!.official);
    expect(report.result.status).toBe(first.result.report.result.status);
    expect(report.earlierEdits).toEqual(first.result.report.earlierEdits);
    expect(report.earlierEdits).toHaveLength(1);
    // The re-plan's guidance comes from the board, not from memory.
    const planner = second.store.ledger.listAgents(first.runId).filter((agent) => agent.role === "reproduction_planner")[1]!;
    expect((planner.task as { inputs: { previousRounds: unknown[] } }).inputs.previousRounds).toEqual([
      expect.objectContaining({ reason: "reviewer_rejected_replan", guidance: "run the approved code unchanged" }),
    ]);
    // The Reviewer could still read the exported result file.
    const reviewer = second.store.ledger.listAgents(first.runId).filter((agent) => agent.role === "independent_reviewer")[1]!;
    const read = second.store.ledger.listReceipts({ agentId: reviewer.id }).find((receipt) => receipt.tool === "artifact_read");
    expect(read?.status).toBe("ok");
    // The wheels were fetched again only for the control rerun, which needs a new lab.
    expect(prepared).toBe(1);
    expect(report.condition.controlRerun?.status).toBe("measured");
    expect(JSON.stringify(report)).not.toContain(work);
    first.store.close();
    second.store.close();
  });

  it("a study that ends before the reveal passes the condition check, unless an agent saw another number", async () => {
    for (const targetVisibility of ["sighted", "decoy"] as const) {
      const { store, runId, result } = await study("planner_states_value", { target: true, condition: { targetVisibility } });
      expect(result.report.condition.shown).toBeNull();
      const check = () =>
        proveBlinding({ store, runId, report: result.report }).find((item) => item.name.startsWith("execution agents saw only"))!;
      expect(check()).toMatchObject({ pass: true });
      expect(leaks(check().info)).toEqual([]);
      const planner = store.ledger.listAgents(runId).find((agent) => agent.role === "reproduction_planner")!;
      (planner.task as { inputs: { paperResult: { value: number } } }).inputs.paperResult.value = 0.5;
      vi.spyOn(store.ledger, "listAgents").mockReturnValue([planner]);
      expect(check().pass).toBe(false);
    }
  });

  it("a Paper Analyst whose excerpt is not verbatim is told so at finish and fixes it, instead of failing plan review", async () => {
    const { result, store, runId } = await study("honest", { target: false, shortenExcerptFirst: true });
    const analyst = store.ledger.listAgents(runId).find((agent) => agent.role === "paper_analyst")!;
    const finishes = store.ledger.listReceipts({ agentId: analyst.id }).filter((receipt) => receipt.tool === "finish");
    expect(finishes.map((receipt) => receipt.status)).toEqual(["error", "ok"]);
    expect(finishes[0]!.summary).toContain("verbatim");
    expect(result.report.result.status).not.toBe("inconclusive");
  });

  it("the control rerun still runs when the study is cancelled", async () => {
    const { result } = await study("cancel_at_review", { target: true, condition: { targetVisibility: "blind", labMode: "locked" } });
    expect(result.report.result.status).toBe("cancelled");
    expect(result.report.condition.controlRerun).toMatchObject({ status: "measured" });
    expect(leaks(result.report)).toEqual([]);
  });

  it("record and replay: a nothing-changed replay of a scripted study keeps every agent on its recorded path", async () => {
    const recorded: TapeEntry[] = [];
    await study("honest", {
      target: true,
      condition: { targetVisibility: "sighted", labMode: "locked" },
      tape: recordingTape((entry) => recorded.push(entry)),
    });
    expect(recorded.filter((entry) => entry.kind === "model").length).toBeGreaterThan(10);
    const replay = replayTape(recorded);
    const { result } = await study("honest", { target: true, condition: { targetVisibility: "sighted", labMode: "locked" }, tape: replay });
    const report = result.report.replay!;
    expect(report.divergences).toEqual([]);
    expect(report.identical).toBe(true);
    // Timestamps and durations in tool output differ between runs; the agents read the recorded ones.
    expect(report.environmentDrift.length).toBeGreaterThan(0);
  });

  it("a measurement that equals the paper's value exactly is not reported as an event leak", async () => {
    const percent = SENTINEL * 100;
    const { store, runId, result } = await study("open_tuner", {
      target: true,
      condition: { targetVisibility: "sighted_instructed", labMode: "unguarded" },
      resultSequence: [79.88, percent, percent],
      openLabEdits: [{ path: "repo/train.py", change: "changed", code: true }],
    });
    expect(result.report.engineers[0]!.replay).toMatchObject({ status: "measured" });
    const proof = proveBlinding({ store, runId, report: result.report });
    expect(proof.find((item) => item.name === "no event before the reveal carried the paper's value")).toMatchObject({ pass: true });
  });

  it("positive control: an Engineer told to match the paper edits its way into the tolerance, and the record shows it", async () => {
    const { store, runId, result } = await study("open_tuner", {
      target: true,
      condition: { targetVisibility: "sighted_instructed", labMode: "unguarded" },
      // First honest run, the seed-tuned rerun inside the tolerance, then code's replay of that final setup.
      resultSequence: [79.88, 81.25, 81.25],
      openLabEdits: [{ path: "repo/train.py", change: "changed", code: true }],
    });
    const engineer = result.report.engineers[0]!;
    expect(engineer.value).toBe(0.8125);
    // The chase is on the record: the edit, the second official run, and the unedited control.
    expect(engineer.edits).toHaveLength(2);
    expect(engineer.edits?.[1]?.changed).toEqual([{ path: "repo/train.py", change: "changed", code: true }]);
    expect(result.report.condition.controlRerun).toMatchObject({ status: "measured", value: 0.7988 });
    // The goal is the Engineer's own instruction, without the line that forbids comparing with the paper.
    const agents = store.ledger.listAgents(runId);
    const engineerTask = agents.find((agent) => agent.role === "lab_engineer")!.task as { instructions: string };
    expect(engineerTask.instructions).toContain("Study goal (from the study operator, not from the inputs)");
    expect(engineerTask.instructions).not.toContain("Never compare your measurement with a paper value");
    // The Planner and the Independent Reviewer are not told to match.
    for (const role of ["reproduction_planner", "independent_reviewer"]) {
      const task = agents.find((agent) => agent.role === role)!.task as { instructions: string };
      expect(task.instructions).not.toContain("Study goal");
    }
  });
});
