import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp } from "node:fs/promises";
import { join } from "node:path";

import { BoundedAgentRuntime, EvidenceBoard } from "@dejaml/agent-runtime";
import { acquireGithubRepository } from "@dejaml/repository-intake";

import { launch, resultSchemaFor } from "./agents.js";
import { agentsStarted, loadSealed, recordFinalStatus, seal } from "./blinding-session.js";
import { findSealed } from "./blinding.js";
import { canTryNextClaim, tryNextClaim } from "./claims.js";
import { LocalArtifactStore } from "../boundaries.js";
import { cleanUpStudy } from "./cleanup.js";
import { DEFAULT_CONDITION } from "./condition.js";
import { runSideTests, willSideTest } from "./side-tests.js";
import type { StudyContext } from "./context.js";
import { finishLab } from "./engineer-lab.js";
import { runControlRerun } from "./engineer-run.js";
import { type MultiAgentResult, studyResult } from "./report.js";
import { advance, errorText, StudyCancelled } from "./stage-runner.js";
import { analyse, ensureRepository } from "./stages/analyse.js";
import { concludeStudy, decide } from "./stages/decide.js";
import { execute } from "./stages/execute.js";
import { makePlan } from "./stages/plan.js";
import { prepare } from "./stages/prepare.js";
import { review } from "./stages/review.js";
import { canOpenWorkshop, enterWorkshop } from "./stages/workshop.js";
import { saveWorkingCopy } from "./working-copy.js";
import type { MultiAgentDependencies, Study, StudyConclusion, StudyInput } from "./state.js";
import { buildStudyTools } from "./tools.js";
import { runStatusFor, terminalStageFor } from "./verdict.js";

/** Sets up a study: its private directory, cancellation, what the agents' tools see, and the bounded agent runtime. */
async function openStudy(input: StudyInput, deps: MultiAgentDependencies, signal: AbortSignal): Promise<Study> {
  const { runId } = input;
  const { store, config } = deps;
  const target = input.target ?? null;
  const condition = input.condition ?? DEFAULT_CONDITION;
  await mkdir(deps.workRoot, { recursive: true, mode: 0o700 });
  const workDir = await mkdtemp(join(deps.workRoot, "study-"));
  // Lab users read the checkout and datasets through read-only mounts.
  await chmod(workDir, 0o711);
  const event: Study["event"] = (type, status, summary, payload = {}) => {
    store.appendEvent({ runId, actor: "system", type, status, summary, evidence: [], publicPayload: payload });
  };
  const board = new EvidenceBoard(store.ledger, runId);
  const ctx: StudyContext = {
    runId,
    paper: input.paper,
    candidates: input.candidates,
    store,
    labs: deps.labs,
    dependencies: deps.dependencies,
    board,
    config,
    workDir,
    acquire: deps.acquire ?? acquireGithubRepository,
    repository: null,
    // A reviewed target pins the repository to its reviewed commit from the first acquisition.
    pinnedCommit: target?.repository.commitSha ?? null,
    projection: null,
    sealedForScan: null,
    condition,
    contract: null,
    planDigest: null,
    prepared: null,
    datasets: [],
    workshop: null,
    repaired: null,
    labsByAgent: new Map(),
    exports: new Map(),
    launch: (role, options) => launch(study, role, options),
    finishLab: (agentId, reason) => finishLab(study, agentId, reason),
    event,
  };
  const tape = deps.tape?.(runId);
  const runtime = new BoundedAgentRuntime({
    store,
    ...(tape ? { tape } : {}),
    provider: () => deps.chatProvider,
    tools: (agent) => buildStudyTools(ctx, agent),
    resultSchema: resultSchemaFor,
    // Before the reveal, no request of any agent but the Paper Analyst may carry the sealed value,
    // unless the study's condition shows that value to the agents on purpose.
    requestGuard: (agent, text) => {
      // The Planner that writes side tests starts after the reveal and stays blind (6.16).
      const revealed = study.revealed && agent.role !== "reproduction_planner";
      if (agent.role === "paper_analyst" || revealed || !ctx.sealedForScan || study.shown?.kind === "true") return null;
      return findSealed(ctx.sealedForScan, text) ? "it carries the sealed paper value" : null;
    },
  });
  const study: Study = {
    runId,
    input,
    deps,
    store,
    config,
    stages: store.stages,
    blinding: store.blinding,
    board,
    runtime,
    tape,
    owner: deps.owner ?? `orchestrator_${randomUUID().replaceAll("-", "").slice(0, 12)}`,
    provider: config.provider,
    planRevision: config.planRevision === true,
    target,
    condition,
    event,
    signal,
    workDir,
    artifactStore: deps.artifacts ?? new LocalArtifactStore(join(deps.workRoot, "exports")),
    ctx,
    labReceipts: [],
    blindingErrors: [],
    stopReasons: [],
    policyViolations: [],
    infrastructureFailure: null,
    checkpointCount: 0,
    workshopClean: true,
    revealed: null,
    shown: null,
    shownSalt: "",
    startedAt: Date.now(),
    claims: [],
    paperOut: null,
    repoOut: null,
    planOut: null,
    policyOut: null,
    prepOut: null,
    execOut: null,
    reviewOut: null,
  };
  return study;
}

/**
 * Reads the paper and the repository, then runs the ordinary rounds and, if they stop an open paper, one in the online
 * workshop. When neither starts an official run, the same begins again with the paper's next claim.
 */
async function investigate(study: Study): Promise<void> {
  const { ctx, stopReasons } = study;
  await analyse(study);
  const { paperOut, repoOut } = study;
  if (repoOut?.repository && !ctx.repository) await ensureRepository(study, repoOut.repository.url, repoOut.repository.commitSha);
  if (!paperOut?.result?.claim || paperOut.result.status !== "ready") {
    stopReasons.push(
      paperOut?.result
        ? `no testable claim: ${paperOut.result.reasons.join("; ") || paperOut.result.summary}`
        : `the Paper Analyst did not finish (${paperOut?.status ?? "unknown"})`,
    );
    return;
  }
  if (!repoOut?.repository) {
    stopReasons.push(
      repoOut?.result
        ? `the repository was not acquired: ${repoOut.result.summary}`
        : `the Repository Analyst did not finish (${repoOut?.status ?? "unknown"})`,
    );
    return;
  }
  for (;;) {
    await runRounds(study);
    if (canOpenWorkshop(study)) {
      enterWorkshop(study);
      await runRounds(study);
    }
    if (!canTryNextClaim(study)) return;
    await tryNextClaim(study);
  }
}

/** Plans, prepares, executes and reviews, again for each re-plan, until a round is reviewed or stops. */
async function runRounds(study: Study): Promise<void> {
  for (let round = 0; round <= study.config.maxReplans; round += 1) {
    const planned = await makePlan(study);
    if (planned === "replan") continue;
    if (planned === "stop") return;
    const prepared = await prepare(study);
    if (prepared === "replan") continue;
    if (prepared === "stop") return;
    const executed = await execute(study);
    if (executed === "replan") continue;
    if (executed === "stop") return;
    if ((await review(study, executed)) === "replan") continue;
    return;
  }
}

/** Ends the study state machine and the run, once. */
function finishRun(study: Study, { decision, finalStatus }: StudyConclusion): void {
  const { runId, store, stages, event } = study;
  if (!stages.state(runId)?.terminal) stages.finish(runId, terminalStageFor(finalStatus), finalStatus);
  if (!store.isTerminal(runId)) {
    const target = runStatusFor(finalStatus);
    if (target === "completed" || target === "inconclusive") {
      const current = store.getRun(runId).status;
      if (target === "completed" || current === "preparing_lab" || current === "running") advance(study, "comparing");
    }
    store.transitionRun(runId, target);
  }
  event("study_result", finalStatus === "reproduced" ? "completed" : "warning", `Result: ${finalStatus.replaceAll("_", " ")}`, {
    status: finalStatus,
    reasons: decision.reasons,
  });
}

/**
 * A reproduction study as a persisted, deterministic state machine. Code owns
 * every transition; separate agents do the work inside stages:
 *
 *   ingesting → (analyzing_paper ‖ analyzing_repository) → reconciling (Planner)
 *   → policy_review (code) → preparing (code) → executing (Lab Engineers,
 *   Debuggers on request) → reviewing (Independent Reviewers) → deciding
 *   (code, then the Supervisor may only lower the status).
 *
 * The Supervisor answers at checkpoints (continue, one typed re-plan, or
 * stop); it cannot skip policy, create a lab, or raise a verdict. Completed
 * stages are never rerun without a typed invalidation, so a restart resumes
 * where the study stopped.
 */
export async function runMultiAgentStudy(input: StudyInput, deps: MultiAgentDependencies): Promise<MultiAgentResult> {
  const { runId } = input;
  const { config } = deps;
  const { stages } = deps.store;
  if (!stages.state(runId)) {
    stages.begin(runId, {
      // Everything a restarted service needs to resume: the extracted paper, the candidates, the provider, the platform. Never a key.
      paperDocument: input.paper,
      candidates: input.candidates,
      provider: config.provider,
      platform: config.platform,
      reviewedTarget: input.target ?? null,
      condition: input.condition ?? DEFAULT_CONDITION,
    });
  }
  const resumed = stages.stages(runId).some((record) => record.attempt > 0);

  const controller = new AbortController();
  const study = await openStudy(input, deps, controller.signal);
  const { ctx, runtime, target, event } = study;
  const onAbort = (): void => controller.abort(input.signal.reason);
  input.signal.addEventListener("abort", onAbort, { once: true });
  if (input.signal.aborted) onAbort();
  const deadline = setTimeout(() => controller.abort(new Error("study time limit reached")), config.maxStudyMs);
  const stopAgents = (): void => {
    for (const agentId of runtime.liveAgents()) void runtime.cancelAgent(agentId);
    for (const lab of ctx.labsByAgent.values()) if (!lab.destroyed) void deps.labs.cancelLab(lab.labId).catch(() => undefined);
  };
  controller.signal.addEventListener("abort", stopAgents, { once: true });

  let conclusion = null as StudyConclusion | null;
  try {
    event(
      "study_team",
      "started",
      resumed ? "Resuming the study from its saved stages" : "Independent agents will run the study, stage by stage",
      {
        runtime: "native autonomous agent runtime",
        provider: config.provider.id,
        model: config.provider.model,
        platform: config.platform.containerPlatform,
        resumed,
      },
    );
    if (target) {
      // A reviewed target is sealed before any agent starts; only its commitment is public.
      seal(study, {
        caseId: target.caseId,
        caseVersion: target.version,
        paperSha256: input.paper.file.sha256,
        claimLocator: { page: target.claim.page, location: target.claim.location },
        metric: target.claim.metric,
        reportedValue: target.claim.reportedValue,
        tolerance: target.tolerance,
      });
      agentsStarted(study);
    } else {
      loadSealed(study);
    }
    await investigate(study);
    if (!study.infrastructureFailure) conclusion = await concludeStudy(study);
  } catch (error) {
    if (!(error instanceof StudyCancelled) && !study.signal.aborted) study.infrastructureFailure = errorText(error);
  }
  const cancelled = input.signal.aborted || (study.signal.aborted && !study.infrastructureFailure);
  if (cancelled || study.infrastructureFailure || !conclusion) {
    if (study.signal.aborted && !input.signal.aborted && !study.infrastructureFailure)
      study.infrastructureFailure = errorText(study.signal.reason);
    const decision = decide(study, input.signal.aborted);
    conclusion = { decision, finalStatus: decision.status, supervisor: conclusion?.supervisor ?? null };
  }
  recordFinalStatus(study, conclusion);
  const controlRerun = study.condition.controlRerun ? await runControlRerun(study) : null;
  // The result is recorded by now; side tests only add to the report. They follow the computed status: the Supervisor
  // may lower "not reproduced" to inconclusive because the code differs from the paper, the case they exist for.
  const sideTests = willSideTest(study, conclusion.decision.status) ? await runSideTests(study) : null;

  clearTimeout(deadline);
  input.signal.removeEventListener("abort", onAbort);
  controller.signal.removeEventListener("abort", stopAgents);
  if (!cancelled) await saveWorkingCopy(study, conclusion);
  const cleanup = await cleanUpStudy(study);
  finishRun(study, conclusion);
  return studyResult(study, conclusion, controlRerun, cleanup, sideTests);
}
