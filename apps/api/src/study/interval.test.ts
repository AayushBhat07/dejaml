import { describe, expect, it } from "vitest";

import { acceptanceBound, repeatCount, runSpread, seededCommand, spreadTooWide, T_975 } from "./interval.js";

describe("run spread and the 95% prediction interval", () => {
  it("is zero for one run and for identical runs, and keeps their exact value", () => {
    expect(runSpread([0.904])).toEqual({ n: 1, mean: 0.904, std: 0, halfWidth: 0 });
    expect(runSpread([0.1, 0.1, 0.1])).toEqual({ n: 3, mean: 0.1, std: 0, halfWidth: 0 });
  });

  it("uses t(0.975, n−1) · s · √(1 + 1/n)", () => {
    const spread = runSpread([1, 2, 3]);
    expect(spread.mean).toBe(2);
    expect(spread.std).toBe(1);
    expect(spread.halfWidth).toBeCloseTo(T_975[2]! * Math.sqrt(1 + 1 / 3), 9);
    // The order of the runs does not matter, even when the first run equals the mean.
    expect(runSpread([2, 1, 3])).toEqual(spread);
    expect(runSpread([10, 12]).halfWidth).toBeCloseTo(12.706 * Math.SQRT2 * Math.sqrt(1.5), 6);
    expect(() => runSpread([])).toThrow();
    expect(() => runSpread(Array.from({ length: 11 }, (_, index) => index))).toThrow();
  });

  it("accepts within the wider of the tolerance and the interval, and caps a spread wider than 5 tolerances", () => {
    expect(acceptanceBound(2, runSpread([80, 80, 80]))).toBe(2);
    expect(acceptanceBound(0.02, runSpread([0.8, 0.85, 0.9]))).toBeGreaterThan(0.02);
    expect(spreadTooWide(2, runSpread([79, 80, 81]))).toBe(false);
    expect(spreadTooWide(2, runSpread([60, 80, 100]))).toBe(true);
  });
});

describe("how many repeats to make", () => {
  const base = { configured: 2, paperRuns: null, seeded: true, firstRunMs: 60_000, budgetMs: 1_800_000 };

  it("matches the runs the paper averages, when each repeat can take its own seed", () => {
    expect(repeatCount(base)).toEqual({ wanted: 2, count: 2 });
    expect(repeatCount({ ...base, paperRuns: 10 })).toEqual({ wanted: 9, count: 9 });
    expect(repeatCount({ ...base, paperRuns: 100 })).toEqual({ wanted: 9, count: 9 });
    expect(repeatCount({ ...base, paperRuns: 10, seeded: false })).toEqual({ wanted: 2, count: 2 });
    expect(repeatCount({ ...base, paperRuns: 10, configured: 0 })).toEqual({ wanted: 0, count: 0 });
  });

  it("makes as many as fit in the time budget, so a slow run still gets one", () => {
    expect(repeatCount({ ...base, firstRunMs: 1_796_000 })).toEqual({ wanted: 2, count: 1 });
    expect(repeatCount({ ...base, paperRuns: 10, firstRunMs: 400_000 })).toEqual({ wanted: 9, count: 4 });
    expect(repeatCount({ ...base, firstRunMs: 1_900_000 })).toEqual({ wanted: 2, count: 0 });
  });
});

describe("seeded repeat commands", () => {
  it("leaves the command unchanged without a seed", () => {
    expect(seededCommand(["python", "train.py"], null, 1)).toEqual({ argv: ["python", "train.py"], env: {}, seed: null });
  });

  it("offsets an existing seed flag, or adds the flag", () => {
    expect(seededCommand(["python", "train.py", "--seed", "42"], { argName: "--seed" }, 2)).toEqual({
      argv: ["python", "train.py", "--seed", "44"],
      env: {},
      seed: 44,
    });
    expect(seededCommand(["python", "train.py", "--seed=7"], { argName: "--seed" }, 1).argv).toEqual(["python", "train.py", "--seed=8"]);
    expect(seededCommand(["python", "train.py"], { argName: "--seed" }, 3)).toEqual({
      argv: ["python", "train.py", "--seed", "3"],
      env: {},
      seed: 3,
    });
  });

  it("sets a seed environment variable", () => {
    expect(seededCommand(["python", "train.py"], { env: "SEED" }, 2)).toEqual({
      argv: ["python", "train.py"],
      env: { SEED: "2" },
      seed: 2,
    });
  });
});
