import type { ClaimContract } from "@dejaml/contracts";
import { normalizePackageName } from "@dejaml/prep";

import { LAB_LAYOUT, PreparationFailure, type PreparedDependencies } from "../context.js";
import { fetchPrepared, releasePrepared } from "../prepared-files.js";
import { canReplan, replan } from "../replan.js";
import { runStage } from "../stage-runner.js";
import type { PrepareStageOutput, Study } from "../state.js";
import type { WorkshopRecord } from "../workshop.js";

/** A frozen workshop environment in the shape of a dependency manifest; each package is identified by its RECORD. */
function repairedDependencies(repair: WorkshopRecord, contract: ClaimContract): Omit<PreparedDependencies, "wheelhouseDir"> {
  return {
    prepId: "workshop",
    manifestSha256: repair.environmentSha256!,
    installerWheel: null,
    python: contract.environment.platform.python.version,
    containerPlatform: contract.environment.platform.containerPlatform,
    prepImage: null,
    packages: repair.packages.map((item) => ({
      name: item.name,
      version: item.version,
      filename: "installed in the workshop",
      sha256: item.recordSha256,
      bytes: 0,
      tags: "workshop",
    })),
    requested: contract.environment.requirements,
    constraints: [],
    changes: [],
    receipts: { workshopSites: repair.sites },
  };
}

export async function prepare(study: Study): Promise<"ready" | "replan" | "stop"> {
  const { runId, deps, stages, event, ctx, board, stopReasons, policyViolations } = study;
  const contract = ctx.contract!;
  // On resume, a completed preparation whose files are gone is prepared again (it is hash-pinned and deterministic),
  // unless the labs already ran: invalidating it would throw away their finished, perhaps locked, measurement.
  const saved = stages.stage(runId, "preparing");
  if (
    saved.status === "completed" &&
    stages.stage(runId, "executing").status !== "completed" &&
    !ctx.prepared &&
    !ctx.repaired &&
    ((saved.output as PrepareStageOutput | null)?.dependencies || (saved.output as PrepareStageOutput | null)?.datasets.length)
  ) {
    stages.invalidate(runId, "preparing", "process_restart");
  }
  study.prepOut = await runStage<PrepareStageOutput>(study, "preparing", async () => {
    try {
      const repair = contract.dataset.source.kind === "workshop" ? (study.planOut?.workshop ?? null) : null;
      const labImage = await (repair && deps.workshop ? deps.workshop.images : deps.images).ensure({
        platform: contract.environment.platform,
        signal: study.signal,
      });
      event("lab_image_ready", "completed", `Lab image ready for ${labImage.containerPlatform}, Python ${labImage.python}`, {
        image: labImage.name,
        digest: labImage.digest,
        imageId: labImage.imageId,
      });
      await fetchPrepared(study, contract);
      const source = contract.dataset.source;
      const datasets = ctx.datasets.map((item) => item.identity);
      if (source.kind === "package") {
        // The dataset's identity is the verified wheel that carries it.
        const normalized = normalizePackageName(source.package);
        const wheel = ctx.prepared?.packages.find((item) => normalizePackageName(item.name) === normalized);
        if (!wheel)
          throw new PreparationFailure(
            "dataset_package_missing",
            `the dataset package ${source.package} was not prepared`,
            "inconclusive",
            source.package,
          );
        const identity = {
          name: contract.dataset.name,
          requestedUrl: `wheel:${wheel.filename}#${source.path}`,
          finalUrl: `wheel:${wheel.filename}#${source.path}`,
          sha256: wheel.sha256,
          bytes: wheel.bytes,
          checksumVerified: true,
          extracted: null,
          fetchedAt: new Date().toISOString(),
        };
        datasets.push(identity);
        board.post({
          kind: "dataset_receipt",
          authorAgentId: null,
          authorRole: "system",
          payload: { ...identity, labPath: `${LAB_LAYOUT.venv} (${source.package} ${wheel.version})` },
        });
      }
      if (repair) {
        const dependencies = repairedDependencies(repair, contract);
        board.post({ kind: "dependency_manifest", authorAgentId: null, authorRole: "system", payload: dependencies });
        return { dependencies, datasets, labImage, failure: null };
      }
      const { wheelhouseDir: _dir, ...recorded } = ctx.prepared ?? { wheelhouseDir: "" };
      return {
        dependencies: ctx.prepared ? (recorded as Omit<PreparedDependencies, "wheelhouseDir">) : null,
        datasets,
        labImage,
        failure: null,
      };
    } catch (error) {
      if (!(error instanceof PreparationFailure)) throw error;
      await releasePrepared(study);
      board.post({
        kind: "note",
        authorAgentId: null,
        authorRole: "system",
        payload: { preparationFailure: error.code, message: error.message, requirement: error.requirement },
      });
      event("preparation_failed", "warning", `Preparation failed: ${error.code} (${error.message})`, {
        code: error.code,
        message: error.message,
        requirement: error.requirement,
        outcome: error.outcome,
      });
      return {
        dependencies: null,
        datasets: [],
        labImage: null,
        failure: { code: error.code, outcome: error.outcome, message: error.message, requirement: error.requirement },
      };
    }
  });
  const failure = study.prepOut.failure;
  if (!failure) return "ready";
  if (failure.outcome === "replan" && canReplan(study, "dependency_failure_replan")) {
    await replan(
      study,
      "dependency_failure_replan",
      `Preparation failed with ${failure.code}${failure.requirement ? ` for ${failure.requirement}` : ""}: ${failure.message}`,
      { failure },
    );
    return "replan";
  }
  if (failure.outcome === "failed") study.infrastructureFailure = `preparation failed: ${failure.message}`;
  else if (failure.outcome === "policy_blocked") policyViolations.push(`${failure.code}: ${failure.message}`);
  else stopReasons.push(`preparation failed (${failure.code}): ${failure.message}`);
  return "stop";
}
