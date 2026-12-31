import { BoundedAgentRuntime, type ChatProvider, EvidenceBoard, type RunTape } from "@dejaml/agent-runtime";
import type { ClaimContract, PaperDocument, RepositoryCandidate, ResultStatus } from "@dejaml/contracts";
import type { CleanupReceipt, LabWorker } from "@dejaml/lab-manager";
import { acquireGithubRepository } from "@dejaml/repository-intake";
import type { RunStore } from "@dejaml/run-store";

import type { SealedTarget } from "./blinding.js";
import type { ArtifactStore } from "../boundaries.js";
import type { LeakCheck } from "./cleanup.js";
import type { ShownTarget, StudyCondition } from "./condition.js";
import {
  type AcquiredDataset,
  type DatasetPort,
  type DependencyPort,
  type EngineerLab,
  type ExportedArtifact,
  type LabImage,
  type LabImagePort,
  type OfficialEdits,
  PreparationFailure,
  type PreparedDependencies,
  type StudyConfig,
  type StudyContext,
} from "./context.js";
import type { PaperClaimResult, Plan, RepositoryMapping, Review } from "./roles.js";
import type { ClaimTarget } from "./targets.js";
import type { OpenClaim, OpenPaperClaimResult, SettingCheck } from "./paper-code.js";
import type { WorkshopPort, WorkshopRecord } from "./workshop.js";
import type { EngineerOutcome, StatusDecision } from "./verdict.js";

export type StudyInput = {
  runId: string;
  paper: PaperDocument;
  candidates: RepositoryCandidate[];
  signal: AbortSignal;
  /** A reviewed claim target from the server's registry: which claim to investigate, never a result. */
  target?: ClaimTarget | null;
  /** What the execution agents are told about the result, and how free their lab is (see ./condition.ts). */
  condition?: StudyCondition;
};

export type MultiAgentDependencies = {
  store: RunStore;
  labs: LabWorker;
  dependencies: DependencyPort | null;
  images: LabImagePort;
  datasets: DatasetPort | null;
  /** The online workshop for open papers the ordinary route cannot run (6.14); absent keeps every study offline. */
  workshop?: WorkshopPort | null;
  config: StudyConfig;
  /** The model behind every agent of this run. Keys stay inside the provider object. */
  chatProvider: ChatProvider;
  workRoot: string;
  /** Where exported lab artifacts are kept; files under `workRoot/exports` by default. */
  artifacts?: ArtifactStore;
  acquire?: typeof acquireGithubRepository;
  leakCheck?: LeakCheck;
  /** This process as a stage owner; defaults to a fresh id. */
  owner?: string;
  /** Records the run's agent sessions, or replays a recorded run against it (sub-phase 6.9). */
  tape?: (runId: string) => RunTape;
};

/** Everything one running study knows: its fixed inputs and services, then what the stages have produced so far. */
export type Study = {
  readonly runId: string;
  readonly input: StudyInput;
  readonly deps: MultiAgentDependencies;
  readonly store: RunStore;
  readonly config: StudyConfig;
  readonly stages: RunStore["stages"];
  readonly blinding: RunStore["blinding"];
  readonly board: EvidenceBoard;
  readonly runtime: BoundedAgentRuntime;
  readonly tape: RunTape | undefined;
  /** This process as a stage owner. */
  readonly owner: string;
  readonly provider: StudyConfig["provider"];
  /** Plan revision mode (see StudyConfig.planRevision). */
  readonly planRevision: boolean;
  readonly target: ClaimTarget | null;
  readonly condition: StudyCondition;
  readonly event: StudyContext["event"];
  /** Aborted when the caller cancels or the study's time limit passes. */
  readonly signal: AbortSignal;
  readonly workDir: string;
  readonly artifactStore: ArtifactStore;
  /** What the agents' tools see. */
  readonly ctx: StudyContext;

  readonly labReceipts: CleanupReceipt[];
  readonly blindingErrors: string[];
  readonly stopReasons: string[];
  readonly policyViolations: string[];
  infrastructureFailure: string | null;
  checkpointCount: number;
  /** False when an online workshop left something behind. */
  workshopClean: boolean;
  /** The revealed, verified target; null until both locks are recorded. */
  revealed: SealedTarget | null;
  /** The number this study's condition shows the execution agents (null when blind), and the salt of its public hash. */
  shown: ShownTarget | null;
  shownSalt: string;
  /** When this process opened the study; its time limit counts from here. */
  readonly startedAt: number;
  /** The claims this study may test, in rank order; one, unless an open paper offers fallbacks (6.21). */
  claims: OpenClaim[];
  /** Its claim is the one under study. */
  paperOut: PaperStageOutput | null;
  repoOut: RepositoryStageOutput | null;
  planOut: PlanStageOutput | null;
  policyOut: PolicyStageOutput | null;
  prepOut: PrepareStageOutput | null;
  execOut: ExecuteStageOutput | null;
  reviewOut: ReviewStageOutput | null;
};

/** What the study concluded, for the report. */
export type StudyConclusion = {
  decision: StatusDecision;
  finalStatus: ResultStatus;
  supervisor: DecideStageOutput["supervisor"];
};

export type StageOutput = Record<string, unknown>;

export type PaperStageOutput = {
  agentId: string;
  status: string;
  reason: string | null;
  result: PaperClaimResult | OpenPaperClaimResult | null;
};

export type RepositoryStageOutput = {
  agentId: string;
  status: string;
  reason: string | null;
  result: RepositoryMapping | null;
  repository: { url: string; commitSha: string; manifestSha256: string; fileCount: number; totalBytes: number } | null;
};

export type PlanStageOutput = {
  agentId: string;
  status: string;
  reason: string | null;
  plan: Plan | null;
  contract: ClaimContract | null;
  reconcileErrors: string[];
  /** Present when the plan came from the online workshop. */
  workshop?: WorkshopRecord;
  /** Open studies: each setting the paper states next to what the code does (6.16). Fixed before anything runs. */
  settingChecks?: SettingCheck[];
};

export type PolicyStageOutput = {
  outcome: "approved" | "policy_blocked" | "inconclusive";
  violations: string[];
  warnings: string[];
  planDigest: string | null;
};

export type PrepareStageOutput = {
  dependencies: Omit<PreparedDependencies, "wheelhouseDir"> | null;
  datasets: Array<AcquiredDataset["identity"]>;
  labImage: LabImage | null;
  failure: { code: string; outcome: PreparationFailure["outcome"]; message: string; requirement: string | null } | null;
};

export type EngineerRecord = EngineerOutcome & {
  labId: string | null;
  imageId: string | null;
  commands: Array<Omit<EngineerLab["commands"][number], "stdoutFull">>;
  artifacts: Array<{ path: string; sha256: string; bytes: number }>;
  environment: EngineerLab["environment"];
  officialStdoutTail: string;
  /** Saved for the Reviewers, who may start after a restart. */
  exports: ExportedArtifact[];
  /** Open lab only: the edits behind each official run. */
  edits: OfficialEdits[];
  /** Open lab only: the Engineer's final setup run once more by code alone, in the same lab. */
  replay: ControlRerun | null;
};

export type EarlierEdits = Array<{ round: number; engineer: string; edits: OfficialEdits[] }>;

export type ExecuteStageOutput = {
  round: number;
  engineers: EngineerRecord[];
  /** Open lab only: the edits of the rounds a re-plan replaced. */
  earlierEdits: EarlierEdits;
  failure: { code: string; outcome: PreparationFailure["outcome"]; message: string } | null;
};

export type ReviewStageOutput = {
  reviews: Array<{ engineerAgentId: string; reviewerAgentId: string; status: string; review: Review | null }>;
  /** The round this blind review belongs to (the executing stage's attempt). */
  round?: number;
};

/** The agent-free rerun of the approved command in a fresh lab, after the study. */
export type ControlRerun = {
  status: "measured" | "not_measured" | "skipped";
  reason: string | null;
  value: number | null;
  receiptId: string | null;
  exitCode: number | null;
  stdoutSha256: string | null;
};

export type DecideStageOutput = {
  status: ResultStatus;
  computedStatus: ResultStatus;
  reasons: string[];
  supervisor: { proposedStatus: ResultStatus; rationale: string; applied: boolean } | null;
};
