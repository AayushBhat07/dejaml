import { chmod, chown, copyFile, lstat, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { join } from "node:path";

import type { PlatformSpec } from "@dejaml/contracts";
import type { ContainerRuntime, RuntimeCommandResult } from "@dejaml/lab-manager";

import {
  CLEANUP_OUTPUT_BYTES,
  listLabelled,
  mountArgument,
  PROXY_ALIAS,
  PROXY_PORT,
  readProxyLog,
  removeTopology,
  startEgress,
} from "./egress.js";
import { PrepError, type PrepCleanupReceipt } from "./errors.js";
import type { PrepContainerIdentity } from "./identity.js";
import type { PrepPolicy } from "./policy.js";
import type { OrphanCleanupReceipt, PrepImageIdentity } from "./prep-types.js";
import { tail, type ProxyLogEntry } from "./report.js";
import type { ResolverSelector } from "./resolver-selection.js";
import { assertFreeSpace, QuotaWatcher, type FreeSpaceProbe } from "./space.js";
import {
  checkAborted,
  dockerFailure,
  hardeningArgs,
  hexId,
  PREP_LABEL,
  toPrepError,
  topologyLabels,
  type CallSignals,
  type Topology,
  type WorkerRun,
} from "./topology.js";

const CA_TARGET = "/etc/dejaml/ca-bundle.pem";
const MAX_CA_BYTES = 4 * 1024 * 1024;
/** Extra proxy budget on top of maxTotalBytes for index pages, metadata and TLS overhead. */
const PROXY_OVERHEAD_BYTES = 128 * 1024 * 1024;

/**
 * The preparation sandbox: an internal network whose only way out is the
 * egress proxy, the worker containers on it, and their guaranteed cleanup.
 */
export class PrepSandbox {
  readonly #runtime: ContainerRuntime;
  readonly #selector: ResolverSelector;
  readonly #policy: PrepPolicy;
  readonly #identity: PrepContainerIdentity;
  readonly #workRoot: string;
  readonly #proxyScriptPath: string;
  readonly #freeSpace: FreeSpaceProbe;

  constructor(options: {
    runtime: ContainerRuntime;
    selector: ResolverSelector;
    policy: PrepPolicy;
    identity: PrepContainerIdentity;
    workRoot: string;
    proxyScriptPath: string;
    freeSpace: FreeSpaceProbe;
  }) {
    this.#runtime = options.runtime;
    this.#selector = options.selector;
    this.#policy = options.policy;
    this.#identity = options.identity;
    this.#workRoot = options.workRoot;
    this.#proxyScriptPath = options.proxyScriptPath;
    this.#freeSpace = options.freeSpace;
  }

  async run<T extends object>(
    runId: string,
    platform: PlatformSpec,
    index: { indexUrl: string; allowedHosts: string[] },
    userSignal: AbortSignal | undefined,
    reserveBytes: number,
    phase: string,
    body: (topology: Topology, signals: CallSignals) => Promise<T>,
  ): Promise<T & { cleanup: PrepCleanupReceipt }> {
    const id = hexId();
    const prepId = `prep_${id}`;
    const network = `dejaml-prep-${id}`;
    const deadline = AbortSignal.timeout(this.#policy.timeoutSeconds * 1000);
    const quota = new AbortController();
    const signal = AbortSignal.any([...(userSignal ? [userSignal] : []), deadline, quota.signal]);
    const signals: CallSignals = { signal, user: userSignal, quota, quotaViolation: null, timeoutSeconds: this.#policy.timeoutSeconds };
    const topology: Topology = {
      prepId,
      runId,
      network,
      proxy: `${network}-egress`,
      tempDir: "",
      containers: [],
      networkCreated: false,
      image: null,
      resolver: null,
      index,
      disk: {
        workRoot: this.#workRoot,
        freeBytesAtStart: 0,
        peakBytes: 0,
        peakInodes: 0,
        quotaBytes: this.#policy.maxTempBytes,
        quotaInodes: this.#policy.maxTempInodes,
      },
    };
    let value: T | undefined;
    let failure: unknown;
    try {
      checkAborted(signals);
      await mkdir(this.#workRoot, { recursive: true, mode: 0o700 });
      topology.disk.freeBytesAtStart = await assertFreeSpace(
        this.#freeSpace,
        this.#workRoot,
        reserveBytes,
        this.#policy.minFreeBytes,
        phase,
      );
      topology.tempDir = await mkdtemp(join(this.#workRoot, `${prepId}-`));
      await this.#selector.select(topology, platform, signals);
      await this.#prepareTempDir(topology);
      await startEgress(this.#runtime, topology, signals, {
        identity: this.#identity,
        proxyScriptPath: this.#proxyScriptPath,
        budgetBytes: this.#policy.maxTotalBytes + PROXY_OVERHEAD_BYTES,
      });
      value = await body(topology, signals);
      checkAborted(signals);
    } catch (error) {
      failure = error;
    }
    const cleanup = await removeTopology(this.#runtime, topology);
    if (failure !== undefined || value === undefined) {
      const error = toPrepError(failure, signals);
      error.cleanup = cleanup;
      throw error;
    }
    return { ...value, cleanup };
  }

  async #prepareTempDir(topology: Topology): Promise<void> {
    const inDir = join(topology.tempDir, "in");
    const outDir = join(topology.tempDir, "out");
    const tmpDir = join(topology.tempDir, "tmp");
    await mkdir(inDir, { mode: 0o755 });
    await mkdir(outDir, { mode: 0o755 });
    await mkdir(tmpDir, { mode: 0o700 });
    await chmod(inDir, 0o755);
    // The containers must be able to write the output and temp mounts, and nothing broader.
    if (this.#identity.source === "nobody_as_root") {
      await chown(outDir, this.#identity.uid, this.#identity.gid);
      await chown(tmpDir, this.#identity.uid, this.#identity.gid);
    } else if (this.#identity.source === "nobody_without_posix_ids") {
      await chmod(outDir, 0o777);
      await chmod(tmpDir, 0o777);
    }
    if (this.#policy.caBundlePath) {
      const stat = await lstat(this.#policy.caBundlePath).catch(() => null);
      if (!stat?.isFile() || stat.size > MAX_CA_BYTES) {
        throw new PrepError("invalid_policy", "caBundlePath must be a regular file of at most 4 MiB");
      }
      // Copied so the mount is a private, world-readable snapshot, never a host directory.
      await copyFile(this.#policy.caBundlePath, join(inDir, "ca-bundle.pem"));
      await chmod(join(inDir, "ca-bundle.pem"), 0o444);
    }
  }

  async runWorker(
    topology: Topology,
    signals: CallSignals,
    role: "resolve" | "download" | "probe",
    command: string[],
    outputTarget: "/out" | "/wheels" | null,
  ): Promise<WorkerRun> {
    const image = topology.image as PrepImageIdentity;
    const name = `${topology.network}-${role}`;
    const inDir = join(topology.tempDir, "in");
    const env: string[] =
      role === "probe"
        ? ["--env", "HOME=/tmp", "--env", "TMPDIR=/tmp"]
        : [
            "--env",
            "HOME=/tmp",
            "--env",
            "TMPDIR=/tmp",
            "--env",
            `HTTPS_PROXY=http://${PROXY_ALIAS}:${PROXY_PORT}`,
            "--env",
            `PIP_INDEX_URL=${topology.index.indexUrl}`,
            "--env",
            "PIP_DISABLE_PIP_VERSION_CHECK=1",
            "--env",
            "PIP_NO_INPUT=1",
            "--env",
            "PIP_NO_CACHE_DIR=1",
            ...(this.#policy.caBundlePath ? ["--env", `PIP_CERT=${CA_TARGET}`] : []),
          ];
    const mounts: string[] = [];
    if (role !== "probe") {
      mounts.push("--mount", mountArgument(inDir, "/in", true));
      if (this.#policy.caBundlePath) mounts.push("--mount", mountArgument(join(inDir, "ca-bundle.pem"), CA_TARGET, true));
    }
    if (outputTarget) mounts.push("--mount", mountArgument(join(topology.tempDir, "out"), outputTarget, false));
    // Disk-backed scratch space under the work root (not a RAM tmpfs), bounded by the quota watcher.
    mounts.push("--mount", mountArgument(join(topology.tempDir, "tmp"), "/tmp", false));

    const watcher = new QuotaWatcher(
      topology.tempDir,
      {
        maxBytes: this.#policy.maxTempBytes,
        maxInodes: this.#policy.maxTempInodes,
        minFreeBytes: this.#policy.minFreeBytes,
        pollMs: this.#policy.diskPollMs,
      },
      this.#freeSpace,
      () => {
        signals.quotaViolation = watcher.violation;
        signals.quota.abort();
      },
    );

    topology.containers.push(name);
    let stderrTail = "";
    watcher.start();
    let result: RuntimeCommandResult;
    try {
      result = await this.#runtime.docker(
        [
          "run",
          "--name",
          name,
          "--pull",
          "never",
          "--platform",
          image.platform,
          ...topologyLabels(topology),
          "--network",
          topology.network,
          ...hardeningArgs(this.#identity),
          "--cpus",
          String(this.#policy.cpus),
          "--memory",
          `${this.#policy.memoryMb}m`,
          "--memory-swap",
          `${this.#policy.memoryMb}m`,
          "--pids-limit",
          String(this.#policy.pids),
          ...env,
          ...mounts,
          "--workdir",
          "/tmp",
          "--entrypoint",
          "python",
          image.digestReference,
          ...command,
        ],
        {
          signal: signals.signal,
          maxOutputBytes: 256 * 1024,
          onOutput: (stream, chunk) => {
            if (stream === "stderr" || role !== "probe") stderrTail = tail(stderrTail + chunk, 8192);
          },
        },
      );
    } finally {
      await watcher.stop();
    }
    // A last measurement catches anything written between polls.
    await watcher.check();
    topology.disk.peakBytes = Math.max(topology.disk.peakBytes, watcher.peak.bytes);
    topology.disk.peakInodes = Math.max(topology.disk.peakInodes, watcher.peak.inodes);
    checkAborted(signals);
    if (result.aborted) throw toPrepError(undefined, signals);
    // 125: docker itself could not create or start the container (image or platform), pip never ran.
    if (result.exitCode === 125) throw dockerFailure(`the ${role} container`, result.stderr.text);
    let oomKilled = false;
    if (result.exitCode !== 0) {
      const inspect = await this.#runtime.docker(["inspect", "--format", "{{.State.OOMKilled}}", name], { maxOutputBytes: 1024 });
      oomKilled = inspect.exitCode === 0 && inspect.stdout.text.trim() === "true";
    }
    // onOutput sees the full stream; the bounded capture keeps only its start.
    const combined = stderrTail !== "" ? stderrTail : `${result.stdout.text}${result.stderr.text}`;
    return { result, stderrTail: tail(combined), oomKilled };
  }

  proxyLog(topology: Topology): Promise<ProxyLogEntry[]> {
    return readProxyLog(this.#runtime, topology);
  }

  /** Remove every container, network and temp directory left by earlier preparations. */
  async cleanupOrphans(): Promise<OrphanCleanupReceipt> {
    const containers = await listLabelled(this.#runtime, ["ps", "--all", "--filter", `label=${PREP_LABEL}`, "--format", "{{.Names}}"]);
    const containersRemoved: string[] = [];
    for (const name of containers) {
      const result = await this.#runtime.docker(["rm", "--force", "--volumes", name], { maxOutputBytes: CLEANUP_OUTPUT_BYTES });
      if (result.exitCode === 0) containersRemoved.push(name);
    }
    const networks = await listLabelled(this.#runtime, ["network", "ls", "--filter", `label=${PREP_LABEL}`, "--format", "{{.Name}}"]);
    const networksRemoved: string[] = [];
    for (const name of networks) {
      const result = await this.#runtime.docker(["network", "rm", name], { maxOutputBytes: CLEANUP_OUTPUT_BYTES });
      if (result.exitCode === 0) networksRemoved.push(name);
    }
    let tempDirsRemoved = 0;
    const entries = await readdir(this.#workRoot).catch(() => [] as string[]);
    for (const entry of entries) {
      if (!/^prep_[a-f0-9]{32}-/u.test(entry)) continue;
      await rm(join(this.#workRoot, entry), { recursive: true, force: true });
      tempDirsRemoved += 1;
    }
    const verifiedAbsent =
      (await listLabelled(this.#runtime, ["ps", "--all", "--filter", `label=${PREP_LABEL}`, "--format", "{{.Names}}"])).length === 0 &&
      (await listLabelled(this.#runtime, ["network", "ls", "--filter", `label=${PREP_LABEL}`, "--format", "{{.Name}}"])).length === 0;
    return { containersRemoved, networksRemoved, tempDirsRemoved, verifiedAbsent };
  }
}
