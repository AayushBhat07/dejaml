import { readFile } from "node:fs/promises";

import { z } from "zod";

import { metricDirection } from "./blinding.js";
import { isDefaultCondition, type StudyCondition } from "./condition.js";
import { quoteProblem, TOLERANCE } from "./contract.js";
import { type PaperClaim, PaperClaimResultSchema, PaperClaimSchema, PlanSchema, type ProposedPlan } from "./roles.js";

/**
 * Open studies only (6.16). The Paper Analyst lists the settings the paper
 * states for its claim, the Planner says what the repository does for each,
 * and code checks both quotes. The list is fixed before anything runs, so no
 * difference can be picked because of the result. Reviewed targets and
 * research conditions keep their published protocol.
 */

export const SETTING_KINDS = [
  "dataset",
  "split",
  "metric",
  "preprocessing",
  "model",
  "hyperparameter",
  "model_selection",
  "training",
  "runs_or_seeds",
] as const;

const PaperSettingSchema = z.object({
  kind: z.enum(SETTING_KINDS),
  statement: z
    .string()
    .min(1)
    .max(300)
    .describe(
      "One setting in plain words with its rule or value, e.g. `the number of boosting rounds is the one with the best validation log-likelihood`.",
    ),
  page: z.number().int().positive(),
  excerpt: z.string().min(1).max(600).describe("Copied verbatim from that page."),
});

const ReportedSpreadSchema = z.object({
  value: z.number().finite().positive().describe("The number after ±, in the claim's unit."),
  kind: z.enum(["standard_deviation", "standard_error", "confidence_interval", "not_stated"]),
  page: z.number().int().positive(),
  excerpt: z.string().min(1).max(600).describe("Copied verbatim from that page; it must contain the number."),
});
export type ReportedSpread = z.infer<typeof ReportedSpreadSchema>;

const OpenClaimSchema = PaperClaimSchema.extend({
  reportedSpread: ReportedSpreadSchema.nullable()
    .default(null)
    .describe("The ± the paper prints for this very number, or null when it prints none. Never one you worked out."),
  settings: z.array(PaperSettingSchema).max(12).default([]),
  runsAveraged: z
    .number()
    .int()
    .min(2)
    .max(1_000)
    .nullable()
    .default(null)
    .describe(
      "How many runs or seeds the paper says this number averages; null when it does not say. Folds of one cross-validation are not runs.",
    ),
});
export const OpenPaperClaimResultSchema = PaperClaimResultSchema.extend({
  claim: OpenClaimSchema.nullable(),
  otherClaims: z.array(OpenClaimSchema).max(3).default([]).describe("Claims to try, in this order, when `claim` cannot run."),
});
export type OpenPaperClaimResult = z.infer<typeof OpenPaperClaimResultSchema>;
/** The claim of an open study; older and reviewed studies carry none of these fields. */
export type OpenClaim = PaperClaim & Partial<Pick<z.infer<typeof OpenClaimSchema>, "reportedSpread" | "settings" | "runsAveraged">>;

const SettingCheckSchema = z.object({
  id: z.string().min(1).max(10).describe("The id of the paper setting."),
  status: z.enum(["matches", "differs", "not_found"]).describe("What the code does when run as you plan it."),
  path: z
    .string()
    .min(1)
    .max(300)
    .nullable()
    .describe("The file that decides it, relative to the repository root; null only for not_found."),
  excerpt: z.string().min(1).max(600).nullable().describe("The deciding lines, copied verbatim from that file; null only for not_found."),
  note: z.string().min(1).max(500).describe("What the code or the authors' own instructions do instead, or why it could not be found."),
});
export type ProposedCheck = z.infer<typeof SettingCheckSchema>;
export const OpenPlanSchema = PlanSchema.extend({ settingChecks: z.array(SettingCheckSchema).max(12).default([]) });
export type OpenPlan = ProposedPlan & { settingChecks?: ProposedCheck[] };

/** One paper setting next to the code, as the report shows it. */
export type SettingCheck = {
  id: string;
  kind: (typeof SETTING_KINDS)[number];
  statement: string;
  page: number;
  status: ProposedCheck["status"];
  path: string | null;
  line: number | null;
  excerpt: string | null;
  note: string;
};

export const ANALYST_SETTINGS = [
  "settings: list up to 12 settings the paper states that shape this number: dataset version, split, metric definition, preprocessing, model variant, hyperparameters, how the final model or the number of rounds, epochs or layers is chosen (model_selection), training, and how many runs are averaged. Give each its rule or value, not only its topic: write which criterion selects the model, not that a validation set is used. Never put a result in a setting.",
  "reportedSpread: when the paper prints a ± for this very number, give it and what the paper says it is; otherwise null.",
  "runsAveraged: when the paper says this number is the mean of several runs or seeds, give how many; otherwise null.",
  "otherClaims: `claim` stays your first choice. Add up to three more numeric claims of this paper, best first, that code tries only when the ones before cannot run at all. Choose claims that could run where the first one could not: a smaller dataset or one the authors include, a lighter method, a single script. Each has its own page and verbatim excerpt; at most five settings each, the ones that matter most. Leave it empty when the paper has no other claim a CPU could check.",
].join("\n");

export const PLANNER_SETTINGS =
  "settingChecks: for every entry of paperSettings, read the code and say whether running it as you plan matches the paper, differs, or cannot be found, with the deciding lines copied verbatim from the repository. Look at defaults, at the arguments your command passes, and at the authors' own run scripts. Report a difference even when it seems harmless; a difference is never a reason to block, and never change the code to remove it. Do this also when you finish blocked. A number shown as [withheld] in a setting is hidden on purpose: never guess it. Use the value the repository gives that setting; when it gives none and your command needs it, finish blocked and name the setting.";

/** Only open studies in the ordinary blind condition compare the paper with the code. */
export function comparesCode(study: { target: unknown; condition: StudyCondition }): boolean {
  return !study.target && isDefaultCondition(study.condition);
}

/** How many runs the paper says its number averages, in an open study; null when it does not say. */
export function paperRuns(study: {
  target: unknown;
  condition: StudyCondition;
  paperOut?: { result?: { claim?: PaperClaim | null } | null } | null;
}): number | null {
  return comparesCode(study) ? ((study.paperOut?.result?.claim as OpenClaim | null | undefined)?.runsAveraged ?? null) : null;
}

/** The paper's number of runs when one approved command does not already make them all; null when there is nothing left to average. */
export function runsLeftToCode(
  study: Parameters<typeof paperRuns>[0] & {
    planOut?: { settingChecks?: SettingCheck[] | null; workshop?: { outcome: string; runsInCommand: number } | null } | null;
  },
): number | null {
  const stated = paperRuns(study);
  const { workshop, settingChecks } = study.planOut ?? {};
  if (stated === null) return null;
  const covered =
    workshop?.outcome === "frozen"
      ? workshop.runsInCommand >= stated
      : (settingChecks ?? []).some((item) => item.kind === "runs_or_seeds" && item.status === "matches");
  return covered ? null : stated;
}

/** One rule for every blind Reviewer, so a paper's text and its script cannot each rule the other out. */
export const SEVERAL_RUNS =
  "The paper says its number averages `paperRuns` runs. The approved command is one run of the authors' script, and code repeats it with other seeds when it can (repeatRuns). That the script or this run makes fewer runs than the paper is not a reason for `not_equivalent` or `insufficient_evidence`: judge the single run against the authors' script, name the difference in your notes, and give at most `partially_equivalent`. Code states the number of runs next to the result. A script or wrapper changed to loop over more runs than the authors' script makes is still a change to judge as usual.";

/** What the result must say when it averages fewer runs than the paper; the runs that count are the ones with a value. */
export function fewerRuns(stated: number | null, made: number): string | null {
  return stated !== null && made > 0 && made < stated
    ? `the paper's number averages ${stated} runs, and this result ${made === 1 ? "is one run" : `averages ${made}`}`
    : null;
}

/** Problems with what the analyst quoted, so it can fix them before finishing. */
export function claimQuoteProblems(claim: OpenClaim, pages: ReadonlyArray<{ pageNumber: number; text: string }>): string[] {
  const problems = (claim.settings ?? []).flatMap((setting, index) => {
    const problem = quoteProblem(setting, pages);
    return problem ? [`settings[${index}]: ${problem}`] : [];
  });
  const spread = claim.reportedSpread;
  const problem = spread ? quoteProblem(spread, pages, spread.value) : null;
  return problem ? [...problems, `reportedSpread: ${problem}`] : problems;
}

export type Tolerance = { value: number; source: "paper" | "default"; note: string };

/** A paper's ± above this share of its value would let almost any run pass, so the default is used instead. */
const WIDEST_SPREAD = 0.25;

/** Half of the last decimal place a number is written with: 0.8 gives 0.05. */
function halfLastDigit(value: number): number {
  const decimals = String(value).split(".")[1]?.length ?? 0;
  return Number((0.5 * 10 ** -decimals).toFixed(decimals + 1));
}

/**
 * How far a rerun may be from the paper's number, fixed when the number is
 * sealed: the paper's own ± when it prints one, else a default by kind of number.
 */
export function toleranceFor(claim: OpenClaim): Tolerance {
  const { unit, name } = claim.metric;
  const size = Math.abs(claim.reportedValue);
  const spread = claim.reportedSpread ?? null;
  if (spread && spread.value <= WIDEST_SPREAD * size) {
    const kind = spread.kind === "not_stated" ? "the paper does not say what it measures" : spread.kind.replaceAll("_", " ");
    return { value: spread.value, source: "paper", note: `the ±${spread.value} the paper prints (${kind})` };
  }
  const why = spread ? `the paper's ±${spread.value} is too wide to test anything` : "the paper gives no tolerance";
  const isError = metricDirection(name) === "lower_is_better";
  const share = Math.round(size * 0.05 * 1e6) / 1e6;
  // A score with no fixed scale, such as NLL or RMSE, needs a bound that grows with its size.
  if (unit === "score" && size > 0 && (size > 1 || isError))
    return { value: share, source: "default", note: `${why}, so ±5% of its value is used` };
  // ±2 points around an error of 1.48% would accept any run down to 0%. Below half the last printed digit, rounding alone would fail a run.
  if (unit !== "score" && size > 0 && isError) {
    const value = Math.max(share, halfLastDigit(size));
    if (value < TOLERANCE[unit]) return { value, source: "default", note: `${why}, so ±5% of its value is used for a small error rate` };
  }
  return { value: TOLERANCE[unit], source: "default", note: `${why}, so the default for this kind of number is used` };
}

/** The settings as the blind Planner sees them: no page and no quote, which may sit next to a result. */
export function paperSettings(claim: OpenClaim): Array<{ id: string; kind: string; statement: string }> {
  return (claim.settings ?? []).map(({ kind, statement }, index) => ({ id: `s${index + 1}`, kind, statement }));
}

/** Settings the Planner skipped or answered without evidence, as problems it can fix. */
export function missingChecks(settings: ReadonlyArray<{ id: string }>, checks: readonly ProposedCheck[]): string[] {
  return settings.flatMap(({ id }) => {
    const check = checks.find((item) => item.id === id);
    if (!check) return [`settingChecks has no entry for ${id}`];
    return check.status !== "not_found" && !(check.path && check.excerpt) ? [`settingChecks ${id}: give path and excerpt`] : [];
  });
}

const squash = (text: string): string => text.replace(/\s+/gu, " ").trim();

/** The line where a quote starts in a file, ignoring spacing, or null when it is not there. */
export function findQuote(text: string, quote: string): number | null {
  const wanted = squash(quote);
  if (!wanted) return null;
  let joined = "";
  const starts: Array<{ at: number; line: number }> = [];
  for (const [index, line] of text.split("\n").entries()) {
    const content = squash(line);
    if (!content) continue;
    if (joined) joined += " ";
    starts.push({ at: joined.length, line: index + 1 });
    joined += content;
  }
  const at = joined.indexOf(wanted);
  return at < 0 ? null : (starts.findLast((item) => item.at <= at)?.line ?? null);
}

/** Checks every answer against the checkout itself; an answer whose code is not there becomes not_found. */
export async function verifyChecks(
  claim: OpenClaim,
  proposed: readonly ProposedCheck[],
  resolvePath: (path: string) => Promise<string>,
): Promise<SettingCheck[]> {
  return Promise.all(
    (claim.settings ?? []).map(async ({ kind, statement, page }, index) => {
      const id = `s${index + 1}`;
      const answer = proposed.find((item) => item.id === id);
      const base = { id, kind, statement, page };
      const none = (note: string): SettingCheck => ({ ...base, status: "not_found", path: null, line: null, excerpt: null, note });
      if (!answer) return none("not checked");
      if (answer.status === "not_found" || !answer.path || !answer.excerpt) return none(answer.note);
      const line = await resolvePath(answer.path)
        .then((path) => readFile(path, "utf8"))
        .then((text) => findQuote(text, answer.excerpt!))
        .catch(() => null);
      if (line === null) return none("the cited code was not found in the repository");
      return { ...base, status: answer.status, path: answer.path, line, excerpt: answer.excerpt, note: answer.note };
    }),
  );
}

export function describeDifference(check: SettingCheck): string {
  return `the paper says "${check.statement}", but the code differs (${check.path}:${check.line}): ${check.note}`;
}
