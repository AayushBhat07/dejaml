import { createHash } from "node:crypto";

import { type AgentRole, type ReplayReport, ROLE_LABELS } from "@dejaml/agent-runtime";
import type { Assessment, Attempt, ClaimContract, Metric, ResultStatus } from "@dejaml/contracts";
import type { CleanupReceipt } from "@dejaml/lab-manager";
import type { BlindingRecord, StageRecord } from "@dejaml/run-store";

import { type Comparison, type ExecutionContract, executionContract, type SealedTarget } from "./blinding.js";
import type { ShownTarget, StudyCondition } from "./condition.js";
import type { AcquiredDataset, LabImage, OfficialEdits, PreparedDependencies } from "./context.js";
import type { Submission } from "./roles.js";
import type { ControlRerun, EarlierEdits, Study, StudyConclusion } from "./state.js";
import { publicTargetSummary } from "./targets.js";
import { type ClaimReport, claimReports } from "./claims.js";
import { type SettingCheck, toleranceFor } from "./paper-code.js";
import { withhold } from "./blinding-session.js";
import type { WorkshopRecord } from "./workshop.js";
import type { SideTests } from "./side-tests.js";
import { type EngineerOutcome, runValues, type StatusDecision } from "./verdict.js";

export type AgentSummary = {
  agentId: string;
  role: AgentRole;
  roleLabel: string;
  label: string | null;
  parentId: string | null;
  status: string;
  reason: string | null;
  provider: string;
  model: string;
  grants: string[];
  usage: Record<string, number | null>;
  createdAt: string;
  finishedAt: string | null;
};

export type MultiAgentReport = {
  runtime: "native autonomous agent runtime";
  provider: { id: string; model: string };
  agents: AgentSummary[];
  stages: Array<Pick<StageRecord, "stage" | "status" | "attempt" | "retryReason" | "error" | "startedAt" | "endedAt">>;
  transitions: Array<{ stage: string; from: string; to: string; attempt: number; reason: string | null; at: string }>;
  board: Array<{
    id: string;
    kind: string;
    key: string | null;
    author: string;
    authorAgentId: string | null;
    createdAt: string;
    payload: Record<string, unknown>;
  }>;
  receipts: Array<{
    id: string;
    agentId: string;
    tool: string;
    status: string;
    summary: string | null;
    inputSha256: string;
    outputSha256: string | null;
    startedAt: string;
    finishedAt: string | null;
  }>;
  messages: Array<{ from: string | null; to: string; at: string }>;
  paper: { name: string; sha256: string; pages: number };
  /** The reviewed claim target the study investigated (public view), or null when the agents chose the claim. */
  reviewedTarget: Record<string, unknown> | null;
  repository: Record<string, unknown> | null;
  /** The full contract once the target is revealed (or in the audit report); the execution view before. */
  contract: ClaimContract | ExecutionContract | null;
  /** The commitments, their order, and the reveal proof. */
  blinding: BlindingReport;
  planDigest: string | null;
  adapter: { path: string; sha256: string; why: string; source: string; differences: string[] } | null;
  /** What the online workshop changed, downloaded and reached, when the study needed one (6.14). */
  workshop: WorkshopRecord | null;
  /** Every claim the study named, in rank order, with why it could not run; null when there was only one (6.21). */
  claims: ClaimReport[] | null;
  /** The paper's settings next to the code, compared before anything ran; null when the study does not compare them (6.16). */
  settings: SettingCheck[] | null;
  /** Reruns with one listed difference changed each, after a result that was not reproduced; they never change it (6.16). */
  sideTests: SideTests | null;
  policy: { outcome: string; violations: string[]; warnings: string[] } | null;
  platform: { containerPlatform: string; python: string; accelerator: string; packageIndex: string };
  labImage: LabImage | null;
  dependencies: Omit<PreparedDependencies, "wheelhouseDir"> | null;
  datasets: Array<AcquiredDataset["identity"]>;
  engineers: Array<
    Omit<EngineerOutcome, "submission"> & {
      submission: Submission | null;
      artifacts: Array<{ path: string; sha256: string; bytes: number }>;
      edits?: OfficialEdits[];
      replay?: ControlRerun | null;
    }
  >;
  /** Open lab only: the edits behind official runs of execution rounds that a re-plan replaced (`engineers` holds the last round). */
  earlierEdits?: EarlierEdits;
  /**
   * The research condition (see ./condition.ts). `shown` is the number the
   * agents were told, published only after the reveal; `controlRerun` is the
   * approved command run once more by code alone, after the agents finished.
   */
  condition: {
    targetVisibility: StudyCondition["targetVisibility"];
    labMode: StudyCondition["labMode"];
    shown: { value: number; kind: ShownTarget["kind"]; direction: ShownTarget["direction"] } | null;
    controlRerun: ControlRerun | null;
    /** Plan revision mode (absolute lab paths, strict output paths, one re-plan after a refusal); false is the published protocol. */
    planRevision: boolean;
  };
  result: {
    status: ResultStatus;
    computedStatus: ResultStatus;
    supervisor: { proposedStatus: ResultStatus; rationale: string; applied: boolean } | null;
    reasons: string[];
    paperValue: number | null;
    observedValue: number | null;
    absoluteDifference: number | null;
    tolerance: number | null;
    /** Whose tolerance it is and why, once revealed (open studies). */
    toleranceNote: string | null;
    /**
     * The representative engineer's runs (#12): the official run, then each measured repeat. Published only
     * after the observation is locked, like `observedValue`. With one run the interval is 0.
     */
    observedValues: number[];
    /** Repeats of the representative engineer's run that measured nothing. */
    failedRepeats?: number;
    observedMean: number | null;
    observedStd: number | null;
    intervalHalfWidth: number | null;
  };
  usage: {
    inputTokens: number;
    outputTokens: number;
    /** Input tokens served from the provider's prompt cache, apart from `inputTokens`. */
    cacheReadTokens: number;
    /** The cost of every priced agent; null only when no agent's model has a price. */
    costUsd: number | null;
    /** Agents whose model has no price (`label or role (model)`); their tokens are counted but not their cost. */
    unpricedAgents: string[];
    providerAttempts: number;
    toolCalls: number;
  };
  /** How long the study took (#16). */
  timing: StudyTiming;
  cleanup: {
    labs: CleanupReceipt[];
    dependenciesRemoved: boolean;
    datasetsRemoved: boolean;
    workDirRemoved: boolean;
    leftoverContainers: string[];
    leftoverNetworks: string[];
    liveAgents: string[];
    verified: boolean;
  };
  /** Replay only: how this run compared with the recorded one (sub-phase 6.9). */
  replay?: ReplayReport;
};

export type StudyTiming = {
  /** From the run's creation to the final status. */
  wallMs: number;
  /** Each work stage's own time (start to end); a skipped stage is 0. A stage that ran more than once shows its last attempt. */
  stageMs: Record<string, number>;
  /** Every lab command's duration, summed: official runs, repeats, control reruns and exploration. */
  labMs: number;
  /** Official runs only (the engineers' runs, their repeats and any control rerun). */
  officialRunMs: number;
  /** Dependency and dataset preparation (the preparing stage). */
  prepMs: number;
};

export type BlindingReport = {
  /** True when no paper value appears in this report (the target was never revealed). */
  sealed: boolean;
  revealed: boolean;
  commitment: string | null;
  sealedAt: string | null;
  /** Every recorded phase in order, with its commitment and public facts. */
  records: Array<Pick<BlindingRecord, "sequence" | "phase" | "round" | "commitment" | "record" | "at">>;
  /** The execution projection the agents and labs saw. */
  projection: {
    sha256: string;
    originalManifestSha256: string | null;
    notebooksStripped: Array<{ path: string; outputsRemoved: number }>;
    documentsWithheld: number;
    staticFindings: number;
  } | null;
  /** After the reveal only: the sealed payload (with its nonce) and the verification. */
  reveal: { canonical: string; recomputedCommitment: string; verified: boolean; observationVerified: boolean } | null;
  comparison: (Comparison & { blindVerdicts: string[] }) | null;
  /** In an audit report of a study that never revealed: the sealed payload, for an administrator. */
  sealedPayload: string | null;
  errors: string[];
};

export type MultiAgentResult = {
  /** Public report: no paper value, tolerance, or nonce unless the target was revealed. */
  report: MultiAgentReport;
  /** Administrator audit report: everything, including a sealed payload that was never revealed. */
  auditReport: MultiAgentReport;
  repository: { url: string; commitSha: string } | null;
  metric: Metric | null;
  assessment: Assessment | null;
  attempt: Attempt | null;
  stdout: string;
  imageId: string | null;
  failure: string | null;
  cancelled: boolean;
};

function attemptFor(study: Study, outcome: EngineerOutcome): Attempt {
  const { runId } = study;
  const official = outcome.official!;
  const artifacts = study.execOut?.engineers.find((item) => item.engineerAgentId === outcome.engineerAgentId)?.artifacts ?? [];
  return {
    id: `${runId}:${outcome.label}:${official.receiptId}`,
    runId,
    number: 1,
    label: "baseline",
    command: { executable: "python", args: official.argv.slice(1), cwd: official.cwd, env: {} },
    changes: [
      ...(study.planOut?.plan?.adapter ? [`adapter ${study.planOut.plan.adapter.path}`] : []),
      ...(study.planOut?.workshop?.changes ?? []).map((item) => `workshop: ${item.path} (${item.what})`),
    ],
    startedAt: official.startedAt,
    endedAt: official.endedAt,
    exitCode: official.exitCode,
    timedOut: official.timedOut,
    cancelled: false,
    artifactDigests: Object.fromEntries(artifacts.map((item) => [item.path, item.sha256])),
  };
}

function blindingReport(study: Study, mode: "public" | "audit"): BlindingReport {
  const { runId, ctx, blinding, blindingErrors } = study;
  const records = blinding.records(runId);
  const sealedRow = blinding.sealedTarget(runId);
  const revealRecord = records.find((item) => item.phase === "target_revealed") ?? null;
  const comparisonRecord = records.find((item) => item.phase === "deterministic_comparison") ?? null;
  const projection = ctx.projection;
  return {
    sealed: !revealRecord,
    revealed: revealRecord !== null,
    commitment: sealedRow?.commitment ?? null,
    sealedAt: sealedRow?.sealedAt ?? null,
    records: records.map(({ sequence, phase, round, commitment, record, at }) => ({ sequence, phase, round, commitment, record, at })),
    projection: projection
      ? {
          sha256: projection.sha256,
          originalManifestSha256: ctx.repository?.receipt.manifestSha256 ?? null,
          notebooksStripped: projection.notebooksStripped,
          documentsWithheld: projection.documentsWithheld.length,
          staticFindings: projection.staticFindings.length,
        }
      : null,
    reveal: revealRecord
      ? {
          canonical: String(revealRecord.record.canonical),
          recomputedCommitment: String(revealRecord.record.recomputedCommitment),
          verified: revealRecord.record.verified === true,
          observationVerified: revealRecord.record.observationVerified === true,
        }
      : null,
    comparison: comparisonRecord?.record.comparison
      ? {
          ...(comparisonRecord.record.comparison as Comparison),
          blindVerdicts: (comparisonRecord.record.blindVerdicts as string[] | undefined) ?? [],
        }
      : null,
    // Only an administrator's audit report carries a payload that was never revealed.
    sealedPayload: mode === "audit" && !revealRecord ? (sealedRow?.canonical ?? null) : null,
    errors: blindingErrors,
  };
}

export function buildReport(
  study: Study,
  mode: "public" | "audit",
  { decision, finalStatus, supervisor }: StudyConclusion,
  controlRerun: ControlRerun | null,
  cleanup: MultiAgentReport["cleanup"],
  sideTests: SideTests | null = null,
): MultiAgentReport {
  const { runId, input, store, config, stages, target, condition, ctx, board, tape, provider } = study;
  // Before the reveal, the public report carries no paper value, tolerance, excerpt, or nonce.
  const open = mode === "audit" || study.revealed !== null;
  const agents = store.ledger.listAgents(runId);
  const usage = studyUsage(
    agents.map((agent) => ({
      name: `${(agent.task as { label?: string | null }).label ?? agent.role} (${agent.model})`,
      usage: agent.usage,
    })),
  );
  const timing = studyTiming({
    createdAt: store.getRun(runId).createdAt,
    endedAt: new Date().toISOString(),
    stages: stages.stages(runId),
    commands: board
      .list()
      .filter((entry) => entry.kind === "command_receipt")
      .map((entry) => entry.payload as { durationMs?: unknown; official?: unknown }),
  });
  const adapter = study.planOut?.plan?.adapter ?? null;
  const representative = decision.representative;
  const spread = decision.spread ?? null;
  return {
    runtime: "native autonomous agent runtime",
    provider,
    condition: {
      targetVisibility: condition.targetVisibility,
      labMode: condition.labMode,
      // The shown number would let a reader of a decoy study work out the sealed value, so it waits for the reveal too.
      shown: study.shown && open ? { value: study.shown.value, kind: study.shown.kind, direction: study.shown.direction } : null,
      controlRerun,
      planRevision: study.planRevision,
    },
    agents: agents.map((agent) => ({
      agentId: agent.id,
      role: agent.role as AgentRole,
      roleLabel: ROLE_LABELS[agent.role as AgentRole] ?? agent.role,
      label: (agent.task as { label?: string | null }).label ?? null,
      parentId: agent.parentId,
      status: agent.status,
      reason: agent.failure,
      provider: agent.provider,
      model: agent.model,
      grants: agent.grants,
      usage: { ...agent.usage },
      createdAt: agent.createdAt,
      finishedAt: ["created", "running", "waiting"].includes(agent.status) ? null : agent.updatedAt,
    })),
    stages: stages.stages(runId).map(({ stage, status, attempt, retryReason, error, startedAt, endedAt }) => ({
      stage,
      status,
      attempt,
      retryReason,
      error,
      startedAt,
      endedAt,
    })),
    transitions: stages.transitions(runId).map(({ stage, from, to, attempt, reason, at }) => ({ stage, from, to, attempt, reason, at })),
    board: board.list().map((entry) => ({
      id: entry.id,
      kind: entry.kind,
      key: entry.key,
      author: entry.authorRole,
      authorAgentId: entry.authorAgentId,
      createdAt: entry.createdAt,
      payload: entry.payload,
    })),
    receipts: store.ledger.listReceipts({ runId }).map((receipt) => ({
      id: receipt.id,
      agentId: receipt.agentId,
      tool: receipt.tool,
      status: receipt.status,
      summary: receipt.summary,
      inputSha256: receipt.inputSha256,
      outputSha256: receipt.outputSha256,
      startedAt: receipt.startedAt,
      finishedAt: receipt.endedAt,
    })),
    messages: store.ledger.listMessages({ runId }).map((item) => ({ from: item.fromAgentId, to: item.toAgentId, at: item.createdAt })),
    paper: { name: input.paper.file.originalName, sha256: input.paper.file.sha256, pages: input.paper.pageCount },
    reviewedTarget: target ? publicTargetSummary(target) : null,
    repository: ctx.repository || study.repoOut?.repository ? (study.repoOut?.repository ?? null) : null,
    contract: ctx.contract ? (open ? ctx.contract : executionContract(ctx.contract)) : null,
    blinding: blindingReport(study, mode),
    planDigest: ctx.planDigest,
    adapter: adapter
      ? {
          path: adapter.path,
          sha256: createHash("sha256").update(adapter.content).digest("hex"),
          why: adapter.why,
          source: adapter.source,
          differences: adapter.differences,
        }
      : null,
    workshop: study.planOut?.workshop ?? null,
    claims: claimReports(study, decision),
    settings: study.planOut?.settingChecks ? (open ? study.planOut.settingChecks : withhold(study, study.planOut.settingChecks)) : null,
    sideTests,
    policy: study.policyOut
      ? { outcome: study.policyOut.outcome, violations: study.policyOut.violations, warnings: study.policyOut.warnings }
      : null,
    platform: {
      containerPlatform: (ctx.contract?.environment.platform ?? config.platform).containerPlatform,
      python: (ctx.contract?.environment.platform ?? config.platform).python.version,
      accelerator: config.platform.accelerator,
      packageIndex: config.platform.packageIndex.id,
    },
    labImage: study.prepOut?.labImage ?? null,
    dependencies: study.prepOut?.dependencies ?? null,
    datasets: study.prepOut?.datasets ?? [],
    engineers: (study.execOut?.engineers ?? []).map(
      ({
        commands: _commands,
        officialStdoutTail: _tail,
        exports: _exports,
        labId: _lab,
        imageId: _image,
        environment: _environment,
        ...rest
      }) => rest,
    ),
    ...(study.execOut?.earlierEdits?.length ? { earlierEdits: study.execOut.earlierEdits } : {}),
    result: {
      status: finalStatus,
      computedStatus: decision.status,
      supervisor,
      reasons: decision.reasons,
      paperValue: study.revealed ? study.revealed.reportedValue : open ? (ctx.contract?.reportedValue ?? null) : null,
      // The mean of the representative engineer's runs (#12); with one run, that run's value.
      observedValue: spread?.mean ?? representative?.value ?? null,
      absoluteDifference: study.revealed ? decision.absoluteDifference : null,
      tolerance: study.revealed ? study.revealed.tolerance : open ? (ctx.contract?.tolerance ?? null) : null,
      toleranceNote: study.revealed && !target && study.paperOut?.result?.claim ? toleranceFor(study.paperOut.result.claim).note : null,
      observedValues:
        spread?.values ?? (representative?.value !== null && representative?.value !== undefined ? runValues(representative) : []),
      failedRepeats: (representative?.repeats ?? []).filter((repeat) => repeat.value === null).length,
      observedMean: spread?.mean ?? null,
      observedStd: spread?.std ?? null,
      intervalHalfWidth: spread?.halfWidth ?? null,
    },
    usage,
    timing,
    cleanup,
    ...(tape?.report() ? { replay: tape.report()! } : {}),
  };
}

type AgentUsage = {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  costUsd: number | null;
  providerAttempts: number;
  toolCalls: number;
};

/**
 * Sums every agent's usage (#16). An agent whose model has no price adds its tokens but not a cost, and is
 * named in `unpricedAgents`; the cost is null only when no agent that called a model was priced.
 */
export function studyUsage(agents: Array<{ name: string; usage: AgentUsage }>): MultiAgentReport["usage"] {
  const total = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, providerAttempts: 0, toolCalls: 0 };
  let cost = 0;
  let priced = 0;
  const unpricedAgents: string[] = [];
  for (const { name, usage } of agents) {
    total.inputTokens += usage.inputTokens;
    total.outputTokens += usage.outputTokens;
    total.cacheReadTokens += usage.cacheReadTokens ?? 0;
    total.providerAttempts += usage.providerAttempts;
    total.toolCalls += usage.toolCalls;
    if (usage.costUsd === null) {
      if (usage.providerAttempts > 0 || usage.inputTokens > 0 || usage.outputTokens > 0) unpricedAgents.push(name);
    } else {
      cost += usage.costUsd;
      priced += 1;
    }
  }
  const costUsd = priced === 0 && unpricedAgents.length > 0 ? null : Math.round(cost * 1e6) / 1e6;
  return { ...total, costUsd, unpricedAgents };
}

/** The study's timing (#16), from the run's creation time, its stage records and the lab command receipts on the board. */
export function studyTiming(input: {
  createdAt: string;
  endedAt: string;
  stages: Array<{ stage: string; status: string; startedAt: string | null; endedAt: string | null }>;
  commands: Array<{ durationMs?: unknown; official?: unknown }>;
}): StudyTiming {
  const ms = (from: string | null, to: string | null): number => {
    if (!from || !to) return 0;
    const value = Date.parse(to) - Date.parse(from);
    return Number.isFinite(value) && value > 0 ? value : 0;
  };
  const stageMs: Record<string, number> = {};
  for (const stage of input.stages) stageMs[stage.stage] = stage.status === "skipped" ? 0 : ms(stage.startedAt, stage.endedAt);
  let labMs = 0;
  let officialRunMs = 0;
  for (const command of input.commands) {
    const duration = typeof command.durationMs === "number" && Number.isFinite(command.durationMs) ? Math.max(0, command.durationMs) : 0;
    labMs += duration;
    if (command.official === true) officialRunMs += duration;
  }
  return { wallMs: ms(input.createdAt, input.endedAt), stageMs, labMs, officialRunMs, prepMs: stageMs.preparing ?? 0 };
}

/** The assessment; before the reveal it carries no paper value, tolerance, or excerpt. */
function assessmentFor(decision: StatusDecision, contract: ClaimContract, revealed: SealedTarget | null): Assessment {
  const observed = decision.spread?.mean ?? decision.representative?.value ?? null;
  const comparable =
    revealed !== null && observed !== null && ["reproduced", "partially_reproduced", "not_reproduced"].includes(decision.status);
  return {
    comparable,
    checks: [
      {
        name: "approved command",
        passed: decision.representative?.official?.exitCode === 0,
        explanation: "The approved official command ran in the sealed lab and exited 0.",
      },
      {
        name: "metric parsed by code",
        passed: decision.representative?.metric?.ok === true,
        explanation: "The metric was parsed from the official run with the contract's parser.",
      },
      {
        name: "independent review",
        passed: decision.representative?.review?.verdict === "approve",
        explanation: decision.representative?.review?.summary ?? "No approved review.",
      },
    ],
    paperValue: revealed?.reportedValue ?? null,
    observedValue: observed,
    signedDifference: observed === null || !revealed ? null : Math.round((observed - revealed.reportedValue) * 1e9) / 1e9,
    absoluteDifference: revealed ? decision.absoluteDifference : null,
    tolerance: revealed?.tolerance ?? null,
    verdict: !comparable ? "inconclusive" : decision.status === "not_reproduced" ? "different_result" : "reproduced_within_tolerance",
    discrepancyHypotheses: decision.status === "not_reproduced" ? decision.reasons : [],
    evidence: revealed
      ? [
          {
            kind: "paper_page",
            reference: `page ${contract.paperReference.page}, ${contract.paperReference.location}`,
            excerpt: contract.paperReference.excerpt,
          },
        ]
      : [],
    limitations: decision.status === "partially_reproduced" ? decision.reasons : [],
  };
}

/** What the caller of the study gets back: both reports and the claim's metric, assessment and official attempt. */
export function studyResult(
  study: Study,
  conclusion: StudyConclusion,
  controlRerun: ControlRerun | null,
  cleanup: MultiAgentReport["cleanup"],
  sideTests: SideTests | null = null,
): MultiAgentResult {
  const { runId, ctx } = study;
  const { decision, finalStatus } = conclusion;
  const report = buildReport(study, "public", conclusion, controlRerun, cleanup, sideTests);
  const auditReport = buildReport(study, "audit", conclusion, controlRerun, cleanup, sideTests);
  const representative = decision.representative;
  const contract = ctx.contract;
  return {
    report,
    auditReport,
    repository: study.repoOut?.repository ? { url: study.repoOut.repository.url, commitSha: study.repoOut.repository.commitSha } : null,
    metric:
      representative && contract && representative.value !== null && representative.official && representative.metric?.ok
        ? {
            name: contract.metric.name,
            value: representative.value,
            unit: contract.metric.unit,
            split: contract.split,
            attemptId: `${runId}:${representative.label}:${representative.official.receiptId}`,
            extractionRule: representative.metric.source,
            evidence: {
              kind: contract.metricParser.source === "stdout" ? "log_line" : "artifact",
              reference: representative.metric.source,
            },
          }
        : null,
    assessment: contract ? assessmentFor(decision, contract, study.revealed) : null,
    attempt: representative?.official ? attemptFor(study, representative) : null,
    stdout: study.execOut?.engineers.find((item) => item.engineerAgentId === representative?.engineerAgentId)?.officialStdoutTail ?? "",
    imageId: study.prepOut?.labImage?.imageId ?? null,
    failure:
      finalStatus === "reproduced" || finalStatus === "partially_reproduced" || finalStatus === "not_reproduced"
        ? null
        : decision.reasons.join("; ") || null,
    cancelled: finalStatus === "cancelled",
  };
}
