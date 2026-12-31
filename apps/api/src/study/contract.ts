import { createHash } from "node:crypto";
import { posix } from "node:path";

import { buildPlatformSpec, type ClaimContract, ClaimContractSchema, type PlatformSpec } from "@dejaml/contracts";
import type { FetchPolicy } from "@dejaml/net-guard";
import { normalizePackageName } from "@dejaml/prep";

import { executionContract, findValue, riggedAdapter } from "./blinding.js";
import type { DependencyPort } from "./context.js";
import type { PaperClaim, Plan } from "./roles.js";
import { type ClaimTarget, targetViolations } from "./targets.js";

/**
 * Deterministic reconciliation and policy review. The Planner proposes; this
 * code turns the Paper Analyst's claim and the plan into one bounded claim
 * contract, refuses anything outside policy, and fixes the plan digest that
 * every later stage checks against. No model decides any of it.
 */

/** Tolerance by the paper's unit: 2 percentage points, or 0.02 on a 0-1 scale. */
export const TOLERANCE = { percent: 2, fraction: 0.02, score: 0.02 } as const;

/** Canonical JSON: object keys sorted, so the same content always hashes the same. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (item && typeof item === "object" && !Array.isArray(item)) {
      return Object.fromEntries(Object.entries(item as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    }
    return item;
  });
}

/**
 * The plan digest every later stage checks against. It covers the execution
 * view of the contract (never the reported value, tolerance, or paper
 * excerpt, so the digest itself carries nothing about the target) and the
 * adapter.
 */
export function planDigest(contract: ClaimContract, adapter: Plan["adapter"]): string {
  return createHash("sha256")
    .update(canonicalJson({ contract: executionContract(contract), adapter }))
    .digest("hex");
}

export type Reconciled = { ok: true; contract: ClaimContract; adapter: Plan["adapter"] } | { ok: false; reasons: string[] };

/** Builds the claim contract from the claim, the plan, the pinned repository, and the platform. */
export function reconcile(input: {
  claim: PaperClaim;
  plan: Plan;
  repository: { url: string; commitSha: string };
  platform: PlatformSpec;
  /** The paper's extracted pages; when given, the excerpt must be on the cited page and hold the reported value. */
  pages?: ReadonlyArray<{ pageNumber: number; text: string }>;
  /** A reviewed target's tolerance replaces the default for its unit. */
  tolerance?: number;
}): Reconciled {
  const { claim, plan } = input;
  if (input.pages) {
    const problem = checkExcerpt(claim, input.pages);
    if (problem) return { ok: false, reasons: [problem] };
  }
  const platform = buildPlatformSpec({
    architecture: input.platform.architecture,
    python: plan.python,
    packageIndex: input.platform.packageIndex,
    glibc: input.platform.libc.version,
  });
  const candidate = {
    schemaVersion: 1 as const,
    method: claim.method,
    dataset: { name: plan.dataset.name, source: plan.dataset.source },
    split: claim.split,
    preprocessing: claim.preprocessing,
    seedPolicy: claim.seedPolicy,
    metric: claim.metric,
    reportedValue: claim.reportedValue,
    paperReference: { page: claim.page, location: claim.location, excerpt: claim.excerpt },
    repository: { url: input.repository.url, commitSha: input.repository.commitSha },
    entrypoint: plan.entrypoint,
    command: { argv: plan.command.argv, cwd: plan.command.cwd },
    environment: { platform, requirements: plan.requirements, compatibilityConstraints: plan.compatibilityConstraints },
    expectedRuntimeSeconds: plan.expectedRuntimeSeconds,
    metricParser: plan.metricParser,
    tolerance: input.tolerance ?? TOLERANCE[claim.metric.unit],
    stopConditions: plan.stopConditions,
  };
  const parsed = ClaimContractSchema.safeParse(candidate);
  if (!parsed.success) {
    return { ok: false, reasons: parsed.error.issues.map((issue) => `${issue.path.join(".") || "contract"}: ${issue.message}`) };
  }
  return { ok: true, contract: parsed.data, adapter: plan.adapter };
}

/** Whitespace- and compatibility-normalized text, so PDF line breaks, ligatures and split decimals (`71 . 9`) do not matter. */
function normalizeText(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/\s+/gu, " ")
    .replace(/(\d) \. ?(?=\d)/gu, "$1.")
    .trim();
}

/** Why a quote is not on its page, or does not contain the number it must; null when it is fine. */
export function quoteProblem(
  quote: { page: number; excerpt: string },
  pages: ReadonlyArray<{ pageNumber: number; text: string }>,
  value?: number,
): string | null {
  const page = pages.find((item) => item.pageNumber === quote.page);
  if (!page) return `it cites page ${quote.page}, which the paper does not have`;
  const excerpt = normalizeText(quote.excerpt);
  if (!normalizeText(page.text).includes(excerpt)) return `the excerpt is not on page ${quote.page} verbatim`;
  return value === undefined || numbersIn(excerpt).includes(value) ? null : `the excerpt does not contain ${value}`;
}

/** Numbers in normalized text. */
function numbersIn(text: string): number[] {
  return (text.match(/-?\d+(?:\.\d+)?/gu) ?? []).map(Number);
}

/** The claim's excerpt must be copied from its page and contain the reported value as a number. */
export function checkExcerpt(
  claim: Pick<PaperClaim, "page" | "excerpt" | "reportedValue">,
  pages: ReadonlyArray<{ pageNumber: number; text: string }>,
): string | null {
  const page = pages.find((item) => item.pageNumber === claim.page);
  if (!page) return `the claim cites page ${claim.page}, which the paper does not have`;
  const excerpt = normalizeText(claim.excerpt);
  if (!normalizeText(page.text).includes(excerpt)) return `the claim's excerpt is not on page ${claim.page} verbatim`;
  if (!numbersIn(excerpt).includes(claim.reportedValue)) return "the claim's excerpt does not contain the reported value";
  return null;
}

export type PolicyReview = {
  /** `policy_blocked` refuses the study; `inconclusive` means the plan is unusable but not forbidden. */
  outcome: "approved" | "policy_blocked" | "inconclusive";
  violations: string[];
  warnings: string[];
  planDigest: string;
};

const LAB_ROOT = "/workspace/case";

/** A command argument as a path relative to the case root: absolute paths under the root, or relative to the command's cwd. */
function resolveFromCwd(path: string, cwd: string): string {
  return posix.isAbsolute(path) ? posix.normalize(path).replace(/^\/workspace\/case\//u, "") : posix.normalize(posix.join(cwd, path));
}

/** A regular expression with exactly one capture group, or the reason it is not. */
export function checkMetricPattern(pattern: string): string | null {
  let expression: RegExp;
  try {
    expression = new RegExp(pattern, "u");
  } catch (error) {
    return `the metric pattern is not a valid regular expression: ${error instanceof Error ? error.message : String(error)}`;
  }
  const groups = (new RegExp(`${expression.source}|`, "u").exec("")?.length ?? 1) - 1;
  return groups === 1 ? null : `the metric pattern must have exactly one capture group (it has ${groups})`;
}

/**
 * The deterministic policy review. It checks the contract against the pinned
 * checkout, the administrator's dataset and package policies, and the lab's
 * limits. Anything it refuses never reaches preparation or a lab.
 */
export function reviewPolicy(input: {
  contract: ClaimContract;
  adapter: Plan["adapter"];
  repository: { commitSha: string; files: ReadonlySet<string> };
  datasetPolicy: FetchPolicy;
  dependencies: DependencyPort | null;
  commandTimeoutSeconds: number;
  /** The project-owned constraints file; a plan constraint outside it is refused. */
  trustedConstraints: ReadonlyArray<{ requirement: string; reason: string }>;
  /** A reviewed claim target narrows what is accepted; it never relaxes a check. */
  target?: ClaimTarget | null;
  /** Refuse an output argument that misses the metric file; otherwise it is only a warning (the published protocol). */
  strictOutputPaths?: boolean;
  /** The frozen workshop this plan came from, when it did; only then may the plan name one as its source. */
  repaired?: boolean;
}): PolicyReview {
  const { contract, adapter } = input;
  const blocked: string[] = [];
  const unusable: string[] = [];
  const warnings: string[] = [];
  const exists = (path: string): boolean =>
    input.repository.files.has(path) || [...input.repository.files].some((file) => file.startsWith(`${path.replace(/\/$/u, "")}/`));

  if (contract.repository.commitSha !== input.repository.commitSha)
    unusable.push("the contract names a different commit than the pinned checkout");
  if (!input.repository.files.has(contract.entrypoint))
    unusable.push(`the entry point ${contract.entrypoint} is not a file in the pinned checkout`);

  // The command: `python <script> [args]`, where the script resolves to the entry point or the declared adapter.
  const [program, script] = contract.command.argv;
  const cwd = contract.command.cwd;
  if (program !== "python") unusable.push("the command must start with `python`");
  if (cwd !== "repo" && cwd !== "work/repo") unusable.push("the command must run from `repo` or `work/repo`");
  if (script === undefined || script.startsWith("-")) {
    unusable.push("the command must name a script file (no `-c` or `-m`)");
  } else {
    const resolved = resolveFromCwd(script, cwd);
    const allowed = new Set([posix.join(cwd, contract.entrypoint), ...(adapter ? [adapter.path] : [])]);
    if (!allowed.has(resolved)) {
      const expected = [
        `the entry point is ${posix.join(cwd, contract.entrypoint)}`,
        ...(adapter ? [`the declared adapter is ${adapter.path} (run it as ${LAB_ROOT}/${adapter.path})`] : []),
      ];
      unusable.push(
        `the command runs ${script}, which is neither the entry point nor the declared adapter: from ${cwd} it resolves to ${resolved}; ${expected.join("; ")}`,
      );
    }
  }
  // A JSON metric is read from <case root>/<metricParser.path>; an output argument naming that file must land there.
  if (contract.metricParser.source === "json") {
    const target = contract.metricParser.path;
    for (const arg of contract.command.argv.slice(2)) {
      const value = arg.startsWith("-") && arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : arg;
      if (value !== target && !value.endsWith(`/${target}`)) continue;
      const resolved = resolveFromCwd(value, cwd);
      if (resolved !== target)
        (input.strictOutputPaths ? unusable : warnings).push(
          `the command writes ${value}, which from ${cwd} resolves to ${resolved}, but the metric is read from ${target} (write ${LAB_ROOT}/${target})`,
        );
    }
  }
  if (adapter) {
    warnings.push(`an adapter (${adapter.path}) wraps the official code; the result can be at most partially reproduced`);
    // Neutral messages: these reach events and the Supervisor before the reveal.
    if (findLiteral(contract.reportedValue, [adapter.content]) || findValue(contract.reportedValue, contract.metric.unit, adapter.content))
      unusable.push("the adapter contains a value it must not know");
    const rigged = riggedAdapter(adapter.content);
    if (rigged) unusable.push(rigged);
  }
  const argv = contract.command.argv.join(" ");
  if (findLiteral(contract.reportedValue, [argv]) || findValue(contract.reportedValue, contract.metric.unit, argv)) {
    unusable.push("the command contains a value it must not know");
  }

  // Data: repository files, or an allowlisted, checksummed download.
  const source = contract.dataset.source;
  if (source.kind === "repository") {
    const missing = source.paths.filter((path) => !exists(path));
    if (missing.length) unusable.push(`dataset paths not in the pinned checkout: ${missing.join(", ")}`);
  } else if (source.kind === "package") {
    // The data is identified by the wheel's hash, so the package must be pinned exactly.
    const name = normalizePackageName(source.package);
    const pinned = contract.environment.requirements.some((line) => {
      const match = /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)\s*===?\s*[A-Za-z0-9.+!_-]+\s*$/u.exec(line);
      return match !== null && normalizePackageName(match[1] ?? "") === name;
    });
    if (!pinned)
      unusable.push(`the dataset comes from package ${source.package}, which the plan must pin exactly (${source.package}==<version>)`);
    if (source.path.split("/").includes("..") || source.path.startsWith("/"))
      unusable.push("the dataset path inside the package must be relative");
  } else if (source.kind === "workshop") {
    if (!input.repaired) blocked.push("the plan names a workshop that this study did not freeze");
    warnings.push("the paper was made to run in the online workshop; the result can be at most partially reproduced");
  } else {
    let host = "";
    try {
      const url = new URL(source.url);
      host = url.hostname.toLowerCase();
      if (url.protocol !== "https:") blocked.push("dataset downloads must use HTTPS");
      if (url.username || url.password) blocked.push("dataset URLs must not carry credentials");
    } catch {
      blocked.push("the dataset URL is not a valid URL");
    }
    if (host && !input.datasetPolicy.allowedHosts.map((item) => item.toLowerCase()).includes(host)) {
      blocked.push(`dataset host ${host} is not on the administrator's allowlist`);
    }
    if (source.sha256 === null) blocked.push("a downloaded dataset needs its SHA-256; unchecksummed data is not used");
  }

  // Dependencies: no URLs, paths, source builds, or GPU packages. A workshop environment is already built, checked and frozen.
  if (source.kind === "workshop") {
    // Nothing left to prepare.
  } else if (input.dependencies) {
    const screen = input.dependencies.screen(
      [...contract.environment.requirements, ...contract.environment.compatibilityConstraints.map((item) => item.requirement)],
      contract.environment.platform,
    );
    for (const refusal of screen.refused) blocked.push(`${refusal.requirement}: ${refusal.reason} (${refusal.code})`);
  } else if (contract.environment.requirements.length > 0) {
    blocked.push("dependency preparation is disabled on this server, and the plan needs Python packages");
  }
  const trusted = new Map(input.trustedConstraints.map((item) => [normalizeConstraint(item.requirement), item.reason]));
  for (const constraint of contract.environment.compatibilityConstraints) {
    const reason = trusted.get(normalizeConstraint(constraint.requirement));
    if (reason === undefined) {
      blocked.push(`compatibility constraint ${constraint.requirement} is not in the project's trusted constraints file`);
    } else {
      warnings.push(`compatibility change: ${constraint.requirement} (${reason})`);
    }
  }

  if (contract.expectedRuntimeSeconds > input.commandTimeoutSeconds) {
    blocked.push(
      `the expected runtime (${contract.expectedRuntimeSeconds} s) exceeds the lab's command limit (${input.commandTimeoutSeconds} s)`,
    );
  }
  if (contract.metricParser.source === "stdout") {
    const problem = checkMetricPattern(contract.metricParser.pattern);
    if (problem) unusable.push(problem);
  }

  if (input.target) unusable.push(...targetViolations(input.target, { contract, adapter }));

  const outcome = blocked.length ? "policy_blocked" : unusable.length ? "inconclusive" : "approved";
  return { outcome, violations: [...blocked, ...unusable], warnings, planDigest: planDigest(contract, adapter) };
}

/** Whitespace- and case-insensitive form of a constraint line, for matching against the trusted file. */
function normalizeConstraint(requirement: string): string {
  return requirement.replace(/\s+/gu, "").toLowerCase();
}

/**
 * Finds the measured value written out literally in agent-controlled text.
 * Only values with at least three significant digits are checked, so small
 * constants such as 0.5 or 10 do not cause false alarms.
 */
export function findLiteral(value: number, texts: string[]): string | null {
  const forms = new Set([String(value), value.toFixed(2), value.toFixed(3), value.toFixed(4)]);
  for (const form of forms) {
    if (form.replace(/^-?0?\.?0*/u, "").replace(/[^0-9]/gu, "").length < 3) continue;
    const pattern = new RegExp(`(?<![0-9.])${form.replace(/[.-]/gu, "\\$&")}(?![0-9])`, "u");
    if (texts.some((text) => pattern.test(text))) return form;
  }
  return null;
}
