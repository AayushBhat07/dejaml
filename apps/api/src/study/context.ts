import type {
  ClaimContract,
  CommandReceipt,
  ContainerPlatform,
  PaperDocument,
  PlatformSpec,
  RepositoryCandidate,
  ResourceBudgetSchema,
  RunEvent,
  RunEventType,
  WorkStage,
} from "@dejaml/contracts";
import type { AgentOutcome, AgentRole, EvidenceBoard } from "@dejaml/agent-runtime";
import type { ArtifactSummary, LabWorker } from "@dejaml/lab-manager";
import type { FetchPolicy } from "@dejaml/net-guard";
import type { acquireGithubRepository, RepositoryReceipt } from "@dejaml/repository-intake";
import type { RunStore } from "@dejaml/run-store";
import type { z } from "zod";

import type { SealedValues } from "./blinding.js";
import type { StudyCondition } from "./condition.js";
import type { Projection } from "./projection.js";
import type { FrozenRepair, LiveWorkshop, WorkshopPort } from "./workshop.js";

export type ResourceBudget = z.infer<typeof ResourceBudgetSchema>;

/** The fixed lab layout every engineer sees, relative to the lab workdir. */
export const LAB_LAYOUT = {
  workdir: "/workspace/case",
  repoDir: "repo",
  wheelsDir: "wheels",
  dataDir: "data",
  /** A frozen workshop environment, copied to `venv` before the run (6.14). */
  environmentDir: "environment",
  scratchDir: "work",
  artifactsDir: "artifacts",
  /** Writable copy of the checkout, made by the orchestrator when the plan asks for it. */
  workRepo: "work/repo",
  /** Where the plan's adapter is written; covered by the integrity check. */
  adapterDir: "work/adapter",
  venv: "/workspace/case/work/.venv",
} as const;

export type StudyConfig = {
  /** Where the lab runs: architecture, Python, CPU-only policy, package index. The plan's Python replaces `python`. */
  platform: PlatformSpec;
  resources: ResourceBudget;
  /** Independent Lab Engineers per execution round, each in its own lab (1 to 3). */
  engineers: number;
  provider: { id: string; model: string };
  datasetPolicy: FetchPolicy;
  /** Whole-study wall clock. */
  maxStudyMs: number;
  /** Largest per-command timeout; the official run gets min(this, 4 × the plan's expected runtime). */
  commandTimeoutSeconds: number;
  /** Re-plans allowed in one study; each typed reason is allowed once. */
  maxReplans: number;
  /**
   * Plan revision mode, for models that slip on paths. The plan review also refuses an output
   * argument that would miss the metric file (otherwise only a warning), and a plan the review finds
   * unusable (never a policy block) goes back to the Planner once with the exact refusal. The refused
   * plan and the refusal stay on the board and in the run record. Off by default: the published protocol.
   */
  planRevision?: boolean;
  /** Multiplies every agent's wall-clock limit (1 to 10), for a slow local model; iteration and tool-call limits are unchanged. */
  agentWallClockScale?: number;
  /**
   * The model's context window in tokens, for a local model with a small one (such as 32k or 48k). When set,
   * every agent's conversation rolls over, and each tool result and model turn is capped, to fit in it.
   */
  contextTokens?: number;
  /**
   * The project-owned compatibility constraints file (never the repository or a model).
   * A plan may apply only constraints listed here; each one used is reported.
   */
  trustedConstraints: Array<{ requirement: string; reason: string }>;
  /**
   * Repeats of the approved official command, run by code after an engineer's measured run (#12): 0 to 4,
   * default 0 here (the server sets DEJAML_REPEAT_RUNS, default 2). Their spread sets the prediction interval.
   */
  repeatRuns?: number;
  /** Repeats are skipped when they would take more than this share of the lab time limit (default 0.5). */
  repeatMaxShare?: number;
};

// ---------------------------------------------------------------------------
// Ports: what the orchestrator needs from preparation, images, and datasets.
// Local implementations live in ./ports.ts; an AWS deployment swaps them.

/** A typed preparation outcome that is not a success. */
export class PreparationFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
    /** What the failure means for the study. */
    readonly outcome: "policy_blocked" | "inconclusive" | "replan" | "failed",
    readonly requirement: string | null = null,
  ) {
    super(message);
    this.name = "PreparationFailure";
  }
}

export type PreparedPackage = { name: string; version: string; filename: string; sha256: string; bytes: number; tags: string };

export type PreparedDependencies = {
  prepId: string;
  manifestSha256: string;
  /** Host path of the verified wheelhouse; mounted read-only, never reported. */
  wheelhouseDir: string;
  installerWheel: string | null;
  python: string;
  containerPlatform: string;
  prepImage: { name: string; digest: string | null } | null;
  packages: PreparedPackage[];
  requested: string[];
  constraints: Array<{ requirement: string; reason: string }>;
  /** Every version the constraints changed, reported as is. */
  changes: string[];
  receipts: Record<string, unknown>;
};

export type DependencyScreen = { refused: Array<{ requirement: string; code: string; reason: string }> };

export type DependencyPort = {
  /** Static checks with no network: URLs, local paths, source builds, GPU packages. */
  screen(requirements: string[], platform: PlatformSpec): DependencyScreen;
  /** Whether binary wheels exist for these requirements on the platform (no download). */
  check(input: {
    runId: string;
    platform: PlatformSpec;
    requirements: string[];
    signal: AbortSignal;
  }): Promise<{ ok: boolean; detail: Record<string, unknown> }>;
  prepare(input: {
    runId: string;
    platform: PlatformSpec;
    requirements: string[];
    constraints: Array<{ requirement: string; reason: string }>;
    signal: AbortSignal;
  }): Promise<PreparedDependencies>;
  release(prepared: PreparedDependencies): Promise<{ removed: boolean }>;
};

export type LabImage = {
  name: string;
  imageId: string;
  digest: string | null;
  containerPlatform: ContainerPlatform;
  python: string;
  /** The public, digest-pinned Python image it was built from; absent for a pre-built image. */
  base?: string;
};

export type LabImagePort = {
  /** Resolves (inspects, pulls, or builds) the lab image for the platform; throws PreparationFailure with outcome `failed`. */
  ensure(input: { platform: PlatformSpec; signal: AbortSignal }): Promise<LabImage>;
};

export type DatasetIdentity = {
  name: string;
  requestedUrl: string;
  finalUrl: string;
  sha256: string;
  bytes: number;
  checksumVerified: boolean;
  extracted: { fileCount: number; totalBytes: number; listingDigest: string } | null;
  fetchedAt: string;
};

export type AcquiredDataset = { identity: DatasetIdentity; root: string; labPath: string };

export type DatasetPort = {
  acquire(input: {
    runId: string;
    name: string;
    url: string;
    sha256: string | null;
    extract: boolean;
    destinationDir: string;
    signal: AbortSignal;
  }): Promise<AcquiredDataset>;
  release(dataset: AcquiredDataset): Promise<{ removed: boolean }>;
};

// ---------------------------------------------------------------------------

/** A command run in a lab, as recorded for evidence. */
export type CommandRecord = CommandReceipt & {
  startedAt: string;
  endedAt: string;
  stdoutTail: string;
  stderrTail: string;
  /** True for a run of the approved command through lab_run_official. */
  official: boolean;
  /** Full bounded stdout, kept only for official runs (the metric is parsed from it). */
  stdoutFull: string | null;
  stdoutTruncated: boolean;
};

export type EngineerLab = {
  agentId: string;
  label: string;
  labId: string;
  imageId: string;
  platform: ContainerPlatform;
  commands: CommandRecord[];
  /** Latest digest of each file under artifacts/, from command outcomes. */
  artifacts: Map<string, ArtifactSummary>;
  /** Digest of work/repo (when used), the adapter directory, and the venv, taken right after setup. */
  integrity: { workRepo: string | null; venv: string | null; adapter: string | null };
  environment: { python: string | null; distributions: Array<{ name: string; version: string }> } | null;
  official: CommandRecord | null;
  /** Open lab only: what each official run changed in work/repo relative to the checkout. */
  edits: OfficialEdits[];
  /** The approved adapter as written into the lab, so an open lab's edit record can diff it. */
  adapter: { path: string; content: string } | null;
  dependencyRequest: { requirements: string[]; reason: string } | null;
  destroyed: boolean;
  /**
   * The Engineer called lab_destroy. Its lab tools stop, but the orchestrator destroys the lab only
   * once its own work there is done (an open lab's final-setup replay runs in this lab).
   */
  closedByEngineer?: boolean;
};

export type OfficialEdits = {
  receiptId: string;
  /**
   * Files added, changed or removed in work/repo relative to the read-only
   * checkout, at the moment of the run. `code` marks code and configuration;
   * outputs an earlier run left behind are listed too, with `code` false.
   */
  changed: Array<{ path: string; change: "added" | "changed" | "removed"; code: boolean }>;
  /** A unified diff of the text files, capped; its full digest is kept even when it is cut. */
  diff: string;
  diffSha256: string;
  diffTruncated: boolean;
};

export type ExportedArtifact = ArtifactSummary & { hostPath: string; text: string | null };

export type LaunchOptions<T> = {
  stage: WorkStage;
  label: string;
  objective: string;
  inputs: Record<string, unknown>;
  schema: z.ZodType<T>;
  parentAgentId?: string | null;
  idSalt?: string | number;
  /** Launches the Planner as the online workshop's repair agent, with that role's tools and limits (6.14). */
  workshop?: Pick<WorkshopPort, "maxInputTokens" | "maxMinutes">;
  /** Launches the Planner to write side tests, with repository tools only and no board, which holds the result by then (6.16). */
  sideTests?: boolean;
};

export type StudyContext = {
  runId: string;
  paper: PaperDocument;
  candidates: RepositoryCandidate[];
  store: RunStore;
  labs: LabWorker;
  dependencies: DependencyPort | null;
  /** The study's shared evidence board. */
  board: EvidenceBoard;
  config: StudyConfig;
  /** Private per-run directory on the host (checkouts, datasets, exports). */
  workDir: string;
  acquire: typeof acquireGithubRepository;
  /** The pinned checkout; `commitSha` is set on resume so the same commit is fetched again. */
  repository: { receipt: RepositoryReceipt; dir: string; root: string } | null;
  /**
   * The execution projection of the checkout (notebook outputs stripped, the
   * sealed value withheld from documentation). Repository tools and labs read
   * this, never the original.
   */
  projection: Projection | null;
  /**
   * Trusted code only: the sealed value and those of the paper's other sealed
   * claims, used to withhold them from projections and to refuse any agent
   * request that carries one. No tool returns them.
   */
  sealedForScan: SealedValues | null;
  /** What the execution agents are told about the paper's result, and how free their lab is. */
  condition: StudyCondition;
  pinnedCommit: string | null;
  contract: ClaimContract | null;
  planDigest: string | null;
  prepared: PreparedDependencies | null;
  datasets: AcquiredDataset[];
  /** The open online workshop, only while its agent works. */
  workshop: LiveWorkshop | null;
  /** The frozen result of the workshop; labs mount it instead of the projection. */
  repaired: FrozenRepair | null;
  labsByAgent: Map<string, EngineerLab>;
  exports: Map<string, ExportedArtifact[]>;
  /** The only way to start an agent: it applies the study's condition, limits and provider. */
  launch: <T>(role: AgentRole, options: LaunchOptions<T>) => Promise<{ agentId: string; done: Promise<AgentOutcome<T>> }>;
  /** Exports the lab's artifacts and destroys it; later lab tools are refused. */
  finishLab: (agentId: string, reason: string) => Promise<void>;
  event: (type: RunEventType, status: RunEvent["status"], summary: string, payload?: Record<string, unknown>) => void;
};
