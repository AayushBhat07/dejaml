import type { WorkshopInspection } from "@dejaml/prep";
import { describe, expect, it } from "vitest";

import { keptScripts, modelFiles, repairProblems, undeclaredChanges } from "./workshop.js";

type Change = WorkshopInspection["repository"]["changes"][number];
const file = (path: string, change: Change["change"], text = true): Change => ({ path, change, text, kind: "file", bytes: 1, sha256: "a" });

function inspection(changes: Change[], diff = "", problems: string[] = []): WorkshopInspection {
  return {
    repository: { changes, changeCount: changes.length, diff, diffTruncated: false, sha256: "b" },
    data: { files: [{ path: "resnet.pth", kind: "file", bytes: 1, sha256: "c" }], fileCount: 1, bytes: 1, sha256: "d" },
    environment: { packages: [], problems, sha256: "e", python: "3.11" },
  };
}

describe("rules code checks on a workshop's result", () => {
  it("accepts code changes and added files, and refuses changes to the paper's own data", () => {
    expect(repairProblems(inspection([file("train.py", "changed"), file("data/new.csv", "added")]))).toEqual([]);
    expect(repairProblems(inspection([file("data/test.csv", "changed")]))[0]).toMatch(/data\/test\.csv is the paper's own data/u);
    expect(repairProblems(inspection([file("data/test.csv", "removed")]))).toHaveLength(1);
    expect(repairProblems(inspection([file("weights.npy", "changed", false)]))).toHaveLength(1);
  });

  it("refuses a change that is too large to review, and an edited package", () => {
    const large = inspection([file("train.py", "changed")]);
    large.repository.diffTruncated = true;
    expect(repairProblems(large)[0]).toMatch(/too large to review/u);
    expect(repairProblems(inspection([], "", ["sklearn: installed file was changed: x.py"]))).toEqual([
      "sklearn: installed file was changed: x.py",
    ]);
  });

  it("asks for a declaration of changed and added code, not of data or pip's own metadata", () => {
    const seen = inspection([
      file("train.py", "changed"),
      file("helper.py", "added"),
      file("data/new.csv", "added"),
      file("pkg.egg-info/SOURCES.txt", "added"),
    ]);
    const declared = { path: "./train.py", kind: "path" as const, what: "x", why: "y" };
    expect(undeclaredChanges(seen, [declared])).toEqual(["helper.py"]);
  });

  it("flags files that look like trained models", () => {
    expect(modelFiles(inspection([file("ckpt/best.pt", "added", false), file("old.pt", "changed", false)]))).toEqual([
      "ckpt/best.pt",
      "data/resnet.pth",
    ]);
  });
});

it("keeps scripts whole up to the size limit, and says when one was left out", () => {
  const scripts = ["a".repeat(60), "b".repeat(60), "c".repeat(30)].map((script) => ({ purpose: "step", exitCode: 0, script }));
  const kept = keptScripts(scripts, 100).map((item) => item.script);
  expect(kept).toEqual(["a".repeat(60), "(not kept: 60 characters, over the record's size limit)", "c".repeat(30)]);
});
