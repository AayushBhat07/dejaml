import type { AgentOutcome } from "@dejaml/agent-runtime";
import type { ClaimContract } from "@dejaml/contracts";

import { launch, stableAgentId } from "./agents.js";
import { executionContract } from "./blinding.js";
import { isOpenLab } from "./condition.js";
import { type CommandRecord, type EngineerLab, LAB_LAYOUT, type LabImage } from "./context.js";
import { copyInLab, createStudyLab, finishLab, measureOfficial, resetWorkspace, setUpLab, snapshotArtifacts } from "./engineer-lab.js";
import { repeatCount, seededCommand } from "./interval.js";
import { orchestratorActor, runInLab } from "./lab-tools.js";
import { runsLeftToCode } from "./paper-code.js";
import { fetchPrepared } from "./prepared-files.js";
import { type Plan, type Submission, SubmissionSchema } from "./roles.js";
import { errorText, generation } from "./stage-runner.js";
import type { ControlRerun, EngineerRecord, Study } from "./state.js";
import type { RepeatRun } from "./verdict.js";

export async function runEngineer(
  study: Study,
  label: string,
  round: number,
  contract: ClaimContract,
  adapter: Plan["adapter"],
  labImage: LabImage,
): Promise<EngineerRecord> {
  const { runId, config, condition, event, ctx, board } = study;
  const agentId = stableAgentId(runId, "executing", generation(study, "executing"), label, round);
  const lab = await createStudyLab(study, agentId, label, labImage);
  let outcome: AgentOutcome<Submission> | null = null;
  let beforeReplay = null as Awaited<ReturnType<typeof measureOfficial>> | null;
  let replay = null as ControlRerun | null;
  let beforeRepeats = null as Awaited<ReturnType<typeof measureOfficial>> | null;
  let repeats: RepeatRun[] | undefined;
  let repeatsSkipped: string | null = null;
  try {
    await setUpLab(study, lab, contract, adapter);
    const engineer = await launch(study, "lab_engineer", {
      stage: "executing",
      label,
      idSalt: round,
      objective: "Run the approved command for the claim in your lab and report the result.",
      inputs: {
        contract: executionContract(contract),
        planDigest: ctx.planDigest,
        adapter: adapter ? { path: adapter.path, why: adapter.why, differences: adapter.differences } : null,
        layout: LAB_LAYOUT,
        environment: lab.environment,
        datasets: ctx.datasets.map((item) => ({ name: item.identity.name, path: item.labPath, sha256: item.identity.sha256 })),
        limits: { commandTimeoutSeconds: config.commandTimeoutSeconds, cpus: config.resources.cpus, memoryMb: config.resources.memoryMb },
      },
      schema: SubmissionSchema,
    });
    // The orchestrator made the lab under this id before the agent existed; the ids match by construction.
    if (engineer.agentId !== agentId) throw new Error("engineer id mismatch");
    outcome = await engineer.done;
    const last = lab.official;
    // Open lab: code alone runs the Engineer's final setup once more in the same lab, before it closes.
    if (isOpenLab(condition.labMode) && condition.controlRerun && last && last.exitCode === 0 && !last.timedOut && !study.signal.aborted) {
      beforeReplay = await measureOfficial(last, contract, await snapshotArtifacts(study, lab, last));
      replay = await replayFinalSetup(study, lab, label, last, contract);
    }
    // Locked lab: code alone repeats the approved command after a measured run, to measure its run-to-run spread (#12).
    const first = lab.official;
    if (!isOpenLab(condition.labMode) && first && first.exitCode === 0 && !first.timedOut && !study.signal.aborted) {
      const share = config.repeatMaxShare ?? 0.5;
      const { wanted, count } = repeatCount({
        configured: config.repeatRuns ?? 0,
        paperRuns: runsLeftToCode(study),
        seeded: Boolean(study.planOut?.plan?.seed),
        firstRunMs: first.durationMs,
        budgetMs: share * config.resources.timeoutSeconds * 1000,
      });
      if (count < wanted) {
        repeatsSkipped = `the first run took ${Math.round(first.durationMs / 1000)} s, so only ${count} of ${wanted} repeats fit in ${Math.round(share * 100)}% of the lab time limit`;
        event("repeat_runs_skipped", "warning", `${count ? "Fewer repeat runs" : "Repeat runs skipped"} for ${label}: ${repeatsSkipped}`, {
          engineer: label,
          reason: repeatsSkipped,
        });
      }
      if (count > 0) {
        const measuredFirst = await measureOfficial(first, contract, await snapshotArtifacts(study, lab, first));
        if (measuredFirst.value !== null) {
          beforeRepeats = measuredFirst;
          repeats = await runRepeats(study, lab, label, first, contract, count);
          // The engineer's run stays the official one; its outputs were put back after the repeats.
          lab.official = first;
        }
      }
    }
  } finally {
    await finishLab(study, agentId, `${label} finished`);
  }
  const submission = outcome?.status === "completed" ? (outcome.result ?? null) : null;
  const exported = ctx.exports.get(agentId) ?? [];
  const { official, metric, value } = beforeReplay ?? beforeRepeats ?? (await measureOfficial(lab.official, contract, exported));
  if (lab.official && metric) {
    board.post({
      kind: "metric",
      authorAgentId: null,
      authorRole: "system",
      key: agentId,
      payload: {
        value,
        raw: metric.ok ? metric.value : null,
        unit: contract.metric.unit,
        receiptId: lab.official.receiptId,
        source: metric.ok ? metric.source : null,
        problem: metric.ok ? null : metric.reason,
      },
    });
  }
  for (const artifact of exported) {
    board.post({
      kind: "artifact",
      authorAgentId: null,
      authorRole: "system",
      key: agentId,
      payload: { path: artifact.path, sha256: artifact.sha256, bytes: artifact.bytes, engineer: label },
    });
  }
  board.post({
    kind: "submission",
    authorAgentId: agentId,
    authorRole: "lab_engineer",
    key: agentId,
    payload: { engineer: label, agentStatus: outcome?.status ?? "failed", ...(submission ?? {}) },
  });
  event(
    "engineer_finished",
    metric?.ok ? "completed" : "warning",
    // The value itself is published only with the observation lock.
    metric?.ok
      ? `${label} measured ${contract.metric.name} with the approved command`
      : `${label} produced no measurement (${official ? `exit ${String(official.exitCode)}` : (outcome?.status ?? "failed")})`,
    { engineer: label, agentId },
  );
  return {
    engineerAgentId: agentId,
    label,
    agentStatus: outcome?.status ?? "failed",
    agentReason: outcome?.reason ?? null,
    submission,
    official,
    metric,
    value,
    review: null,
    reviewerAgentId: null,
    dependencyRequest: lab.dependencyRequest,
    labId: lab.labId,
    imageId: lab.imageId,
    commands: lab.commands.slice(-60).map(({ stdoutFull: _full, ...command }) => ({
      ...command,
      stdoutTail: command.stdoutTail.slice(-4_000),
      stderrTail: command.stderrTail.slice(-4_000),
    })),
    artifacts: exported.map((item) => ({ path: item.path, sha256: item.sha256, bytes: item.bytes })),
    environment: lab.environment,
    officialStdoutTail: lab.official?.stdoutTail.slice(-8_000) ?? "",
    exports: exported,
    edits: lab.edits,
    replay,
    ...(repeats ? { repeats } : {}),
    ...(repeatsSkipped ? { repeatsSkipped } : {}),
  };
}

/** Open lab: runs the Engineer's final setup once more, by code alone, in the same lab. The Engineer's run stays the official one. */
async function replayFinalSetup(
  study: Study,
  lab: EngineerLab,
  label: string,
  last: CommandRecord,
  contract: ClaimContract,
): Promise<ControlRerun> {
  const { config, event, ctx } = study;
  // The replay overwrites the run's outputs; the Engineer's are put back afterwards for the Reviewer and the export.
  const saved = `${LAB_LAYOUT.workdir}/${LAB_LAYOUT.scratchDir}/.dejaml-before-replay`;
  const artifactsDir = `${LAB_LAYOUT.workdir}/${LAB_LAYOUT.artifactsDir}`;
  const copy = (from: string, to: string, clear: boolean) =>
    runInLab(
      ctx,
      lab,
      orchestratorActor(),
      [
        "python",
        "-I",
        "-S",
        "-c",
        "import os, shutil, sys\nsrc, dst, clear = sys.argv[1], sys.argv[2], sys.argv[3] == '1'\nif clear:\n    for name in os.listdir(dst):\n        path = os.path.join(dst, name)\n        shutil.rmtree(path) if os.path.isdir(path) and not os.path.islink(path) else os.remove(path)\nshutil.copytree(src, dst, symlinks=True, dirs_exist_ok=True)",
        from,
        to,
        clear ? "1" : "0",
      ],
      LAB_LAYOUT.workdir,
      {},
      300,
    );
  await copy(artifactsDir, saved, false);
  const run = await runInLab(
    ctx,
    lab,
    orchestratorActor(),
    last.argv,
    last.cwd,
    {},
    Math.min(config.commandTimeoutSeconds, Math.max(120, contract.expectedRuntimeSeconds * 4)),
    { official: true },
  );
  // The Engineer's run stays the measurement; the replay is recorded beside it.
  lab.official = last;
  const measured = await measureOfficial(run, contract, await snapshotArtifacts(study, lab, run));
  await copy(saved, artifactsDir, true);
  const replay: ControlRerun = {
    status: measured.value === null ? "not_measured" : "measured",
    reason: measured.metric && !measured.metric.ok ? measured.metric.reason : null,
    value: measured.value,
    receiptId: run.receiptId,
    exitCode: run.exitCode,
    stdoutSha256: run.stdoutSha256,
  };
  event(
    "final_setup_replay",
    replay.status === "measured" ? "completed" : "warning",
    `Code alone ran ${label}'s final setup again in the same lab`,
    { engineer: label, ...replay },
  );
  return replay;
}

/**
 * Runs the approved command `count` more times in the same lab, by code alone. Each repeat starts from the
 * prepared state with an empty artifacts directory, and gets its own receipt and parsed metric; with a plan seed, repeat i passes
 * its own seed. The engineer's outputs are put back afterwards.
 */
async function runRepeats(
  study: Study,
  lab: EngineerLab,
  label: string,
  first: CommandRecord,
  contract: ClaimContract,
  count: number,
): Promise<RepeatRun[]> {
  const { config, event, ctx } = study;
  const seed = study.planOut?.plan?.seed ?? null;
  const savedName = ".dejaml-before-repeats";
  const saved = `${LAB_LAYOUT.workdir}/${LAB_LAYOUT.scratchDir}/${savedName}`;
  const artifactsDir = `${LAB_LAYOUT.workdir}/${LAB_LAYOUT.artifactsDir}`;
  const timeout = Math.min(config.commandTimeoutSeconds, Math.max(120, contract.expectedRuntimeSeconds * 4));
  const results: RepeatRun[] = [];
  await copyInLab(study, lab, artifactsDir, saved, true);
  try {
    for (let index = 1; index <= count && !study.signal.aborted; index += 1) {
      const seeded = seededCommand(first.argv, seed, index);
      await copyInLab(study, lab, "-", artifactsDir, true);
      const clean = await resetWorkspace(study, lab, contract, [savedName]);
      const run = await runInLab(ctx, lab, orchestratorActor(), seeded.argv, first.cwd, seeded.env, timeout, { official: true });
      const measured = await measureOfficial(run, contract, await snapshotArtifacts(study, lab, run));
      results.push({
        index,
        seed: seeded.seed,
        receiptId: run.receiptId,
        exitCode: run.exitCode,
        timedOut: run.timedOut,
        durationMs: run.durationMs,
        stdoutSha256: run.stdoutSha256,
        value: measured.value,
        problem:
          measured.value !== null
            ? null
            : !clean
              ? "the lab could not be put back as it was before the first run"
              : run.timedOut
                ? "timed out"
                : run.exitCode !== 0
                  ? `exited with ${String(run.exitCode)}`
                  : measured.metric && !measured.metric.ok
                    ? measured.metric.reason
                    : "not measured",
      });
    }
  } finally {
    await copyInLab(study, lab, saved, artifactsDir, true);
  }
  const measuredCount = results.filter((item) => item.value !== null).length;
  // The values themselves are published with the observation lock.
  event(
    "repeat_runs",
    measuredCount === results.length ? "completed" : "warning",
    `Code alone repeated ${label}'s approved command ${results.length} time(s): ${measuredCount} measured${seed ? ", each with its own seed" : ""}`,
    { engineer: label, runs: results.map(({ value: _value, ...rest }) => rest) },
  );
  return results;
}

/**
 * The control: after every agent has finished, code alone runs the approved
 * command once more on the prepared state, in a fresh lab, and parses the
 * metric. In an open lab this is what the unedited setup gives; in a locked
 * lab it shows whether the run repeats.
 */
export async function runControlRerun(study: Study): Promise<ControlRerun> {
  const { runId, config, event, ctx } = study;
  const skipped = (reason: string): ControlRerun => ({
    status: "skipped",
    reason,
    value: null,
    receiptId: null,
    exitCode: null,
    stdoutSha256: null,
  });
  const contract = ctx.contract;
  const labImage = study.prepOut?.labImage ?? null;
  // Code alone runs the control, with no model calls, so it still runs when the study was cancelled or stopped
  // (by an operator, a cost guard or the time limit): a stopped study keeps its one unedited measurement.
  if (!contract || !labImage || !study.execOut?.engineers.length) return skipped("no approved command was run");
  if (study.prepOut?.failure) return skipped("the lab was never prepared");
  const agentId = `control_${stableAgentId(runId, "control").slice(4)}`;
  try {
    // A study resumed after its labs ran has no prepared files yet.
    if (contract.dataset.source.kind === "workshop" && !ctx.repaired) return skipped("the workshop's files are gone");
    if (
      (study.prepOut?.dependencies && !ctx.prepared && !ctx.repaired) ||
      (contract.dataset.source.kind === "download" && !ctx.datasets.length)
    ) {
      await fetchPrepared(study, contract);
      if (ctx.prepared?.manifestSha256 !== study.prepOut?.dependencies?.manifestSha256)
        return skipped("the packages prepared after a restart are not the ones the study used");
    }
    const lab = await createStudyLab(study, agentId, "control", labImage);
    try {
      await setUpLab(study, lab, contract, study.planOut?.plan?.adapter ?? null, { control: true });
      const [, ...args] = contract.command.argv;
      await runInLab(
        ctx,
        lab,
        orchestratorActor(),
        [`${LAB_LAYOUT.venv}/bin/python`, ...args],
        `${LAB_LAYOUT.workdir}/${contract.command.cwd}`,
        {},
        Math.min(config.commandTimeoutSeconds, Math.max(120, contract.expectedRuntimeSeconds * 4)),
        { official: true },
      );
    } finally {
      await finishLab(study, agentId, "control rerun finished");
    }
    const measured = await measureOfficial(lab.official, contract, ctx.exports.get(agentId) ?? []);
    const result: ControlRerun = {
      status: measured.value === null ? "not_measured" : "measured",
      reason: measured.metric && !measured.metric.ok ? measured.metric.reason : measured.official ? null : "the command did not run",
      value: measured.value,
      receiptId: measured.official?.receiptId ?? null,
      exitCode: measured.official?.exitCode ?? null,
      stdoutSha256: measured.official?.stdoutSha256 ?? null,
    };
    event(
      "control_rerun",
      result.status === "measured" ? "completed" : "warning",
      result.status === "measured"
        ? `Code alone ran the approved command again in a fresh lab: ${contract.metric.name} ${String(result.value)}`
        : `Code alone ran the approved command again in a fresh lab, with no measurement (${result.reason ?? "unknown"})`,
      result,
    );
    return result;
  } catch (error) {
    const result = skipped(`the control rerun failed: ${errorText(error)}`);
    event("control_rerun", "warning", result.reason!, result);
    return result;
  }
}
