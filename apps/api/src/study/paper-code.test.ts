import { describe, expect, it } from "vitest";

import { findQuote, missingChecks, type OpenClaim, toleranceFor } from "./paper-code.js";

const claim = (name: string, unit: OpenClaim["metric"]["unit"], reportedValue: number, spread?: number): OpenClaim => ({
  method: "m",
  dataset: "d",
  split: "s",
  preprocessing: "not stated",
  seedPolicy: "not stated",
  metric: { name, unit },
  reportedValue,
  page: 1,
  location: "Table 1",
  excerpt: "e",
  missingFields: [],
  reportedSpread: spread === undefined ? null : { value: spread, kind: "standard_error", page: 1, excerpt: "e" },
});

describe("toleranceFor", () => {
  it.each([
    ["the paper's own", claim("NLL", "score", 2.43, 0.15), 0.15, "paper"],
    ["percent", claim("accuracy", "percent", 81), 2, "default"],
    ["fraction", claim("AUC", "fraction", 0.92), 0.02, "default"],
    ["a 0-1 score", claim("F1", "score", 0.8), 0.02, "default"],
    ["a score with no scale", claim("NLL", "score", 2.43), 0.1215, "default"],
    ["a small error", claim("RMSE", "score", 0.1), 0.005, "default"],
    ["a small error in percent", claim("Expected Calibration Error (ECE)", "percent", 1.48), 0.074, "default"],
    ["a small error as a fraction", claim("error rate", "fraction", 0.0148), 0.00074, "default"],
    ["an error printed with one decimal", claim("test error", "percent", 0.8), 0.05, "default"],
    ["a large error, never looser than before", claim("test error", "percent", 60), 2, "default"],
    ["a \u00b1 too wide to test anything", claim("accuracy", "percent", 60, 30), 2, "default"],
  ])("%s", (_name, input, value, source) => {
    expect(toleranceFor(input)).toMatchObject({ value, source });
  });
});

describe("findQuote", () => {
  const code = "import numpy\n\ndef pick(rmse):\n    best = np.argmin(\n        rmse)\n    return best\n";
  it("finds a quote across lines whatever its spacing, and nothing that is not there", () => {
    expect(findQuote(code, "best = np.argmin(\n rmse)")).toBe(4);
    expect(findQuote(code, "np.argmin(nll)")).toBeNull();
    expect(findQuote(code, "  ")).toBeNull();
  });
});

it("missingChecks names skipped settings and answers without evidence", () => {
  const answer = { id: "s1", status: "differs" as const, path: null, excerpt: null, note: "n" };
  expect(missingChecks([{ id: "s1" }, { id: "s2" }], [answer])).toEqual([
    "settingChecks s1: give path and excerpt",
    "settingChecks has no entry for s2",
  ]);
});
