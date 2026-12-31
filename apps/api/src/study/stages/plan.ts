import type { ClaimContract } from "@dejaml/contracts";

import { launch } from "../agents.js";
import { carriesTargetValue, sealedView, withhold } from "../blinding-session.js";
import { executionClaim, executionContract, riggedAdapter, statesExpectation } from "../blinding.js";
import { LAB_LAYOUT } from "../context.js";
import { reconcile, reviewPolicy } from "../contract.js";
import { canReplan, replan, replanGuidance } from "../replan.js";
import {
  comparesCode,
  missingChecks,
  type OpenPlan,
  OpenPlanSchema,
  paperSettings,
  type SettingCheck,
  toleranceFor,
  verifyChecks,
} from "../paper-code.js";
import { type Plan, PlanSchema } from "../roles.js";
import { runStage } from "../stage-runner.js";
import type { PlanStageOutput, PolicyStageOutput, Study } from "../state.js";
import { inWorkshop, planInWorkshop, postRepair, repairView } from "./workshop.js";
import { resolveInside } from "../tools.js";
import { claimMismatch, plannerTarget } from "../targets.js";

/** The lab's folders as absolute paths, so a plan never has to do relative-path arithmetic. */
function plannerLayout(): Record<string, string> {
  const at = (path: string) => `${LAB_LAYOUT.workdir}/${path}`;
  return {
    caseRoot: LAB_LAYOUT.workdir,
    readOnlyCheckout: `${at(LAB_LAYOUT.repoDir)} (cwd \`repo\`)`,
    writableCheckout: `${at(LAB_LAYOUT.workRepo)} (cwd \`work/repo\`)`,
    adapters: at(LAB_LAYOUT.adapterDir),
    data: at(LAB_LAYOUT.dataDir),
    artifacts: `${at(LAB_LAYOUT.artifactsDir)} (a json metricParser.path such as artifacts/result.json is read from ${at("artifacts/result.json")})`,
  };
}

export async function makePlan(study: Study): Promise<"approved" | "replan" | "stop"> {
  const { deps, config, target, event, ctx, board, stopReasons, policyViolations } = study;
  const claim = study.paperOut?.result?.claim ?? null;
  const repository = study.repoOut?.repository ?? null;
  if (target && claim && study.paperOut?.result?.status === "ready") {
    // A reviewed target is the claim under study: the analyst may reject it, but never swap it for another.
    const mismatch = claimMismatch(target, claim);
    if (mismatch) {
      stopReasons.push(mismatch);
      event("claim_mismatch", "warning", mismatch, { caseId: target.caseId });
      return "stop";
    }
  }
  const workshop = inWorkshop(study);
  study.planOut = await runStage<PlanStageOutput>(study, "reconciling", async () => {
    if (workshop) {
      // The comparison is with the authors' code, so the one made before the repair stands.
      const settingChecks = study.planOut?.settingChecks;
      return { ...(await planInWorkshop(study)), ...(settingChecks ? { settingChecks } : {}) };
    }
    const settings = claim && comparesCode(study) ? withhold(study, paperSettings(claim)) : [];
    const handle = await launch(study, "reproduction_planner", {
      stage: "reconciling",
      label: "planner",
      objective: "Plan how to measure the selected claim's metric with the repository's official code.",
      inputs: {
        // The execution claim only: what to measure, never what the paper measured.
        claim: claim ? executionClaim(claim, sealedView(study)) : null,
        ...(settings.length ? { resultKind: "open", paperSettings: settings } : {}),
        repository,
        lab: {
          platform: config.platform.containerPlatform,
          accelerator: "CPU only",
          pythonVersions: ["3.10", "3.11", "3.12", "3.13"],
          network: "none during execution",
          cpus: config.resources.cpus,
          memoryMb: config.resources.memoryMb,
          commandTimeoutSeconds: config.commandTimeoutSeconds,
          ...(study.planRevision ? { layout: plannerLayout() } : {}),
        },
        datasetHostsAllowed: config.datasetPolicy.allowedHosts,
        trustedCompatibilityConstraints: config.trustedConstraints,
        dependencyPreparation: deps.dependencies ? "available" : "disabled on this server",
        previousRounds: replanGuidance(study),
        ...(target ? { reviewedTarget: plannerTarget(target, { runAs: study.planRevision }) } : {}),
      },
      schema: settings.length
        ? OpenPlanSchema.superRefine((plan, issues) => {
            for (const message of missingChecks(settings, plan.settingChecks))
              issues.addIssue({ code: "custom", path: ["settingChecks"], message });
          })
        : PlanSchema,
    });
    const outcome = await handle.done;
    const proposed = outcome.status === "completed" ? (outcome.result ?? null) : null;
    let settingChecks: SettingCheck[] = [];
    if (settings.length && ctx.projection) {
      const root = ctx.projection.dir;
      settingChecks = await verifyChecks(claim!, (proposed as OpenPlan | null)?.settingChecks ?? [], (path) => resolveInside(root, path));
      const differs = settingChecks.filter((item) => item.status === "differs").length;
      event("settings_compared", "completed", `Compared ${settingChecks.length} settings with the code: ${differs} differ`, {
        checks: withhold(study, settingChecks),
      });
    }
    let contract: ClaimContract | null = null;
    let reconcileErrors: string[] = [];
    if (proposed) {
      // A plan measures; it never states what the result should be. Refused with a neutral reason.
      const free = [proposed.summary, proposed.blockedReason ?? "", ...proposed.risks, ...proposed.stopConditions].join("\n");
      if (carriesTargetValue(study, JSON.stringify(proposed)) || statesExpectation(free))
        reconcileErrors.push("the plan states an expected result, which a blinded plan must not do");
      board.post({ kind: "plan", authorAgentId: handle.agentId, authorRole: "reproduction_planner", payload: withhold(study, proposed) });
    }
    let plan: Plan | null = null;
    if (proposed) {
      // A reference to a reviewed adapter becomes the reviewed, hash-checked file; any other id is refused.
      let adapter: Plan["adapter"] = null;
      if (proposed.adapter && "reviewedAdapterId" in proposed.adapter) {
        const reviewed = target?.adapter;
        if (reviewed && reviewed.id === proposed.adapter.reviewedAdapterId) {
          adapter = {
            path: reviewed.path,
            content: reviewed.content,
            why: reviewed.why,
            source: reviewed.source,
            differences: reviewed.differences,
          };
        } else {
          reconcileErrors.push(`the plan names an unknown reviewed adapter ${proposed.adapter.reviewedAdapterId}`);
        }
      } else {
        adapter = proposed.adapter;
      }
      plan = { ...proposed, adapter };
    }
    if (plan?.adapter && reconcileErrors.length === 0) {
      if (carriesTargetValue(study, plan.adapter.content) || riggedAdapter(plan.adapter.content))
        reconcileErrors.push("the adapter contains a value or a comparison it must not contain");
    }
    if (plan?.status === "ready" && claim && repository && reconcileErrors.length === 0) {
      const reconciled = reconcile({
        claim,
        plan,
        repository,
        platform: config.platform,
        pages: ctx.paper.pages,
        tolerance: target ? target.tolerance : toleranceFor(claim).value,
      });
      if (reconciled.ok) contract = reconciled.contract;
      else reconcileErrors = reconciled.reasons;
    }
    return {
      agentId: handle.agentId,
      status: outcome.status,
      reason: outcome.reason,
      plan,
      contract,
      reconcileErrors,
      ...(settings.length ? { settingChecks } : {}),
    };
  });
  const result = study.planOut;
  if (workshop && !result.plan) {
    stopReasons.push(...(result.reconcileErrors.length ? result.reconcileErrors : ["the online workshop did not finish"]));
    return "stop";
  }
  if (!result.plan) {
    stopReasons.push(`the Planner did not finish (${result.status}${result.reason ? `: ${result.reason}` : ""})`);
    return "stop";
  }
  if (result.plan.status === "blocked") {
    policyViolations.push(withhold(study, result.plan.blockedReason ?? result.plan.summary));
    return "stop";
  }
  if (result.plan.status === "inconclusive" || !result.contract) {
    if (result.plan.status === "ready" && result.reconcileErrors.length && (await refusedPlan(study, result.reconcileErrors)) === "replan")
      return "replan";
    stopReasons.push(
      result.reconcileErrors.length
        ? `the plan is incomplete: ${result.reconcileErrors.join("; ")}`
        : `the plan is inconclusive: ${withhold(study, result.plan.summary)}`,
    );
    return "stop";
  }
  ctx.contract = result.contract;

  study.policyOut = await runStage<PolicyStageOutput>(study, "policy_review", async () => {
    const files = new Set((ctx.repository?.receipt.manifest ?? []).map((entry) => entry.path));
    const review = reviewPolicy({
      contract: result.contract!,
      adapter: result.plan!.adapter,
      repository: { commitSha: ctx.repository?.receipt.commitSha ?? "", files },
      datasetPolicy: config.datasetPolicy,
      dependencies: deps.dependencies,
      commandTimeoutSeconds: config.commandTimeoutSeconds,
      trustedConstraints: config.trustedConstraints,
      target,
      strictOutputPaths: study.planRevision,
      repaired: result.workshop?.outcome === "frozen",
    });
    if (review.outcome === "approved") {
      if (result.workshop) postRepair(study, result.workshop);
      board.post({
        kind: "claim_contract",
        authorAgentId: null,
        authorRole: "system",
        // The execution view: never the reported value, tolerance, or paper excerpt.
        payload: {
          planDigest: review.planDigest,
          contract: executionContract(result.contract!),
          adapter: result.plan!.adapter,
          warnings: review.warnings,
          ...(result.workshop ? { workshop: repairView(result.workshop) } : {}),
        },
      });
      event("plan_approved", "completed", `Policy review approved the plan (digest ${review.planDigest.slice(0, 12)})`, {
        planDigest: review.planDigest,
        warnings: review.warnings,
      });
    } else {
      board.post({
        kind: "policy_block",
        authorAgentId: null,
        authorRole: "system",
        payload: { reason: review.violations.join("; "), outcome: review.outcome },
      });
      event("plan_refused", "warning", `Policy review refused the plan: ${review.violations[0] ?? review.outcome}`, {
        outcome: review.outcome,
        violations: review.violations,
      });
    }
    return {
      outcome: review.outcome,
      violations: review.violations,
      warnings: review.warnings,
      planDigest: review.outcome === "approved" ? review.planDigest : null,
    };
  });
  if (study.policyOut.outcome === "policy_blocked") {
    policyViolations.push(...study.policyOut.violations);
    return "stop";
  }
  if (study.policyOut.outcome === "inconclusive") {
    if ((await refusedPlan(study, study.policyOut.violations)) === "replan") return "replan";
    stopReasons.push(...study.policyOut.violations.map((item) => `plan refused: ${item}`));
    return "stop";
  }
  ctx.planDigest = study.policyOut.planDigest;
  return "approved";
}

/** A refusal the Planner may fix: the deterministic review's reasons, never a policy block. */
async function refusedPlan(study: Study, reasons: string[]): Promise<"replan" | "stop"> {
  if (study.planRevision && reasons.length && canReplan(study, "plan_refused_replan")) {
    await replan(
      study,
      "plan_refused_replan",
      `The plan review refused your plan; fix exactly these problems and keep everything else: ${reasons.join("; ")}`,
      { refusal: reasons },
    );
    return "replan";
  }
  return "stop";
}
