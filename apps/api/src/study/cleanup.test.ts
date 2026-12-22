import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it } from "vitest";

import { removeStaleStudyDirs } from "./cleanup.js";

// Root ignores directory permissions, so this only bites as a normal user (CI, a Mac).
it("removes an interrupted study's folder even though its dataset is sealed read-only", async () => {
  const workRoot = await mkdtemp(join(tmpdir(), "dejaml-stale-"));
  try {
    const download = join(workRoot, "study-abc/datasets/d0/download");
    await mkdir(download, { recursive: true });
    await writeFile(join(download, "data.csv"), "x\n", { mode: 0o444 });
    await chmod(download, 0o555);
    await chmod(join(download, ".."), 0o555);
    await mkdir(join(workRoot, "kept"));

    expect(await removeStaleStudyDirs(workRoot)).toBe(1);
    expect(await readdir(workRoot)).toEqual(["kept"]);
  } finally {
    await rm(workRoot, { recursive: true, force: true });
  }
});
