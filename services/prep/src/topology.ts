import { randomBytes } from "node:crypto";

import type { RuntimeCommandResult } from "@dejaml/lab-manager";

import { PrepError } from "./errors.js";
import type { PrepContainerIdentity } from "./identity.js";
import type { DiskReceipt, PrepImageIdentity, ResolverInfo } from "./prep-types.js";
import { tail } from "./report.js";
import { spaceError } from "./space.js";

export const PREP_LABEL = "dejaml.prep";
export const RUN_LABEL = "dejaml.run";

/** One call's network, containers and temp directory, created and removed together. */
export type Topology = {
  prepId: string;
  runId: string;
  network: string;
  proxy: string;
  tempDir: string;
  containers: string[];
  networkCreated: boolean;
  image: PrepImageIdentity | null;
  resolver: ResolverInfo | null;
  index: { indexUrl: string; allowedHosts: string[] };
  disk: DiskReceipt;
};

export type CallSignals = {
  signal: AbortSignal;
  user: AbortSignal | undefined;
  quota: AbortController;
  quotaViolation: string | null;
  timeoutSeconds: number;
};

export type WorkerRun = { result: RuntimeCommandResult; stderrTail: string; oomKilled: boolean };

export function hexId(): string {
  return randomBytes(16).toString("hex");
}

export function toPrepError(error: unknown, signals: CallSignals): PrepError {
  if (signals.quotaViolation) return spaceError(signals.quotaViolation);
  if (signals.user?.aborted) return new PrepError("cancelled", "dependency preparation was cancelled");
  if (signals.signal.aborted) {
    return new PrepError("timeout", `dependency preparation exceeded ${signals.timeoutSeconds}s`);
  }
  if (error instanceof PrepError) return error;
  return new PrepError("runtime_error", error instanceof Error ? error.message : String(error));
}

export function checkAborted(signals: CallSignals): void {
  if (signals.signal.aborted) throw toPrepError(undefined, signals);
}

/** A failed Docker command as a typed error: image and platform problems are not runtime faults. */
export function dockerFailure(what: string, stderr: string): PrepError {
  const detail = tail(stderr);
  if (/does not (?:match|provide) the specified platform|image operating system .* cannot be used on this platform/iu.test(stderr)) {
    return new PrepError("platform_mismatch", `${what} failed: the preparation image is not available for the requested platform`, {
      detail,
    });
  }
  if (/No such image|pull access denied|manifest unknown/iu.test(stderr)) {
    return new PrepError("image_unavailable", `${what} failed: the preparation image is not available locally`, { detail });
  }
  return new PrepError("runtime_error", `${what} failed`, { detail });
}

export function topologyLabels(topology: Topology): string[] {
  return ["--label", `${PREP_LABEL}=${topology.prepId}`, "--label", `${RUN_LABEL}=${topology.runId}`];
}

export function hardeningArgs(identity: PrepContainerIdentity): string[] {
  return ["--user", identity.user, "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges"];
}
