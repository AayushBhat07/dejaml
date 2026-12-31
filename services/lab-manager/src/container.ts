import { posix } from "node:path";

import { ContainerPlatformSchema, type ContainerPlatform } from "@dejaml/contracts";

import { DOCKER_SOCKET_PATHS, mountArgument } from "./mount-rules.js";
import type { ContainerRuntime } from "./runtime.js";
import type { LabSpec } from "./spec.js";
import { LabError, type SealedLabAudit } from "./types.js";

export const LAB_LABEL = "dejaml.lab";
export const RUN_LABEL = "dejaml.run";
export const PLATFORM_LABEL = "dejaml.platform";
export const IMAGE_LABEL = "dejaml.image";
/**
 * The only environment variable names a lab container may carry. The Lab
 * Manager adds none of its own: the container's environment is its image's,
 * checked against this list before and after creation, so no host, provider,
 * or cloud credential can reach a lab through the environment.
 */
export const LAB_ENV_ALLOWLIST: ReadonlySet<string> = new Set([
  "PATH",
  "HOME",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "GPG_KEY",
  "PYTHON_VERSION",
  "PYTHON_SHA256",
  "PYTHONDONTWRITEBYTECODE",
  "PYTHONUNBUFFERED",
  "PYTHONNOUSERSITE",
  "PYTHONHASHSEED",
  "PIP_DISABLE_PIP_VERSION_CHECK",
  "PIP_NO_CACHE_DIR",
  "PIP_NO_INDEX",
  "PIP_ROOT_USER_ACTION",
  "OMP_NUM_THREADS",
  "OPENBLAS_NUM_THREADS",
  "MKL_NUM_THREADS",
]);

export type VerifiedImage = { imageId: string; repoDigests: string[] };

type InspectedImage = {
  id: string;
  user: string;
  platform: string | null;
  envKeys: string[];
  repoDigests: string[];
};

type DockerImageInfo = {
  Id?: unknown;
  Os?: string;
  Architecture?: string;
  RepoDigests?: unknown[];
  Config?: { User?: string; Env?: unknown };
};

type DockerContainerInfo = {
  Image?: string;
  ImageManifestDescriptor?: { digest?: string; platform?: { os?: string; architecture?: string } };
  Config?: { User?: string; Env?: unknown };
  HostConfig?: {
    NetworkMode?: string;
    ReadonlyRootfs?: boolean;
    CapDrop?: string[] | null;
    CapAdd?: string[] | null;
    SecurityOpt?: string[] | null;
    Privileged?: boolean;
  };
  Mounts?: Array<{ Source?: string; Destination?: string; RW?: boolean }> | null;
};

function envKeys(env: unknown): string[] {
  if (!Array.isArray(env)) return [];
  return env.filter((item): item is string => typeof item === "string").map((item) => item.split("=")[0] ?? "");
}

function isNonRootUser(user: string): boolean {
  return user !== "" && user !== "0" && !user.startsWith("root") && !user.startsWith("0:");
}

/** The `docker create` arguments of a sealed lab container. */
export function sealedContainerArgs(
  spec: LabSpec,
  lab: { labId: string; containerName: string; imageId: string; hostArtifactsDir: string; hostScratchDir: string | null },
): string[] {
  const { labId, containerName, imageId, hostArtifactsDir, hostScratchDir } = lab;
  return [
    "create",
    "--name",
    containerName,
    "--label",
    `${LAB_LABEL}=${labId}`,
    "--label",
    `${RUN_LABEL}=${spec.runId}`,
    "--label",
    `${PLATFORM_LABEL}=${spec.platform}`,
    "--label",
    `${IMAGE_LABEL}=${imageId}`,
    // The image was verified above; a lab never pulls, and runs only the requested platform.
    "--platform",
    spec.platform,
    "--pull",
    "never",
    "--init",
    "--network",
    "none",
    "--read-only",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--cpus",
    String(spec.resources.cpus),
    // Maths libraries count the host's CPUs, not the container's, and slow down badly with too many threads.
    ...["OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS"].flatMap((name) => [
      "--env",
      `${name}=${Math.max(1, Math.floor(spec.resources.cpus))}`,
    ]),
    "--memory",
    `${spec.resources.memoryMb}m`,
    "--memory-swap",
    `${spec.resources.memoryMb}m`,
    "--pids-limit",
    String(spec.resources.pids),
    "--tmpfs",
    `/tmp:rw,noexec,nosuid,nodev,size=${spec.limits.tmpfsMb}m,uid=10001,gid=10001,mode=1777`,
    "--workdir",
    spec.workdir,
    ...spec.inputs.flatMap((labInput) => [
      "--mount",
      mountArgument(labInput.hostPath, posix.join(spec.workdir, labInput.containerPath), true),
    ]),
    "--mount",
    mountArgument(hostArtifactsDir, posix.join(spec.workdir, spec.artifactsDir), false),
    ...(hostScratchDir && spec.scratchDir
      ? ["--mount", mountArgument(hostScratchDir, posix.join(spec.workdir, spec.scratchDir), false)]
      : []),
    "--entrypoint",
    "sleep",
    spec.image,
    "infinity",
  ];
}

/**
 * Checks the local image before anything is created: its immutable ID, a
 * non-root user, a build for exactly the lab's platform, and an environment
 * made only of allowlisted names.
 */
export async function verifyImage(runtime: ContainerRuntime, spec: LabSpec): Promise<VerifiedImage> {
  const plain = await inspectImage(runtime, spec.image, null);
  if (!plain) {
    throw new LabError("image_missing", `lab image ${spec.image} is not available locally`);
  }
  if (plain.id !== spec.expectedImageId) {
    throw new LabError("image_mismatch", `lab image ${spec.image} is ${plain.id}, expected ${spec.expectedImageId}`);
  }
  if (!isNonRootUser(plain.user)) {
    throw new LabError("image_root_user", `lab image ${spec.image} must declare a non-root user`);
  }
  if (plain.platform !== spec.platform) {
    // A multi-platform local image reports the daemon's default platform unless asked for one.
    const specific = await inspectImage(runtime, spec.image, spec.platform).catch(() => null);
    if (specific?.platform !== spec.platform) {
      throw new LabError(
        "platform_mismatch",
        `lab image ${spec.image} is built for ${plain.platform ?? "an unknown platform"}, not ${spec.platform}`,
      );
    }
  }
  const rejected = plain.envKeys.filter((key) => !LAB_ENV_ALLOWLIST.has(key));
  if (rejected.length > 0) {
    throw new LabError(
      "image_env_rejected",
      `lab image ${spec.image} sets environment variables labs do not allow: ${rejected.join(", ")}`,
    );
  }
  return { imageId: plain.id, repoDigests: plain.repoDigests };
}

async function inspectImage(
  runtime: ContainerRuntime,
  reference: string,
  platform: ContainerPlatform | null,
): Promise<InspectedImage | null> {
  const result = await runtime.docker(
    ["image", "inspect", ...(platform ? ["--platform", platform] : []), "--format", "{{json .}}", reference],
    { maxOutputBytes: 1024 * 1024 },
  );
  if (result.exitCode !== 0) {
    // Only "no such image" means missing; any other failure is reported as it is.
    if (/no such image/iu.test(result.stderr.text)) return null;
    throw new LabError("runtime_error", `image inspect failed: ${result.stderr.text.trim().slice(-500)}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(result.stdout.text.trim().split("\n")[0] ?? "");
  } catch {
    throw new LabError("runtime_error", `image inspect returned unreadable output for ${reference}`);
  }
  const info = (Array.isArray(raw) ? raw[0] : raw) as DockerImageInfo | undefined;
  if (!info || typeof info.Id !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(info.Id)) {
    throw new LabError("runtime_error", `image inspect returned no image ID for ${reference}`);
  }
  return {
    id: info.Id,
    user: info.Config?.User ?? "",
    platform: info.Os && info.Architecture ? `${info.Os}/${info.Architecture}` : null,
    envKeys: envKeys(info.Config?.Env),
    repoDigests: Array.isArray(info.RepoDigests) ? info.RepoDigests.filter((item) => typeof item === "string") : [],
  };
}

/**
 * Reads back the created (not yet started) container and refuses it unless
 * its effective configuration is sealed: the verified image for the lab's
 * platform, no network, read-only root, no capabilities, no privilege
 * escalation, a non-root user, no Docker socket, only the lab's own
 * writable mounts, and an allowlisted environment.
 */
export async function auditContainer(
  runtime: ContainerRuntime,
  containerName: string,
  spec: LabSpec,
  image: VerifiedImage,
): Promise<{ audit: SealedLabAudit; imageDigest: string | null }> {
  const result = await runtime.docker(["container", "inspect", "--format", "{{json .}}", containerName], {
    maxOutputBytes: 1024 * 1024,
  });
  if (result.exitCode !== 0) {
    throw new LabError("runtime_error", `container inspect failed: ${result.stderr.text.trim().slice(-500)}`);
  }
  let info: DockerContainerInfo;
  try {
    const raw = JSON.parse(result.stdout.text.trim().split("\n")[0] ?? "") as unknown;
    info = (Array.isArray(raw) ? raw[0] : raw) as DockerContainerInfo;
  } catch {
    throw new LabError("runtime_error", "container inspect returned unreadable output");
  }
  const problems: string[] = [];
  if (info.Image !== image.imageId) problems.push(`runs image ${String(info.Image)}, expected ${image.imageId}`);
  const descriptor = info.ImageManifestDescriptor;
  const runningPlatform = descriptor?.platform ? `${descriptor.platform.os}/${descriptor.platform.architecture}` : null;
  if (runningPlatform !== null && runningPlatform !== spec.platform) {
    problems.push(`runs the ${runningPlatform} image, expected ${spec.platform}`);
  }
  const host = info.HostConfig ?? {};
  if (host.NetworkMode !== "none") problems.push(`network mode is ${String(host.NetworkMode)}`);
  if (host.ReadonlyRootfs !== true) problems.push("root filesystem is writable");
  if (!(host.CapDrop ?? []).some((cap) => cap.toUpperCase() === "ALL")) problems.push("capabilities are not dropped");
  if ((host.CapAdd ?? []).length > 0) problems.push("capabilities were added");
  if (!(host.SecurityOpt ?? []).some((opt) => /^no-new-privileges(?::true)?$/u.test(opt))) {
    problems.push("no-new-privileges is not set");
  }
  if (host.Privileged === true) problems.push("container is privileged");
  const user = info.Config?.User ?? "";
  if (!isNonRootUser(user)) problems.push("container runs as root");
  const mounts = info.Mounts ?? [];
  const socketMounted = mounts.some(
    (mount) =>
      DOCKER_SOCKET_PATHS.includes(mount.Source ?? "") ||
      DOCKER_SOCKET_PATHS.includes(mount.Destination ?? "") ||
      /docker\.sock$/u.test(mount.Source ?? ""),
  );
  if (socketMounted) problems.push("the Docker socket is mounted");
  const allowedWritable = new Set([
    posix.join(spec.workdir, spec.artifactsDir),
    ...(spec.scratchDir ? [posix.join(spec.workdir, spec.scratchDir)] : []),
  ]);
  const writableMounts = mounts.filter((mount) => mount.RW === true).map((mount) => mount.Destination ?? "");
  for (const destination of writableMounts) {
    if (!allowedWritable.has(destination)) problems.push(`unexpected writable mount ${destination}`);
  }
  const keys = envKeys(info.Config?.Env);
  const rejected = keys.filter((key) => !LAB_ENV_ALLOWLIST.has(key));
  if (rejected.length > 0) problems.push(`environment variables not allowed: ${rejected.join(", ")}`);
  if (problems.length > 0) {
    throw new LabError("lab_not_sealed", `lab container failed its isolation audit: ${problems.join("; ")}`);
  }
  const repoDigest = image.repoDigests[0]?.split("@")[1] ?? null;
  return {
    audit: {
      network: "none",
      readOnlyRoot: true,
      capDrop: "ALL",
      noNewPrivileges: true,
      privileged: false,
      user,
      dockerSocketMounted: false,
      writableMounts,
      envKeys: keys,
    },
    imageDigest: descriptor?.digest ?? repoDigest,
  };
}

export async function listLabContainers(
  runtime: ContainerRuntime,
  filter: string,
): Promise<Array<{ name: string; labId: string; runId: string; platform: ContainerPlatform | null; imageId: string | null }>> {
  const result = await runtime.docker(
    [
      "ps",
      "--all",
      "--no-trunc",
      "--filter",
      `label=${filter}`,
      "--format",
      `{{.Names}}\t{{.Label "${LAB_LABEL}"}}\t{{.Label "${RUN_LABEL}"}}\t{{.Label "${PLATFORM_LABEL}"}}\t{{.Label "${IMAGE_LABEL}"}}`,
    ],
    { maxOutputBytes: 1024 * 1024 },
  );
  if (result.exitCode !== 0) throw new LabError("runtime_error", result.stderr.text.trim());
  return result.stdout.text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => {
      const [name = "", labId = "", runId = "", platform = "", imageId = ""] = line.split("\t");
      const parsedPlatform = ContainerPlatformSchema.safeParse(platform);
      return {
        name,
        labId,
        runId,
        platform: parsedPlatform.success ? parsedPlatform.data : null,
        imageId: /^sha256:[a-f0-9]{64}$/u.test(imageId) ? imageId : null,
      };
    });
}
