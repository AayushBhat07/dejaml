import { ZodError } from "zod";

import { type RunStatus, type StageRetryReason, WORK_STAGES, type WorkStage } from "@dejaml/contracts";

import type { StageOutput, Study } from "./state.js";

/** Run states in order; the study moves the run forward along them, never back. */
const PROGRESS: readonly RunStatus[] = [
  "queued",
  "ingesting",
  "discovering_repository",
  "analyzing",
  "planning",
  "validating_plan",
  "preparing_lab",
  "running",
  "comparing",
];

const RUN_STATUS_FOR_STAGE: Record<WorkStage, RunStatus> = {
  ingesting: "ingesting",
  analyzing_paper: "analyzing",
  analyzing_repository: "analyzing",
  reconciling: "planning",
  policy_review: "validating_plan",
  preparing: "preparing_lab",
  executing: "running",
  reviewing: "comparing",
  deciding: "comparing",
};

const STAGE_LEASE_MS = 15 * 60_000;

export class StudyCancelled extends Error {
  constructor() {
    super("the study was cancelled");
    this.name = "StudyCancelled";
  }
}

export function errorText(error: unknown): string {
  // A schema error's message is a JSON dump; say which value is wrong instead.
  if (error instanceof ZodError) return error.issues.map((issue) => `${issue.path.join(".") || "value"}: ${issue.message}`).join("; ");
  return error instanceof Error ? error.message : String(error);
}

export function advance(study: Study, target: RunStatus): void {
  const { runId, store } = study;
  if (store.isTerminal(runId)) return;
  const current = store.getRun(runId).status;
  const from = PROGRESS.indexOf(current);
  const to = PROGRESS.indexOf(target);
  if (from < 0 || to <= from) return;
  for (let index = from + 1; index <= to; index += 1) store.transitionRun(runId, PROGRESS[index]!);
}

/** How often a stage was invalidated. */
export function generation(study: Study, stage: WorkStage): number {
  return study.stages.transitions(study.runId).filter((item) => item.stage === stage && item.to === "invalidated").length;
}

export async function runStage<T extends StageOutput>(
  study: Study,
  stage: WorkStage,
  body: () => Promise<T>,
  options: { skip?: boolean } = {},
): Promise<T> {
  const { runId, stages, owner, event, board } = study;
  if (study.signal.aborted) throw new StudyCancelled();
  const current = stages.stage(runId, stage);
  const retryReason: StageRetryReason | undefined =
    current.attempt > 0 && current.status !== "completed" && current.status !== "skipped"
      ? (current.retryReason ?? "process_restart")
      : undefined;
  const claim = stages.claim(runId, stage, owner, { leaseMs: STAGE_LEASE_MS, ...(retryReason ? { retryReason } : {}) });
  if (claim.completed) {
    event("stage_resumed", "progress", `The ${stage.replaceAll("_", " ")} stage already finished; its saved result is used`, { stage });
    return (claim.record.output ?? {}) as T;
  }
  advance(study, RUN_STATUS_FOR_STAGE[stage]);
  board.post({
    kind: "stage",
    authorAgentId: null,
    authorRole: "system",
    payload: { stage, status: "started", attempt: claim.record.attempt, retryReason: claim.record.retryReason },
  });
  if (options.skip) event("stage_skipped", "progress", `Stage ${stage.replaceAll("_", " ")} skipped`, { stage });
  else
    event(
      "stage_started",
      "started",
      `Stage ${stage.replaceAll("_", " ")} started${claim.record.retryReason ? ` (retry: ${claim.record.retryReason.replaceAll("_", " ")})` : ""}`,
      {
        stage,
        attempt: claim.record.attempt,
        retryReason: claim.record.retryReason,
      },
    );
  const renew = setInterval(() => {
    try {
      stages.renew(runId, stage, owner, STAGE_LEASE_MS);
    } catch {
      // The stage ended meanwhile.
    }
  }, STAGE_LEASE_MS / 3);
  renew.unref();
  try {
    const output = await body();
    if (options.skip) stages.skip(runId, stage, owner, output);
    else stages.complete(runId, stage, owner, output);
    board.post({
      kind: "stage",
      authorAgentId: null,
      authorRole: "system",
      payload: { stage, status: options.skip ? "skipped" : "completed" },
    });
    return output;
  } catch (error) {
    try {
      stages.fail(runId, stage, owner, errorText(error));
    } catch {
      // Already ended.
    }
    if (!study.signal.aborted)
      event("stage_failed", "failed", `Stage ${stage.replaceAll("_", " ")} failed: ${errorText(error).slice(0, 300)}`, { stage });
    board.post({
      kind: "stage",
      authorAgentId: null,
      authorRole: "system",
      payload: { stage, status: "failed", error: errorText(error).slice(0, 500) },
    });
    throw error;
  } finally {
    clearInterval(renew);
  }
}

/** Marks every later stage up to `until` as skipped, so the study can decide. */
export async function skipThrough(study: Study, until: WorkStage, reason: string): Promise<void> {
  const { runId, stages } = study;
  for (const stage of WORK_STAGES) {
    if (stage === until) break;
    const record = stages.stage(runId, stage);
    if (record.status === "completed" || record.status === "skipped") continue;
    await runStage(study, stage, async () => ({ skipped: reason }), { skip: true });
  }
}
