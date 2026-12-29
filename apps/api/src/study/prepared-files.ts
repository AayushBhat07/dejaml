import { mkdir } from "node:fs/promises";
import { join } from "node:path";

import type { ClaimContract } from "@dejaml/contracts";

import { PreparationFailure } from "./context.js";
import type { Study } from "./state.js";

/** Fetches the approved wheels and dataset for the labs; both are pinned by hash. */
export async function fetchPrepared(study: Study, contract: ClaimContract): Promise<void> {
  const { runId, deps, event, ctx, board, workDir } = study;
  if (contract.dataset.source.kind === "workshop") {
    // Everything was frozen when the workshop closed; it lives only as long as this process's study folder.
    if (!ctx.repaired)
      throw new PreparationFailure("workshop_lost", "the service restarted after the workshop; start the study again", "inconclusive");
    return;
  }
  if (contract.environment.requirements.length && deps.dependencies) {
    ctx.prepared = await deps.dependencies.prepare({
      runId,
      platform: contract.environment.platform,
      requirements: contract.environment.requirements,
      constraints: contract.environment.compatibilityConstraints,
      signal: study.signal,
    });
    const { wheelhouseDir: _dir, ...recorded } = ctx.prepared;
    board.post({ kind: "dependency_manifest", authorAgentId: null, authorRole: "system", payload: recorded });
    event(
      "dependencies_prepared",
      "completed",
      `Prepared ${ctx.prepared.packages.length} verified wheels for ${ctx.prepared.containerPlatform}`,
      {
        manifestSha256: ctx.prepared.manifestSha256,
        packages: ctx.prepared.packages.length,
        changes: ctx.prepared.changes,
      },
    );
  }
  const source = contract.dataset.source;
  if (source.kind === "download") {
    if (!deps.datasets)
      throw new PreparationFailure("datasets_disabled", "dataset downloads are disabled on this server", "policy_blocked");
    const root = join(workDir, "datasets");
    await mkdir(root, { recursive: true, mode: 0o711 });
    const dataset = await deps.datasets.acquire({
      runId,
      name: contract.dataset.name,
      url: source.url,
      sha256: source.sha256,
      extract: source.extract,
      destinationDir: join(root, "d0"),
      signal: study.signal,
    });
    ctx.datasets.push(dataset);
    board.post({
      kind: "dataset_receipt",
      authorAgentId: null,
      authorRole: "system",
      payload: { ...dataset.identity, labPath: dataset.labPath },
    });
    event(
      "dataset_acquired",
      "completed",
      `Downloaded dataset ${contract.dataset.name} (${dataset.identity.bytes} bytes, checksum verified)`,
      { sha256: dataset.identity.sha256 },
    );
  }
}

export async function releasePrepared(study: Study): Promise<void> {
  const { deps, ctx } = study;
  if (ctx.prepared && deps.dependencies) await deps.dependencies.release(ctx.prepared).catch(() => undefined);
  ctx.prepared = null;
  for (const dataset of ctx.datasets) await deps.datasets?.release(dataset).catch(() => undefined);
  ctx.datasets = [];
}
