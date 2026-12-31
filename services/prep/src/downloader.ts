import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { platformCacheKey, PlatformSpecSchema, wheelMachine, type PlatformSpec } from "@dejaml/contracts";
import { DockerCliRuntime } from "@dejaml/lab-manager";

import { acceleratorError, findAcceleratorPackages, findAcceleratorRequirements } from "./accelerator.js";
import { validateConstraints, type ValidatedConstraint } from "./constraints.js";
import { PrepError, type PrepCleanupReceipt } from "./errors.js";
import { PROXY_ALIAS, PROXY_PORT } from "./egress.js";
import { selectPrepIdentity, type PrepContainerIdentity } from "./identity.js";
import { DockerPrepImageProvider } from "./image.js";
import { pipInvocation } from "./pip-entry.js";
import { DEFAULT_PREP_POLICY, effectivePackageIndex, parsePrepPolicy, type PrepPolicy } from "./policy.js";
import type {
  DependencyManifest,
  DependencyPreparerOptions,
  DiskReceipt,
  DownloadOptions,
  EgressProbeResult,
  ManifestPackage,
  OrphanCleanupReceipt,
  PrepImageIdentity,
  PythonResolution,
  RequirementRecord,
  ResolvePythonInput,
  ResolverInfo,
} from "./prep-types.js";
import { classifyPipFailure, parsePipReport, ResolvedPackageSchema, tail, type ProxyLogEntry, type ResolvedPackage } from "./report.js";
import { parseRequirementLine, type ParsedRequirement } from "./requirements.js";
import { ResolverSelector } from "./resolver-selection.js";
import { PrepSandbox } from "./sandbox.js";
import { assertFreeSpace, defaultFreeSpaceProbe, type FreeSpaceProbe } from "./space.js";
import { assertWheelsMatchPlatform, wheelPlatformTags } from "./target.js";
import { hexId, type Topology } from "./topology.js";
import { WheelCache } from "./wheel-cache.js";

const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u;
const PREP_ID_PATTERN = /^prep_[a-f0-9]{32}$/u;
const CACHE_KEY_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}$/u;
const MAX_REQUIREMENTS = 500;
const MAX_REPORT_BYTES = 32 * 1024 * 1024;

export const DEFAULT_PROXY_SCRIPT_PATH = fileURLToPath(new URL("../proxy/egress_proxy.py", import.meta.url));

function assertRunId(runId: string): void {
  if (!RUN_ID_PATTERN.test(runId)) throw new PrepError("invalid_requirement", "runId has an invalid format");
}

function assertPlatform(platform: unknown): PlatformSpec {
  const parsed = PlatformSpecSchema.safeParse(platform);
  if (!parsed.success) throw new PrepError("invalid_policy", `invalid platform: ${parsed.error.issues[0]?.message ?? "invalid"}`);
  if (parsed.data.accelerator !== "cpu_only") throw new PrepError("invalid_policy", "only the cpu_only accelerator policy is supported");
  return parsed.data;
}

function cacheKeyFor(platform: PlatformSpec): string {
  const key = platformCacheKey(platform);
  if (!CACHE_KEY_PATTERN.test(key)) throw new PrepError("invalid_policy", "platform cache key has unexpected characters");
  return key;
}

/** Fills an accelerator refusal's evidence with the platform, resolver and image it was decided for. */
function withRefusalEvidence(
  error: PrepError,
  platform: PlatformSpec,
  platformKey: string,
  topology: Pick<Topology, "resolver" | "image"> | null,
): PrepError {
  if (!error.evidence) return error;
  error.evidence = {
    ...error.evidence,
    platform: platform.containerPlatform,
    platformKey,
    resolverMode: topology?.resolver?.mode ?? null,
    image: topology?.image
      ? { digest: topology.image.digest, platformDigest: topology.image.platformDigest, platform: topology.image.platform }
      : null,
  };
  return error;
}

/**
 * Trust zone 2: fetches Python wheels for a run through short-lived,
 * locked-down containers that can reach only the configured package index,
 * and never executes (or even sees) the repository being reproduced.
 * Everything is for one explicit PlatformSpec.
 */
export class DependencyPreparer {
  readonly policy: PrepPolicy;
  readonly #sandbox: PrepSandbox;
  readonly #wheels: WheelCache;
  readonly #cacheDir: string;
  readonly #wheelhouseRoot: string;
  readonly #freeSpace: FreeSpaceProbe;
  readonly #now: () => Date;
  readonly #identity: PrepContainerIdentity;

  constructor(options: DependencyPreparerOptions) {
    const runtime = options.runtime ?? new DockerCliRuntime();
    const policy = parsePrepPolicy(options.policy ?? DEFAULT_PREP_POLICY);
    this.policy = policy;
    this.#cacheDir = options.cacheDir;
    this.#wheelhouseRoot = options.wheelhouseRoot ?? join(options.cacheDir, "wheelhouses");
    this.#freeSpace = options.freeSpace ?? defaultFreeSpaceProbe;
    this.#now = options.now ?? (() => new Date());
    this.#identity = selectPrepIdentity(options.hostIdentity);
    this.#sandbox = new PrepSandbox({
      runtime,
      policy,
      identity: this.#identity,
      selector: new ResolverSelector({
        runtime,
        policy,
        identity: this.#identity,
        images: options.imageProvider ?? new DockerPrepImageProvider(runtime),
        enginePlatform: options.enginePlatform,
      }),
      workRoot: options.workRoot ?? join(tmpdir(), "dejaml-prep"),
      proxyScriptPath: options.proxyScriptPath ?? DEFAULT_PROXY_SCRIPT_PATH,
      freeSpace: this.#freeSpace,
    });
    this.#wheels = new WheelCache({ cacheDir: options.cacheDir, policy, freeSpace: this.#freeSpace, now: this.#now });
  }

  /** The validated, non-root identity every preparation container (proxy, resolver, downloader) runs as. */
  get containerIdentity(): PrepContainerIdentity {
    return { ...this.#identity };
  }

  // -------------------------------------------------------------------------
  // Resolve
  // -------------------------------------------------------------------------

  async resolvePython(input: ResolvePythonInput): Promise<PythonResolution> {
    assertRunId(input.runId);
    const platform = assertPlatform(input.platform);
    const platformKey = cacheKeyFor(platform);
    const index = effectivePackageIndex(this.policy, platform.packageIndex);
    const includeInstaller = input.includeInstaller === true;
    if (input.requirements.length > MAX_REQUIREMENTS) {
      throw new PrepError("limit_exceeded", `at most ${MAX_REQUIREMENTS} requirements may be resolved at once`);
    }
    const specs: string[] = [];
    const parsedRequirements: ParsedRequirement[] = [];
    const records: RequirementRecord[] = [];
    for (const item of input.requirements) {
      const text = typeof item === "string" ? item : item.spec;
      const parsed = parseRequirementLine(text);
      if (!parsed.ok) throw new PrepError("invalid_requirement", `rejected requirement: ${parsed.reason}`, { detail: text.slice(0, 200) });
      if (!parsed.requirement) throw new PrepError("invalid_requirement", "empty requirement");
      if (specs.includes(parsed.requirement.spec)) continue;
      specs.push(parsed.requirement.spec);
      parsedRequirements.push(parsed.requirement);
      const origin = typeof item === "string" ? null : (item.source ?? null);
      records.push({ spec: parsed.requirement.spec, name: parsed.requirement.name, source: "repository", reason: null, origin });
    }
    if (specs.length === 0 && !includeInstaller) throw new PrepError("invalid_requirement", "no requirements to resolve");
    const constraints: ValidatedConstraint[] = validateConstraints(input.constraints ?? []);
    for (const constraint of constraints) {
      records.push({
        spec: constraint.spec,
        name: constraint.name,
        source: "compatibility_constraint",
        reason: constraint.reason,
        origin: constraint.source ?? null,
      });
    }
    // CPU-only policy, before anything is downloaded.
    const refused = [
      ...findAcceleratorRequirements(parsedRequirements),
      ...findAcceleratorRequirements(
        constraints.map((constraint) => constraint.requirement),
        "constraint",
      ),
    ];
    if (refused.length > 0)
      throw withRefusalEvidence(acceleratorError(refused, { stage: "before_resolution" }), platform, platformKey, null);
    const lines = includeInstaller && !specs.some((spec) => /^pip(\[|[<>=!~;]|$)/u.test(spec)) ? [...specs, "pip"] : specs;

    return this.#sandbox.run(input.runId, platform, index, input.signal, 0, "dependency resolution", async (topology, signals) => {
      const resolver = topology.resolver as ResolverInfo;
      const image = topology.image as PrepImageIdentity;
      await writeFile(join(topology.tempDir, "in", "requirements.in"), `${lines.join("\n")}\n`, { mode: 0o444 });
      if (constraints.length > 0) {
        await writeFile(
          join(topology.tempDir, "in", "constraints.txt"),
          `${constraints.map((constraint) => constraint.spec).join("\n")}\n`,
          { mode: 0o444 },
        );
      }
      const run = await this.#sandbox.runWorker(
        topology,
        signals,
        "resolve",
        [
          ...pipInvocation(resolver.mode, platform),
          "install",
          "--dry-run",
          "--ignore-installed",
          "--only-binary=:all:",
          "--progress-bar=off",
          ...resolver.targetArgs,
          "--report",
          "/out/report.json",
          ...(constraints.length > 0 ? ["-c", "/in/constraints.txt"] : []),
          "-r",
          "/in/requirements.in",
        ],
        "/out",
      );
      const proxyLog = await this.#sandbox.proxyLog(topology);
      if (run.result.exitCode !== 0) {
        throw withRefusalEvidence(
          classifyPipFailure({ stderr: run.stderrTail, proxyLog, exitCode: run.result.exitCode, oomKilled: run.oomKilled }),
          platform,
          platformKey,
          topology,
        );
      }
      const reportPath = join(topology.tempDir, "out", "report.json");
      const stat = await lstat(reportPath).catch(() => null);
      if (!stat?.isFile() || stat.size > MAX_REPORT_BYTES) {
        throw new PrepError("runtime_error", "pip did not produce a usable report", { detail: tail(run.stderrTail) });
      }
      let raw: unknown;
      try {
        raw = JSON.parse(await readFile(reportPath, "utf8"));
      } catch {
        throw new PrepError("runtime_error", "pip report is not valid JSON");
      }
      const report = parsePipReport(raw, { allowedHosts: index.allowedHosts, maxPackages: this.policy.maxPackages });
      if (report.pythonMinor !== null && report.pythonMinor !== platform.python.version) {
        throw new PrepError(
          "platform_mismatch",
          `the preparation image runs Python ${report.pythonMinor}, but the platform requires ${platform.python.version}`,
        );
      }
      // In every mode pip must have evaluated environment markers for the target machine (cross mode: see pipInvocation).
      if (report.platform !== null && report.platform !== wheelMachine(platform.architecture)) {
        throw new PrepError(
          "platform_mismatch",
          `the resolver evaluated dependencies for ${report.platform}, not ${wheelMachine(platform.architecture)}`,
        );
      }
      // CPU-only policy on the whole transitive set, before any wheel is downloaded.
      const transitive = findAcceleratorPackages(report.packages);
      if (transitive.length > 0) {
        throw withRefusalEvidence(acceleratorError(transitive, { stage: "resolution_report" }), platform, platformKey, topology);
      }
      // Never accept a wheel for another platform, Python or glibc.
      assertWheelsMatchPlatform(report.packages, platform);
      const installer = includeInstaller ? (report.packages.find((pkg) => pkg.name === "pip") ?? null) : null;
      if (includeInstaller && !installer) throw new PrepError("runtime_error", "the resolution did not include the pip installer wheel");
      const packages = report.packages.filter((pkg) => pkg !== installer);
      return {
        resolutionId: topology.prepId,
        runId: input.runId,
        platform,
        platformKey,
        requested: specs,
        requirements: records,
        compatibilityChanges: constraints.map((constraint) => ({
          name: constraint.name,
          constraint: constraint.spec,
          reason: constraint.reason,
          repository: records
            .filter((record) => record.source === "repository" && record.name === constraint.name)
            .map((record) => record.spec),
          resolved: report.packages.find((pkg) => pkg.name === constraint.name)?.version ?? null,
          origin: constraint.source ?? null,
        })),
        rejected: (input.rejected ?? []).slice(0, 500),
        includeInstaller,
        packages,
        installer,
        image: image.reference,
        imageId: image.imageId,
        imageIdentity: image,
        resolver,
        pythonVersion: report.pythonVersion,
        machine: report.platform,
        proxyLog,
        resolvedAt: this.#now().toISOString(),
        disk: topology.disk,
      };
    });
  }

  // -------------------------------------------------------------------------
  // Download + verify + wheelhouse
  // -------------------------------------------------------------------------

  async downloadWheels(resolution: PythonResolution, options: DownloadOptions = {}): Promise<DependencyManifest> {
    assertRunId(resolution.runId);
    if (!PREP_ID_PATTERN.test(resolution.resolutionId)) throw new PrepError("invalid_requirement", "invalid resolution id");
    const platform = assertPlatform(resolution.platform);
    const platformKey = cacheKeyFor(platform);
    if (resolution.platformKey !== platformKey)
      throw new PrepError("platform_mismatch", "the resolution's platform key does not match its platform");
    if (options.platform && cacheKeyFor(assertPlatform(options.platform)) !== platformKey) {
      throw new PrepError("platform_mismatch", `the resolution is for ${platformKey}, not ${platformCacheKey(options.platform)}`);
    }
    const index = effectivePackageIndex(this.policy, platform.packageIndex);
    const downloadStartedAt = this.#now().toISOString();
    const all = [...resolution.packages, ...(resolution.installer ? [resolution.installer] : [])].map((pkg) => {
      const parsed = ResolvedPackageSchema.safeParse(pkg);
      if (!parsed.success) throw new PrepError("invalid_requirement", "resolution contains an invalid package entry");
      const host = new URL(parsed.data.url).hostname.toLowerCase();
      if (!index.allowedHosts.includes(host)) {
        throw new PrepError("egress_denied", `${parsed.data.name} would download from ${host}, which is not an allowed host`);
      }
      return parsed.data;
    });
    if (all.length > this.policy.maxPackages) {
      throw new PrepError("limit_exceeded", `resolution has ${all.length} packages; the policy allows ${this.policy.maxPackages}`);
    }
    if (new Set(all.map((pkg) => pkg.name)).size !== all.length) {
      throw new PrepError("invalid_requirement", "resolution lists a package twice");
    }
    const refused = findAcceleratorPackages(all);
    if (refused.length > 0) {
      throw withRefusalEvidence(acceleratorError(refused, { stage: "before_download" }), platform, platformKey, null);
    }
    assertWheelsMatchPlatform(all, platform);

    const wheelsDir = join(this.#cacheDir, "wheels", platformKey);
    await mkdir(wheelsDir, { recursive: true, mode: 0o755 });
    const sizes = new Map<string, number>();
    const cachedNames = new Set<string>();
    let evicted = 0;
    for (const pkg of all) {
      const cached = await this.#wheels.lookup(platformKey, pkg);
      if (cached === "evicted") evicted += 1;
      if (typeof cached === "number") {
        sizes.set(pkg.name, cached);
        cachedNames.add(pkg.name);
      }
    }
    const missing = all.filter((pkg) => !cachedNames.has(pkg.name));

    let downloadLog: ProxyLogEntry[] = [];
    let downloadCleanup: PrepCleanupReceipt | null = null;
    let downloadDisk: DiskReceipt | null = null;
    if (missing.length > 0) {
      const reserve = Math.min(this.policy.maxTotalBytes, this.policy.maxTempBytes);
      const outcome = await this.#sandbox.run(
        resolution.runId,
        platform,
        index,
        options.signal,
        reserve,
        "downloading wheels",
        async (topology, signals) => {
          const resolver = topology.resolver as ResolverInfo;
          const pinned = missing.map((pkg) => `${pkg.name}==${pkg.version} --hash=sha256:${pkg.sha256}`).join("\n");
          await writeFile(join(topology.tempDir, "in", "pinned.txt"), `${pinned}\n`, { mode: 0o444 });
          const run = await this.#sandbox.runWorker(
            topology,
            signals,
            "download",
            [
              ...pipInvocation(resolver.mode, platform),
              "download",
              "--no-deps",
              "--only-binary=:all:",
              "--require-hashes",
              "--progress-bar=off",
              ...resolver.targetArgs,
              "--dest",
              "/wheels",
              "-r",
              "/in/pinned.txt",
            ],
            "/wheels",
          );
          const proxyLog = await this.#sandbox.proxyLog(topology);
          if (run.result.exitCode !== 0) {
            if (/DO NOT MATCH THE HASHES/u.test(run.stderrTail)) {
              throw new PrepError("integrity_error", "a downloaded wheel did not match its resolved sha256", {
                detail: tail(run.stderrTail),
              });
            }
            throw classifyPipFailure({ stderr: run.stderrTail, proxyLog, exitCode: run.result.exitCode, oomKilled: run.oomKilled });
          }
          const verified = await this.#wheels.admit(join(topology.tempDir, "out"), platformKey, platform, missing, all, sizes, signals);
          for (const [name, bytes] of verified) sizes.set(name, bytes);
          return { proxyLog, disk: topology.disk };
        },
      );
      downloadLog = outcome.proxyLog;
      downloadDisk = outcome.disk;
      downloadCleanup = outcome.cleanup;
    }

    const totalBytes = all.reduce((sum, pkg) => sum + (sizes.get(pkg.name) ?? 0), 0);
    if (totalBytes > this.policy.maxTotalBytes) {
      throw new PrepError("limit_exceeded", `wheels total ${totalBytes} bytes; the policy allows ${this.policy.maxTotalBytes}`);
    }

    const prepId = `prep_${hexId()}`;
    const constraintFor = new Map(resolution.compatibilityChanges.map((change) => [change.name, change.constraint]));
    const toManifest = (pkg: ResolvedPackage): ManifestPackage => ({
      name: pkg.name,
      version: pkg.version,
      filename: pkg.filename,
      sha256: pkg.sha256,
      bytes: sizes.get(pkg.name) ?? 0,
      url: pkg.url,
      requested: pkg.requested,
      cached: cachedNames.has(pkg.name),
      platformTags: wheelPlatformTags(pkg.filename),
      constraint: constraintFor.get(pkg.name) ?? null,
    });
    const wheelhouseDir = join(this.#wheelhouseRoot, `${resolution.runId}-${prepId.slice(5, 17)}`);
    const manifest: DependencyManifest = {
      schemaVersion: 2,
      prepId,
      resolutionId: resolution.resolutionId,
      runId: resolution.runId,
      platform,
      platformKey,
      requested: resolution.requested,
      requirements: resolution.requirements,
      compatibilityChanges: resolution.compatibilityChanges,
      rejected: resolution.rejected,
      packages: resolution.packages.map(toManifest),
      installer: resolution.installer ? toManifest(resolution.installer) : null,
      totalBytes,
      policy: this.policy,
      image: resolution.image,
      imageId: resolution.imageId,
      imageIdentity: resolution.imageIdentity,
      resolver: resolution.resolver,
      pythonVersion: resolution.pythonVersion,
      cache: { hits: cachedNames.size, downloaded: missing.length, evicted, downloaderSkipped: missing.length === 0, key: platformKey },
      proxyLog: { resolve: resolution.proxyLog, download: downloadLog },
      disk: { resolve: resolution.disk, download: downloadDisk },
      timestamps: { resolvedAt: resolution.resolvedAt, downloadStartedAt, completedAt: "" },
      cleanup: { resolve: resolution.cleanup, download: downloadCleanup },
      wheelhouseDir,
    };
    await mkdir(this.#wheelhouseRoot, { recursive: true, mode: 0o755 });
    await assertFreeSpace(this.#freeSpace, this.#wheelhouseRoot, totalBytes, this.policy.minFreeBytes, "building the wheelhouse");
    await this.#wheels.buildWheelhouse(manifest, platformKey, all);
    return manifest;
  }

  // -------------------------------------------------------------------------
  // Egress self-test (used by the Docker proof and by operators)
  // -------------------------------------------------------------------------

  /**
   * Run a probe inside a preparation worker (same network and restrictions as
   * the resolver): a direct TCP connection, DNS, and CONNECT requests through
   * the egress proxy. Returns what the probe saw plus the proxy's own log.
   */
  async probeEgress(input: { runId: string; platform: PlatformSpec; signal?: AbortSignal }): Promise<EgressProbeResult> {
    assertRunId(input.runId);
    const platform = assertPlatform(input.platform);
    const index = effectivePackageIndex(this.policy, platform.packageIndex);
    const allowed = index.allowedHosts[0] ?? "pypi.org";
    const script = [
      "import json, socket",
      "out = {}",
      "def attempt(key, fn):",
      "    try:",
      "        out[key] = fn()",
      "    except Exception as error:",
      "        out[key] = 'blocked (%s: %s)' % (type(error).__name__, error)",
      "def direct():",
      "    socket.create_connection(('1.1.1.1', 443), timeout=5).close()",
      "    return 'connected'",
      "def dns():",
      "    return 'resolved %s' % socket.getaddrinfo('example.com', 443)[0][4][0]",
      "def via_proxy(target):",
      `    sock = socket.create_connection(('${PROXY_ALIAS}', ${PROXY_PORT}), timeout=10)`,
      "    sock.sendall(('CONNECT %s HTTP/1.1\\r\\nHost: %s\\r\\n\\r\\n' % (target, target)).encode())",
      "    line = sock.recv(256).split(b'\\r\\n')[0].decode()",
      "    sock.close()",
      "    return line",
      "attempt('direct 1.1.1.1:443', direct)",
      "attempt('dns example.com', dns)",
      `for target in ['example.com:443', '${allowed}:80', '1.1.1.1:443', '169.254.169.254:443', '${allowed}:443']:`,
      "    attempt('CONNECT ' + target, lambda: via_proxy(target))",
      "print(json.dumps(out))",
    ].join("\n");
    return this.#sandbox.run(input.runId, platform, index, input.signal, 0, "the egress probe", async (topology, signals) => {
      const run = await this.#sandbox.runWorker(topology, signals, "probe", ["-c", script], null);
      const proxyLog = await this.#sandbox.proxyLog(topology);
      const line = run.result.stdout.text.trim().split("\n").at(-1) ?? "";
      let results: Record<string, string>;
      try {
        results = JSON.parse(line) as Record<string, string>;
      } catch {
        throw new PrepError("runtime_error", "egress probe produced no result", { detail: tail(run.stderrTail) });
      }
      return { prepId: topology.prepId, results, proxyLog };
    });
  }

  /** Remove every container, network and temp directory left by earlier preparations. */
  async cleanupOrphans(): Promise<OrphanCleanupReceipt> {
    return this.#sandbox.cleanupOrphans();
  }
}
