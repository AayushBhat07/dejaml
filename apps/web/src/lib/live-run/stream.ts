import type { RunEventType } from "@dejaml/contracts";

import { strings } from "./payload";
import type { EventRow, RunState } from "./state";
import type { Category } from "./types";

export const CATEGORY_LABELS: Record<Category, string> = {
  agents: "Agent status",
  messages: "Messages",
  tools: "Tool calls",
  evidence: "Evidence",
  repository: "Repository",
  claims: "Claim",
  plan: "Plan",
  preparation: "Preparation",
  lab: "Lab",
  review: "Review",
  blinding: "Blinding",
  stages: "Stages",
};

/** `null`: filed under Evidence when it carries any, otherwise under Stages. */
const CATEGORY_BY_TYPE: Record<RunEventType, Category | null> = {
  agent_started: "agents",
  agent_finished: "agents",
  agent_resumed: "agents",
  analysis_started: "agents",
  agent_message: "messages",
  agent_turn: "tools",
  agent_command: "tools",
  agent_file: "tools",
  lab_prepare: "preparation",
  repository_found: "repository",
  repository_acquired: "repository",
  repository_reacquired: "repository",
  repository_unsupported: "repository",
  repository_commit_mismatch: "repository",
  entrypoint_found: "repository",
  mapping_completed: "repository",
  reviewed_target: "claims",
  reviewed_target_refused: "claims",
  claim_mismatch: "claims",
  claim_found: "claims",
  paper_rejected: "claims",
  reproducibility_warning: "claims",
  plan_approved: "plan",
  plan_refused: "plan",
  replan: "plan",
  next_claim: "plan",
  reconciliation_started: "plan",
  lab_image_ready: "preparation",
  dependencies_prepared: "preparation",
  dataset_acquired: "preparation",
  preparation_failed: "preparation",
  settings_compared: "evidence",
  side_test: "evidence",
  side_tests_planned: "evidence",
  workshop_opened: "preparation",
  workshop_command: "preparation",
  workshop_trial: "preparation",
  workshop_frozen: "preparation",
  workshop_refused: "preparation",
  lab_create: "preparation",
  lab_ready: "preparation",
  attempt: "lab",
  official_run: "evidence",
  engineer_finished: "evidence",
  artifact_read: "evidence",
  metric_extracted: "evidence",
  lab_cancel: "lab",
  lab_cleanup: "lab",
  lab_timeout: "lab",
  lab_strays_stopped: "lab",
  lab_strays_unchecked: "lab",
  lab_disk_limit: "lab",
  comparison_started: "review",
  comparison_completed: "review",
  target_sealed: "blinding",
  agents_started: "blinding",
  execution_completed: "blinding",
  observation_locked: "blinding",
  blind_review_locked: "blinding",
  target_revealed: "blinding",
  deterministic_comparison: "blinding",
  final_status: "blinding",
  audit_started: "review",
  audit_completed: "review",
  control_rerun: "evidence",
  final_setup_replay: "evidence",
  repeat_runs: "evidence",
  repeat_runs_skipped: "evidence",
  working_copy: "evidence",
  lab_closed: "lab",
  agents_unavailable: null,
  analysis_completed: null,
  analysis_failed: null,
  artifact_changed: null,
  audit_failed: null,
  audit_report_downloaded: null,
  lab_agent_action: null,
  lab_agent_finished: null,
  lab_agent_rejected: null,
  lab_output: null,
  lab_telemetry: null,
  model_connection: null,
  plan_policy_completed: null,
  plan_policy_started: null,
  reconciliation_completed: null,
  reconciliation_failed: null,
  run_cancelled: null,
  run_created: null,
  run_failed: null,
  run_finished: null,
  run_interrupted: null,
  run_rejected: null,
  run_resume_failed: null,
  run_resumed: null,
  stage_resumed: null,
  stage_started: null,
  stage_failed: null,
  stage_skipped: null,
  study_cleanup: null,
  study_result: null,
  study_team: null,
};

/** Event types the stream leaves to the Virtual Lab panel (live output and samples). */
const LAB_ONLY: ReadonlySet<string> = new Set<RunEventType>(["lab_output", "lab_telemetry", "artifact_changed"]);

export function addToStream(run: RunState, row: EventRow): void {
  const { event, payload } = row;
  const { stream } = run;
  if (!LAB_ONLY.has(event.type)) {
    const category: Category =
      event.type === "agent_turn" && strings(payload.tools).includes("request_debugging")
        ? "messages"
        : event.actor === "independent_reviewer" && event.type !== "agent_turn" && event.type.startsWith("agent_")
          ? "review"
          : (CATEGORY_BY_TYPE[event.type as RunEventType] ?? (event.evidence.length > 0 ? "evidence" : "stages"));
    if (event.type === "agent_turn" && category === "messages") {
      row.text = `${row.text} — asked a Debugger for a diagnosis`;
    }
    stream.push({ event, category, agentKey: row.agentKey, text: row.text, detail: row.detail, labId: row.lab?.labId ?? null });
  }
}
