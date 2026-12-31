import type { ClaimContract } from "@dejaml/contracts";
import { DEFAULT_LAB_LIMITS, LabSpecSchema } from "@dejaml/lab-manager";
import { offlineInstallCommands } from "@dejaml/prep";

import { carriesTargetValue } from "./blinding-session.js";
import { implausibleValue, riggedAdapter } from "./blinding.js";
import { isOpenLab } from "./condition.js";
import { type CommandRecord, type EngineerLab, type ExportedArtifact, LAB_LAYOUT, type LabImage, PreparationFailure } from "./context.js";
import { measureIntegrity, orchestratorActor, runInLab } from "./lab-tools.js";
import { convertUnit, parseMetric } from "./metric.js";
import type { Plan } from "./roles.js";
import { errorText } from "./stage-runner.js";
import type { EngineerRecord, Study } from "./state.js";
import type { OfficialRun } from "./verdict.js";

/** A fresh lab on the execution projection, registered under the agent (or control) id that will use it. */
export async function createStudyLab(
  study: Study,
  agentId: string,
  label: string,
  labImage: LabImage,
  repositoryDir?: string,
): Promise<EngineerLab> {
  const { runId, deps, config, ctx } = study;
  // The lab mounts the execution projection: code and data unchanged, saved notebook outputs removed.
  const inputs: Array<{ hostPath: string; containerPath: string }> = [
    {
      hostPath: repositoryDir ?? ctx.repaired?.repositoryDir ?? ctx.projection?.dir ?? ctx.repository!.dir,
      containerPath: LAB_LAYOUT.repoDir,
    },
  ];
  if (ctx.repaired) {
    inputs.push({ hostPath: ctx.repaired.environmentDir, containerPath: LAB_LAYOUT.environmentDir });
    if (ctx.repaired.hasData) inputs.push({ hostPath: ctx.repaired.dataDir, containerPath: LAB_LAYOUT.dataDir });
  }
  if (ctx.prepared) inputs.push({ hostPath: ctx.prepared.wheelhouseDir, containerPath: LAB_LAYOUT.wheelsDir });
  if (ctx.datasets[0]) inputs.push({ hostPath: ctx.datasets[0].root, containerPath: LAB_LAYOUT.dataDir });
  const spec = LabSpecSchema.parse({
    runId,
    image: labImage.name,
    expectedImageId: labImage.imageId,
    platform: labImage.containerPlatform,
    workdir: LAB_LAYOUT.workdir,
    artifactsDir: LAB_LAYOUT.artifactsDir,
    scratchDir: LAB_LAYOUT.scratchDir,
    inputs,
    resources: config.resources,
    // A repaired environment is copied into the lab whole, with its CPU build of any deep-learning framework.
    limits: ctx.repaired ? { ...DEFAULT_LAB_LIMITS, maxScratchMb: 8_192 } : DEFAULT_LAB_LIMITS,
  });
  let handle;
  try {
    handle = await deps.labs.createLab(spec);
  } catch (error) {
    throw new PreparationFailure("lab_unavailable", `the lab could not be created: ${errorText(error)}`, "failed");
  }
  const lab: EngineerLab = {
    agentId,
    label,
    labId: handle.labId,
    imageId: handle.imageId,
    platform: labImage.containerPlatform,
    commands: [],
    artifacts: new Map(),
    integrity: { workRepo: null, venv: null, adapter: null },
    environment: null,
    official: null,
    edits: [],
    adapter: null,
    dependencyRequest: null,
    destroyed: false,
  };
  ctx.labsByAgent.set(agentId, lab);
  return lab;
}

const COPY_TREE = ["python", "-I", "-S", "-c", "import shutil, sys; shutil.copytree(sys.argv[1], sys.argv[2], symlinks=True)"];

/** The orchestrator prepares the lab; the Engineer starts only after this. */
export async function setUpLab(
  study: Study,
  lab: EngineerLab,
  contract: ClaimContract,
  adapter: Plan["adapter"],
  options: { control?: boolean } = {},
): Promise<void> {
  const { deps, condition, event, ctx } = study;
  // The agent-free control rerun always runs the plan exactly as approved, even in an open-lab study.
  const openLab = isOpenLab(condition.labMode) && options.control !== true;
  const actor = orchestratorActor;
  const must = async (argv: string[], what: string, outcome: PreparationFailure["outcome"], timeout = 600): Promise<void> => {
    const record = await runInLab(ctx, lab, actor(), argv, LAB_LAYOUT.workdir, {}, timeout);
    if (record.exitCode !== 0)
      throw new PreparationFailure(`lab_${what.replaceAll(" ", "_")}_failed`, `${what} failed: ${record.stderrTail.slice(-800)}`, outcome);
  };
  // An open lab always works on a writable copy; the approved command then runs from it.
  if (contract.command.cwd === LAB_LAYOUT.workRepo || openLab) {
    await must([...COPY_TREE, LAB_LAYOUT.repoDir, LAB_LAYOUT.workRepo], "copy repository", "failed");
  }
  if (adapter) {
    // Scanned again at the moment it enters the lab.
    if (carriesTargetValue(study, adapter.content) || riggedAdapter(adapter.content))
      throw new PreparationFailure("adapter_refused", "the adapter contains a value or a comparison it must not contain", "inconclusive");
    await deps.labs.writeScratchFile(lab.labId, adapter.path, adapter.content, lab.commands.length + 1);
    // Kept so an open lab's edit record can show what the Engineer changed in it.
    lab.adapter = { path: adapter.path, content: adapter.content };
  }
  if (ctx.repaired) {
    await must([...COPY_TREE, LAB_LAYOUT.environmentDir, LAB_LAYOUT.venv], "copy environment", "failed", 900);
  } else if (ctx.prepared?.installerWheel) {
    const commands = offlineInstallCommands({
      wheelhouse: `${LAB_LAYOUT.workdir}/${LAB_LAYOUT.wheelsDir}`,
      venv: LAB_LAYOUT.venv,
      installerWheel: ctx.prepared.installerWheel,
    });
    for (const argv of commands) await must(argv, "offline install", "replan", 900);
  } else {
    await must(["python", "-m", "venv", "--without-pip", LAB_LAYOUT.venv], "create environment", "failed");
  }
  const inspect = await runInLab(
    ctx,
    lab,
    actor(),
    [`${LAB_LAYOUT.venv}/bin/python`, "-c", "import json, platform; print(json.dumps({'python': platform.python_version()}))"],
    LAB_LAYOUT.workdir,
    {},
    60,
  );
  try {
    lab.environment = {
      python: (JSON.parse(inspect.stdoutTail) as { python: string }).python,
      distributions: (ctx.prepared?.packages ?? study.prepOut?.dependencies?.packages ?? study.planOut?.workshop?.packages ?? []).map(
        (item) => ({ name: item.name, version: item.version }),
      ),
    };
  } catch {
    lab.environment = { python: null, distributions: [] };
  }
  if (lab.environment.python && !lab.environment.python.startsWith(`${contract.environment.platform.python.version}.`)) {
    throw new PreparationFailure(
      "python_mismatch",
      `the lab's Python ${lab.environment.python} does not match the approved ${contract.environment.platform.python.version}`,
      "failed",
    );
  }
  lab.integrity = await measureIntegrity(ctx, lab, contract.dataset.source.kind === "repository" ? contract.dataset.source.paths : []);
  event(
    "lab_ready",
    "completed",
    `${lab.label}'s lab is ready: repository, ${ctx.prepared ? `${ctx.prepared.packages.length} packages installed offline` : ctx.repaired ? "the frozen workshop environment" : "standard library only"}, Python ${lab.environment.python ?? "unknown"}`,
    {
      engineer: lab.label,
      imageId: lab.imageId,
    },
  );
}

export async function finishLab(study: Study, agentId: string, reason: string): Promise<void> {
  const { runId, deps, ctx, labReceipts } = study;
  const lab = ctx.labsByAgent.get(agentId);
  if (!lab || lab.destroyed) return;
  lab.destroyed = true;
  ctx.exports.set(agentId, await exportArtifacts(study, lab));
  const receipt = await deps.labs.destroyLab(lab.labId, reason).catch((error: unknown) => ({
    labId: lab.labId,
    runId,
    containerName: "",
    platform: lab.platform,
    imageId: lab.imageId,
    imageDigest: null,
    reason: `destroy failed: ${errorText(error)}`,
    containerRemoved: false,
    artifactDirectoryRemoved: false,
    verifiedAbsent: false,
    destroyedAt: new Date().toISOString(),
    errors: [errorText(error)],
  }));
  labReceipts.push(receipt);
}

export async function exportArtifacts(study: Study, lab: EngineerLab): Promise<ExportedArtifact[]> {
  const { runId, deps, artifactStore } = study;
  const exported: ExportedArtifact[] = [];
  try {
    await deps.labs.freezeLab(lab.labId);
  } catch {
    // A lab that already stopped cannot change its artifacts either.
  }
  for (const summary of [...lab.artifacts.values()].slice(0, DEFAULT_LAB_LIMITS.maxArtifactFiles)) {
    try {
      const artifact = await deps.labs.readArtifact(lab.labId, summary.path);
      const stored = await artifactStore.put({ runId, scope: lab.label, path: artifact.path, content: artifact.content });
      const hostPath = stored.uri;
      const text = artifact.content.subarray(0, 1024).includes(0) ? null : artifact.content.toString("utf8");
      exported.push({
        path: artifact.path,
        sha256: artifact.sha256,
        bytes: artifact.bytes,
        hostPath,
        text: text === null ? null : text.slice(0, 200_000),
      });
    } catch {
      // Removed or oversized artifacts are simply not exported.
    }
  }
  return exported;
}

export function restoreLabs(study: Study, engineers: EngineerRecord[]): void {
  const { config, ctx } = study;
  // After a restart the labs are gone; their records come back from the stage output for the Reviewers.
  for (const item of engineers) {
    if (ctx.labsByAgent.has(item.engineerAgentId)) continue;
    ctx.exports.set(item.engineerAgentId, item.exports);
    ctx.labsByAgent.set(item.engineerAgentId, {
      agentId: item.engineerAgentId,
      label: item.label,
      labId: item.labId ?? "",
      imageId: item.imageId ?? "",
      platform: config.platform.containerPlatform,
      commands: item.commands.map((command) => ({ ...command, stdoutFull: null })),
      artifacts: new Map(item.artifacts.map((artifact) => [artifact.path, artifact])),
      integrity: { workRepo: null, venv: null, adapter: null },
      environment: item.environment,
      official: null,
      edits: [],
      adapter: null,
      dependencyRequest: item.dependencyRequest,
      destroyed: true,
    });
  }
}

/** Empties the writable area but for the named entries, then copies the checkout again. A copied checkout can hold read-only folders. */
export const RESET_WORK = [
  "import os, shutil, sys",
  "work, source, target, keep = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4:]",
  "for name in os.listdir(work):",
  "    path = os.path.join(work, name)",
  "    if name in keep: continue",
  "    if os.path.islink(path) or not os.path.isdir(path):",
  "        os.remove(path)",
  "        continue",
  "    os.chmod(path, 0o755)",
  "    for base, dirs, _ in os.walk(path):",
  "        for item in dirs:",
  "            if not os.path.islink(os.path.join(base, item)): os.chmod(os.path.join(base, item), 0o755)",
  "    shutil.rmtree(path)",
  "if source != '-': shutil.copytree(source, target, symlinks=True)",
].join("\n");

/** Puts a locked lab's writable area back as `setUpLab` left it, so a repeat never sees what an earlier run wrote. */
export async function resetWorkspace(study: Study, lab: EngineerLab, contract: ClaimContract, keep: string[]): Promise<boolean> {
  const at = (path: string): string => `${LAB_LAYOUT.workdir}/${path}`;
  const source = contract.command.cwd === LAB_LAYOUT.workRepo ? at(LAB_LAYOUT.repoDir) : "-";
  const record = await runInLab(
    study.ctx,
    lab,
    orchestratorActor(),
    ["python", "-I", "-S", "-c", RESET_WORK, at(LAB_LAYOUT.scratchDir), source, at(LAB_LAYOUT.workRepo), ".venv", ...keep],
    LAB_LAYOUT.workdir,
    {},
    600,
  );
  if (record.exitCode !== 0) return false;
  if (lab.adapter) {
    await study.deps.labs.writeScratchFile(lab.labId, lab.adapter.path, lab.adapter.content, lab.commands.length + 1);
  }
  return true;
}

/** Copies a lab directory onto another (optionally emptying the target first), as the orchestrator. */
export async function copyInLab(study: Study, lab: EngineerLab, from: string, to: string, clear: boolean): Promise<void> {
  const { ctx } = study;
  await runInLab(
    ctx,
    lab,
    orchestratorActor(),
    [
      "python",
      "-I",
      "-S",
      "-c",
      "import os, shutil, sys\nsrc, dst, clear = sys.argv[1], sys.argv[2], sys.argv[3] == '1'\nos.makedirs(dst, exist_ok=True)\nif clear:\n    for name in os.listdir(dst):\n        path = os.path.join(dst, name)\n        shutil.rmtree(path) if os.path.isdir(path) and not os.path.islink(path) else os.remove(path)\nif src != '-' and os.path.isdir(src):\n    shutil.copytree(src, dst, symlinks=True, dirs_exist_ok=True)",
      from,
      to,
      clear ? "1" : "0",
    ],
    LAB_LAYOUT.workdir,
    {},
    300,
  );
}

/** The artifacts a run wrote, read while the lab is still open (for a measurement taken before the lab closes). */
export async function snapshotArtifacts(study: Study, lab: EngineerLab, run: CommandRecord): Promise<ExportedArtifact[]> {
  const { deps } = study;
  const snapshot: ExportedArtifact[] = [];
  for (const summary of run.artifacts.slice(0, DEFAULT_LAB_LIMITS.maxArtifactFiles)) {
    try {
      const artifact = await deps.labs.readArtifact(lab.labId, summary.path);
      const text = artifact.content.subarray(0, 1024).includes(0) ? null : artifact.content.toString("utf8").slice(0, 200_000);
      snapshot.push({ path: artifact.path, sha256: artifact.sha256, bytes: artifact.bytes, hostPath: "", text });
    } catch {
      // A removed or oversized artifact cannot be read.
    }
  }
  return snapshot;
}

/** The measurement of a lab's last official run, parsed by code from that run's own output and artifacts. */
export async function measureOfficial(
  run: CommandRecord | null,
  contract: ClaimContract,
  exported: ExportedArtifact[],
): Promise<{ official: OfficialRun | null; metric: Awaited<ReturnType<typeof parseMetric>> | null; value: number | null }> {
  const official: OfficialRun | null = run
    ? {
        receiptId: run.receiptId,
        argv: run.argv,
        cwd: run.cwd,
        exitCode: run.exitCode,
        timedOut: run.timedOut,
        startedAt: run.startedAt,
        endedAt: run.endedAt,
        durationMs: run.durationMs,
        stdoutSha256: run.stdoutSha256,
      }
    : null;
  let metric: Awaited<ReturnType<typeof parseMetric>> | null = null;
  let value: number | null = null;
  if (run && run.exitCode === 0 && !run.timedOut) {
    // Only artifacts exactly as the official run wrote them count.
    const producedBy = new Map(run.artifacts.map((item) => [item.path, item.sha256]));
    const artifacts = new Map(exported.filter((item) => producedBy.get(item.path) === item.sha256).map((item) => [item.path, item.text]));
    metric = await parseMetric(contract.metricParser, { stdout: run.stdoutFull ?? "", artifacts });
    if (metric.ok) value = convertUnit(metric.value, metric.unit, contract.metric.unit);
    // A number that cannot be this metric (an accuracy of 7, NaN) is not a measurement.
    const implausible = metric.ok ? (value === null ? null : implausibleValue(value, contract.metric.unit)) : null;
    if (implausible) {
      metric = { ok: false as const, reason: implausible };
      value = null;
    }
  }
  return { official, metric, value };
}
