// Run with: node --test apps/api/scripts/report-costs.test.mjs
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { formatSummary, readReports, studyRow, summarize } from "./report-costs.mjs";

const dir = mkdtempSync(join(tmpdir(), "dejaml-costs-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const report = (finishedAt, study) => ({
  status: "completed",
  startedAt: `${finishedAt.slice(0, 10)}T10:00:00.000Z`,
  finishedAt,
  paper: { name: "p.pdf" },
  study,
});

test("reads public reports only, and sums cost and time per study and overall", async () => {
  writeFileSync(
    join(dir, "run_a.json"),
    JSON.stringify(
      report("2026-12-01T10:05:00.000Z", {
        result: { status: "reproduced" },
        usage: { inputTokens: 1000, outputTokens: 100, costUsd: 0.5, unpricedAgents: [], providerAttempts: 10 },
        timing: { wallMs: 300_000, labMs: 60_000 },
      }),
    ),
  );
  writeFileSync(
    join(dir, "run_b.json"),
    JSON.stringify(
      report("2026-12-03T10:10:00.000Z", {
        result: { status: "not_reproduced" },
        usage: { inputTokens: 2000, outputTokens: 200, costUsd: 0.25, unpricedAgents: ["engineer-1 (devstral)"], providerAttempts: 20 },
        timing: { wallMs: 600_000, labMs: 120_000 },
      }),
    ),
  );
  // An older report without timing: the wall time comes from its start and finish.
  writeFileSync(join(dir, "run_c.json"), JSON.stringify(report("2026-11-01T10:02:00.000Z", { usage: { costUsd: null } })));
  writeFileSync(join(dir, "run_a.audit.json"), JSON.stringify({ secret: true }));
  writeFileSync(join(dir, "broken.json"), "{");

  const rows = await readReports(dir);
  assert.equal(rows.length, 3);
  const all = summarize(rows);
  assert.deepEqual(
    all.studies.map((row) => row.runId),
    ["run_c", "run_a", "run_b"],
  );
  assert.equal(all.studies[0].wallMs, 120_000);
  assert.equal(all.studies[0].labMs, null);
  assert.deepEqual(all.totals, {
    studies: 3,
    wallMs: 1_020_000,
    labMs: 180_000,
    costUsd: 0.75,
    studiesWithUnpricedAgents: 2,
    inputTokens: 3000,
    outputTokens: 300,
    modelCalls: 30,
    medianWallMs: 300_000,
    medianCostUsd: 0.375,
  });
  const recent = summarize(rows, { since: "2026-12-02" });
  assert.deepEqual(
    recent.studies.map((row) => row.runId),
    ["run_b"],
  );
  assert.match(formatSummary(recent), /1 studies: 10\.0 min wall, 2\.0 min in labs, \$0\.25 model cost/u);
  assert.match(formatSummary(recent), /used a model with no price/u);
  assert.throws(() => summarize(rows, { since: "yesterday-ish" }), /--since must be a date/u);
});

test("a row never carries more than counts, times and the paper's file name", () => {
  const row = studyRow(
    "run_x",
    report("2026-12-01T10:05:00.000Z", { usage: { costUsd: 1 }, result: { status: "inconclusive", paperValue: 0.9 } }),
  );
  assert.deepEqual(Object.keys(row).sort(), [
    "costUsd",
    "finishedAt",
    "inputTokens",
    "labMs",
    "modelCalls",
    "outputTokens",
    "paper",
    "runId",
    "status",
    "unpricedAgents",
    "wallMs",
  ]);
});
