import { launch } from "../agents.js";
import { agentsStarted, sealedView, sealFromClaims, withhold } from "../blinding-session.js";
import { executionClaim, forwardableMapping } from "../blinding.js";
import { usableClaims, useActiveClaim } from "../claims.js";
import { checkExcerpt } from "../contract.js";
import { claimQuoteProblems, comparesCode, OpenPaperClaimResultSchema } from "../paper-code.js";
import { PaperClaimResultSchema, RepositoryMappingSchema } from "../roles.js";
import { runStage } from "../stage-runner.js";
import type { PaperStageOutput, RepositoryStageOutput, Study } from "../state.js";
import { paperAnalystTarget, repositoryAnalystTarget } from "../targets.js";
import { acquireRepository, refreshProjection } from "../tools.js";

export async function analyse(study: Study): Promise<void> {
  const { input, config, target, ctx, board } = study;
  await runStage(study, "ingesting", async () => ({
    paper: { name: input.paper.file.originalName, sha256: input.paper.file.sha256, pages: input.paper.pageCount },
    candidates: input.candidates.map((candidate) => candidate.repositoryUrl),
    platform: config.platform.containerPlatform,
  }));
  const compares = comparesCode(study);
  const urls = input.candidates.map((candidate) => candidate.repositoryUrl);
  // The two analysts run at the same time and never see each other's findings.
  [study.paperOut, study.repoOut] = await Promise.all([
    runStage<PaperStageOutput>(study, "analyzing_paper", async () => {
      const handle = await launch(study, "paper_analyst", {
        stage: "analyzing_paper",
        label: "paper-analyst",
        objective: target
          ? "Verify the reviewed claim against the paper."
          : compares
            ? "Select the claim to reproduce, and the claims to fall back on when it cannot run."
            : "Select the one claim to reproduce.",
        inputs: {
          paper: { name: input.paper.file.originalName, pages: input.paper.pageCount },
          repositoryCandidates: urls,
          ...(compares ? { resultKind: "open" } : {}),
          ...(target ? { reviewedTarget: paperAnalystTarget(target) } : {}),
        },
        // A ready claim's excerpt is checked against the page when the analyst finishes, so a paraphrased or
        // shortened excerpt comes back to the analyst to fix instead of failing plan review later.
        schema: (compares ? OpenPaperClaimResultSchema : PaperClaimResultSchema).superRefine((result, issues) => {
          if (result.status !== "ready" || !result.claim) return;
          const problem = checkExcerpt(result.claim, ctx.paper.pages);
          if (problem)
            issues.addIssue({
              code: "custom",
              path: ["claim", "excerpt"],
              message: `${problem}. Copy the excerpt character for character from that page (no "...", no reformatting).`,
            });
          for (const message of claimQuoteProblems(result.claim, ctx.paper.pages))
            issues.addIssue({ code: "custom", path: ["claim"], message: `${message}. Copy it character for character, or leave it out.` });
        }),
      });
      const outcome = await handle.done;
      const result = outcome.status === "completed" ? (outcome.result ?? null) : null;
      // Without a reviewed target, the Paper Analyst's own claims are sealed before any blind agent reads it.
      if (!target) sealFromClaims(study, usableClaims(result, ctx.paper.pages));
      if (result) {
        // Code reduces the handoff to the execution claim: never the value, tolerance, excerpt, page, or the analyst's prose.
        board.post({
          kind: "paper_claim",
          authorAgentId: handle.agentId,
          authorRole: "paper_analyst",
          payload: {
            status: result.status,
            claim: result.claim ? executionClaim(result.claim, sealedView(study)) : null,
            missingFields: withhold(study, result.claim?.missingFields ?? []),
          },
        });
      }
      return { agentId: handle.agentId, status: outcome.status, reason: outcome.reason, result };
    }),
    runStage<RepositoryStageOutput>(study, "analyzing_repository", async () => {
      const handle = await launch(study, "repository_analyst", {
        stage: "analyzing_repository",
        label: "repository-analyst",
        objective: target
          ? "Acquire the pinned repository and map the reviewed claim to its official code."
          : "Acquire and map the paper's repository.",
        inputs: {
          ...(target ? { reviewedTarget: repositoryAnalystTarget(target) } : {}),
          repositoryCandidates: input.candidates.map((candidate) => ({
            url: candidate.repositoryUrl,
            namedByUploader: candidate.providedByUser === true,
            pages: candidate.occurrences.map((item) => item.pageNumber),
          })),
        },
        schema: RepositoryMappingSchema,
      });
      const outcome = await handle.done;
      const result = outcome.status === "completed" ? (outcome.result ?? null) : null;
      const receipt = ctx.repository?.receipt ?? null;
      return {
        agentId: handle.agentId,
        status: outcome.status,
        reason: outcome.reason,
        result,
        repository: receipt
          ? {
              url: receipt.repositoryUrl,
              commitSha: receipt.commitSha,
              manifestSha256: receipt.manifestSha256,
              fileCount: receipt.fileCount,
              totalBytes: receipt.totalBytes,
            }
          : null,
      };
    }),
  ]);
  study.claims = usableClaims(study.paperOut?.result ?? null, ctx.paper.pages);
  useActiveClaim(study);
  if (ctx.sealedForScan && ctx.repository && !ctx.projection?.documentsWithheld.length && !target) {
    // The projection was built before the claim was sealed: rebuild it so documentation withholds the value too.
    await refreshProjection(ctx);
  }
  // The map is forwarded only after the target is sealed, with every form of the value withheld.
  if (study.repoOut?.result && !board.list().some((entry) => entry.kind === "repository_mapping")) {
    board.post({
      kind: "repository_mapping",
      authorAgentId: study.repoOut.agentId,
      authorRole: "repository_analyst",
      payload: forwardableMapping(study.repoOut.result, sealedView(study)),
    });
  }
  if (ctx.sealedForScan) agentsStarted(study);
}

export async function ensureRepository(study: Study, url: string, commitSha: string): Promise<void> {
  const { event, ctx } = study;
  if (ctx.repository) return;
  ctx.pinnedCommit = commitSha;
  await acquireRepository(ctx, url, study.signal);
  event("repository_reacquired", "progress", `Fetched ${url} again at the pinned commit ${commitSha.slice(0, 12)}`, { url, commitSha });
}
