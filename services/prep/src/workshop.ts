import { chmod, chown, copyFile, mkdir, mkdtemp, open, realpath, rename } from "node:fs/promises";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";

import type { ContainerPlatform, PythonVersion } from "@dejaml/contracts";
import { type ContainerRuntime, DockerCliRuntime } from "@dejaml/lab-manager";

import { mountArgument, PROXY_ALIAS, PROXY_PORT, readProxyLog, removeTopology, startEgress } from "./egress.js";
import { PrepError, type PrepCleanupReceipt } from "./errors.js";
import { type PrepContainerIdentity, selectPrepIdentity } from "./identity.js";
import { DockerPrepImageProvider, parsePinnedReference, type PrepImageProvider } from "./image.js";
import type { PrepImageIdentity } from "./prep-types.js";
import { tail } from "./report.js";
import { assertFreeSpace, defaultFreeSpaceProbe, type FreeSpaceProbe, QuotaWatcher } from "./space.js";
import { checkAborted, dockerFailure, hardeningArgs, hexId, topologyLabels, type CallSignals, type Topology } from "./topology.js";

/**
 * The online workshop: a throwaway sandbox where an agent may install, download
 * and patch until a paper's code runs. Nothing measured here counts. What it
 * leaves (the repaired checkout, the data, the environment) is inspected by
 * trusted code, hashed and frozen for one clean run in the offline lab.
 *
 * Its containers are unprivileged, have a read-only system, CPU, memory, process
 * and disk limits, no host files beyond the workshop's own directory, and no
 * network but the allowlisting egress proxy. No secret ever enters one.
 */

/** The same place the offline lab uses, so an environment built here works there unchanged. */
export const WORKSHOP_CASE = "/workspace/case";
const VENV = `${WORKSHOP_CASE}/work/.venv`;
const CA_TARGET = "/etc/dejaml/ca-bundle.pem";
const INSPECT_TARGET = "/opt/dejaml/workshop_inspect.py";
const PROXY_SCRIPT = fileURLToPath(new URL("../proxy/egress_proxy.py", import.meta.url));
const INSPECT_SCRIPT = fileURLToPath(new URL("../proxy/workshop_inspect.py", import.meta.url));
// Both streams together stay under the 16,000 characters the agent runtime shows of one result.
const TAIL_CHARS = 4_500;
const HEAD_CHARS = 1_500;

/** The start and the end of a long output: the end has the error, the start often has the command that led to it. */
export function headAndTail(): { add: (chunk: string) => void; text: () => string } {
  let head = "";
  let end = "";
  let total = 0;
  return {
    add(chunk) {
      const room = HEAD_CHARS - head.length;
      head += chunk.slice(0, room);
      end = tail(end + chunk.slice(room), TAIL_CHARS);
      total += chunk.length;
    },
    text() {
      const left = total - head.length - end.length;
      return left > 0 ? `${head}\n[${left} characters left out]\n${end}` : head + end;
    },
  };
}
const TRIAL_STDOUT_BYTES = 4 * 1024 * 1024;

export type WorkshopPolicy = {
  /** Digest-pinned full Python images (compilers and git included), one per version. */
  images: Partial<Record<PythonVersion, string>>;
  /** Every site the workshop may reach; everything else is refused and logged. */
  allowedHosts: string[];
  indexUrl: string;
  /** CPU builds of packages whose default wheels need a GPU. */
  extraIndexUrls: string[];
  cpus: number;
  memoryMb: number;
  pids: number;
  maxDiskBytes: number;
  maxFiles: number;
  /** All traffic of one workshop. */
  maxTrafficBytes: number;
  minFreeBytes: number;
  /** Wall clock of the whole workshop. */
  timeoutSeconds: number;
  caBundlePath?: string;
};

export type WorkshopRun = {
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  stdoutTail: string;
  stderrTail: string;
};
export type WorkshopTrial = WorkshopRun & {
  stdout: string;
  /** A JSON artifact the trial wrote, by its path under `artifacts/`; null when it is missing or not a plain file. */
  readArtifact(path: string): Promise<string | null>;
};

export type WorkshopChange = {
  path: string;
  change: "added" | "changed" | "removed";
  text: boolean;
  kind: "file" | "link" | "special";
  bytes: number;
  sha256: string | null;
};
export type WorkshopInspection = {
  repository: { changes: WorkshopChange[]; changeCount: number; diff: string; diffTruncated: boolean; sha256: string };
  data: {
    files: Array<{ path: string; kind: string; bytes: number; sha256: string | null }>;
    fileCount: number;
    bytes: number;
    sha256: string;
  };
  environment: {
    packages: Array<{ name: string; version: string; editable: boolean; recordSha256: string }>;
    problems: string[];
    sha256: string | null;
    python: string | null;
  };
};
export type WorkshopSite = { host: string; allowed: boolean; connections: number; bytesDown: number };

export type WorkshopSession = {
  readonly allowedHosts: readonly string[];
  /** The Python the environment was built with, or null before the first command. */
  python(): PythonVersion | null;
  /** Runs a shell script online. Changing the Python version starts a new, empty environment. */
  run(input: { script: string; python: PythonVersion; timeoutSeconds: number; signal?: AbortSignal }): Promise<WorkshopRun>;
  /** Runs the command as the offline lab will: no network, read-only data, on a copy of the checkout. */
  trial(input: { args: string[]; timeoutSeconds: number; signal?: AbortSignal }): Promise<WorkshopTrial>;
  readAdapter(name: string): Promise<string | null>;
  /** Compares, hashes and checks everything the workshop holds, with trusted code and no network. */
  inspect(diffCap: number): Promise<WorkshopInspection>;
  sites(): Promise<WorkshopSite[]>;
  /** Moves the checkout, data and environment into `destination`. No command can run afterwards. */
  freeze(destination: string): Promise<{ repositoryDir: string; dataDir: string; environmentDir: string }>;
  close(): Promise<PrepCleanupReceipt>;
};

export type WorkshopResume = {
  repositoryDir: string;
  dataDir: string;
  environmentDir: string;
  python: PythonVersion;
  adapter: { name: string; content: string } | null;
};

export type WorkshopOptions = {
  policy: WorkshopPolicy;
  workRoot: string;
  runtime?: ContainerRuntime;
  imageProvider?: PrepImageProvider;
  identity?: PrepContainerIdentity;
  freeSpace?: FreeSpaceProbe;
};

/** Reads a small regular file that must lie inside `root`, whatever links a sandbox left behind. */
async function readInside(root: string, path: string, maxBytes: number): Promise<string | null> {
  const base = await realpath(root).catch(() => null);
  const real = await realpath(join(root, path)).catch(() => null);
  if (!base || !real?.startsWith(`${base}${sep}`)) return null;
  const handle = await open(real, "r");
  try {
    const stats = await handle.stat();
    return stats.isFile() && stats.size <= maxBytes ? await handle.readFile("utf8") : null;
  } finally {
    await handle.close();
  }
}

export class Workshop {
  readonly #options: WorkshopOptions;
  readonly #runtime: ContainerRuntime;
  readonly #images: PrepImageProvider;
  readonly #identity: PrepContainerIdentity;

  constructor(options: WorkshopOptions) {
    this.#options = options;
    this.#runtime = options.runtime ?? new DockerCliRuntime();
    this.#images = options.imageProvider ?? new DockerPrepImageProvider(this.#runtime);
    this.#identity = options.identity ?? selectPrepIdentity();
  }

  get policy(): WorkshopPolicy {
    return this.#options.policy;
  }

  async #image(python: PythonVersion, platform: ContainerPlatform, signal: AbortSignal): Promise<PrepImageIdentity> {
    const reference = this.policy.images[python];
    if (!reference) throw new PrepError("image_unavailable", `no workshop image is configured for Python ${python}`);
    const pinned = parsePinnedReference(reference);
    const image = await this.#images.ensure(
      { key: `workshop-python-${python}-${platform.replace("/", "-")}`, reference, platform, pull: true },
      signal,
    );
    return {
      reference,
      digestReference: pinned.digestReference,
      digest: pinned.digest,
      platformDigest: null,
      imageId: image.imageId,
      repoDigests: image.repoDigests,
      platform,
      pythonVersion: python,
    };
  }

  async open(input: {
    runId: string;
    platform: ContainerPlatform;
    /** The execution projection of the pinned checkout: mounted read-only, copied to `work/repo`. */
    repositoryDir: string;
    /** Continues from what an earlier workshop froze: its checkout, data and environment move back in. */
    resume?: WorkshopResume | null;
    signal: AbortSignal;
  }): Promise<WorkshopSession> {
    const { policy, workRoot } = this.#options;
    const runtime = this.#runtime;
    const identity = this.#identity;
    const freeSpace = this.#options.freeSpace ?? defaultFreeSpaceProbe;
    const id = hexId();
    const network = `dejaml-workshop-${id}`;
    const deadline = AbortSignal.timeout(policy.timeoutSeconds * 1000);
    const quota = new AbortController();
    const signals: CallSignals = {
      signal: AbortSignal.any([input.signal, deadline, quota.signal]),
      user: input.signal,
      quota,
      quotaViolation: null,
      timeoutSeconds: policy.timeoutSeconds,
    };
    const topology: Topology = {
      prepId: `prep_${id}`,
      runId: input.runId,
      network,
      proxy: `${network}-egress`,
      tempDir: "",
      containers: [],
      networkCreated: false,
      image: null,
      resolver: null,
      index: { indexUrl: policy.indexUrl, allowedHosts: policy.allowedHosts },
      disk: { workRoot, freeBytesAtStart: 0, peakBytes: 0, peakInodes: 0, quotaBytes: policy.maxDiskBytes, quotaInodes: policy.maxFiles },
    };
    let caseDir = "";
    let current: PrepImageIdentity | null = null;
    let closed = false;
    let frozen = false;
    let counter = 0;

    /** One command in its own container; only the workshop's directory persists between commands. */
    const contain = async (options: {
      name: string;
      online: boolean;
      mounts: string[];
      env?: string[];
      /** Container /tmp: private and empty when false. */
      keepTmp: boolean;
      entrypoint: string;
      command: string[];
      timeoutSeconds: number;
      maxOutputBytes: number;
      signal?: AbortSignal | undefined;
    }): Promise<WorkshopRun & { stdout: string; stdoutTruncated: boolean }> => {
      if (closed || frozen) throw new PrepError("runtime_error", "the workshop is closed");
      checkAborted(signals);
      const image = current!;
      const name = `${network}-${options.name}-${(counter += 1)}`;
      const commandTimeout = AbortSignal.timeout(options.timeoutSeconds * 1000);
      // Each command is measured on its own, so an agent that filled the disk can still delete files.
      const overQuota = new AbortController();
      const watcher = new QuotaWatcher(
        topology.tempDir,
        { maxBytes: policy.maxDiskBytes, maxInodes: policy.maxFiles, minFreeBytes: policy.minFreeBytes, pollMs: 4_000 },
        freeSpace,
        () => overQuota.abort(),
      );
      const signal = AbortSignal.any([signals.signal, commandTimeout, overQuota.signal, ...(options.signal ? [options.signal] : [])]);
      const out = headAndTail();
      const err = headAndTail();
      const started = Date.now();
      topology.containers.push(name);
      watcher.start();
      const result = await runtime
        .docker(
          [
            "run",
            "--name",
            name,
            "--init",
            "--pull",
            "never",
            "--platform",
            image.platform,
            ...topologyLabels(topology),
            "--network",
            options.online ? topology.network : "none",
            ...hardeningArgs(identity),
            "--cpus",
            String(policy.cpus),
            "--memory",
            `${policy.memoryMb}m`,
            "--memory-swap",
            `${policy.memoryMb}m`,
            "--pids-limit",
            String(policy.pids),
            ...(options.env ?? []).flatMap((item) => ["--env", item]),
            ...options.mounts.flatMap((item) => ["--mount", item]),
            ...(options.keepTmp
              ? ["--mount", mountArgument(join(topology.tempDir, "tmp"), "/tmp", false)]
              : ["--tmpfs", "/tmp:rw,nosuid,nodev,size=512m,mode=1777"]),
            "--workdir",
            WORKSHOP_CASE,
            "--entrypoint",
            options.entrypoint,
            image.digestReference,
            ...options.command,
          ],
          {
            signal,
            maxOutputBytes: options.maxOutputBytes,
            onOutput: (stream, chunk) => {
              if (stream === "stdout") out.add(chunk);
              else err.add(chunk);
            },
          },
        )
        .finally(() => watcher.stop());
      await runtime.docker(["rm", "--force", "--volumes", name], { maxOutputBytes: 4_096 });
      checkAborted(signals);
      if (options.signal?.aborted) throw new PrepError("cancelled", "the workshop command was cancelled");
      if (result.exitCode === 125) throw dockerFailure("the workshop container", result.stderr.text);
      const note = watcher.violation
        ? `[stopped: the workshop's disk limit was reached (${watcher.violation}); delete what you do not need]`
        : commandTimeout.aborted
          ? `[stopped after ${options.timeoutSeconds} s]`
          : result.exitCode === 137
            ? `[killed: the ${policy.memoryMb} MB memory limit was probably reached]`
            : "";
      return {
        exitCode: result.aborted ? null : result.exitCode,
        timedOut: commandTimeout.aborted && result.aborted,
        durationMs: Date.now() - started,
        stdoutTail: out.text(),
        stderrTail: note ? `${err.text()}\n${note}`.trim() : err.text(),
        stdout: result.stdout.text,
        stdoutTruncated: result.stdout.truncated,
      };
    };

    const ca = policy.caBundlePath ? [mountArgument(policy.caBundlePath, CA_TARGET, true)] : [];
    const threads = String(Math.max(1, Math.floor(policy.cpus)));
    const baseEnv = [
      // One maths thread per CPU the sandbox gets, as in the lab; the libraries would otherwise count the host's.
      ...["OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS"].map((name) => `${name}=${threads}`),
      "HOME=/tmp",
      "TMPDIR=/tmp",
      "PYTHONDONTWRITEBYTECODE=1",
      "PYTHONUNBUFFERED=1",
      "PYTHONNOUSERSITE=1",
      "CUDA_VISIBLE_DEVICES=",
      `VIRTUAL_ENV=${VENV}`,
      `PATH=${VENV}/bin:/usr/local/bin:/usr/bin:/bin`,
    ];
    const proxyUrl = `http://${PROXY_ALIAS}:${PROXY_PORT}`;
    const onlineEnv = [
      ...baseEnv,
      ...["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"].map((name) => `${name}=${proxyUrl}`),
      `PIP_INDEX_URL=${policy.indexUrl}`,
      ...(policy.extraIndexUrls.length ? [`PIP_EXTRA_INDEX_URL=${policy.extraIndexUrls.join(" ")}`] : []),
      "PIP_DISABLE_PIP_VERSION_CHECK=1",
      "PIP_NO_INPUT=1",
      "PIP_NO_CACHE_DIR=1",
      // An unreachable extra index is asked once more per package, not five times.
      "PIP_RETRIES=1",
      ...(ca.length
        ? ["PIP_CERT", "SSL_CERT_FILE", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE", "GIT_SSL_CAINFO"].map((name) => `${name}=${CA_TARGET}`)
        : []),
    ];
    const caseMounts = (): string[] => [
      mountArgument(caseDir, WORKSHOP_CASE, false),
      mountArgument(input.repositoryDir, `${WORKSHOP_CASE}/repo`, true),
    ];
    const close = async (): Promise<PrepCleanupReceipt> => {
      closed = true;
      return removeTopology(runtime, topology);
    };

    const usePython = async (python: PythonVersion): Promise<void> => {
      if (current?.pythonVersion === python) return;
      current = await this.#image(python, input.platform, signals.signal);
      const made = await contain({
        name: "venv",
        online: false,
        mounts: caseMounts(),
        env: baseEnv,
        keepTmp: true,
        entrypoint: "bash",
        command: ["-c", `rm -rf ${VENV} && /usr/local/bin/python -m venv ${VENV}`],
        timeoutSeconds: 180,
        maxOutputBytes: 64 * 1024,
      });
      if (made.exitCode !== 0) {
        current = null;
        throw new PrepError("runtime_error", "the workshop environment could not be created", { detail: made.stderrTail });
      }
    };

    try {
      await mkdir(workRoot, { recursive: true, mode: 0o700 });
      topology.disk.freeBytesAtStart = await assertFreeSpace(freeSpace, workRoot, 0, policy.minFreeBytes, "the online workshop");
      topology.tempDir = await mkdtemp(join(workRoot, `${topology.prepId}-`));
      caseDir = join(topology.tempDir, "case");
      const writable = [caseDir, join(caseDir, "work"), join(caseDir, "data"), join(caseDir, "artifacts"), join(topology.tempDir, "tmp")];
      // `repo` is only the mount point of the read-only checkout.
      for (const dir of [...writable, join(caseDir, "repo")]) await mkdir(dir, { mode: 0o755 });
      for (const dir of [...writable, join(caseDir, "repo")]) {
        if (identity.source === "nobody_as_root") await chown(dir, identity.uid, identity.gid);
        else if (identity.source === "nobody_without_posix_ids") await chmod(dir, 0o777);
      }
      if (policy.caBundlePath) {
        const copy = join(topology.tempDir, "ca-bundle.pem");
        await copyFile(policy.caBundlePath, copy);
        await chmod(copy, 0o444);
        ca[0] = mountArgument(copy, CA_TARGET, true);
      }
      topology.image = await this.#image("3.11", input.platform, signals.signal);
      await startEgress(runtime, topology, signals, { identity, proxyScriptPath: PROXY_SCRIPT, budgetBytes: policy.maxTrafficBytes });
      if (input.resume) {
        const { resume } = input;
        await rename(resume.repositoryDir, join(caseDir, "work", "repo"));
        await rename(resume.dataDir, join(caseDir, "data"));
        await rename(resume.environmentDir, join(caseDir, "work", ".venv"));
        current = await this.#image(resume.python, input.platform, signals.signal);
      } else current = topology.image;
      const adapter = input.resume?.adapter ?? null;
      const copied = await contain({
        name: "checkout",
        online: false,
        mounts: caseMounts(),
        keepTmp: true,
        entrypoint: "bash",
        ...(adapter ? { env: [`ADAPTER=${adapter.content}`] } : {}),
        command: input.resume
          ? [
              "-c",
              'chmod -R u+w work/repo data work/.venv; if [ -n "$1" ]; then mkdir -p work/adapter && printf %s "$ADAPTER" > "work/adapter/$1"; fi',
              "resume",
              adapter?.name ?? "",
            ]
          : ["-c", "cp -r --preserve=mode,links repo work/repo && chmod -R u+w work/repo"],
        timeoutSeconds: 300,
        maxOutputBytes: 64 * 1024,
      });
      if (copied.exitCode !== 0) throw new PrepError("runtime_error", "the checkout could not be copied", { detail: copied.stderrTail });
      if (!input.resume) current = null;
    } catch (error) {
      const cleanup = await close();
      if (error instanceof PrepError) error.cleanup = cleanup;
      throw error;
    }

    return {
      allowedHosts: policy.allowedHosts,
      python: () => current?.pythonVersion ?? null,
      run: async ({ script, python, timeoutSeconds, signal }) => {
        await usePython(python);
        const {
          stdout: _stdout,
          stdoutTruncated: _truncated,
          ...run
        } = await contain({
          name: "run",
          online: true,
          mounts: [...caseMounts(), ...ca],
          env: onlineEnv,
          keepTmp: true,
          entrypoint: "bash",
          command: ["-o", "pipefail", "-c", script],
          timeoutSeconds,
          maxOutputBytes: 64 * 1024,
          signal,
        });
        return run;
      },
      trial: async ({ args, timeoutSeconds, signal }) => {
        if (!current) throw new PrepError("runtime_error", "nothing has been set up yet");
        const trialDir = join(caseDir, ".trial");
        const reset = await contain({
          name: "trial-copy",
          online: false,
          mounts: caseMounts(),
          keepTmp: true,
          entrypoint: "bash",
          command: ["-c", "rm -rf .trial && mkdir -p .trial/artifacts && cp -a work/repo .trial/repo"],
          timeoutSeconds: 300,
          maxOutputBytes: 64 * 1024,
        });
        if (reset.exitCode !== 0) throw new PrepError("runtime_error", "the trial copy could not be made", { detail: reset.stderrTail });
        const { stdoutTruncated: _truncated, ...run } = await contain({
          name: "trial",
          online: false,
          mounts: [
            mountArgument(caseDir, WORKSHOP_CASE, true),
            mountArgument(input.repositoryDir, `${WORKSHOP_CASE}/repo`, true),
            mountArgument(join(trialDir, "repo"), `${WORKSHOP_CASE}/work/repo`, false),
            mountArgument(join(trialDir, "artifacts"), `${WORKSHOP_CASE}/artifacts`, false),
          ],
          env: baseEnv,
          keepTmp: false,
          entrypoint: "bash",
          command: ["-c", 'cd work/repo && exec "$0" "$@"', `${VENV}/bin/python`, ...args],
          timeoutSeconds,
          maxOutputBytes: TRIAL_STDOUT_BYTES,
          signal,
        });
        return { ...run, readArtifact: (path) => readInside(trialDir, path, TRIAL_STDOUT_BYTES) };
      },
      readAdapter: (name) => readInside(join(caseDir, "work", "adapter"), name, 16 * 1024),
      inspect: async (diffCap) => {
        if (!current) throw new PrepError("runtime_error", "nothing has been set up yet");
        const report = await contain({
          name: "inspect",
          online: false,
          mounts: [
            mountArgument(caseDir, WORKSHOP_CASE, true),
            mountArgument(input.repositoryDir, `${WORKSHOP_CASE}/repo`, true),
            mountArgument(INSPECT_SCRIPT, INSPECT_TARGET, true),
          ],
          keepTmp: false,
          entrypoint: "/usr/local/bin/python",
          command: [
            "-I",
            "-S",
            INSPECT_TARGET,
            `${WORKSHOP_CASE}/repo`,
            `${WORKSHOP_CASE}/work/repo`,
            `${WORKSHOP_CASE}/data`,
            VENV,
            String(diffCap),
          ],
          timeoutSeconds: 900,
          maxOutputBytes: 8 * 1024 * 1024,
        });
        if (report.exitCode !== 0 || report.stdoutTruncated)
          throw new PrepError("integrity_error", "the workshop's result could not be inspected", { detail: report.stderrTail });
        return JSON.parse(report.stdout) as WorkshopInspection;
      },
      sites: async () => {
        const sites = new Map<string, WorkshopSite>();
        for (const entry of await readProxyLog(runtime, topology)) {
          if (entry.event !== "connect" || !entry.host) continue;
          const key = `${entry.host}|${String(entry.allowed === true)}`;
          const site = sites.get(key) ?? { host: entry.host, allowed: entry.allowed === true, connections: 0, bytesDown: 0 };
          site.connections += 1;
          site.bytesDown += entry.bytes_down ?? 0;
          sites.set(key, site);
        }
        return [...sites.values()].sort((a, b) => b.bytesDown - a.bytesDown).slice(0, 100);
      },
      freeze: async (destination) => {
        // The lab runs as another user and only reads these.
        const readable = await contain({
          name: "seal",
          online: false,
          mounts: caseMounts(),
          keepTmp: true,
          entrypoint: "bash",
          // Bytecode and git data are not part of the inspected listing, so they never leave the workshop.
          command: [
            "-c",
            "find work/repo work/.venv \\( -name __pycache__ -o -name .git -o -name '*.pyc' \\) -prune -exec rm -rf {} + && chmod -R a+rX work/repo work/.venv data",
          ],
          timeoutSeconds: 300,
          maxOutputBytes: 64 * 1024,
        });
        if (readable.exitCode !== 0)
          throw new PrepError("runtime_error", "the workshop's result could not be sealed", { detail: readable.stderrTail });
        frozen = true;
        await mkdir(destination, { recursive: true, mode: 0o711 });
        const result = {
          repositoryDir: join(destination, "repo"),
          dataDir: join(destination, "data"),
          environmentDir: join(destination, "environment"),
        };
        await rename(join(caseDir, "work", "repo"), result.repositoryDir);
        await rename(join(caseDir, "data"), result.dataDir);
        await rename(join(caseDir, "work", ".venv"), result.environmentDir);
        return result;
      },
      close,
    };
  }
}
