import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ClaimContract } from "@dejaml/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { changedFiles, type ProposedSideTest, sideTestProblem } from "./side-tests.js";

let root: string;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "dejaml-side-"));
  writeFileSync(join(root, "run.py"), "best = argmin(rmse)\nlr = 0.01\nlr = 0.01\n");
  symlinkSync("/etc/hostname", join(root, "outside.txt"));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const contract = { command: { argv: ["python", "-u", "run.py", "--lr", "0.1"], cwd: "work/repo" } } as unknown as ClaimContract;
const test = (changes: Partial<ProposedSideTest>): ProposedSideTest => ({
  id: "s1",
  status: "ready",
  why: "x",
  edits: [],
  argv: null,
  ...changes,
});
const problem = (changes: Partial<ProposedSideTest>) => sideTestProblem(test(changes), root, contract, null);

describe("side test changes", () => {
  it("applies an edit to exactly one place, in the repository or the adapter", () => {
    const adapter = { path: "work/adapter/a.py", content: "k = 1", why: "", source: "", differences: [] } as never;
    const files = changedFiles(root, adapter, [
      { path: "run.py", find: "argmin(rmse)", replace: "argmin(nll)" },
      { path: "run.py", find: "best", replace: "chosen" },
      { path: "work/adapter/a.py", find: "k = 1", replace: "k = 2" },
    ]);
    expect(files.get("run.py")).toBe("chosen = argmin(nll)\nlr = 0.01\nlr = 0.01\n");
    expect(files.get("work/adapter/a.py")).toBe("k = 2");
  });

  it("says what is wrong with a change that cannot be used", () => {
    expect(problem({ status: "cannot" })).toBeNull();
    expect(problem({})).toMatch(/needs an edit/u);
    expect(problem({ edits: [{ path: "run.py", find: "lr = 0.01", replace: "lr = 1" }] })).toMatch(/occurs 2 times/u);
    expect(problem({ edits: [{ path: "../x", find: "a", replace: "b" }] })).toMatch(/not a file in the repository/u);
    expect(problem({ edits: [{ path: "outside.txt", find: "a", replace: "b" }] })).toMatch(/not a file in the repository/u);
  });

  it("lets only the command's arguments change", () => {
    expect(problem({ argv: ["python", "-u", "run.py", "--lr", "0.01"] })).toBeNull();
    expect(problem({ argv: ["python", "-u", "other.py"] })).toMatch(/must start with/u);
    expect(problem({ argv: ["python", "-c", "print(1)"] })).toMatch(/must start with/u);
  });
});
