import { redact } from "../redact";
import { engineerCard } from "./agents";
import { applyBlinding } from "./blinding";
import { num, record, str, strings } from "./payload";
import type { EventRow, RunState } from "./state";

/** Facts the orchestrator states about the study as a whole: its claim, stages, preparation, result and cleanup. */
export function applyStudyEvent(run: RunState, row: EventRow): void {
  const { event, payload } = row;
  const { cards, byLabel, labs, startedStages, failedStages, preparation, blinding, view, native } = run;
  switch (event.type) {
    case "run_created": {
      const reference = event.evidence.find((item) => item.kind === "artifact")?.reference ?? null;
      if (reference) view.paperFileName = reference.split("#")[0] ?? null;
      break;
    }
    case "reviewed_target": {
      view.caseId = str(payload.caseId);
      const claim = record(payload.claim);
      const metric = record(claim.metric);
      // Only the public parts: a value, page, or location in an older stream is never read.
      view.claim = {
        method: str(claim.method) ?? "",
        dataset: str(claim.dataset) ?? "",
        split: str(claim.split) ?? "",
        metric: str(metric.name) ?? "",
        unit: str(metric.unit) ?? "",
      };
      break;
    }
    case "target_sealed":
    case "agents_started":
    case "execution_completed":
    case "observation_locked":
    case "blind_review_locked":
    case "target_revealed":
    case "deterministic_comparison":
    case "final_status":
      if (event.actor === "system") applyBlinding(blinding, event.type, payload, event.timestamp);
      break;
    case "repository_found":
      view.caseId = view.caseId ?? str(payload.reviewedTarget);
      break;
    case "model_connection":
    case "study_team":
      view.provider = str(payload.provider) ?? view.provider;
      view.model = str(payload.model) ?? view.model;
      break;
    case "stage_started": {
      const stage = str(payload.stage);
      if (stage) {
        startedStages.add(stage);
        failedStages.delete(stage);
        run.latestStage = stage;
        if (stage === "executing") run.executingRound = num(payload.attempt) ?? run.executingRound;
      }
      break;
    }
    case "stage_failed": {
      const stage = str(payload.stage);
      if (stage) failedStages.add(stage);
      break;
    }
    case "replan":
      failedStages.delete("reconciling");
      failedStages.delete("preparing");
      break;
    case "next_claim":
      // The study starts over with the paper's next claim: the last one's plan, packages and data no longer apply.
      for (const stage of ["reconciling", "policy_review", "preparing", "executing"]) failedStages.delete(stage);
      preparation.wheels = null;
      preparation.dataset = null;
      preparation.failure = null;
      if (blinding.sealed)
        blinding.sealed = {
          ...blinding.sealed,
          commitment: str(payload.commitment) ?? blinding.sealed.commitment,
          metric: str(payload.metric) ?? blinding.sealed.metric,
        };
      break;
    case "lab_image_ready":
      preparation.image = str(payload.image);
      break;
    case "dependencies_prepared":
      preparation.wheels = { count: num(payload.packages) ?? 0, manifestSha256: str(payload.manifestSha256) };
      break;
    case "workshop_frozen":
      preparation.wheels = { count: num(payload.packages) ?? 0, manifestSha256: str(payload.environmentSha256) };
      if (num(payload.dataFiles)) preparation.dataset = event.summary;
      break;
    case "dataset_acquired":
      preparation.dataset = event.summary;
      break;
    case "preparation_failed":
      preparation.failure = event.summary;
      failedStages.add("preparing");
      break;
    case "lab_ready": {
      const label = str(payload.engineer);
      if (label) {
        for (const item of labs.values()) if (item.label === label && item.state !== "removed") item.environment = event.summary;
        if (native) {
          const card = engineerCard(run, label, event.timestamp);
          row.agentKey = card.key;
          if (card.placeholder) card.waitingReason = "Lab ready; the engineer starts next";
        }
      }
      break;
    }
    case "official_run":
    case "engineer_finished": {
      const label = str(payload.engineer);
      const key = str(payload.agentId) ?? (label ? (byLabel.get(label) ?? null) : null);
      row.agentKey = key;
      const card = key ? cards.get(key) : undefined;
      if (card && event.status !== "completed") card.warnings += 1;
      if (card && event.type === "official_run") card.activity = redact(event.summary, 200);
      if (event.type === "official_run" && label) {
        for (const item of labs.values()) {
          if (item.label === label && item.state !== "removed") {
            item.official = {
              exitCode: num(payload.exitCode),
              durationMs: num(payload.durationMs),
              summary: event.summary,
              command: item.official?.command ?? item.current?.text ?? null,
            };
          }
        }
      }
      break;
    }
    case "plan_refused":
    case "claim_mismatch":
      failedStages.add(event.type === "plan_refused" ? "policy_review" : "reconciling");
      break;
    case "study_result":
      view.result = { status: str(payload.status) ?? "unknown", reasons: strings(payload.reasons).map((reason) => redact(reason, 600)) };
      break;
    case "study_cleanup": {
      const labReceipts = Array.isArray(payload.labs) ? payload.labs.map(record) : [];
      view.cleanup = {
        verified: payload.verified === true,
        summary: event.summary,
        labsRemoved: labReceipts.filter((receipt) => receipt.verifiedAbsent === true).length,
        labsTotal: labReceipts.length,
        dependenciesRemoved: typeof payload.dependenciesRemoved === "boolean" ? payload.dependenciesRemoved : null,
        datasetsRemoved: typeof payload.datasetsRemoved === "boolean" ? payload.datasetsRemoved : null,
        workDirRemoved: typeof payload.workDirRemoved === "boolean" ? payload.workDirRemoved : null,
        leftovers: strings(payload.leftoverContainers).length + strings(payload.leftoverNetworks).length,
        liveAgents: strings(payload.liveAgents).length,
      };
      break;
    }
    case "run_cancelled":
      view.cancelling = true;
      break;
    case "run_finished":
      view.finished = true;
      view.endedAt = event.timestamp;
      view.runStatus = str(payload.runStatus);
      view.verdict = str(payload.verdict);
      break;
    default:
      break;
  }
}
