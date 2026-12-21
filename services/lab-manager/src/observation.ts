import { ArtifactWatcher, DEFAULT_OBSERVE_OPTIONS, OutputBatcher, parseDockerStats, type ObserveOptions } from "./observer.js";
import type { ContainerRuntime, OutputStream } from "./runtime.js";
import type { LabEmit, LabRecord } from "./types.js";

/** Publishes live output, telemetry and artifact changes while one command runs. */
export function startObservation(
  deps: { runtime: ContainerRuntime; emit: LabEmit; now: () => Date },
  lab: LabRecord,
  attemptId: string,
  startedAt: Date,
  overrides: ObserveOptions,
  forward: ((stream: OutputStream, chunk: string) => void) | undefined,
): { onOutput: (stream: OutputStream, chunk: string) => void; stop: () => Promise<void> } {
  const { runtime, emit, now } = deps;
  const options = { ...DEFAULT_OBSERVE_OPTIONS, ...overrides };
  const runId = lab.handle.runId;
  const labId = lab.handle.labId;
  const batcher = new OutputBatcher(options);
  const watcher = new ArtifactWatcher(lab.hostArtifactsDir, lab.spec.artifactsDir, lab.spec.limits.maxArtifactFiles);

  const publishOutput = (final: boolean): void => {
    for (const batch of batcher.drain(final)) {
      emit(
        runId,
        "lab_output",
        "progress",
        `${batch.lines.length} new ${batch.stream} line${batch.lines.length === 1 ? "" : "s"}`,
        { labId, attemptId, stream: batch.stream, lines: batch.lines, truncatedLines: batch.truncatedLines },
        [{ kind: "log_line", reference: `${attemptId}/${batch.stream}` }],
      );
    }
  };

  // One streaming `docker stats` process per attempt; `--no-stream` needs a
  // full second per sample and would miss most of a short run.
  const statsAbort = new AbortController();
  let statsBuffer = "";
  let lastTelemetryAt = 0;
  const onStats = (stream: OutputStream, chunk: string): void => {
    if (stream !== "stdout") return;
    statsBuffer += chunk;
    const lines = statsBuffer.split("\n");
    statsBuffer = (lines.pop() ?? "").slice(-16 * 1024);
    for (const line of lines) {
      const telemetry = parseDockerStats(line);
      const at = now().getTime();
      if (!telemetry || !lab.activeAbort || at - lastTelemetryAt < options.telemetryIntervalMs) continue;
      lastTelemetryAt = at;
      emit(runId, "lab_telemetry", "progress", "Resource usage sampled", {
        labId,
        attemptId,
        elapsedMs: at - startedAt.getTime(),
        ...telemetry,
        limits: {
          cpus: lab.spec.resources.cpus,
          memoryMb: lab.spec.resources.memoryMb,
          pids: lab.spec.resources.pids,
        },
      });
    }
  };
  const statsDone = runtime
    .docker(["stats", "--format", "{{json .}}", lab.handle.containerName], {
      maxOutputBytes: 1024,
      signal: statsAbort.signal,
      onOutput: onStats,
    })
    .catch(() => null);

  let sampling: Promise<void> | null = null;
  const sampleArtifacts = async (): Promise<void> => {
    for (const change of await watcher.sample()) {
      emit(
        runId,
        "artifact_changed",
        "progress",
        `${change.change === "created" ? "Created" : "Updated"} ${change.path}`,
        { labId, attemptId, ...change },
        [{ kind: "artifact", reference: change.path }],
      );
    }
  };

  const flushTimer = setInterval(() => publishOutput(false), options.flushIntervalMs);
  const artifactTimer = setInterval(() => {
    if (sampling) return;
    sampling = sampleArtifacts()
      .catch(() => undefined)
      .finally(() => {
        sampling = null;
      });
  }, options.artifactIntervalMs);

  let stopped = false;
  return {
    onOutput: (stream, chunk) => {
      forward?.(stream, chunk);
      batcher.push(stream, chunk);
    },
    stop: async () => {
      if (stopped) return;
      stopped = true;
      clearInterval(flushTimer);
      clearInterval(artifactTimer);
      statsAbort.abort();
      await Promise.all([sampling, statsDone]);
      publishOutput(true);
      if (batcher.limitReached) {
        emit(runId, "lab_output", "warning", "Live output limit reached; remaining lines are kept only in the bounded attempt log", {
          labId,
          attemptId,
          droppedLines: batcher.droppedLines,
        });
      }
    },
  };
}
