import { createHash } from "node:crypto";
import { lstat, open, readdir, readFile, realpath } from "node:fs/promises";
import { join, posix, relative, sep } from "node:path";

import { WorkspaceRelativePathSchema } from "./spec.js";
import { LabError, type ArtifactContent, type ArtifactSummary, type LabRecord } from "./types.js";

/** Every regular file in the lab's artifact directory with its digest, within the lab's limits. */
export async function listArtifacts(lab: LabRecord): Promise<ArtifactSummary[]> {
  const summaries: ArtifactSummary[] = [];
  let totalBytes = 0;
  const walk = async (directory: string): Promise<void> => {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const hostPath = join(directory, entry.name);
      if (entry.isDirectory()) {
        await walk(hostPath);
        continue;
      }
      if (!entry.isFile()) continue;
      if (summaries.length >= lab.spec.limits.maxArtifactFiles) {
        throw new LabError("artifact_limit", "the attempt produced too many artifact files");
      }
      const stats = await lstat(hostPath);
      totalBytes += stats.size;
      if (stats.size > lab.spec.limits.maxArtifactBytes || totalBytes > lab.spec.limits.maxArtifactTotalBytes) {
        throw new LabError("artifact_limit", "the attempt produced more artifact bytes than allowed");
      }
      const path = posix.join(lab.spec.artifactsDir, ...relative(lab.hostArtifactsDir, hostPath).split(sep));
      const sha256 = createHash("sha256")
        .update(await readFile(hostPath))
        .digest("hex");
      summaries.push({ path, bytes: stats.size, sha256 });
    }
  };
  await walk(lab.hostArtifactsDir);
  return summaries;
}

/** Reads one bounded artifact from the host side of the lab's artifact directory. */
export async function readArtifactFile(lab: LabRecord, path: string): Promise<ArtifactContent> {
  const relativePath = WorkspaceRelativePathSchema.parse(path);
  const prefix = `${lab.spec.artifactsDir}/`;
  if (!relativePath.startsWith(prefix)) {
    throw new LabError("artifact_rejected", `artifacts must be read from ${prefix}`);
  }
  const hostPath = join(lab.hostArtifactsDir, ...relativePath.slice(prefix.length).split("/"));
  await assertInsideArtifacts(lab, hostPath);

  const handle = await open(hostPath, "r");
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) throw new LabError("artifact_rejected", `${relativePath} is not a regular file`);
    if (stats.size > lab.spec.limits.maxArtifactBytes) {
      throw new LabError("artifact_too_large", `${relativePath} is ${stats.size} bytes; the limit is ${lab.spec.limits.maxArtifactBytes}`);
    }
    const content = await handle.readFile();
    if (content.length > lab.spec.limits.maxArtifactBytes) {
      throw new LabError("artifact_too_large", `${relativePath} grew beyond the artifact limit`);
    }
    return {
      path: relativePath,
      bytes: content.length,
      sha256: createHash("sha256").update(content).digest("hex"),
      content,
    };
  } finally {
    await handle.close();
  }
}

async function assertInsideArtifacts(lab: LabRecord, hostPath: string): Promise<void> {
  const stats = await lstat(hostPath).catch(() => null);
  if (!stats) throw new LabError("artifact_missing", "artifact does not exist");
  if (stats.isSymbolicLink()) throw new LabError("artifact_rejected", "artifact must not be a symlink");
  const root = await realpath(lab.hostArtifactsDir);
  const resolved = await realpath(hostPath);
  if (!resolved.startsWith(`${root}${sep}`)) {
    throw new LabError("artifact_rejected", "artifact resolves outside the lab artifact directory");
  }
}

export async function directoryBytes(root: string): Promise<number> {
  let total = 0;
  const pending = [root];
  while (pending.length > 0) {
    const directory = pending.pop()!;
    for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) pending.push(path);
      else total += (await lstat(path).catch(() => ({ size: 0 }))).size;
    }
  }
  return total;
}
