import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it } from "vitest";

import { INSPECT_SCRIPT } from "./in-lab-scripts.js";

it("searches a folder, and one file when the path names it", () => {
  const root = mkdtempSync(join(tmpdir(), "inspect-"));
  try {
    writeFileSync(join(root, "a.py"), "x = 1\nauc = 2\n");
    writeFileSync(join(root, "b.py"), "auc = 3\n");
    const search = (path: string): Array<{ path: string; line: number }> => {
      const query = JSON.stringify({ root, path, op: "search", pattern: "auc" });
      return (JSON.parse(execFileSync("python3", ["-c", INSPECT_SCRIPT, query], { encoding: "utf8" })) as { matches: [] }).matches;
    };
    expect(search(".")).toHaveLength(2);
    expect(search("a.py")).toEqual([{ path: "a.py", line: 2, text: "auc = 2" }]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
