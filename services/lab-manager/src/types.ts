import type {
  ArgvCommandSchema,
  Attempt,
  ContainerPlatform,
  EvidencePointerSchema,
  PreparationStepSchema,
  RunEventInput,
  RunEventType,
} from "@dejaml/contracts";
import type { z } from "zod";

import type { ImageReadiness } from "./images.js";
import type { ObserveOptions } from "./observer.js";
import type { BoundedText, ContainerRuntime, OutputStream } from "./runtime.js";
import type { LabSpec } from "./spec.js";

export type LabEventInput = RunEventInput;
export type LabEventSink = (event: LabEventInput) => unknown;

/** Publishes one lab event, reported as the Lab Engineer. */
export type LabEmit = (
  runId: string,
  type: RunEventType,
  status: LabEventInput["status"],
  summary: string,
  publicPayload: Record<string, unknown>,
  evidence?: Array<z.infer<typeof EvidencePointerSchema>>,
) => void;

export type LabState = "ready" | "preparing" | "running" | "idle" | "cancelled" | "timed_out" | "failed" | "destroyed";

export type LabHandle = {
  labId: string;
  runId: string;
  containerName: string;
  image: string;
  imageId: string;
  /** The platform-specific manifest digest (or a registry digest) of the image the container runs. */
  imageDigest: string | null;
  platform: ContainerPlatform;
  createdAt: string;
};

export type AttemptRequest = {
  number: number;
  label: "baseline" | "modified";
  command: z.input<typeof ArgvCommandSchema>;
  changes?: string[];
  onOutput?: (stream: OutputStream, chunk: string) => void;
  /** Publish live output, telemetry, and artifact-change events while the attempt runs. */
  observe?: boolean | ObserveOptions;
};

export type AttemptOutcome = {
  attempt: Attempt;
  stdout: BoundedText;
  stderr: BoundedText;
  durationMs: number;
  artifacts: ArtifactSummary[];
};

export type ArtifactSummary = {
  path: string;
  bytes: number;
  sha256: string;
};

export type ArtifactContent = ArtifactSummary & {
  content: Buffer;
};

/** One agent tool command: bounded output, its own time limit, and the artifacts afterwards. */
export type CommandOutcome = {
  command: z.infer<typeof ArgvCommandSchema>;
  exitCode: number | null;
  timedOut: boolean;
  stdout: BoundedText;
  stderr: BoundedText;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  artifacts: ArtifactSummary[];
  /** Processes the command left running in the background, stopped afterwards. */
  strayProcesses: string[];
  /** Size of the scratch directory after the command. */
  scratchBytes: number | null;
};

/** One read-only look at the lab's files, run inside the container as the lab user. */
export type InspectRequest =
  | { op: "list"; path: string; depth?: number }
  | { op: "read"; path: string; offset?: number; maxBytes?: number }
  | { op: "search"; path: string; pattern: string; maxMatches?: number };

/** Largest file an agent may write in one call; it travels base64-encoded in one argv entry. */
export const MAX_SCRATCH_FILE_BYTES = 64 * 1024;

export type PreparationRecord = {
  step: z.infer<typeof PreparationStepSchema>;
  exitCode: number | null;
  stdout: BoundedText;
  stderr: BoundedText;
};

export type CleanupReceipt = {
  labId: string;
  runId: string;
  containerName: string;
  /** Null only for an orphan whose labels could not be read. */
  platform: ContainerPlatform | null;
  imageId: string | null;
  imageDigest: string | null;
  reason: string;
  containerRemoved: boolean;
  artifactDirectoryRemoved: boolean;
  verifiedAbsent: boolean;
  destroyedAt: string;
  errors: string[];
};

export type LabRecord = {
  handle: LabHandle;
  spec: LabSpec;
  state: LabState;
  hostArtifactsDir: string;
  hostLabDir: string;
  frozen: boolean;
  /** PID of the lab's keep-alive process inside the container, learned before the first agent command. */
  mainPid: number | null;
  hostScratchDir: string | null;
  activeAbort: AbortController | null;
  killReason: "cancelled" | "timed_out" | null;
  receipt: CleanupReceipt | null;
  /** Kills the lab when its overall lifetime ends. */
  lifetime: ReturnType<typeof setTimeout> | null;
  expired: boolean;
};

export type LabManagerOptions = {
  runtime?: ContainerRuntime;
  /** Host directory that holds one private subdirectory per lab. */
  labRoot?: string;
  events?: LabEventSink;
  now?: () => Date;
  /** When set, a lab waits for any in-flight preparation of its image before inspecting it. */
  images?: Pick<ImageReadiness, "whenSettled">;
};

/** What `createLab` checked on the created container before starting it. */
export type SealedLabAudit = {
  network: "none";
  readOnlyRoot: true;
  capDrop: "ALL";
  noNewPrivileges: true;
  privileged: false;
  user: string;
  dockerSocketMounted: false;
  writableMounts: string[];
  envKeys: string[];
};

export class LabError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "LabError";
    this.code = code;
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
