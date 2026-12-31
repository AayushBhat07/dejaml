import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it } from "vitest";

import { RESET_WORK } from "./engineer-lab.js";

it("puts the writable area back as it was prepared, keeping the environment and the saved outputs", () => {
  const root = mkdtempSync(join(tmpdir(), "reset-"));
  const at = (path: string): string => join(root, path);
  try {
    for (const path of ["repo/src", "work/repo/src", "work/.venv", "work/adapter", "work/.saved"]) mkdirSync(at(path), { recursive: true });
    writeFileSync(at("repo/src/run.py"), "original");
    writeFileSync(at("work/repo/src/run.py"), "original");
    writeFileSync(at("work/repo/src/results.csv"), "left by the first run");
    writeFileSync(at("work/adapter/scores.json"), "left by the first run");
    writeFileSync(at("work/notes.txt"), "left by the first run");
    writeFileSync(at("work/.venv/python"), "kept");
    writeFileSync(at("work/.saved/metric.json"), "kept");
    chmodSync(at("work/repo/src"), 0o555);
    execFileSync("python3", ["-c", RESET_WORK, at("work"), at("repo"), at("work/repo"), ".venv", ".saved"]);
    expect(readFileSync(at("work/repo/src/run.py"), "utf8")).toBe("original");
    expect(existsSync(at("work/repo/src/results.csv"))).toBe(false);
    expect(existsSync(at("work/adapter"))).toBe(false);
    expect(existsSync(at("work/notes.txt"))).toBe(false);
    expect(existsSync(at("work/.venv/python")) && existsSync(at("work/.saved/metric.json"))).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
