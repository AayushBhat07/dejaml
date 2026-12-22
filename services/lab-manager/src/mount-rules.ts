import { createHash } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { posix } from "node:path";

import type { LabSpec } from "./spec.js";
import { LabError } from "./types.js";

/** Host paths that must never be mounted into a lab, nor any directory that contains them. */
export const DOCKER_SOCKET_PATHS = ["/var/run/docker.sock", "/run/docker.sock"];
const FORBIDDEN_MOUNT_ROOTS = ["/proc", "/sys", "/dev", "/run", "/var/run", "/var/lib/docker", "/etc", "/boot"];
const CREDENTIAL_DIRECTORIES = [".aws", ".azure", ".config/gcloud", ".docker", ".kube", ".ssh", ".netrc", ".git-credentials"];

/**
 * Why a resolved host path may not be mounted into a lab, or null. The Docker
 * socket, kernel and device trees, host configuration, and credential
 * directories are refused, as is any directory that contains one of them.
 */
export function forbiddenMountReason(resolvedPath: string, home = process.env.HOME): string | null {
  const within = (path: string, root: string): boolean => root === "/" || path === root || path.startsWith(`${root}/`);
  const protectedPaths = [
    ...DOCKER_SOCKET_PATHS,
    ...(home && home !== "/" ? CREDENTIAL_DIRECTORIES.map((entry) => posix.join(home, entry)) : []),
  ];
  const hostSocket = /^unix:\/\/(\/.+)$/u.exec(process.env.DOCKER_HOST ?? "")?.[1];
  if (hostSocket) protectedPaths.push(hostSocket);
  for (const path of protectedPaths) {
    if (within(resolvedPath, path)) return `is a protected host path (${path})`;
    if (within(path, resolvedPath)) return `contains a protected host path (${path})`;
  }
  for (const root of FORBIDDEN_MOUNT_ROOTS) {
    if (within(resolvedPath, root)) return `is inside ${root}`;
  }
  return null;
}

export function mountArgument(source: string, target: string, readonly: boolean): string {
  if (source.includes(",") || target.includes(",")) {
    throw new LabError("input_rejected", "mount paths must not contain commas");
  }
  return `type=bind,src=${source},dst=${target}${readonly ? ",readonly" : ""}`;
}

/** Refuses a lab input that is missing, a symlink, a protected host path, or not the pinned file. */
export async function verifyInput(input: LabSpec["inputs"][number]): Promise<void> {
  const stats = await lstat(input.hostPath).catch(() => null);
  if (!stats) throw new LabError("input_missing", `lab input is missing: ${input.containerPath}`);
  if (stats.isSymbolicLink()) {
    throw new LabError("input_rejected", `lab input must not be a symlink: ${input.containerPath}`);
  }
  if (!stats.isFile() && !stats.isDirectory()) {
    throw new LabError("input_rejected", `lab input must be a regular file or directory: ${input.containerPath}`);
  }
  const resolved = await realpath(input.hostPath);
  const denied = forbiddenMountReason(resolved);
  if (denied) throw new LabError("input_rejected", `lab input ${input.containerPath} ${denied}`);
  if (input.sha256) {
    if (!stats.isFile()) {
      throw new LabError("input_rejected", `digest-pinned input must be a file: ${input.containerPath}`);
    }
    const digest = createHash("sha256")
      .update(await readFile(input.hostPath))
      .digest("hex");
    if (digest !== input.sha256) {
      throw new LabError("input_digest_mismatch", `${input.containerPath} does not match its reviewed digest`);
    }
  }
}
