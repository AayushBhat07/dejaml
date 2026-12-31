import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { headAndTail, type WorkshopInspection } from "./workshop.js";

const INSPECT = fileURLToPath(new URL("../proxy/workshop_inspect.py", import.meta.url));
let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "dejaml-inspect-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function put(files: Record<string, string>): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
}

function inspect(cap = 10_000): WorkshopInspection {
  const run = spawnSync(
    "python3",
    ["-I", "-S", INSPECT, ...["before", "after", "data", "venv"].map((dir) => join(root, dir)), String(cap)],
    {
      encoding: "utf8",
    },
  );
  expect(run.stderr).toBe("");
  return JSON.parse(run.stdout) as WorkshopInspection;
}

const SITE = "venv/lib/python3.11/site-packages";
const recordLine = (path: string, content: string): string =>
  `${path},sha256=${createHash("sha256").update(content).digest("base64url")},${content.length}`;

/** A checkout, one data file and one installed package, as a workshop leaves them. */
async function workshop(): Promise<void> {
  await put({
    "before/train.py": "x = np.float(1)\n",
    "before/old.py": "1\n",
    "after/train.py": "x = float(1)\n",
    "after/new.py": "2\n",
    "data/a.csv": "1,2\n",
    [`${SITE}/pkg/__init__.py`]: "ok = 1\n",
    [`${SITE}/pkg/__pycache__/__init__.cpython-311.pyc`]: "recompiled",
    [`${SITE}/pkg-1.0.dist-info/METADATA`]: "Name: pkg\nVersion: 1.0\n\n",
    [`${SITE}/pkg-1.0.dist-info/RECORD`]: [
      recordLine("pkg/__init__.py", "ok = 1\n"),
      recordLine("pkg/__pycache__/__init__.cpython-311.pyc", "as shipped"),
      "pkg-1.0.dist-info/METADATA,,",
      "pkg-1.0.dist-info/RECORD,,",
      "",
    ].join("\n"),
  });
}

describe("workshop inspector", () => {
  it("lists every change with a diff, hashes data and packages, and ignores recompiled bytecode", async () => {
    await workshop();
    const { repository, data, environment } = inspect();
    expect(repository.changes.map(({ path, change }) => `${change} ${path}`)).toEqual([
      "added new.py",
      "removed old.py",
      "changed train.py",
    ]);
    expect(repository.diff).toContain("-x = np.float(1)\n+x = float(1)\n");
    expect(data).toMatchObject({ fileCount: 1, bytes: 4 });
    expect(environment).toMatchObject({ python: "3.11", problems: [], packages: [{ name: "pkg", version: "1.0", editable: false }] });
  });

  it("reports edited packages and files that belong to none", async () => {
    await workshop();
    await put({ [`${SITE}/pkg/__init__.py`]: "ok = 2\n", [`${SITE}/sneaked.py`]: "result = 1\n" });
    expect(inspect().environment.problems).toEqual([
      "pkg: installed file was changed: pkg/__init__.py",
      "a file in site-packages belongs to no installed package: sneaked.py",
    ]);
  });

  it("says when the diff was cut, and changes its hashes with any byte", async () => {
    await workshop();
    const first = inspect(10);
    expect(first.repository.diffTruncated).toBe(true);
    await put({ "data/a.csv": "1,3\n", "after/train.py": "x = float(2)\n" });
    const second = inspect();
    expect(second.data.sha256).not.toBe(first.data.sha256);
    expect(second.repository.sha256).not.toBe(first.repository.sha256);
    expect(await readdir(root)).toHaveLength(4);
  });
});

it("keeps the start and the end of a long output, and all of a short one", () => {
  const short = headAndTail();
  short.add("+ pip install x\n");
  expect(short.text()).toBe("+ pip install x\n");
  const long = headAndTail();
  long.add("+ failing command\n");
  for (let index = 0; index < 500; index += 1) long.add("x".repeat(50));
  long.add("Error: the reason");
  expect(long.text()).toMatch(/^\+ failing command\n[\s\S]*characters left out\][\s\S]*Error: the reason$/u);
  expect(long.text().length).toBeLessThan(6_100);
});
