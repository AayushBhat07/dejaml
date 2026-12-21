// Lets `npm run setup` skip the bootstrap when nothing it produces has gone
// stale. `npm run bootstrap` writes a stamp after it succeeds; setup reruns the
// bootstrap unless the stamp still matches this checkout and every output the
// API needs is in place.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { parseEnvLocal, readEnvLocal } from "./env-local.mjs";

export const STAMP_PATH = "artifacts/setup/bootstrap-stamp.json";
export const LAB_IMAGE = "dejaml/python-cpu:0.1.0";

/** Files the live API needs; start-local refuses to start without them. */
export const REQUIRED_OUTPUTS = Object.freeze([
  "cases/urban-land-cover/data/training.csv",
  "cases/urban-land-cover/data/testing.csv",
  "cases/urban-land-cover/artifacts/result.json",
  "apps/web/dist/index.html",
  "apps/api/dist/main.js",
  "artifacts/demo/paper.pdf",
]);

function git(root, args) {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  return result.status === 0 ? result.stdout : null;
}

/**
 * What the bootstrap's outputs depend on: the commit, uncommitted changes to
 * tracked files, the lockfile and Node's major version. Any change reruns it.
 */
export async function checkoutFingerprint(root) {
  const lock = await readFile(join(root, "package-lock.json")).catch(() => Buffer.alloc(0));
  const head = git(root, ["rev-parse", "HEAD"])?.trim() ?? null;
  const diff = git(root, ["diff", "HEAD", "--no-ext-diff", "--binary"]) ?? "";
  return {
    head,
    changes: createHash("sha256").update(diff).digest("hex"),
    lock: createHash("sha256").update(lock).digest("hex"),
    nodeMajor: Number(process.versions.node.split(".")[0]),
  };
}

export async function writeStamp(root, imageId, mode) {
  const path = join(root, STAMP_PATH);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const stamp = { ...(await checkoutFingerprint(root)), imageId, mode, writtenAt: new Date().toISOString() };
  await writeFile(path, `${JSON.stringify(stamp, null, 2)}\n`, { mode: 0o600 });
  return stamp;
}

/**
 * Returns `{ current: true }` when the bootstrap can be skipped, otherwise
 * `{ current: false, reason }`. `imageIdOf` is injectable for tests.
 */
export async function bootstrapStatus(root, { imageIdOf = localImageId } = {}) {
  const stamp = await readFile(join(root, STAMP_PATH), "utf8")
    .then((text) => JSON.parse(text))
    .catch(() => null);
  if (stamp === null) return { current: false, reason: "the bootstrap has not completed on this machine yet" };
  const now = await checkoutFingerprint(root);
  if (stamp.head !== now.head || stamp.changes !== now.changes)
    return { current: false, reason: "the code changed since the last bootstrap" };
  if (stamp.lock !== now.lock) return { current: false, reason: "package-lock.json changed since the last bootstrap" };
  if (stamp.nodeMajor !== now.nodeMajor) return { current: false, reason: "the Node.js version changed since the last bootstrap" };
  for (const output of REQUIRED_OUTPUTS) {
    const present = await access(join(root, output)).then(
      () => true,
      () => false,
    );
    if (!present) return { current: false, reason: `${output} is missing` };
  }
  const text = await readEnvLocal(join(root, ".env.local"));
  const expected = text === null ? undefined : parseEnvLocal(text).DEJAML_EXPECTED_IMAGE_ID;
  const actual = imageIdOf(root);
  if (!actual) return { current: false, reason: "the lab image is missing" };
  if (actual !== stamp.imageId || actual !== expected) return { current: false, reason: "the lab image differs from the verified one" };
  return { current: true };
}

export function localImageId(root) {
  const result = spawnSync("docker", ["image", "inspect", LAB_IMAGE, "--format", "{{.Id}}"], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  return result.status === 0 ? result.stdout.trim() : null;
}
