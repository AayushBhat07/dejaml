import { basename, join } from "node:path";

import { sha256Hex } from "@dejaml/run-store";

import { launch } from "../agents.js";
import { carriesTargetValue, sealedView, withhold } from "../blinding-session.js";
import { executionClaim } from "../blinding.js";
import { isDefaultCondition } from "../condition.js";
import { checkExcerpt, reconcile } from "../contract.js";
import { comparesCode, paperRuns, paperSettings, toleranceFor } from "../paper-code.js";
import { replanGuidance } from "../replan.js";
import type { Plan } from "../roles.js";
import { errorText } from "../stage-runner.js";
import type { PlanStageOutput, Study } from "../state.js";
import {
  addedLines,
  keptScripts,
  type LiveWorkshop,
  modelFiles,
  type Repair,
  repairSchemaFor,
  type RepairTrial,
  type WorkshopRecord,
} from "../workshop.js";

/** The study is past its ordinary route: planning now happens in the online workshop. */
export function inWorkshop(study: Study): boolean {
  return study.stages
    .transitions(study.runId)
    .some((item) => item.stage === "reconciling" && item.to === "invalidated" && item.reason === "workshop_repair");
}

/**
 * A stopped study gets one workshop when repairs could help: an open paper in
 * the ordinary blind condition, with a usable claim and repository, and nothing
 * measured yet. Reviewed targets and research conditions keep the sealed lab only.
 */
export function canOpenWorkshop(study: Study): boolean {
  const { deps, target, condition, runId, blinding, ctx } = study;
  const claim = study.paperOut?.result?.claim;
  return (
    Boolean(deps.workshop) &&
    !target &&
    isDefaultCondition(condition) &&
    !study.infrastructureFailure &&
    study.stopReasons.length + study.policyViolations.length > 0 &&
    Boolean(claim && study.repoOut?.repository && ctx.projection) &&
    // No repair in a sandbox can mend a claim that is not on its page.
    checkExcerpt(claim!, ctx.paper.pages) === null &&
    !blinding.find(runId, "observation_locked") &&
    !inWorkshop(study)
  );
}

/** Clears the ordinary route's stop and sends the study back to planning, now in the workshop. */
export function enterWorkshop(study: Study): void {
  const { runId, stages, board, event, ctx, stopReasons, policyViolations } = study;
  const blockers = [...policyViolations, ...stopReasons];
  board.post({
    kind: "note",
    authorAgentId: null,
    authorRole: "system",
    payload: withhold(study, { replan: "workshop_repair", guidance: blockers.join("; ").slice(0, 2_000), evidence: { blockers } }),
  });
  stages.invalidate(runId, "reconciling", "workshop_repair");
  stopReasons.length = 0;
  policyViolations.length = 0;
  ctx.contract = null;
  ctx.planDigest = null;
  study.policyOut = null;
  study.prepOut = null;
  study.execOut = null;
  event("replan", "warning", "The ordinary route could not run this paper; trying to repair it in an online workshop", {
    reason: "workshop_repair",
  });
}

/** Why the ordinary route stopped, read from the board so that a restart keeps it. */
function blockersOf(study: Study): string[] {
  return study.board
    .list(["note"])
    .filter((entry) => entry.authorRole === "system" && entry.payload.replan === "workshop_repair")
    .map((entry) => String(entry.payload.guidance));
}

function emptyRecord(study: Study, live: LiveWorkshop | null, reasons: string[]): WorkshopRecord {
  return {
    outcome: "refused",
    reasons,
    blockers: blockersOf(study),
    python: live?.session.python() ?? null,
    commands: live?.commands ?? 0,
    trials: live?.trials ?? 0,
    summary: null,
    changes: [],
    dataSources: [],
    runsInCommand: 1,
    files: [],
    diff: "",
    diffSha256: null,
    scripts: withhold(study, keptScripts(live?.scripts ?? [])),
    data: null,
    modelFiles: [],
    packages: [],
    repositorySha256: null,
    environmentSha256: null,
    sites: [],
    cleanupVerified: false,
  };
}

function recordOf(study: Study, live: LiveWorkshop, repair: Repair, trial: RepairTrial): WorkshopRecord {
  const { repository, data, environment } = trial.inspection;
  return withhold(study, {
    ...emptyRecord(study, live, []),
    outcome: "frozen",
    python: trial.python,
    summary: repair.summary,
    changes: repair.changes,
    dataSources: repair.dataSources,
    runsInCommand: repair.runsInCommand,
    files: repository.changes.map(({ path, change, bytes, sha256 }) => ({ path, change, bytes, sha256 })),
    diff: repository.diff,
    diffSha256: sha256Hex(repository.diff),
    data: { ...data, files: data.files.map(({ path, bytes, sha256 }) => ({ path, bytes, sha256 })) },
    modelFiles: modelFiles(trial.inspection),
    packages: environment.packages.map(({ name, version, recordSha256 }) => ({ name, version, recordSha256 })),
    repositorySha256: repository.sha256,
    environmentSha256: environment.sha256,
  });
}

/** The approved-command plan a frozen workshop stands for; the command and parser are the trial's, not the agent's retelling. */
export function repairedPlan(repair: Repair, trial: RepairTrial): Plan {
  const { repository, data, environment } = trial.inspection;
  return {
    status: "ready",
    summary: repair.summary,
    blockedReason: null,
    entrypoint: repair.entrypoint!,
    command: { argv: ["python", trial.script, ...trial.args], cwd: "work/repo" },
    python: trial.python,
    requirements: environment.packages.map((item) => `${item.name}==${item.version}`),
    compatibilityConstraints: [],
    dataset: {
      name: repair.datasetName,
      source: {
        kind: "workshop",
        repositorySha256: repository.sha256,
        dataSha256: data.sha256,
        environmentSha256: environment.sha256!,
        diffSha256: sha256Hex(repository.diff),
      },
    },
    metricParser: trial.metricParser,
    expectedRuntimeSeconds: Math.max(1, Math.ceil(trial.durationMs / 1000)),
    stopConditions: ["the command exits non-zero"],
    adapter:
      trial.adapter && repair.adapter
        ? { path: `work/adapter/${trial.adapter.name}`, content: trial.adapter.content, ...repair.adapter }
        : null,
    risks: repair.risks,
    seed: repair.seed,
  };
}

/** Plans by repairing: opens the sandbox, lets one agent work in it, then checks and freezes what it leaves. */
export async function planInWorkshop(study: Study): Promise<PlanStageOutput> {
  const { runId, deps, config, ctx, event, board, workDir, stages } = study;
  const port = deps.workshop!;
  const claim = study.paperOut!.result!.claim!;
  const repository = study.repoOut!.repository!;
  const attempt = stages.stage(runId, "reconciling").attempt;
  const stopped = (agentId: string, status: string, record: WorkshopRecord): PlanStageOutput => ({
    agentId,
    status,
    reason: record.reasons.join("; ") || null,
    plan: null,
    contract: null,
    reconcileErrors: record.reasons,
    workshop: record,
  });
  const before = study.planOut?.workshop?.outcome === "frozen" ? study.planOut : null;
  const asked = replanGuidance(study)
    .filter((item) => item.reason !== "workshop_repair")
    .at(-1);
  const frozen = ctx.repaired;
  const resume =
    before?.plan && frozen
      ? {
          repositoryDir: frozen.repositoryDir,
          dataDir: frozen.dataDir,
          environmentDir: frozen.environmentDir,
          python: before.plan.python,
          adapter: before.plan.adapter ? { name: basename(before.plan.adapter.path), content: before.plan.adapter.content } : null,
        }
      : null;
  // The frozen files move into the new sandbox, so nothing may use them from here on.
  ctx.repaired = null;
  const measured = (study.execOut?.engineers ?? []).map((item) => item.value);
  const earlier = before?.workshop && asked ? { earlier: { reason: String(asked.guidance), measured, record: before.workshop } } : {};
  let session;
  try {
    session = await port.open({
      runId,
      platform: config.platform.containerPlatform,
      repositoryDir: ctx.projection!.dir,
      resume,
      signal: study.signal,
    });
  } catch (error) {
    if (study.signal.aborted) throw error;
    const reason = `the online workshop could not start: ${errorText(error)}`;
    event("workshop_refused", "warning", reason, {});
    return stopped("", "failed", { ...emptyRecord(study, null, [reason]), ...earlier });
  }
  const live: LiveWorkshop = { session, trial: null, commands: 0, trials: 0, scripts: resume ? [...before!.workshop!.scripts] : [] };
  ctx.workshop = live;
  let output: PlanStageOutput;
  try {
    event("workshop_opened", "started", "Online workshop open: a throwaway sandbox that reaches only the listed sites", {
      allowedHosts: port.allowedHosts,
      attempt,
    });
    const handle = await launch(study, "reproduction_planner", {
      stage: "reconciling",
      label: "workshop",
      idSalt: `workshop:${attempt}`,
      workshop: port,
      objective: "Repair the paper's code in the online workshop until its own command measures the claim's metric offline.",
      inputs: {
        resultKind: "workshop",
        claim: executionClaim(claim, sealedView(study)),
        repository,
        blockers: blockersOf(study),
        // The workshop has to find the data, so it gets every fact the paper states about it.
        ...(comparesCode(study) ? { paperSettings: withhold(study, paperSettings(claim)), paperRuns: paperRuns(study) } : {}),
        ...(resume
          ? {
              previousAttempt: withhold(study, {
                reason: asked?.guidance ?? null,
                evidence: asked?.evidence ?? null,
                command: before!.plan!.command.argv,
                metricParser: before!.plan!.metricParser,
                entrypoint: before!.plan!.entrypoint,
                changes: before!.workshop!.changes,
                adapter: before!.plan!.adapter
                  ? { path: before!.plan!.adapter.path, why: before!.plan!.adapter.why, differences: before!.plan!.adapter.differences }
                  : null,
              }),
            }
          : {}),
        allowedHosts: port.allowedHosts,
        lab: {
          platform: config.platform.containerPlatform,
          accelerator: "CPU only",
          pythonVersions: ["3.10", "3.11", "3.12", "3.13"],
          cpus: config.resources.cpus,
          memoryMb: config.resources.memoryMb,
          commandTimeoutSeconds: config.commandTimeoutSeconds,
        },
      },
      schema: repairSchemaFor(live),
    });
    const outcome = await handle.done;
    const repair = outcome.status === "completed" ? (outcome.result ?? null) : null;
    const trial = live.trial;
    if (!repair || repair.status === "blocked" || !trial) {
      const why = repair
        ? `the paper could not be repaired within the rules: ${withhold(study, repair.blockedReason ?? repair.summary)}`
        : `the workshop ended without a working repair (${outcome.status}${outcome.reason ? `: ${outcome.reason}` : ""})`;
      output = stopped(handle.agentId, outcome.status, {
        ...emptyRecord(study, live, [why]),
        outcome: "blocked",
        summary: repair ? withhold(study, repair.summary) : null,
      });
    } else {
      const plan = repairedPlan(repair, trial);
      const record = recordOf(study, live, repair, trial);
      const reasons: string[] = [];
      // Neutral wording: the refusal must not tell anyone what the sealed value is.
      if (
        carriesTargetValue(
          study,
          [JSON.stringify(repair), addedLines(trial.inspection.repository.diff), trial.adapter?.content ?? ""].join("\n"),
        )
      )
        reasons.push("the repair contains a value it must not contain");
      const reconciled = reconcile({
        claim,
        plan,
        repository,
        platform: config.platform,
        pages: ctx.paper.pages,
        tolerance: toleranceFor(claim).value,
      });
      if (!reconciled.ok) reasons.push(...reconciled.reasons);
      if (reasons.length || !reconciled.ok) {
        output = stopped(handle.agentId, outcome.status, { ...record, outcome: "refused", reasons });
      } else {
        ctx.repaired = {
          ...(await session.freeze(join(workDir, "workshop"))),
          hasData: trial.inspection.data.fileCount > 0,
        };
        board.post({ kind: "plan", authorAgentId: handle.agentId, authorRole: "reproduction_planner", payload: withhold(study, repair) });
        output = {
          agentId: handle.agentId,
          status: outcome.status,
          reason: outcome.reason,
          plan,
          contract: reconciled.contract,
          reconcileErrors: [],
          workshop: record,
        };
      }
    }
    Object.assign(output.workshop!, { sites: await session.sites().catch(() => []), ...earlier });
  } finally {
    ctx.workshop = null;
    const cleanup = await session.close();
    if (!cleanup.verifiedAbsent)
      study.event("workshop_refused", "warning", "The workshop's containers could not be verified as removed", {});
    study.workshopClean = cleanup.verifiedAbsent && cleanup.tempRemoved;
  }
  const record = output.workshop!;
  record.cleanupVerified = study.workshopClean;
  if (record.outcome === "frozen") {
    event(
      "workshop_frozen",
      "completed",
      `Workshop closed and frozen: ${record.files.length} changed file(s), ${record.packages.length} packages, ${record.data?.fileCount ?? 0} data file(s)`,
      {
        repositorySha256: record.repositorySha256,
        dataSha256: record.data?.sha256 ?? null,
        environmentSha256: record.environmentSha256,
        packages: record.packages.length,
        dataFiles: record.data?.fileCount ?? 0,
        diffSha256: record.diffSha256,
        sites: record.sites,
      },
    );
  } else {
    event("workshop_refused", "warning", `The workshop produced nothing to run: ${record.reasons[0] ?? "no repair"}`, {
      outcome: record.outcome,
      sites: record.sites,
    });
  }
  return output;
}

const DIFF_PART = 10_000;

/** Text in parts an agent can read whole; always at least one. */
function partsOf(text: string): string[] {
  return Array.from({ length: Math.max(1, Math.ceil(text.length / DIFF_PART)) }, (_, index) =>
    text.slice(index * DIFF_PART, (index + 1) * DIFF_PART),
  );
}

function scriptsText(record: WorkshopRecord): string {
  return record.scripts
    .map((item, index) => `### ${index + 1}. ${item.purpose} (exit ${String(item.exitCode)})\n${item.script}`)
    .join("\n\n");
}

/** Puts the frozen repair on the board for the Lab Engineer and the blind Reviewer: its diff and the scripts it ran. */
export function postRepair(study: Study, record: WorkshopRecord): void {
  const post = (name: "diff" | "scripts", text: string, why: string, empty: string): void =>
    partsOf(text).forEach((part, index, all) =>
      study.board.post({
        kind: "adapter_record",
        authorAgentId: null,
        authorRole: "system",
        key: `workshop-${name}-${index + 1}`,
        payload: { path: `workshop ${name}, part ${index + 1} of ${all.length}`, why, [name]: part || empty },
      }),
    );
  post(
    "diff",
    record.diff,
    "Every text change the online workshop made to the pinned checkout, found by code",
    "(no text file was changed)",
  );
  post("scripts", scriptsText(record), "Every script the online workshop ran, in order, kept by code", "(no script was run)");
}

/** The repair as the contract entry shows it: everything but the diff and the scripts. */
export function repairView(record: WorkshopRecord): Record<string, unknown> {
  const {
    diff: _diff,
    scripts: _scripts,
    packages,
    files,
    data,
    reasons: _reasons,
    blockers: _blockers,
    summary: _summary,
    // The Reviewer judges this run alone.
    earlier: _earlier,
    ...rest
  } = record;
  return {
    ...rest,
    files: files.slice(0, 80),
    data: data ? { ...data, files: data.files.slice(0, 40) } : null,
    packages: packages.map((item) => `${item.name}==${item.version}`),
    diffKeys: partsOf(record.diff).map((_, index) => `workshop-diff-${index + 1}`),
    scriptKeys: partsOf(scriptsText(record)).map((_, index) => `workshop-scripts-${index + 1}`),
  };
}
