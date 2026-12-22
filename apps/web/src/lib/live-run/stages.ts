import type { WorkStage } from "@dejaml/contracts";

import type { RunView, StageStep } from "./types";

const STEPS: ReadonlyArray<{ id: string; label: string; stages: readonly string[] }> = [
  { id: "ingesting", label: "Ingest", stages: ["ingesting"] },
  { id: "analyzing", label: "Analyze", stages: ["analyzing_paper", "analyzing_repository"] },
  { id: "reconciling", label: "Plan", stages: ["reconciling"] },
  { id: "policy_review", label: "Policy", stages: ["policy_review"] },
  { id: "preparing", label: "Prepare", stages: ["preparing"] },
  { id: "executing", label: "Execute", stages: ["executing"] },
  { id: "reviewing", label: "Review", stages: ["reviewing"] },
  { id: "deciding", label: "Decide", stages: ["deciding"] },
];

export const STAGE_NAMES: Record<WorkStage, string> = {
  ingesting: "Ingesting the paper",
  analyzing_paper: "Analyzing the paper",
  analyzing_repository: "Analyzing the repository",
  reconciling: "Planning",
  policy_review: "Policy review",
  preparing: "Preparing the lab",
  executing: "Executing in sealed labs",
  reviewing: "Independent review",
  deciding: "Deciding the result",
};

export function stageSteps(
  started: ReadonlySet<string>,
  failed: ReadonlySet<string>,
  latest: string | null,
  view: Pick<RunView, "finished" | "result">,
): StageStep[] {
  const ended = view.finished || view.result !== null;
  const latestIndex = STEPS.findIndex((step) => step.stages.includes(latest ?? ""));
  return STEPS.map((step, index) => {
    const reached = step.stages.some((stage) => started.has(stage));
    const state: StageStep["state"] = step.stages.some((stage) => failed.has(stage))
      ? "failed"
      : reached && (index < latestIndex || ended)
        ? "done"
        : reached
          ? "current"
          : ended || index < latestIndex
            ? "skipped"
            : "upcoming";
    return { id: step.id, label: step.label, state };
  });
}
