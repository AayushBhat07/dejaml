import { mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it } from "vitest";

import { type CopyFacts, pruneCopies, runFiles } from "./working-copy.js";

const FACTS: CopyFacts = {
  image: "docker.io/library/python:3.10-trixie@sha256:abc",
  platform: "linux/arm64",
  argv: ["/workspace/case/work/.venv/bin/python", "run.py", "--pattern", 'a$b "c"'],
  cwd: "/workspace/case/work/repo",
  packages: [
    { name: "torch", version: "2.5.0+cpu" },
    { name: "numpy", version: "2.1.0" },
  ],
  editable: ["."],
  torchIndex: true,
};

it("writes the approved command, the lab's paths and the exact packages", () => {
  const files = runFiles(FACTS);
  expect(files["compose.yaml"]).toContain('command: ["/workspace/case/work/.venv/bin/python", "run.py", "--pattern", "a$$b \\"c\\""]');
  expect(files["compose.yaml"]).toContain("network_mode: none");
  expect(files["compose.yaml"]).toContain("- ./data:/workspace/case/data");
  expect(files["requirements.txt"]).toBe("--extra-index-url https://download.pytorch.org/whl/cpu\ntorch==2.5.0+cpu\nnumpy==2.1.0\n");
  expect(files.Dockerfile).toMatch(/^FROM docker\.io\/library\/python:3\.10-trixie@sha256:abc\n/u);
  expect(files.Dockerfile).toContain('"--editable","/workspace/case/work/repo"]');
  expect(files[".dockerignore"]).toContain("!code");
});

it("refuses a package whose name or version could add a line or an option", () => {
  expect(() => runFiles({ ...FACTS, packages: [{ name: "x", version: "1\n--index-url http://evil" }] })).toThrow(/unusual/u);
  expect(() => runFiles({ ...FACTS, packages: [{ name: "-r", version: "1" }] })).toThrow(/unusual/u);
});

it("deletes the oldest copies above the limit, never the newest", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dejaml-copies-"));
  try {
    for (const [index, name] of ["a.zip", "b.zip", "c.zip"].entries()) {
      await writeFile(join(dir, name), "12345");
      await utimes(join(dir, name), 1000 + index, 1000 + index);
    }
    await writeFile(join(dir, "old.zip.tmp"), "half");
    await pruneCopies(dir, join(dir, "c.zip"), 10);
    expect((await readdir(dir)).sort()).toEqual(["b.zip", "c.zip"]);
    await pruneCopies(dir, join(dir, "c.zip"), 1);
    expect(await readdir(dir)).toEqual(["c.zip"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
