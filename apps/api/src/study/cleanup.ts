import { execFile } from "node:child_process";
import { readdir, rm, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";

import { cleanupDataset } from "@dejaml/net-guard";
import { cleanupAcquiredRepository } from "@dejaml/repository-intake";

import { finishLab } from "./engineer-lab.js";
import type { MultiAgentReport } from "./report.js";
import type { Study } from "./state.js";

const execFileAsync = promisify(execFile);

export type LeakCheck = (runId: string) => Promise<{ containers: string[]; networks: string[] }>;

/** Lists Docker containers and networks still labelled with this run (labs and prep both label theirs). */
export const dockerLeakCheck: LeakCheck = async (runId) => {
  const list = async (args: string[]): Promise<string[]> => {
    const { stdout } = await execFileAsync("docker", args, { timeout: 30_000 });
    return stdout
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
  };
  return {
    containers: await list(["ps", "-a", "--filter", `label=dejaml.run=${runId}`, "--format", "{{.Names}}"]),
    networks: await list(["network", "ls", "--filter", `label=dejaml.run=${runId}`, "--format", "{{.Name}}"]),
  };
};

/** Removes what an interrupted study left on disk, for startup cleanup. */
export async function removeStaleStudyDirs(workRoot: string): Promise<number> {
  let removed = 0;
  for (const name of await readdir(workRoot).catch(() => [] as string[])) {
    if (name.startsWith("study-")) {
      // Datasets are sealed read-only, which a plain rm refuses. A leftover must never stop the service from starting.
      const receipt = await cleanupDataset(resolve(workRoot, name));
      if (receipt.removed) removed += 1;
      else console.error(`could not remove ${name}: ${receipt.errors.join("; ")}`);
    }
  }
  return removed;
}

/** Cleanup on every path: agents, labs, prepared files, checkouts, temp files. Reports what could not be verified as gone. */
export async function cleanUpStudy(study: Study): Promise<MultiAgentReport["cleanup"]> {
  const { runId, deps, ctx, runtime, workDir, labReceipts, event } = study;
  for (const agentId of runtime.liveAgents()) await runtime.cancelAgent(agentId).catch(() => undefined);
  for (const lab of ctx.labsByAgent.values()) if (!lab.destroyed) await finishLab(study, lab.agentId, "study finished");
  let dependenciesRemoved = true;
  if (ctx.prepared && deps.dependencies)
    dependenciesRemoved = (await deps.dependencies.release(ctx.prepared).catch(() => ({ removed: false }))).removed;
  let datasetsRemoved = true;
  for (const dataset of ctx.datasets) {
    const released = await deps.datasets?.release(dataset).catch(() => ({ removed: false }));
    if (released && !released.removed) datasetsRemoved = false;
  }
  if (ctx.repository) {
    await cleanupAcquiredRepository({ destination: ctx.repository.receipt.destination, destinationRoot: ctx.repository.root }).catch(
      () => undefined,
    );
  }
  await rm(workDir, { recursive: true, force: true });
  const workDirRemoved = !(await stat(workDir).then(
    () => true,
    () => false,
  ));
  const leaks = await (deps.leakCheck ?? dockerLeakCheck)(runId).catch((error: unknown) => ({
    containers: [`leak check failed: ${String(error)}`],
    networks: [],
  }));
  const liveAgents = runtime.liveAgents();
  const cleanup = {
    labs: labReceipts,
    dependenciesRemoved,
    datasetsRemoved,
    workDirRemoved,
    leftoverContainers: leaks.containers,
    leftoverNetworks: leaks.networks,
    liveAgents,
    verified:
      study.workshopClean &&
      labReceipts.every((receipt) => receipt.verifiedAbsent) &&
      dependenciesRemoved &&
      datasetsRemoved &&
      workDirRemoved &&
      leaks.containers.length === 0 &&
      leaks.networks.length === 0 &&
      liveAgents.length === 0,
  };
  event(
    "study_cleanup",
    cleanup.verified ? "completed" : "failed",
    cleanup.verified
      ? `Destroyed ${labReceipts.length} lab(s) and removed prepared files; nothing from this study is left running`
      : "Some study resources could not be verified as removed",
    cleanup,
  );
  return cleanup;
}
