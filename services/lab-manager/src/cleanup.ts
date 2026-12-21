import { readdir, rm } from "node:fs/promises";
import { join, posix } from "node:path";

import { LAB_LABEL, listLabContainers } from "./container.js";
import { NORMALIZE_WRITABLE_DIRS_PY } from "./in-lab-scripts.js";
import { mountArgument } from "./mount-rules.js";
import type { ContainerRuntime } from "./runtime.js";
import { errorMessage, type CleanupReceipt, type LabRecord } from "./types.js";

const LAB_ID_PATTERN = /^lab_[a-f0-9]{32}$/u;

/** Removes the lab's container and host directory, then checks that no container is left. */
export async function removeLab(
  runtime: ContainerRuntime,
  lab: LabRecord,
): Promise<Pick<CleanupReceipt, "containerRemoved" | "artifactDirectoryRemoved" | "verifiedAbsent" | "errors">> {
  const errors: string[] = [];
  // Files created in writable bind mounts belong to the verified non-root
  // image user (uid 10001 in the standard image). Native Linux preserves
  // that ownership, unlike Docker Desktop, so make directories traversable
  // and removable by the host before the container disappears. The script
  // never follows symlinks and can touch only the two writable mounts.
  let normalizationError: string | null = null;
  if (lab.frozen) {
    const unpause = await runtime.docker(["unpause", lab.handle.containerName], { maxOutputBytes: 4096 }).catch((error: unknown) => {
      normalizationError = `container unpause failed: ${errorMessage(error)}`;
      return null;
    });
    if (unpause?.exitCode === 0) lab.frozen = false;
    else if (unpause) normalizationError = `container unpause failed: ${unpause.stderr.text.trim()}`;
  }
  const writablePaths = [
    posix.join(lab.spec.workdir, lab.spec.artifactsDir),
    ...(lab.spec.scratchDir ? [posix.join(lab.spec.workdir, lab.spec.scratchDir)] : []),
  ];
  const normalization = await runtime
    .docker(["exec", lab.handle.containerName, "python", "-c", NORMALIZE_WRITABLE_DIRS_PY, ...writablePaths], {
      maxOutputBytes: 4096,
    })
    .catch((error: unknown) => {
      normalizationError = errorMessage(error);
      return null;
    });
  if (normalization && normalization.exitCode !== 0) normalizationError = normalization.stderr.text.trim();

  const removal = await runtime
    .docker(["rm", "--force", "--volumes", lab.handle.containerName], { maxOutputBytes: 4096 })
    .catch((error: unknown) => {
      errors.push(`container removal: ${errorMessage(error)}`);
      return null;
    });
  const containerRemoved = removal !== null && (removal.exitCode === 0 || /no such container/iu.test(removal.stderr.text));
  if (removal && !containerRemoved) errors.push(`container removal: ${removal.stderr.text.trim()}`);

  let artifactDirectoryRemoved = false;
  try {
    await rm(lab.hostLabDir, { recursive: true, force: true });
    artifactDirectoryRemoved = true;
  } catch (firstError) {
    // Offline preparation can create root-owned venv files inside scratch.
    // If native-Linux ownership prevents host deletion, use the already
    // verified immutable lab image as a tightly bounded cleanup helper. It
    // sees only this lab directory, has no network, cannot pull, and receives
    // only the two filesystem capabilities needed to traverse/chmod it.
    const repair = await runtime
      .docker(
        [
          "run",
          "--rm",
          "--network",
          "none",
          "--read-only",
          "--pull",
          "never",
          "--platform",
          lab.handle.platform,
          "--user",
          "0:0",
          "--cap-drop",
          "ALL",
          "--cap-add",
          "DAC_OVERRIDE",
          "--cap-add",
          "FOWNER",
          "--security-opt",
          "no-new-privileges",
          "--pids-limit",
          "32",
          "--memory",
          "64m",
          "--memory-swap",
          "64m",
          "--cpus",
          "0.5",
          "--mount",
          mountArgument(lab.hostLabDir, "/cleanup", false),
          "--entrypoint",
          "python",
          lab.handle.imageId,
          "-I",
          "-S",
          "-c",
          NORMALIZE_WRITABLE_DIRS_PY,
          "/cleanup",
        ],
        { maxOutputBytes: 4096 },
      )
      .catch((error: unknown) => {
        errors.push(`cleanup helper: ${errorMessage(error)}`);
        return null;
      });
    if (repair && repair.exitCode === 0) {
      try {
        await rm(lab.hostLabDir, { recursive: true, force: true });
        artifactDirectoryRemoved = true;
      } catch (retryError) {
        errors.push(`artifact directory removal: ${errorMessage(firstError)}; retry: ${errorMessage(retryError)}`);
      }
    } else {
      if (repair) errors.push(`cleanup helper: ${repair.stderr.text.trim()}`);
      if (normalizationError) errors.push(`writable directory normalization: ${normalizationError}`);
      errors.push(`artifact directory removal: ${errorMessage(firstError)}`);
    }
  }

  const remaining = await listLabContainers(runtime, `${LAB_LABEL}=${lab.handle.labId}`).catch((error: unknown) => {
    errors.push(`verification: ${errorMessage(error)}`);
    return null;
  });
  const verifiedAbsent = remaining !== null && remaining.length === 0;
  return { containerRemoved, artifactDirectoryRemoved, verifiedAbsent, errors };
}

/**
 * Removes lab containers and lab directories that this manager instance does
 * not own, such as those left behind by a crashed backend.
 */
export async function removeOrphans(options: {
  runtime: ContainerRuntime;
  labRoot: string;
  owned: ReadonlyMap<string, unknown>;
  now: () => Date;
}): Promise<CleanupReceipt[]> {
  const { runtime, labRoot, owned, now } = options;
  const containers = await listLabContainers(runtime, LAB_LABEL);
  const receipts: CleanupReceipt[] = [];
  const seenLabIds = new Set<string>();
  for (const container of containers) {
    if (!LAB_ID_PATTERN.test(container.labId) || owned.has(container.labId)) continue;
    seenLabIds.add(container.labId);
    const errors: string[] = [];
    const removal = await runtime.docker(["rm", "--force", "--volumes", container.name], {
      maxOutputBytes: 4096,
    });
    if (removal.exitCode !== 0) errors.push(removal.stderr.text.trim());
    const directoryRemoved = await removeLabDirectories(labRoot, container.labId);
    const remaining = await listLabContainers(runtime, `${LAB_LABEL}=${container.labId}`);
    receipts.push({
      labId: container.labId,
      runId: container.runId,
      containerName: container.name,
      platform: container.platform,
      imageId: container.imageId,
      imageDigest: null,
      reason: "orphan cleanup",
      containerRemoved: removal.exitCode === 0,
      artifactDirectoryRemoved: directoryRemoved,
      verifiedAbsent: remaining.length === 0,
      destroyedAt: now().toISOString(),
      errors,
    });
  }
  for (const entry of await readdir(labRoot).catch(() => [] as string[])) {
    const labId = entry.split("-")[0] ?? "";
    if (!LAB_ID_PATTERN.test(labId) || owned.has(labId) || seenLabIds.has(labId)) continue;
    await rm(join(labRoot, entry), { recursive: true, force: true });
  }
  return receipts;
}

async function removeLabDirectories(labRoot: string, labId: string): Promise<boolean> {
  const entries = await readdir(labRoot).catch(() => [] as string[]);
  for (const entry of entries) {
    if (entry.startsWith(`${labId}-`)) {
      await rm(join(labRoot, entry), { recursive: true, force: true });
    }
  }
  return true;
}
