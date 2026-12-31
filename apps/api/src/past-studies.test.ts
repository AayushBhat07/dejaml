import type { RunEventInput } from "@dejaml/contracts";
import { RunStore } from "@dejaml/run-store";
import { describe, expect, it } from "vitest";

import { listPastStudies } from "./past-studies.js";

const metric = { name: "accuracy", unit: "percent" };

function study(store: RunStore, status: string, revealed = true): string {
  const { id: runId } = store.createRun({ fileName: "paper.pdf" });
  const add = (type: RunEventInput["type"], publicPayload: Record<string, unknown>) =>
    store.appendEvent({ runId, actor: "system", type, status: "completed", summary: type, evidence: [], publicPayload });
  add("reviewed_target", { caseId: "case-1", claim: { dataset: "Iris", metric } });
  if (revealed) add("target_revealed", { verified: true, reportedValue: 81.66, metric });
  add("deterministic_comparison", { comparison: { observed: 79.88, reported: 81.66 } });
  add("study_result", { status });
  store.transitionRun(runId, "failed");
  return runId;
}

const list = (store: RunStore, offset = 0, limit = 20) =>
  listPastStudies(store, offset, limit, (id) => (id === "case-1" ? "A reviewed paper" : undefined));

describe("listPastStudies", () => {
  it("shows both values for a measured verdict only", () => {
    const store = new RunStore();
    const measured = study(store, "not_reproduced");
    const rejected = study(store, "inconclusive");
    const rows = new Map(list(store).studies.map((item) => [item.runId, item]));
    expect(rows.get(measured)).toMatchObject({
      title: "A reviewed paper",
      claim: "accuracy on Iris",
      result: "not_reproduced",
      comparison: { paper: 81.66, observed: 79.88, unit: "percent" },
    });
    expect(rows.get(rejected)).toMatchObject({ result: "inconclusive", comparison: null });
  });

  it("never shows a value that was not revealed", () => {
    const store = new RunStore();
    study(store, "not_reproduced", false);
    expect(JSON.stringify(list(store))).not.toContain("81.66");
  });

  it("pages through every study once", () => {
    const store = new RunStore();
    const all = Array.from({ length: 5 }, () => store.createRun({ fileName: "paper.pdf" }).id);
    const first = list(store, 0, 3);
    const second = list(store, 3, 3);
    expect([first.more, second.more]).toEqual([true, false]);
    expect(new Set([...first.studies, ...second.studies].map((item) => item.runId))).toEqual(new Set(all));
    expect(first.studies.every((item) => item.result === null && item.finishedAt === null)).toBe(true);
  });
});
