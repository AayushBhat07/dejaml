#!/usr/bin/env node
// Cost and time of finished studies, per study and in total (#16).
//
// Reads the public reports the API writes to <data dir>/reports/<runId>.json
// (DEJAML_DATA_DIR, default artifacts/api). Audit reports are never read.
//
// usage: npm run report:costs -w @dejaml/api -- [--since 2026-12-01] [--json] [--dir <reports dir>]
import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const num = (value) => (typeof value === "number" && Number.isFinite(value) ? value : null);

function wallFrom(report, study) {
  const timed = num(study?.timing?.wallMs);
  if (timed !== null) return timed;
  const started = Date.parse(report.startedAt ?? "");
  const finished = Date.parse(report.finishedAt ?? "");
  return Number.isFinite(started) && Number.isFinite(finished) && finished >= started ? finished - started : null;
}

/** One row per report: what it cost and how long it took. Older reports without `timing` give no lab time. */
export function studyRow(runId, report) {
  const study = report.study ?? null;
  const usage = study?.usage ?? {};
  return {
    runId,
    finishedAt: report.finishedAt ?? null,
    paper: report.paper?.name ?? null,
    status: study?.result?.status ?? report.status ?? null,
    wallMs: wallFrom(report, study),
    labMs: num(study?.timing?.labMs),
    costUsd: num(usage.costUsd),
    unpricedAgents: Array.isArray(usage.unpricedAgents) ? usage.unpricedAgents.length : 0,
    inputTokens: num(usage.inputTokens) ?? 0,
    outputTokens: num(usage.outputTokens) ?? 0,
    modelCalls: num(usage.providerAttempts) ?? 0,
  };
}

/** Rows (oldest first) and totals; `since` keeps studies that finished on or after that date. */
export function summarize(rows, { since = null } = {}) {
  const from = since === null ? null : Date.parse(since);
  if (since !== null && !Number.isFinite(from)) throw new Error(`--since must be a date such as 2026-12-01 (got ${since})`);
  const kept = rows
    .filter((row) => from === null || (row.finishedAt !== null && Date.parse(row.finishedAt) >= from))
    .sort((a, b) => String(a.finishedAt).localeCompare(String(b.finishedAt)));
  const sum = (key) => kept.reduce((total, row) => total + (row[key] ?? 0), 0);
  const median = (key) => {
    const values = kept
      .map((row) => row[key])
      .filter((value) => value !== null)
      .sort((a, b) => a - b);
    if (values.length === 0) return null;
    const middle = Math.floor(values.length / 2);
    return values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2;
  };
  return {
    studies: kept,
    totals: {
      studies: kept.length,
      wallMs: sum("wallMs"),
      // Reports written before timing existed have no lab time; null when none has one.
      labMs: kept.some((row) => row.labMs !== null) ? sum("labMs") : null,
      costUsd: Math.round(sum("costUsd") * 1e6) / 1e6,
      studiesWithUnpricedAgents: kept.filter((row) => row.unpricedAgents > 0 || row.costUsd === null).length,
      inputTokens: sum("inputTokens"),
      outputTokens: sum("outputTokens"),
      modelCalls: sum("modelCalls"),
      medianWallMs: median("wallMs"),
      medianCostUsd: median("costUsd"),
    },
  };
}

const minutes = (ms) => (ms === null ? "-" : `${(ms / 60_000).toFixed(1)} min`);
const dollars = (value) => (value === null ? "unpriced" : `$${value.toFixed(2)}`);

export function formatSummary(summary) {
  const lines = ["run                                         status                 wall       lab        cost       tokens in/out"];
  for (const row of summary.studies) {
    lines.push(
      [
        row.runId.padEnd(44),
        String(row.status ?? "-").padEnd(22),
        minutes(row.wallMs).padEnd(10),
        minutes(row.labMs).padEnd(10),
        `${dollars(row.costUsd)}${row.unpricedAgents ? "*" : ""}`.padEnd(10),
        `${row.inputTokens}/${row.outputTokens}`,
      ].join(" "),
    );
  }
  const t = summary.totals;
  lines.push(
    "",
    `${t.studies} studies: ${minutes(t.wallMs)} wall, ${minutes(t.labMs)} in labs, ${dollars(t.costUsd)} model cost, ${t.inputTokens}/${t.outputTokens} tokens, ${t.modelCalls} model calls`,
    `median per study: ${minutes(t.medianWallMs)}, ${dollars(t.medianCostUsd)}`,
  );
  if (t.studiesWithUnpricedAgents)
    lines.push(`* ${t.studiesWithUnpricedAgents} studies used a model with no price; their cost is a lower bound.`);
  return `${lines.join("\n")}\n`;
}

export async function readReports(dir) {
  const names = (await readdir(dir).catch(() => [])).filter((name) => name.endsWith(".json") && !name.endsWith(".audit.json"));
  const rows = [];
  for (const name of names) {
    try {
      rows.push(studyRow(name.slice(0, -".json".length), JSON.parse(await readFile(join(dir, name), "utf8"))));
    } catch {
      // A partial or foreign file is skipped.
    }
  }
  return rows;
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  const args = process.argv.slice(2);
  const value = (flag) => {
    const at = args.indexOf(flag);
    return at >= 0 ? (args[at + 1] ?? null) : null;
  };
  const root = resolve(fileURLToPath(new URL("../../../", import.meta.url)));
  const dir = resolve(value("--dir") ?? join(process.env.DEJAML_DATA_DIR ?? join(root, "artifacts", "api"), "reports"));
  try {
    const summary = summarize(await readReports(dir), { since: value("--since") });
    process.stdout.write(args.includes("--json") ? `${JSON.stringify(summary, null, 2)}\n` : formatSummary(summary));
  } catch (error) {
    process.stderr.write(`report:costs failed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}
