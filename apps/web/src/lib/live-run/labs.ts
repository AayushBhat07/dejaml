import type { RunEvent, RunEventType } from "@dejaml/contracts";

import { describeArgv, redact } from "../redact";
import { engineerCard } from "./agents";
import { num, record, str, strings } from "./payload";
import type { EventRow, RunState } from "./state";
import { type LabCard, TERMINAL_AGENT_STATUSES } from "./types";

const LAB_TYPES: ReadonlySet<string> = new Set<RunEventType>([
  "lab_create",
  "lab_prepare",
  "lab_output",
  "lab_telemetry",
  "attempt",
  "artifact_changed",
  "artifact_read",
  "agent_command",
  "agent_file",
  "lab_cancel",
  "lab_cleanup",
  "lab_timeout",
  "lab_strays_stopped",
  "lab_strays_unchecked",
  "lab_disk_limit",
]);

function newLab(labId: string, timestamp: string): LabCard {
  return {
    labId,
    label: null,
    state: "creating",
    image: null,
    platform: null,
    isolation: null,
    createdAt: timestamp,
    endedAt: null,
    current: null,
    steps: 0,
    official: null,
    officialRequested: false,
    environment: null,
    lines: [],
    serverDroppedLines: 0,
    truncatedLines: 0,
    telemetry: [],
    artifacts: [],
    cleanup: null,
    cancelRequested: false,
    round: 1,
  };
}

function upsertArtifact(lab: LabCard, path: string, bytes: number | null, sha256: string | null): void {
  const existing = lab.artifacts.find((item) => item.path === path);
  if (existing) {
    existing.bytes = bytes ?? existing.bytes;
    existing.sha256 = sha256 ?? existing.sha256;
  } else {
    lab.artifacts.push({ path, bytes, sha256 });
  }
}

function labFor(run: RunState, event: RunEvent): LabCard | null {
  const { labs } = run;
  const labId = str(event.publicPayload.labId);
  if (!labId) {
    // Older recordings (and the replay's cancellation tail) name no lab: attribute to the only one.
    return labs.size > 0 ? [...labs.values()].at(-1)! : null;
  }
  let lab = labs.get(labId);
  if (!lab) {
    lab = newLab(labId, event.timestamp);
    lab.round = run.executingRound;
    labs.set(labId, lab);
  }
  return lab;
}

/** Lab events: the Lab Manager reports them as lab_engineer, keyed by lab id. */
export function applyLabEvent(run: RunState, row: EventRow): void {
  const { event, payload } = row;
  const { byLabel, labLabel, view, native } = run;
  if (LAB_TYPES.has(event.type)) {
    const lab = labFor(run, event);
    row.lab = lab;
    const commandAgent = str(payload.agent);
    if (lab && commandAgent && !lab.label) {
      lab.label = commandAgent;
      labLabel.set(lab.labId, commandAgent);
    }
    if (lab) {
      switch (event.type) {
        case "lab_create": {
          if (event.status === "failed") lab.state = "failed";
          if (event.status === "completed") {
            const resources = record(payload.resources);
            lab.state = "ready";
            lab.image = str(payload.image);
            lab.platform = str(payload.platform);
            lab.isolation = {
              network: str(payload.network) ?? "none",
              readOnlyRoot: payload.readOnlyRoot === true,
              sealed: payload.sealed === undefined ? null : Boolean(payload.sealed),
              cpus: num(resources.cpus),
              memoryMb: num(resources.memoryMb),
              pids: num(resources.pids),
              timeoutSeconds: num(resources.timeoutSeconds),
              lifetimeSeconds: num(payload.labTimeoutSeconds),
            };
          }
          break;
        }
        case "agent_command":
        case "attempt": {
          if (event.status === "started") {
            const executable = str(payload.executable) ?? "";
            const command = describeArgv(executable, strings(payload.args));
            lab.state = "running";
            lab.steps += 1;
            lab.current = {
              step: num(payload.step),
              text: command,
              startedAt: event.timestamp,
              running: true,
              exitCode: null,
              durationMs: null,
              timedOut: false,
            };
            row.detail = command;
          } else {
            const timedOut = payload.timedOut === true;
            const cancelled = payload.cancelled === true;
            if (lab.current) {
              lab.current = {
                ...lab.current,
                running: false,
                exitCode: num(payload.exitCode),
                durationMs: num(payload.durationMs),
                timedOut,
              };
            }
            lab.state = timedOut
              ? "timed_out"
              : cancelled
                ? "cancelled"
                : event.type === "attempt" && event.status === "failed"
                  ? "failed"
                  : "idle";
            for (const artifact of Array.isArray(payload.artifacts) ? payload.artifacts.map(record) : []) {
              const path = str(artifact.path);
              if (path) upsertArtifact(lab, path, num(artifact.bytes), str(artifact.sha256));
            }
            if (event.type === "attempt" && event.status === "completed") {
              lab.official = {
                exitCode: num(payload.exitCode),
                durationMs: num(payload.durationMs),
                summary: event.summary,
                command: lab.current?.text ?? null,
              };
            }
          }
          break;
        }
        case "lab_output": {
          if (event.status === "warning") {
            lab.serverDroppedLines += num(payload.droppedLines) ?? 0;
            break;
          }
          const stream = payload.stream === "stderr" ? "stderr" : "stdout";
          strings(payload.lines).forEach((line, index) =>
            lab.lines.push({ stream, text: redact(line, 2_100), key: `${event.sequence}:${index}` }),
          );
          lab.truncatedLines += num(payload.truncatedLines) ?? 0;
          break;
        }
        case "lab_telemetry": {
          const limits = record(payload.limits);
          lab.telemetry.push({
            elapsedMs: num(payload.elapsedMs) ?? 0,
            cpuPercent: num(payload.cpuPercent) ?? 0,
            memoryBytes: num(payload.memoryBytes) ?? 0,
            memoryLimitBytes: num(payload.memoryLimitBytes) ?? (num(limits.memoryMb) ?? 0) * 1024 * 1024,
            pids: num(payload.pids) ?? 0,
            cpuLimit: num(limits.cpus),
            pidLimit: num(limits.pids),
          });
          break;
        }
        case "artifact_changed":
        case "artifact_read":
        case "agent_file": {
          const path = str(payload.path);
          if (path) upsertArtifact(lab, path, num(payload.bytes), str(payload.sha256));
          break;
        }
        case "lab_cancel":
          lab.cancelRequested = true;
          view.cancelling = true;
          break;
        case "lab_timeout":
          lab.state = "timed_out";
          break;
        case "lab_cleanup": {
          const clean = event.status === "completed";
          lab.state = clean ? "removed" : "cleanup_failed";
          lab.endedAt = event.timestamp;
          lab.cleanup = {
            clean,
            summary: event.summary,
            containerRemoved: typeof payload.containerRemoved === "boolean" ? payload.containerRemoved : null,
            verifiedAbsent: typeof payload.verifiedAbsent === "boolean" ? payload.verifiedAbsent : null,
          };
          break;
        }
        default:
          break;
      }
    }
    // Lab steps belong to the engineer card named by the lab's label.
    const label = commandAgent ?? (lab ? labLabel.get(lab.labId) : undefined) ?? null;
    if (native && label && (event.type === "agent_command" || event.type === "agent_file")) {
      const card = engineerCard(run, label, event.timestamp, lab?.createdAt);
      row.agentKey = card.key;
      const step = num(payload.step);
      if (card.placeholder) {
        if (event.status === "started")
          card.waitingReason = `The orchestrator is setting up this engineer's sealed lab (step ${step ?? "?"})`;
      } else if (TERMINAL_AGENT_STATUSES.has(card.status)) {
        // Repeat runs and cleanup happen in the same lab after its engineer finished; they are not its work.
      } else if (event.type === "agent_command" && event.status === "started") {
        card.status = "using_tool";
        card.activity = `Running lab step ${step ?? "?"}: ${describeArgv(str(payload.executable) ?? "", strings(payload.args), 120)}`;
      } else if (event.type === "agent_command") {
        card.activity = `Lab step ${step ?? "?"} exited with code ${String(num(payload.exitCode))}`;
      }
      if (event.status === "failed") card.warnings += 1;
    } else if (native && label && row.agentKey === null) {
      const key = byLabel.get(label);
      if (key) row.agentKey = key;
    }
  }
}
