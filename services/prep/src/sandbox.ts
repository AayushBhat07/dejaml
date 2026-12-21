import { chmod, chown, copyFile, lstat, mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { join } from "node:path";

import type { PlatformSpec } from "@dejaml/contracts";
import type { ContainerRuntime, RuntimeCommandResult } from "@dejaml/lab-manager";

import { PrepError, type PrepCleanupReceipt } from "./errors.js";
import type { PrepContainerIdentity } from "./identity.js";
import type { PrepPolicy } from "./policy.js";
import type { OrphanCleanupReceipt, PrepImageIdentity } from "./prep-types.js";
import { parseProxyLog, tail, type ProxyLogEntry } from "./report.js";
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

export const PROXY_ALIAS = "egress";
export const PROXY_PORT = 3128;
const PROXY_SCRIPT_TARGET = "/opt/dejaml/egress_proxy.py";
const CA_TARGET = "/etc/dejaml/ca-bundle.pem";
const MAX_CA_BYTES = 4 * 1024 * 1024;
const PROXY_IDLE_TIMEOUT_S = 60;
/** Extra proxy budget on top of maxTotalBytes for index pages, metadata and TLS overhead. */
const PROXY_OVERHEAD_BYTES = 128 * 1024 * 1024;
const CLEANUP_OUTPUT_BYTES = 64 * 1024;

function mountArgument(source: string, target: string, readonly: boolean): string {
  if (source.includes(",") || target.includes(",")) {
    throw new PrepError("runtime_error", "mount paths must not contain commas");
  }
  return `type=bind,src=${source},dst=${target}${readonly ? ",readonly" : ""}`;
}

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
      await this.#startNetworkAndProxy(topology, signals);
      value = await body(topology, signals);
      checkAborted(signals);
    } catch (error) {
      failure = error;
    }
    const cleanup = await this.#cleanup(topology);
    if (failure !== undefined || value === undefined) {
      const error = toPrepError(failure, signals);
      error.cleanup = cleanup;
      throw error;
    }
    return { ...value, cleanup };
  }

  async #docker(args: string[], signals: CallSignals | null, what: string, maxOutputBytes = 256 * 1024): Promise<RuntimeCommandResult> {
    const result = await this.#runtime.docker(args, signals ? { signal: signals.signal, maxOutputBytes } : { maxOutputBytes });
    if (signals && (result.aborted || signals.signal.aborted)) throw toPrepError(undefined, signals);
    if (result.exitCode !== 0) throw dockerFailure(what, result.stderr.text);
    return result;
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

  async #startNetworkAndProxy(topology: Topology, signals: CallSignals): Promise<void> {
    const image = topology.image as PrepImageIdentity;
    const script = await realpath(this.#proxyScriptPath).catch(() => null);
    const scriptStat = script ? await lstat(script) : null;
    if (!script || !scriptStat?.isFile()) throw new PrepError("runtime_error", "egress proxy script not found");

    await this.#docker(["network", "create", "--internal", ...topologyLabels(topology), topology.network], signals, "network create");
    topology.networkCreated = true;

    const budget = this.#policy.maxTotalBytes + PROXY_OVERHEAD_BYTES;
    topology.containers.push(topology.proxy);
    await this.#docker(
      [
        "create",
        "--name",
        topology.proxy,
        "--pull",
        "never",
        "--platform",
        image.platform,
        ...topologyLabels(topology),
        "--network",
        "bridge",
        ...hardeningArgs(this.#identity),
        "--pids-limit",
        "64",
        "--memory",
        "128m",
        "--memory-swap",
        "128m",
        "--cpus",
        "0.5",
        "--mount",
        mountArgument(script, PROXY_SCRIPT_TARGET, true),
        "--entrypoint",
        "python",
        image.digestReference,
        "-I",
        "-u",
        PROXY_SCRIPT_TARGET,
        "--listen",
        `0.0.0.0:${PROXY_PORT}`,
        ...topology.index.allowedHosts.flatMap((host) => ["--allow", host]),
        "--budget-bytes",
        String(budget),
        "--idle-timeout",
        String(PROXY_IDLE_TIMEOUT_S),
      ],
      signals,
      "egress proxy create",
    );
    await this.#docker(
      ["network", "connect", "--alias", PROXY_ALIAS, topology.network, topology.proxy],
      signals,
      "egress proxy network connect",
    );
    await this.#docker(["start", topology.proxy], signals, "egress proxy start");

    for (let attempt = 0; attempt < 80; attempt += 1) {
      const logs = await this.#runtime.docker(["logs", topology.proxy], { signal: signals.signal, maxOutputBytes: 64 * 1024 });
      checkAborted(signals);
      if (parseProxyLog(logs.stdout.text).some((entry) => entry.event === "listening")) return;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new PrepError("runtime_error", "egress proxy did not start");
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

  async proxyLog(topology: Topology): Promise<ProxyLogEntry[]> {
    const logs = await this.#runtime.docker(["logs", topology.proxy], { maxOutputBytes: 4 * 1024 * 1024 });
    return parseProxyLog(logs.stdout.text).filter((entry) => entry.event !== "listening");
  }

  async #listLabelled(args: string[]): Promise<string[]> {
    const result = await this.#runtime.docker(args, { maxOutputBytes: CLEANUP_OUTPUT_BYTES });
    if (result.exitCode !== 0) throw new PrepError("runtime_error", `docker ${args.slice(0, 2).join(" ")} failed`);
    return result.stdout.text
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "");
  }

  /** Always runs, on every exit path, without the (possibly aborted) call signal. */
  async #cleanup(topology: Topology): Promise<PrepCleanupReceipt> {
    const containersRemoved: string[] = [];
    for (const name of [...topology.containers].reverse()) {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const result = await this.#runtime
          .docker(["rm", "--force", "--volumes", name], { maxOutputBytes: CLEANUP_OUTPUT_BYTES })
          .catch(() => null);
        if (result && (result.exitCode === 0 || /No such container/u.test(result.stderr.text))) {
          containersRemoved.push(name);
          break;
        }
      }
    }
    let networkRemoved = !topology.networkCreated;
    if (topology.networkCreated) {
      for (let attempt = 0; attempt < 3 && !networkRemoved; attempt += 1) {
        const result = await this.#runtime
          .docker(["network", "rm", topology.network], { maxOutputBytes: CLEANUP_OUTPUT_BYTES })
          .catch(() => null);
        networkRemoved = result !== null && (result.exitCode === 0 || /not found/u.test(result.stderr.text));
        if (!networkRemoved) await new Promise((resolve) => setTimeout(resolve, 200));
      }
    }
    let tempRemoved = topology.tempDir === "";
    if (topology.tempDir !== "") {
      await rm(topology.tempDir, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
      tempRemoved = (await lstat(topology.tempDir).catch(() => null)) === null;
    }
    let verifiedAbsent = false;
    try {
      const containers = await this.#listLabelled([
        "ps",
        "--all",
        "--filter",
        `label=${PREP_LABEL}=${topology.prepId}`,
        "--format",
        "{{.Names}}",
      ]);
      const networks = await this.#listLabelled([
        "network",
        "ls",
        "--filter",
        `label=${PREP_LABEL}=${topology.prepId}`,
        "--format",
        "{{.Name}}",
      ]);
      verifiedAbsent = containers.length === 0 && networks.length === 0;
    } catch {
      verifiedAbsent = false;
    }
    return { prepId: topology.prepId, containersRemoved, networkRemoved, tempRemoved, verifiedAbsent };
  }

  /** Remove every container, network and temp directory left by earlier preparations. */
  async cleanupOrphans(): Promise<OrphanCleanupReceipt> {
    const containers = await this.#listLabelled(["ps", "--all", "--filter", `label=${PREP_LABEL}`, "--format", "{{.Names}}"]);
    const containersRemoved: string[] = [];
    for (const name of containers) {
      const result = await this.#runtime.docker(["rm", "--force", "--volumes", name], { maxOutputBytes: CLEANUP_OUTPUT_BYTES });
      if (result.exitCode === 0) containersRemoved.push(name);
    }
    const networks = await this.#listLabelled(["network", "ls", "--filter", `label=${PREP_LABEL}`, "--format", "{{.Name}}"]);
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
      (await this.#listLabelled(["ps", "--all", "--filter", `label=${PREP_LABEL}`, "--format", "{{.Names}}"])).length === 0 &&
      (await this.#listLabelled(["network", "ls", "--filter", `label=${PREP_LABEL}`, "--format", "{{.Name}}"])).length === 0;
    return { containersRemoved, networksRemoved, tempDirsRemoved, verifiedAbsent };
  }
}
