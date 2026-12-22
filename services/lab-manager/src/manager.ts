import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix, resolve } from "node:path";

import { ArgvCommandSchema, AttemptSchema, PreparationStepSchema } from "@dejaml/contracts";
import type { z } from "zod";

import { directoryBytes, listArtifacts, readArtifactFile } from "./artifacts.js";
import { removeLab, removeOrphans } from "./cleanup.js";
import { describeCommand, validateCommand } from "./command-rules.js";
import { auditContainer, sealedContainerArgs, verifyImage } from "./container.js";
import type { ImageReadiness } from "./images.js";
import { INSPECT_SCRIPT, REAP_SCRIPT } from "./in-lab-scripts.js";
import { verifyInput } from "./mount-rules.js";
import { startObservation } from "./observation.js";
import { type BoundedText, type ContainerRuntime, type OutputStream, type RuntimeCommandResult, DockerCliRuntime } from "./runtime.js";
import { DEFAULT_LAB_TIMEOUT_SECONDS, LabSpecSchema, WorkspaceRelativePathSchema, type LabSpec } from "./spec.js";
import {
  errorMessage,
  LabError,
  type ArtifactContent,
  type ArtifactSummary,
  type AttemptOutcome,
  type AttemptRequest,
  type CleanupReceipt,
  type CommandOutcome,
  type InspectRequest,
  type LabEmit,
  type LabEventSink,
  type LabHandle,
  type LabManagerOptions,
  type LabRecord,
  type LabState,
  MAX_SCRATCH_FILE_BYTES,
  type PreparationRecord,
} from "./types.js";

const CONTAINER_PREFIX = "dejaml-lab-";
/** Grace period for the Docker CLI to return after the container has been killed. */
const KILL_GRACE_MS = 10_000;

export class LabManager {
  readonly #runtime: ContainerRuntime;
  readonly #labRoot: string;
  readonly #events: LabEventSink | undefined;
  readonly #now: () => Date;
  readonly #labs = new Map<string, LabRecord>();
  readonly #images: Pick<ImageReadiness, "whenSettled"> | undefined;
  readonly #observing: Parameters<typeof startObservation>[0];

  constructor(options: LabManagerOptions = {}) {
    this.#runtime = options.runtime ?? new DockerCliRuntime();
    this.#labRoot = resolve(options.labRoot ?? join(tmpdir(), "dejaml-labs"));
    this.#events = options.events;
    this.#now = options.now ?? (() => new Date());
    this.#images = options.images;
    this.#observing = { runtime: this.#runtime, emit: this.#emit, now: this.#now };
  }

  readonly #emit: LabEmit = (runId, type, status, summary, publicPayload, evidence = []) => {
    this.#events?.({ runId, actor: "lab_engineer", type, status, summary, evidence, publicPayload });
  };

  state(labId: string): LabState {
    return this.#lab(labId).state;
  }

  async createLab(input: LabSpec): Promise<LabHandle> {
    const spec = LabSpecSchema.parse(input);
    const labId = `lab_${randomUUID().replaceAll("-", "")}`;
    const containerName = `${CONTAINER_PREFIX}${labId.slice(4)}`;
    this.#emit(spec.runId, "lab_create", "started", "Preparing a disposable CPU research lab", {
      labId,
      image: spec.image,
      platform: spec.platform,
    });

    let hostLabDir: string | null = null;
    let created = false;
    try {
      // Never race an image that is still being pulled or built.
      await this.#images?.whenSettled(spec.image, spec.platform);
      const image = await verifyImage(this.#runtime, spec);
      const imageId = image.imageId;
      for (const labInput of spec.inputs) await verifyInput(labInput);

      await mkdir(this.#labRoot, { recursive: true, mode: 0o700 });
      hostLabDir = await mkdtemp(join(this.#labRoot, `${labId}-`));
      const hostArtifactsDir = join(hostLabDir, "artifacts");
      await mkdir(hostArtifactsDir);
      // The lab user (UID 10001) must write here; the private parent keeps other host users out.
      await chmod(hostArtifactsDir, 0o777);
      let hostScratchDir: string | null = null;
      if (spec.scratchDir) {
        hostScratchDir = join(hostLabDir, "scratch");
        await mkdir(hostScratchDir);
        await chmod(hostScratchDir, 0o777);
      }

      const args = sealedContainerArgs(spec, { labId, containerName, imageId, hostArtifactsDir, hostScratchDir });
      await this.#docker(args, "container create");
      created = true;
      const { audit, imageDigest } = await auditContainer(this.#runtime, containerName, spec, image);
      await this.#docker(["start", containerName], "container start");

      const handle: LabHandle = {
        labId,
        runId: spec.runId,
        containerName,
        image: spec.image,
        imageId,
        imageDigest,
        platform: spec.platform,
        createdAt: this.#now().toISOString(),
      };
      const record: LabRecord = {
        handle,
        spec,
        state: "ready",
        hostArtifactsDir,
        hostLabDir,
        frozen: false,
        mainPid: null,
        hostScratchDir,
        activeAbort: null,
        killReason: null,
        receipt: null,
        lifetime: null,
        expired: false,
      };
      const lifetimeSeconds = spec.limits.labTimeoutSeconds ?? DEFAULT_LAB_TIMEOUT_SECONDS;
      record.lifetime = setTimeout(() => void this.#expire(record, lifetimeSeconds), lifetimeSeconds * 1000);
      record.lifetime.unref();
      this.#labs.set(labId, record);
      this.#emit(spec.runId, "lab_create", "completed", "Disposable CPU lab is ready", {
        labId,
        image: spec.image,
        imageId,
        imageDigest,
        platform: spec.platform,
        network: "none",
        readOnlyRoot: true,
        sealed: audit,
        resources: spec.resources,
        tmpfsMb: spec.limits.tmpfsMb,
        labTimeoutSeconds: lifetimeSeconds,
        ...(spec.scratchDir ? { scratchDir: spec.scratchDir } : {}),
      });
      return handle;
    } catch (error) {
      if (created) {
        await this.#runtime.docker(["rm", "--force", "--volumes", containerName]).catch(() => undefined);
      }
      if (hostLabDir) await rm(hostLabDir, { recursive: true, force: true }).catch(() => undefined);
      this.#emit(spec.runId, "lab_create", "failed", "The lab could not be created", {
        labId,
        reason: errorMessage(error),
      });
      throw error;
    }
  }

  async prepareLab(labId: string, steps: ReadonlyArray<z.input<typeof PreparationStepSchema>>): Promise<PreparationRecord[]> {
    const lab = this.#lab(labId);
    this.#requireState(lab, ["ready"]);
    const records: PreparationRecord[] = [];
    lab.state = "preparing";
    try {
      for (const rawStep of steps) {
        const step = PreparationStepSchema.parse(rawStep);
        if (step.kind === "install") {
          throw new LabError("preparation_rejected", "install steps need network access, which labs never receive after creation");
        }
        if (!step.command) {
          records.push({ step, exitCode: null, stdout: emptyText(), stderr: emptyText() });
          this.#emit(lab.handle.runId, "lab_prepare", "progress", step.description, {
            labId,
            kind: step.kind,
          });
          continue;
        }
        const command = { ...step.command, env: {} };
        validateCommand(lab.spec.workdir, command);
        const result = await this.#execInLab(lab, command, lab.spec.resources.timeoutSeconds);
        records.push({ step, exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr });
        if (lab.killReason || result.exitCode !== 0) {
          this.#emit(lab.handle.runId, "lab_prepare", "failed", `Preparation failed: ${step.description}`, {
            labId,
            kind: step.kind,
            exitCode: result.exitCode,
            reason: lab.killReason,
          });
          lab.state = lab.killReason ?? "failed";
          return records;
        }
        this.#emit(lab.handle.runId, "lab_prepare", "progress", step.description, {
          labId,
          kind: step.kind,
          exitCode: result.exitCode,
        });
      }
      lab.state = "ready";
      this.#emit(lab.handle.runId, "lab_prepare", "completed", `Recorded ${records.length} preparation step(s)`, {
        labId,
        steps: records.length,
      });
      return records;
    } catch (error) {
      if (lab.state === "preparing") lab.state = "failed";
      throw error;
    }
  }

  async executeAttempt(labId: string, request: AttemptRequest): Promise<AttemptOutcome> {
    const lab = this.#lab(labId);
    this.#requireState(lab, ["ready", "idle"]);
    const command = ArgvCommandSchema.parse(request.command);
    validateCommand(lab.spec.workdir, command);

    const attemptId = `${lab.handle.runId}:attempt-${request.number}`;
    const startedAt = this.#now();
    lab.state = "running";
    this.#emit(lab.handle.runId, "attempt", "started", `Running ${request.label} attempt ${request.number}`, {
      labId,
      attemptId,
      executable: command.executable,
      args: command.args,
      cwd: command.cwd,
      timeoutSeconds: lab.spec.resources.timeoutSeconds,
    });

    const observation = request.observe
      ? startObservation(this.#observing, lab, attemptId, startedAt, request.observe === true ? {} : request.observe, request.onOutput)
      : null;
    let result: RuntimeCommandResult;
    try {
      result = await this.#execInLab(lab, command, lab.spec.resources.timeoutSeconds, observation?.onOutput ?? request.onOutput);
      await observation?.stop();
    } catch (error) {
      await observation?.stop();
      lab.state = "failed";
      this.#emit(lab.handle.runId, "attempt", "failed", "The attempt could not be started", {
        labId,
        attemptId,
        reason: errorMessage(error),
      });
      throw error;
    }
    const endedAt = this.#now();
    const timedOut = lab.killReason === "timed_out";
    const cancelled = lab.killReason === "cancelled";
    let artifacts: ArtifactSummary[];
    try {
      artifacts = await listArtifacts(lab);
    } catch (error) {
      lab.state = "failed";
      this.#emit(lab.handle.runId, "attempt", "failed", "The attempt's artifacts exceeded lab limits", {
        labId,
        attemptId,
        reason: errorMessage(error),
      });
      throw error;
    }

    const attempt = AttemptSchema.parse({
      id: attemptId,
      runId: lab.handle.runId,
      number: request.number,
      label: request.label,
      command,
      changes: request.changes ?? [],
      startedAt: startedAt.toISOString(),
      endedAt: endedAt.toISOString(),
      exitCode: timedOut || cancelled ? null : result.exitCode,
      timedOut,
      cancelled,
      artifactDigests: Object.fromEntries(artifacts.map((item) => [item.path, item.sha256])),
    });

    lab.state = timedOut ? "timed_out" : cancelled ? "cancelled" : "idle";
    const durationMs = endedAt.getTime() - startedAt.getTime();
    const succeeded = !timedOut && !cancelled && result.exitCode === 0;
    const summary = timedOut
      ? `Attempt stopped after the ${lab.spec.resources.timeoutSeconds}s wall-time limit`
      : cancelled
        ? "Attempt cancelled; the lab process tree was terminated"
        : succeeded
          ? "Experiment finished successfully"
          : `Experiment exited with code ${String(result.exitCode)}`;
    this.#emit(
      lab.handle.runId,
      "attempt",
      succeeded ? "completed" : "failed",
      summary,
      {
        labId,
        attemptId,
        exitCode: attempt.exitCode,
        timedOut,
        cancelled,
        durationMs,
        stdoutBytes: result.stdout.bytes,
        stderrBytes: result.stderr.bytes,
        logsTruncated: result.stdout.truncated || result.stderr.truncated,
        artifacts,
      },
      artifacts.map((item) => ({ kind: "artifact", reference: `${item.path}#sha256=${item.sha256}` })),
    );
    return { attempt, stdout: result.stdout, stderr: result.stderr, durationMs, artifacts };
  }

  /**
   * Runs one agent-chosen command inside the lab. The command is bounded by
   * its own `timeout` inside the container, so a slow step fails without
   * destroying the lab; the container-level kill remains the backstop. The
   * lab's isolation (no network, read-only root, dropped capabilities,
   * resource limits) is the safety boundary, not the command text.
   */
  async runCommand(
    labId: string,
    input: z.input<typeof ArgvCommandSchema>,
    options: { timeoutSeconds: number; step: number; observe?: boolean; agent?: string },
  ): Promise<CommandOutcome> {
    const lab = this.#lab(labId);
    this.#requireState(lab, ["ready", "idle"]);
    if (lab.frozen) throw new LabError("lab_state", `lab ${labId} is frozen`);
    const command = ArgvCommandSchema.parse(input);
    validateCommand(lab.spec.workdir, command);
    const limit = Math.max(1, Math.min(Math.floor(options.timeoutSeconds), lab.spec.resources.timeoutSeconds));
    const stepId = `${lab.handle.runId}:${options.agent ? `${options.agent}:` : ""}step-${options.step}`;
    const startedAt = this.#now();
    lab.state = "running";
    const who = options.agent ? `${options.agent} step` : "Step";
    this.#emit(lab.handle.runId, "agent_command", "started", `${who} ${options.step}: ${describeCommand(command)}`, {
      labId,
      step: options.step,
      ...(options.agent ? { agent: options.agent } : {}),
      executable: command.executable,
      args: command.args.map((argument) => argument.slice(0, 500)),
      cwd: command.cwd,
      timeoutSeconds: limit,
    });
    if (lab.spec.scratchDir && lab.mainPid === null) await this.#learnMainPid(lab);
    const observation = options.observe ? startObservation(this.#observing, lab, stepId, startedAt, {}, undefined) : null;
    let result: RuntimeCommandResult;
    try {
      result = await this.#execInLab(
        lab,
        { ...command, executable: "timeout", args: ["--signal=KILL", `${limit}s`, command.executable, ...command.args] },
        limit + 15,
        observation?.onOutput,
      );
      await observation?.stop();
    } catch (error) {
      await observation?.stop();
      lab.state = "failed";
      throw error;
    }
    if (lab.killReason) {
      // The container itself was killed: the lab cannot continue.
      lab.state = lab.killReason;
    } else {
      lab.state = "idle";
    }
    const endedAt = this.#now();
    const durationMs = endedAt.getTime() - startedAt.getTime();
    // `timeout --signal=KILL` exits 137; an out-of-memory kill also exits 137, so the elapsed time decides.
    const timedOut =
      lab.killReason === "timed_out" || ((result.exitCode === 137 || result.exitCode === 124) && durationMs >= limit * 1000 - 1000);
    // Nothing the command started may keep running after it: stray background
    // processes are stopped before the host looks at the lab's files.
    const strayProcesses = lab.killReason ? [] : await this.#reapStrays(lab);
    const scratchBytes = lab.hostScratchDir ? await directoryBytes(lab.hostScratchDir) : null;
    const scratchLimit = (lab.spec.limits.maxScratchMb ?? 3_072) * 1024 * 1024;
    let artifacts: ArtifactSummary[] = [];
    try {
      // Background processes may outlive the command; pause them so none can
      // swap a file for a symlink while the host hashes the artifacts.
      const pause = lab.killReason ? null : await this.#runtime.docker(["pause", lab.handle.containerName], { maxOutputBytes: 4096 });
      try {
        artifacts = await listArtifacts(lab);
      } finally {
        if (pause?.exitCode === 0) await this.#docker(["unpause", lab.handle.containerName], "container unpause");
      }
    } catch (error) {
      lab.state = "failed";
      throw error;
    }
    const outcome: CommandOutcome = {
      command,
      exitCode: lab.killReason ? null : result.exitCode,
      timedOut,
      stdout: result.stdout,
      stderr: result.stderr,
      startedAt: startedAt.toISOString(),
      endedAt: endedAt.toISOString(),
      durationMs,
      artifacts,
      strayProcesses,
      scratchBytes,
    };
    if (strayProcesses.length > 0) {
      this.#emit(
        lab.handle.runId,
        "lab_strays_stopped",
        "warning",
        `Stopped ${strayProcesses.length} background process(es) left by step ${options.step}`,
        {
          labId,
          step: options.step,
          processes: strayProcesses,
        },
      );
    }
    if (scratchBytes !== null && scratchBytes > scratchLimit) {
      lab.state = "failed";
      this.#emit(
        lab.handle.runId,
        "lab_disk_limit",
        "failed",
        `The lab's scratch space grew past ${lab.spec.limits.maxScratchMb ?? 3_072} MB`,
        {
          labId,
          scratchBytes,
        },
      );
    }
    this.#emit(
      lab.handle.runId,
      "agent_command",
      outcome.exitCode === 0 ? "completed" : "failed",
      timedOut ? `${who} ${options.step} hit its ${limit}s limit` : `${who} ${options.step} exited with code ${String(outcome.exitCode)}`,
      {
        labId,
        step: options.step,
        ...(options.agent ? { agent: options.agent } : {}),
        exitCode: outcome.exitCode,
        timedOut,
        durationMs: outcome.durationMs,
        stdoutTail: result.stdout.text.slice(-2_000),
        stderrTail: result.stderr.text.slice(-2_000),
        artifacts,
      },
      [{ kind: "log_line", reference: `${stepId}/stdout` }],
    );
    return outcome;
  }

  /**
   * Writes an agent-authored file into the scratch directory. The write runs
   * inside the container as the lab user, so a symlink planted by an earlier
   * command can never redirect it onto the host.
   */
  async writeScratchFile(labId: string, path: string, content: string, step: number): Promise<ArtifactSummary> {
    const lab = this.#lab(labId);
    this.#requireState(lab, ["ready", "idle"]);
    if (lab.frozen) throw new LabError("lab_state", `lab ${labId} is frozen`);
    const scratch = lab.spec.scratchDir;
    if (!scratch) throw new LabError("scratch_unavailable", "this lab has no scratch directory");
    const relativePath = WorkspaceRelativePathSchema.parse(path);
    if (!relativePath.startsWith(`${scratch}/`)) {
      throw new LabError("scratch_rejected", `agent files must be written under ${scratch}/`);
    }
    const bytes = Buffer.from(content, "utf8");
    if (bytes.length > MAX_SCRATCH_FILE_BYTES) {
      throw new LabError("scratch_too_large", `files are limited to ${MAX_SCRATCH_FILE_BYTES} bytes`);
    }
    const target = posix.join(lab.spec.workdir, relativePath);
    const script =
      "import base64,os,sys\n" +
      "p=sys.argv[1]\n" +
      "os.makedirs(os.path.dirname(p),exist_ok=True)\n" +
      "fd=os.open(p,os.O_WRONLY|os.O_CREAT|os.O_TRUNC|os.O_NOFOLLOW,0o644)\n" +
      "os.write(fd,base64.b64decode(sys.argv[2]))\n" +
      "os.close(fd)\n";
    const result = await this.#execInLab(
      lab,
      { executable: "python", args: ["-c", script, target, bytes.toString("base64")], cwd: lab.spec.workdir, env: {} },
      30,
    );
    if (result.exitCode !== 0) {
      throw new LabError("scratch_write_failed", `could not write ${relativePath}: ${result.stderr.text.trim().slice(-500)}`);
    }
    const summary = {
      path: relativePath,
      bytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
    this.#emit(
      lab.handle.runId,
      "agent_file",
      "completed",
      `Step ${step}: wrote ${relativePath}`,
      {
        labId,
        step,
        ...summary,
      },
      [{ kind: "artifact", reference: `${relativePath}#sha256=${summary.sha256}` }],
    );
    return summary;
  }

  /**
   * Lists, reads, or searches files under the lab's working directory. It runs
   * inside the container as the lab user, so it sees exactly what commands see
   * and cannot reach the host; paths that resolve outside the workspace are
   * refused. Output is bounded.
   */
  async inspectFiles(labId: string, request: InspectRequest): Promise<Record<string, unknown>> {
    const lab = this.#lab(labId);
    this.#requireState(lab, ["ready", "idle"]);
    if (lab.frozen) throw new LabError("lab_state", `lab ${labId} is frozen`);
    const relativePath = request.path === "." ? "." : WorkspaceRelativePathSchema.parse(request.path);
    const payload = JSON.stringify({ ...request, path: relativePath, root: lab.spec.workdir });
    const result = await this.#execInLab(
      lab,
      { executable: "python", args: ["-I", "-S", "-c", INSPECT_SCRIPT, payload], cwd: lab.spec.workdir, env: {} },
      30,
    );
    if (result.exitCode !== 0) {
      throw new LabError("inspect_failed", result.stderr.text.trim().slice(-500) || "file inspection failed");
    }
    try {
      return JSON.parse(result.stdout.text) as Record<string, unknown>;
    } catch {
      throw new LabError("inspect_failed", "file inspection returned unreadable output");
    }
  }

  async #learnMainPid(lab: LabRecord): Promise<void> {
    // Before any agent command runs, PID 1 (the init process) has exactly one
    // child: the keep-alive process. Anything else later reparented to PID 1
    // is a stray.
    const result = await this.#execInLab(
      lab,
      { executable: "cat", args: ["/proc/1/task/1/children"], cwd: lab.spec.workdir, env: {} },
      15,
    ).catch(() => null);
    const pids =
      result?.exitCode === 0
        ? result.stdout.text
            .trim()
            .split(/\s+/u)
            .filter((item) => /^\d+$/u.test(item))
        : [];
    lab.mainPid = pids.length === 1 ? Number(pids[0]) : null;
  }

  async #reapStrays(lab: LabRecord): Promise<string[]> {
    if (!lab.spec.scratchDir) return [];
    if (lab.mainPid === null) {
      this.#emit(lab.handle.runId, "lab_strays_unchecked", "warning", "Background processes could not be checked in this lab", {
        labId: lab.handle.labId,
      });
      return [];
    }
    const result = await this.#execInLab(
      lab,
      { executable: "python", args: ["-I", "-S", "-c", REAP_SCRIPT, String(lab.mainPid)], cwd: lab.spec.workdir, env: {} },
      15,
    ).catch(() => null);
    if (!result || result.exitCode !== 0) return [];
    try {
      const killed = JSON.parse(result.stdout.text) as unknown;
      return Array.isArray(killed) ? killed.map(String).slice(0, 50) : [];
    } catch {
      return [];
    }
  }

  /**
   * Pauses every process in the lab so nothing can change the artifact
   * directory while the host exports results. Only destruction follows.
   */
  async freezeLab(labId: string): Promise<void> {
    const lab = this.#lab(labId);
    if (lab.frozen || lab.state === "destroyed") return;
    this.#requireState(lab, ["ready", "idle", "failed", "timed_out"]);
    await this.#docker(["pause", lab.handle.containerName], "container pause");
    lab.frozen = true;
  }

  async readArtifact(labId: string, path: string): Promise<ArtifactContent> {
    const lab = this.#lab(labId);
    this.#requireState(lab, ["ready", "idle", "cancelled", "timed_out", "failed"]);
    const artifact = await readArtifactFile(lab, path);
    this.#emit(
      lab.handle.runId,
      "artifact_read",
      "completed",
      `Exported ${artifact.path}`,
      {
        labId,
        path: artifact.path,
        bytes: artifact.bytes,
        sha256: artifact.sha256,
      },
      [{ kind: "artifact", reference: `${artifact.path}#sha256=${artifact.sha256}` }],
    );
    return artifact;
  }

  async cancelLab(labId: string): Promise<void> {
    const lab = this.#lab(labId);
    if (lab.state === "destroyed") return;
    this.#emit(lab.handle.runId, "lab_cancel", "progress", "Cancellation requested", { labId });
    if (lab.activeAbort) {
      await this.#kill(lab, "cancelled");
    } else if (lab.state !== "timed_out" && lab.state !== "failed") {
      lab.state = "cancelled";
    }
  }

  async destroyLab(labId: string, reason = "attempt finished"): Promise<CleanupReceipt> {
    const lab = this.#lab(labId);
    if (lab.receipt) return lab.receipt;
    if (lab.lifetime) clearTimeout(lab.lifetime);
    lab.lifetime = null;
    if (lab.activeAbort) await this.#kill(lab, "cancelled");

    const removal = await removeLab(this.#runtime, lab);
    const receipt: CleanupReceipt = {
      labId,
      runId: lab.handle.runId,
      containerName: lab.handle.containerName,
      platform: lab.handle.platform,
      imageId: lab.handle.imageId,
      imageDigest: lab.handle.imageDigest,
      reason,
      ...removal,
      destroyedAt: this.#now().toISOString(),
    };
    lab.state = "destroyed";
    lab.receipt = receipt;
    const clean = removal.containerRemoved && removal.artifactDirectoryRemoved && removal.verifiedAbsent;
    this.#emit(
      lab.handle.runId,
      "lab_cleanup",
      clean ? "completed" : "failed",
      clean ? "Disposable lab removed" : "Lab cleanup needs attention",
      { ...receipt },
    );
    return receipt;
  }

  /** Creates a lab, runs `work`, and always destroys the lab afterwards. */
  async withLab<T>(spec: LabSpec, work: (lab: LabHandle) => Promise<T>): Promise<{ value: T; receipt: CleanupReceipt }> {
    const lab = await this.createLab(spec);
    let failure: unknown = null;
    let value: T | undefined;
    try {
      value = await work(lab);
    } catch (error) {
      failure = error;
    }
    const receipt = await this.destroyLab(lab.labId, failure ? `work failed: ${errorMessage(failure)}` : `lab ${this.state(lab.labId)}`);
    if (failure) throw failure;
    return { value: value as T, receipt };
  }

  /**
   * Removes lab containers and lab directories that this manager instance does
   * not own, such as those left behind by a crashed backend.
   */
  async cleanupOrphans(): Promise<CleanupReceipt[]> {
    return removeOrphans({ runtime: this.#runtime, labRoot: this.#labRoot, owned: this.#labs, now: this.#now });
  }

  /** Ends a lab whose overall lifetime ran out, whatever it is doing. */
  async #expire(lab: LabRecord, seconds: number): Promise<void> {
    lab.lifetime = null;
    if (lab.receipt || lab.expired) return;
    lab.expired = true;
    this.#emit(lab.handle.runId, "lab_timeout", "failed", `The lab reached its ${seconds}s lifetime and was stopped`, {
      labId: lab.handle.labId,
      labTimeoutSeconds: seconds,
    });
    if (lab.activeAbort) {
      await this.#kill(lab, "timed_out");
      return;
    }
    lab.state = "timed_out";
    await this.#runtime.docker(["kill", "--signal", "KILL", lab.handle.containerName], { maxOutputBytes: 4096 }).catch(() => undefined);
  }

  async #execInLab(
    lab: LabRecord,
    command: z.infer<typeof ArgvCommandSchema>,
    timeoutSeconds: number,
    onOutput?: (stream: OutputStream, chunk: string) => void,
  ): Promise<RuntimeCommandResult> {
    const abort = new AbortController();
    lab.activeAbort = abort;
    lab.killReason = null;
    const timer = setTimeout(() => {
      void this.#kill(lab, "timed_out");
    }, timeoutSeconds * 1000);
    try {
      return await this.#runtime.docker(
        [
          "exec",
          "--workdir",
          command.cwd,
          ...Object.entries(command.env).flatMap(([key, value]) => ["--env", `${key}=${value}`]),
          lab.handle.containerName,
          command.executable,
          ...command.args,
        ],
        { maxOutputBytes: lab.spec.limits.maxLogBytes, signal: abort.signal, ...(onOutput ? { onOutput } : {}) },
      );
    } finally {
      clearTimeout(timer);
      lab.activeAbort = null;
    }
  }

  /** Terminates the whole lab process tree by killing the container. */
  async #kill(lab: LabRecord, reason: "cancelled" | "timed_out"): Promise<void> {
    const abort = lab.activeAbort;
    if (!abort || lab.killReason) return;
    lab.killReason = reason;
    const grace = setTimeout(() => abort.abort(), KILL_GRACE_MS);
    try {
      await this.#runtime.docker(["kill", "--signal", "KILL", lab.handle.containerName], {
        maxOutputBytes: 4096,
      });
    } catch {
      abort.abort();
    } finally {
      grace.unref();
    }
  }

  async #docker(args: string[], action: string): Promise<RuntimeCommandResult> {
    const result = await this.#runtime.docker(args, { maxOutputBytes: 64 * 1024 });
    if (result.exitCode !== 0) {
      throw new LabError("runtime_error", `${action} failed: ${result.stderr.text.trim()}`);
    }
    return result;
  }

  #lab(labId: string): LabRecord {
    const lab = this.#labs.get(labId);
    if (!lab) throw new LabError("lab_unknown", `unknown lab: ${labId}`);
    return lab;
  }

  #requireState(lab: LabRecord, allowed: readonly LabState[]): void {
    if (!allowed.includes(lab.state)) {
      throw new LabError("lab_state", `lab ${lab.handle.labId} is ${lab.state}`);
    }
  }
}

function emptyText(): BoundedText {
  return { text: "", bytes: 0, truncated: false };
}
