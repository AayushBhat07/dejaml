import type { ContainerPlatform, PlatformSpec, PythonVersion, WheelTags } from "@dejaml/contracts";
import type { ContainerRuntime } from "@dejaml/lab-manager";

import type { CompatibilityConstraint } from "./constraints.js";
import type { RejectedLine } from "./discover.js";
import type { PrepCleanupReceipt } from "./errors.js";
import type { PrepImageProvider } from "./image.js";
import type { PrepPolicy } from "./policy.js";
import type { ProxyLogEntry, ResolvedPackage } from "./report.js";
import type { ParsedRequirement } from "./requirements.js";
import type { FreeSpaceProbe } from "./space.js";
import type { ResolverMode } from "./target.js";

export type DependencyPreparerOptions = {
  /** Verified, content-addressed wheel cache: `<cacheDir>/wheels/<platformCacheKey>/<sha256>/<filename>`. */
  cacheDir: string;
  policy?: PrepPolicy;
  runtime?: ContainerRuntime;
  /** Image readiness (for example the lab manager's ImageReadiness); defaults to a Docker CLI provider. */
  imageProvider?: PrepImageProvider;
  /** The Docker engine's own platform; detected with `docker version` when omitted. */
  enginePlatform?: ContainerPlatform;
  /** Parent of the per-call, disk-backed temp directories (default `<os tmp>/dejaml-prep`). */
  workRoot?: string;
  /** Parent of per-run wheelhouses (default `<cacheDir>/wheelhouses`). */
  wheelhouseRoot?: string;
  proxyScriptPath?: string;
  freeSpace?: FreeSpaceProbe;
  now?: () => Date;
  /** Host process ids the container identity is derived from (default: this process); see `selectPrepIdentity`. */
  hostIdentity?: { uid: number | undefined; gid: number | undefined };
};

/** A validated requirement line, or a ParsedRequirement from discovery (re-validated; its `source` is kept). */
export type RequirementInput = string | Pick<ParsedRequirement, "spec" | "source">;

export type ResolvePythonInput = {
  runId: string;
  /** The approved platform: architecture, container platform, Python version/ABI, glibc, CPU-only, package index. */
  platform: PlatformSpec;
  /** Requirements from the repository (validated specs only; see parseRequirementLine). */
  requirements: RequirementInput[];
  /** Project-owned compatibility constraints (never from the repository), applied with pip `-c`. */
  constraints?: CompatibilityConstraint[];
  /** Repository lines that discovery rejected; recorded in the manifest. */
  rejected?: RejectedLine[];
  /** Also resolve `pip` so the offline lab (whose image has no pip) can install from the pip wheel. */
  includeInstaller?: boolean;
  signal?: AbortSignal;
};

export type RequirementRecord = {
  spec: string;
  name: string;
  source: "repository" | "compatibility_constraint";
  /** Why a compatibility constraint exists; null for repository requirements. */
  reason: string | null;
  origin: { file: string; line: number } | null;
};

/** One project-owned change to what the repository asked for. Every constraint appears here. */
export type CompatibilityChange = {
  name: string;
  constraint: string;
  reason: string;
  /** What the repository itself requested for this package (empty when it is only a transitive dependency). */
  repository: string[];
  /** The version that was resolved under the constraint (null when the package was not needed). */
  resolved: string | null;
  origin: { file: string; line: number } | null;
};

export type PrepImageIdentity = {
  /** The configured digest-pinned reference. */
  reference: string;
  /** `repository@sha256:…`: what the containers were created from. */
  digestReference: string;
  digest: string;
  /**
   * The immutable manifest digest of `digest` for `platform` when it is known (the official
   * indexes in OFFICIAL_PYTHON_PLATFORM_MANIFESTS), else null. Never another platform's digest.
   */
  platformDigest: string | null;
  imageId: string;
  repoDigests: string[];
  /** The platform the preparation containers ran as. */
  platform: ContainerPlatform;
  pythonVersion: PythonVersion;
};

export type ResolverInfo = {
  mode: ResolverMode;
  /** The Docker engine's platform. */
  enginePlatform: ContainerPlatform | null;
  /** The platform the wheels are for. */
  targetPlatform: ContainerPlatform;
  /** pip's explicit target options (cross mode only). */
  targetArgs: string[];
};

export type DiskReceipt = {
  workRoot: string;
  freeBytesAtStart: number;
  peakBytes: number;
  peakInodes: number;
  quotaBytes: number;
  quotaInodes: number;
};

export type PythonResolution = {
  resolutionId: string;
  runId: string;
  platform: PlatformSpec;
  platformKey: string;
  /** Repository requirement specs, as requested. */
  requested: string[];
  requirements: RequirementRecord[];
  compatibilityChanges: CompatibilityChange[];
  rejected: RejectedLine[];
  includeInstaller: boolean;
  /** Everything to install in the lab (the installer excluded). */
  packages: ResolvedPackage[];
  installer: ResolvedPackage | null;
  /** Digest-pinned image reference. */
  image: string;
  imageId: string;
  imageIdentity: PrepImageIdentity;
  resolver: ResolverInfo;
  /** Full interpreter version of the resolver, e.g. 3.11.16. */
  pythonVersion: string | null;
  /** `platform_machine` of the resolver's interpreter. */
  machine: string | null;
  proxyLog: ProxyLogEntry[];
  resolvedAt: string;
  disk: DiskReceipt;
  cleanup: PrepCleanupReceipt;
};

export type DownloadOptions = {
  /** When given, must be the platform the resolution was made for. */
  platform?: PlatformSpec;
  signal?: AbortSignal;
};

export type ManifestPackage = {
  name: string;
  version: string;
  filename: string;
  sha256: string;
  bytes: number;
  url: string;
  requested: boolean;
  cached: boolean;
  /** Tags of the wheel, validated against the manifest's platform. */
  platformTags: WheelTags;
  /** The project-owned constraint that applied to this package, if any. */
  constraint: string | null;
};

export type DependencyManifest = {
  schemaVersion: 2;
  prepId: string;
  resolutionId: string;
  runId: string;
  platform: PlatformSpec;
  platformKey: string;
  requested: string[];
  requirements: RequirementRecord[];
  compatibilityChanges: CompatibilityChange[];
  rejected: RejectedLine[];
  packages: ManifestPackage[];
  installer: ManifestPackage | null;
  totalBytes: number;
  policy: PrepPolicy;
  /** Digest-pinned image reference. */
  image: string;
  imageId: string;
  imageIdentity: PrepImageIdentity;
  resolver: ResolverInfo;
  pythonVersion: string | null;
  cache: { hits: number; downloaded: number; evicted: number; downloaderSkipped: boolean; key: string };
  proxyLog: { resolve: ProxyLogEntry[]; download: ProxyLogEntry[] };
  disk: { resolve: DiskReceipt; download: DiskReceipt | null };
  timestamps: { resolvedAt: string; downloadStartedAt: string; completedAt: string };
  cleanup: { resolve: PrepCleanupReceipt; download: PrepCleanupReceipt | null };
  /** Host path of the per-run wheelhouse (not written into manifest.json). */
  wheelhouseDir: string;
};

export type EgressProbeResult = {
  prepId: string;
  results: Record<string, string>;
  proxyLog: ProxyLogEntry[];
  cleanup: PrepCleanupReceipt;
};

export type OrphanCleanupReceipt = {
  containersRemoved: string[];
  networksRemoved: string[];
  tempDirsRemoved: number;
  verifiedAbsent: boolean;
};
