import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, copyFile, lstat, mkdir, readdir, rename, rm, writeFile, constants as fsConstants } from "node:fs/promises";
import { join } from "node:path";

import { wheelMatchesPlatform, type PlatformSpec } from "@dejaml/contracts";

import { PrepError } from "./errors.js";
import type { PrepPolicy } from "./policy.js";
import type { DependencyManifest } from "./prep-types.js";
import type { ResolvedPackage } from "./report.js";
import { assertFreeSpace, type FreeSpaceProbe } from "./space.js";
import { checkAborted, hexId, type CallSignals } from "./topology.js";

/** Streams the file through sha256; nothing is buffered whole in memory. */
export async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path, { highWaterMark: 1024 * 1024 })) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/** The verified, content-addressed wheel cache and the per-run wheelhouses built from it. */
export class WheelCache {
  readonly #cacheDir: string;
  readonly #policy: PrepPolicy;
  readonly #freeSpace: FreeSpaceProbe;
  readonly #now: () => Date;

  constructor(options: { cacheDir: string; policy: PrepPolicy; freeSpace: FreeSpaceProbe; now: () => Date }) {
    this.#cacheDir = options.cacheDir;
    this.#policy = options.policy;
    this.#freeSpace = options.freeSpace;
    this.#now = options.now;
  }

  #cachePath(platformKey: string, pkg: ResolvedPackage): string {
    return join(this.#cacheDir, "wheels", platformKey, pkg.sha256, pkg.filename);
  }

  /** Size of a verified cached wheel, "evicted" if a corrupt entry was removed, or null. */
  async lookup(platformKey: string, pkg: ResolvedPackage): Promise<number | "evicted" | null> {
    const path = this.#cachePath(platformKey, pkg);
    const stat = await lstat(path).catch(() => null);
    if (!stat) return null;
    if (stat.isFile() && stat.size <= this.#policy.maxFileBytes && (await sha256File(path)) === pkg.sha256) return stat.size;
    await rm(join(this.#cacheDir, "wheels", platformKey, pkg.sha256), { recursive: true, force: true });
    return "evicted";
  }

  /** Checks every downloaded file against the resolution, then moves it into the write-once cache. */
  async admit(
    dir: string,
    platformKey: string,
    platform: PlatformSpec,
    expected: ResolvedPackage[],
    all: ResolvedPackage[],
    knownSizes: Map<string, number>,
    signals: CallSignals,
  ): Promise<Map<string, number>> {
    const byFilename = new Map(expected.map((pkg) => [pkg.filename, pkg]));
    const entries = await readdir(dir);
    const sizes = new Map<string, number>();
    let total = all.reduce((sum, pkg) => sum + (knownSizes.get(pkg.name) ?? 0), 0);
    for (const entry of entries) {
      checkAborted(signals);
      const pkg = byFilename.get(entry);
      if (!pkg) throw new PrepError("integrity_error", `unexpected file in the download directory: ${entry.slice(0, 120)}`);
      const verdict = wheelMatchesPlatform(entry, platform);
      if (!verdict.ok) throw new PrepError("platform_mismatch", verdict.reason, { refused: [pkg.name] });
      const path = join(dir, entry);
      const stat = await lstat(path);
      if (!stat.isFile()) throw new PrepError("integrity_error", `${entry} is not a regular file`);
      if (stat.size > this.#policy.maxFileBytes) {
        throw new PrepError("limit_exceeded", `${entry} is ${stat.size} bytes; the policy allows ${this.#policy.maxFileBytes} per file`);
      }
      total += stat.size;
      if (total > this.#policy.maxTotalBytes) {
        throw new PrepError("limit_exceeded", `wheels exceed the ${this.#policy.maxTotalBytes}-byte total limit`);
      }
      const digest = await sha256File(path);
      if (digest !== pkg.sha256)
        throw new PrepError("integrity_error", `${entry} sha256 ${digest} does not match the resolved ${pkg.sha256}`);
      sizes.set(pkg.name, stat.size);
    }
    for (const pkg of expected) {
      if (!sizes.has(pkg.name)) throw new PrepError("integrity_error", `${pkg.filename} was not downloaded`);
    }
    const incoming = [...sizes.values()].reduce((sum, bytes) => sum + bytes, 0);
    await assertFreeSpace(
      this.#freeSpace,
      join(this.#cacheDir, "wheels", platformKey),
      incoming,
      this.#policy.minFreeBytes,
      "adding wheels to the cache",
    );
    // Only fully verified files enter the write-once cache.
    for (const pkg of expected) {
      checkAborted(signals);
      const target = this.#cachePath(platformKey, pkg);
      const targetDir = join(this.#cacheDir, "wheels", platformKey, pkg.sha256);
      await mkdir(targetDir, { recursive: true, mode: 0o755 });
      if (await lstat(target).catch(() => null)) {
        if ((await sha256File(target)) !== pkg.sha256) throw new PrepError("integrity_error", `cache entry ${target} is corrupt`);
        continue;
      }
      const staging = join(targetDir, `.${hexId()}.partial`);
      try {
        await copyFile(join(dir, pkg.filename), staging, fsConstants.COPYFILE_EXCL);
        await chmod(staging, 0o444);
        if ((await sha256File(staging)) !== pkg.sha256)
          throw new PrepError("integrity_error", `${pkg.filename} changed while entering the cache`);
        await rename(staging, target);
      } finally {
        await rm(staging, { force: true });
      }
    }
    return sizes;
  }

  async buildWheelhouse(manifest: DependencyManifest, platformKey: string, all: ResolvedPackage[]): Promise<void> {
    const dir = manifest.wheelhouseDir;
    await mkdir(dir, { mode: 0o755 });
    try {
      for (const pkg of all) {
        const target = join(dir, pkg.filename);
        await copyFile(this.#cachePath(platformKey, pkg), target, fsConstants.COPYFILE_EXCL);
        await chmod(target, 0o444);
        if ((await sha256File(target)) !== pkg.sha256) {
          throw new PrepError("integrity_error", `${pkg.filename} changed while building the wheelhouse`);
        }
      }
      const lock = manifest.packages.map((pkg) => `${pkg.name}==${pkg.version} --hash=sha256:${pkg.sha256}`).join("\n");
      await writeFile(join(dir, "requirements.lock.txt"), `${lock}\n`, { mode: 0o444 });
      const installer = manifest.installer
        ? { filename: manifest.installer.filename, sha256: manifest.installer.sha256, version: manifest.installer.version }
        : null;
      await writeFile(join(dir, "installer.json"), `${JSON.stringify(installer, null, 2)}\n`, { mode: 0o444 });
      manifest.timestamps.completedAt = this.#now().toISOString();
      const { wheelhouseDir: _hostPath, ...portable } = manifest;
      await writeFile(join(dir, "manifest.json"), `${JSON.stringify(portable, null, 2)}\n`, { mode: 0o444 });
      await chmod(dir, 0o555);
    } catch (error) {
      await chmod(dir, 0o755).catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
      throw error;
    }
  }
}
