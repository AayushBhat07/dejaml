import { randomBytes } from "node:crypto";

import type { ClaimContract } from "@dejaml/contracts";
import { BlindingIntegrityError, sha256Hex } from "@dejaml/run-store";

import { canonicalJson } from "./contract.js";
import { acceptanceBound, runSpread } from "./interval.js";
import type { PaperClaim, RepositoryMapping } from "./roles.js";

/**
 * Blinded execution. Three information domains:
 *
 * - **Sealed target** (`SealedTarget`): the paper's reported value, the
 *   tolerance, the paper reference, the reviewed claim identity, the paper
 *   hash and a private nonce. Only trusted orchestrator code holds it before
 *   the reveal; a SHA-256 commitment to its canonical JSON is recorded before
 *   any execution agent starts. The nonce makes the commitment unguessable
 *   even for a low-entropy value such as 1.000.
 * - **Execution** (`executionClaim`, `executionContract`): method, dataset,
 *   split, preprocessing, metric name, unit and direction, commit, entry
 *   point, command, environment, limits and parser. Never the reported value,
 *   the tolerance, an expected result, a comparison or the paper reference.
 * - **Comparison** (`compareRevealed`): runs only after the observation and
 *   the blind review are locked, on the revealed and verified payload.
 */

/** Schema 1: one observed value against the fixed tolerance. Kept so older reports still verify. */
export const COMPARISON_RULE = "absolute_difference_within_tolerance" as const;
/** Schema 2 (#12): the mean of repeated runs against the tolerance or the 95% prediction interval, whichever is wider. */
export const INTERVAL_RULE = "within_tolerance_or_prediction_interval" as const;
export type ComparisonRule = typeof COMPARISON_RULE | typeof INTERVAL_RULE;

export type SealedTarget = {
  schemaVersion: 1 | 2;
  caseId: string | null;
  caseVersion: string | null;
  paperSha256: string;
  claimLocator: { page: number; location: string };
  metric: { name: string; unit: "fraction" | "percent" | "score" };
  reportedValue: number;
  tolerance: number;
  comparisonRule: ComparisonRule;
  /** 32 random bytes, hex: the commitment cannot be found by guessing the value. */
  nonce: string;
};

export type Sealed = { target: SealedTarget; canonical: string; commitment: string };

/** Seals a target. New studies seal schema 2; `schemaVersion: 1` is for tests and fixtures of older reports. */
export function sealTarget(
  input: Omit<SealedTarget, "schemaVersion" | "comparisonRule" | "nonce">,
  nonce = randomBytes(32).toString("hex"),
  schemaVersion: 1 | 2 = 2,
): Sealed {
  const target: SealedTarget = {
    schemaVersion,
    ...input,
    comparisonRule: schemaVersion === 1 ? COMPARISON_RULE : INTERVAL_RULE,
    nonce,
  };
  const canonical = canonicalJson(target);
  return { target, canonical, commitment: sha256Hex(canonical) };
}

/** Recomputes the commitment of the revealed payload; a mismatch is a typed integrity failure. */
export function revealTarget(sealed: { canonical: string; commitment: string }): SealedTarget {
  const recomputed = sha256Hex(sealed.canonical);
  if (recomputed !== sealed.commitment) {
    throw new BlindingIntegrityError(`the revealed target does not match its commitment (${recomputed} ≠ ${sealed.commitment})`);
  }
  return JSON.parse(sealed.canonical) as SealedTarget;
}

export type Comparison = {
  /** Schema 1: the one observed value. Schema 2: the mean of the runs. */
  observed: number;
  reported: number;
  absoluteDelta: number;
  tolerance: number;
  withinTolerance: boolean;
  rule: ComparisonRule;
  /** Schema 2 only: every run that was compared, and their spread. */
  observedValues?: number[];
  observedStd?: number;
  intervalHalfWidth?: number;
  /** max(tolerance, intervalHalfWidth): the bound actually applied. */
  bound?: number;
};

/**
 * The only comparison of an observation with the paper: ordinary code, after
 * the reveal. A schema 1 target compares its single value with the tolerance;
 * a schema 2 target compares the mean of the runs with the tolerance or the
 * 95% prediction interval, whichever is wider. Identical runs give the
 * schema 1 result.
 */
export function compareRevealed(target: SealedTarget, observed: number | readonly number[]): Comparison {
  const values = typeof observed === "number" ? [observed] : [...observed];
  if (target.comparisonRule !== INTERVAL_RULE) {
    if (values.length !== 1) throw new BlindingIntegrityError("a schema 1 target compares exactly one value");
    const value = values[0]!;
    const absoluteDelta = Math.abs(value - target.reportedValue);
    return {
      observed: value,
      reported: target.reportedValue,
      absoluteDelta: Math.round(absoluteDelta * 1e9) / 1e9,
      tolerance: target.tolerance,
      withinTolerance: absoluteDelta <= target.tolerance + 1e-9,
      rule: COMPARISON_RULE,
    };
  }
  const spread = runSpread(values);
  const bound = acceptanceBound(target.tolerance, spread);
  const absoluteDelta = Math.abs(spread.mean - target.reportedValue);
  return {
    observed: spread.mean,
    reported: target.reportedValue,
    absoluteDelta: Math.round(absoluteDelta * 1e9) / 1e9,
    tolerance: target.tolerance,
    withinTolerance: absoluteDelta <= bound + 1e-9,
    rule: INTERVAL_RULE,
    observedValues: values,
    observedStd: spread.std,
    intervalHalfWidth: spread.halfWidth,
    bound,
  };
}

// ---------------------------------------------------------------------------
// Leak detection: the forms in which a number is usually written.

type Unit = SealedTarget["metric"]["unit"];

/**
 * Textual forms of a value: its shortest form, fixed decimals, and the same
 * number on the other scale (fraction ↔ percent).
 *
 * `detect` (the default) keeps only forms with at least three significant
 * digits once leading and trailing zeros are dropped (`0.314`, `31.42`):
 * shorter forms such as `1.000` or `0.5` occur in ordinary text too often to
 * mean anything, so finding one proves nothing and refusing on it would block
 * honest work. `redact` also keeps every form written with a decimal point
 * (`1.0`, `1.000`, `100.0`), for withholding text; `withholdValue` leaves the
 * short roundings among them where they are plainly a setting.
 */
export function valueForms(value: number, unit: Unit | null = null, mode: "detect" | "redact" = "detect"): string[] {
  const forms = new Set<string>();
  const add = (number: number): void => {
    if (!Number.isFinite(number)) return;
    forms.add(String(number));
    for (let digits = 1; digits <= 6; digits += 1) forms.add(number.toFixed(digits));
  };
  add(value);
  if (unit === "fraction" || (unit === null && Math.abs(value) <= 1)) add(Math.round(value * 100 * 1e9) / 1e9);
  if (unit === "percent" || (unit === null && Math.abs(value) > 1 && Math.abs(value) <= 100)) add(Math.round((value / 100) * 1e12) / 1e12);
  const significant = (form: string): number =>
    form
      .replace(/[^0-9]/gu, "")
      .replace(/^0+/u, "")
      .replace(/0+$/u, "").length;
  return [...forms].filter((form) => significant(form) >= 3 || (mode === "redact" && form.includes(".") && significant(form) >= 1));
}

function formPattern(form: string): RegExp {
  // A whole number token: not part of a longer number or a version string such as 0.10.0.
  // PDF text often splits a decimal (`0 . 98`), which gives the value away just the same.
  const digits = form.replace("-", "\\-").replace(".", "(?:\\.|\\s+\\.\\s*)");
  return new RegExp(`(?<![0-9.])${digits}(?![0-9]|\\.[0-9])`, "u");
}

/** The first form of `value` found in `text`, or null. */
export function findValue(value: number, unit: Unit | null, text: string): string | null {
  for (const form of valueForms(value, unit)) if (formPattern(form).test(text)) return form;
  return null;
}

type SealedValue = { value: number; unit: Unit };
/** What must stay hidden: the value of the claim under study, and those of the paper's other sealed claims. */
export type SealedValues = SealedValue & { others?: SealedValue[] };

const everySealed = (sealed: SealedValues): SealedValue[] => [sealed, ...(sealed.others ?? [])];

/** The first form of any sealed value found in `text`, or null. */
export function findSealed(sealed: SealedValues, text: string): string | null {
  for (const { value, unit } of everySealed(sealed)) {
    const found = findValue(value, unit, text);
    if (found) return found;
  }
  return null;
}

/** `withholdValue` for every sealed value. */
export function withholdSealed(sealed: SealedValues, text: string): string {
  return everySealed(sealed).reduce((out, { value, unit }) => withholdValue(value, unit, out), text);
}

/** `withholdInJson` for every sealed value. */
export function withholdSealedInJson<T>(sealed: SealedValues, json: T): T {
  return everySealed(sealed).reduce((out, { value, unit }) => withholdInJson(value, unit, out), json);
}

/** Names of results. A number after one of these is never a setting. */
const RESULT_NAME =
  /^(?:acc|accuracy|accuracies|score|scores|f1|f|auc|auroc|auprc|roc|ap|map|error|err|precision|recall|result|results|r2|r²|r\^2|rmse|mse|mae|mape|nll|crps|brier|loss|mcc|kappa|ndcg|iou|dice|sensitivity|specificity|correlation|likelihood|performance|metric|value|mean|median|average|avg|std|total|overall|best|final|reported|published|paper|ours|expected|target|measured|observed|obtained|p)$/iu;
/** Names that are settings wherever they stand, even in a sentence about a result. */
const SETTING_NAME =
  /^(?:alpha|beta|gamma|delta|lambda|eta|theta|mu|nu|rho|sigma|tau|epsilon|eps|[αβγδλημνρστε]|rate|lr|momentum|dropout|decay|threshold|cutoff|ratio|fraction|quantile|level|subsample|colsample|bytree|temperature|penalty|regularization|regularisation|coefficient|weight|size|split|seed|step|steps|width|bandwidth|scale|discount|damping|shrinkage|version|c)$/iu;
const LISTED = String.raw`(?:[-+]?\d*\.?\d+(?:e[-+]?\d+)?|\[withheld\])`;
/** `name = `, `name of `, `--name `, or any of these followed by the start of a list, right before a number. */
const NAMED = new RegExp(
  String.raw`(--?)?([\p{L}][\p{L}\p{N}_.²^@-]*)["'\x60)]*\s*(==|[=:≤≥<>~∈]=?|\s(?:is|are|of|in|to|at|was|set to|equal to|from)\s|\s)\s*[[({"'\x60]*(?:${LISTED}\s*(?:,\s*(?:and\s|or\s)?|and\s|or\s|to\s|[-–])\s*)*$`,
  "iu",
);
const RESULT_WORD =
  /\b(?:accurac\w*|scores?|f1|auc|auroc|errors?|precision|recall|results?|rmse|mse|mae|nll|loss|reports?|reported|achiev\w*|obtain\w*|reach\w*|attain\w*)\b|R(?:²|\^?2)/iu;

/**
 * Whether the number that follows `before` is plainly a named setting
 * (`beta=0.9`, `--dropout 0.9`, `learning rates 0.1 and 0.9`), not a result.
 * A name nobody can place counts as a setting only as an option or an assigned
 * identifier, and only when its sentence so far does not speak of a result.
 */
export function namesSetting(before: string): boolean {
  const match = NAMED.exec(before.slice(-200));
  if (!match) return false;
  const [, flag, name = "", relation = ""] = match;
  const parts = name
    .replace(/([a-z])([A-Z])/gu, "$1 $2")
    .split(/[\s_.@-]+/u)
    .filter(Boolean);
  const last = (parts.at(-1) ?? "").replace(/(?<=\p{L}{3})s$/iu, "");
  const setting = SETTING_NAME.test(last) || SETTING_NAME.test(parts.at(-1) ?? "");
  if (parts.some((part) => RESULT_NAME.test(part) && !SETTING_NAME.test(part))) return false;
  if (setting) return true;
  // `BOSS = 0.9` may be a method and its score; an identifier such as `max_samples` or `n` is not.
  if (!flag && !(/[=≤≥<>∈]/u.test(relation) && (relation === "==" || name.includes("_") || name.length <= 2))) return false;
  const sentence =
    before
      .slice(-200, before.length - match[0].length)
      .split(/[.;\n]\s/u)
      .at(-1) ?? "";
  return !RESULT_WORD.test(sentence);
}

/**
 * Replaces every form of `value` in `text` with a neutral marker. The value
 * itself and its close roundings go everywhere. A short rounding (0.9 for
 * 0.884) stays where it is plainly a named setting: hiding `beta=0.9` would
 * make an agent guess the experiment. `before` is what stands in front of
 * `text` when it is one entry of a larger value.
 */
export function withholdValue(value: number, unit: Unit | null, text: string, before = ""): string {
  let out = text;
  const digits = (form: string): number => form.replace(/[^0-9]/gu, "").replace(/^0+|0+$/gu, "").length;
  const same = (form: string): boolean => [value, value * 100, value / 100].some((item) => Math.abs(Number(form) - item) < 1e-9);
  for (const form of valueForms(value, unit, "redact").sort((a, b) => b.length - a.length)) {
    const short = digits(form) < 3 && !same(form);
    out = out.replace(new RegExp(formPattern(form).source, "gu"), (found: string, offset: number) =>
      short && namesSetting(before + out.slice(0, offset)) ? found : "[withheld]",
    );
  }
  return out;
}

/** Applies `withholdValue` to every string inside a JSON value, and nulls numbers equal to it. */
export function withholdInJson<T>(value: number, unit: Unit | null, json: T): T {
  const walk = (item: unknown, before = ""): unknown => {
    if (typeof item === "string") return withholdValue(value, unit, item, before);
    // An option and its value are two entries of a command: `--beta`, `0.9`.
    if (Array.isArray(item))
      return item.map((entry, index) => {
        const previous: unknown = item[index - 1];
        return walk(entry, typeof previous === "string" && /^--?[A-Za-z][\w-]*$/u.test(previous) ? `${previous} ` : "");
      });
    if (item && typeof item === "object") return Object.fromEntries(Object.entries(item).map(([key, entry]) => [key, walk(entry)]));
    if (typeof item === "number" && item === value) return null;
    return item;
  };
  return walk(json) as T;
}

/**
 * Language that states what the result should be, in a plan. Each pattern
 * needs a metric word and a number or a comparison with the paper, so plain
 * planning text ("the paper's accuracy", "stop within 600 seconds") passes.
 */
const METRIC_WORD = String.raw`(?:accuracy|score|f1|auc|error|metric|precision|recall|result)`;
/** A number that can be a metric value: with a decimal point, or a percentage. */
const NUMBER = String.raw`(?:\d*\.\d+|\d+\s*(?:%|percent))`;
const EXPECTATION = [
  new RegExp(String.raw`\b(?:expected|target|reported|published|paper'?s?)\s*[_-]?\s*${METRIC_WORD}\b[^\n]{0,30}${NUMBER}`, "iu"),
  new RegExp(String.raw`\b${METRIC_WORD}\b[^\n]{0,40}\b(?:should|must|will|expected to)\b[^\n]{0,30}${NUMBER}`, "iu"),
  new RegExp(String.raw`\b(?:expect\w*|should|must|will)\b[^\n]{0,30}\b${METRIC_WORD}\b[^\n]{0,30}${NUMBER}`, "iu"),
  new RegExp(
    String.raw`\b${METRIC_WORD}\b[^\n]{0,30}\b(?:close to|approximately|around|roughly|about|near|within)\s+(?:±\s*)?${NUMBER}`,
    "iu",
  ),
  new RegExp(String.raw`\btolerance\b[^\n]{0,20}${NUMBER}`, "iu"),
  /\b(?:higher|lower|better|worse)\s+than\s+(?:the\s+)?(?:paper|reported|published)\b/iu,
];

export function statesExpectation(text: string): boolean {
  return EXPECTATION.some((pattern) => pattern.test(text));
}

/** Code that would report success without measuring, or behave differently near a target. */
const RIGGED = [
  /\bisclose\s*\(/u,
  /\babs\s*\([^)\n]*-[^)\n]*\)\s*[<>]=?/u,
  /\b(expected|target|reported|paper)_?(value|accuracy|score|result)\b/iu,
  /\btolerance\b/iu,
  // A metric line printed with a literal number instead of a computed one.
  /print\s*\(\s*f?["'][^"'\n]*(accuracy|score|f1|auc)[^"'\n{]*?[:=]\s*\d/iu,
];

export function riggedAdapter(source: string): string | null {
  return RIGGED.some((pattern) => pattern.test(source))
    ? "the adapter contains code that states or tests against an expected result"
    : null;
}

// ---------------------------------------------------------------------------
// Execution-domain views.

export type MetricDirection = "higher_is_better" | "lower_is_better";

export function metricDirection(name: string): MetricDirection {
  return /loss|error|misclassif|rmse|mse|mae|mape|nll|negative log|crps|brier|perplexity|distance|regret|\b(?:wer|cer|eer|ece)\b/iu.test(
    name,
  )
    ? "lower_is_better"
    : "higher_is_better";
}

export type ExecutionClaim = {
  method: string;
  dataset: string;
  split: string;
  preprocessing: string;
  seedPolicy: string;
  metric: { name: string; unit: string; direction: MetricDirection };
};

/** What execution agents learn of the Paper Analyst's claim: what to measure, never what the paper measured. */
export function executionClaim(claim: PaperClaim, sealed: SealedValues | null): ExecutionClaim {
  const view: ExecutionClaim = {
    method: claim.method,
    dataset: claim.dataset,
    split: claim.split,
    preprocessing: claim.preprocessing,
    seedPolicy: claim.seedPolicy,
    metric: { name: claim.metric.name, unit: claim.metric.unit, direction: metricDirection(claim.metric.name) },
  };
  return sealed ? withholdSealedInJson(sealed, view) : view;
}

export type ExecutionContract = Omit<ClaimContract, "reportedValue" | "tolerance" | "paperReference" | "metric"> & {
  metric: { name: string; unit: ClaimContract["metric"]["unit"]; direction: MetricDirection };
};

/** The approved contract as execution agents and the blind Reviewer see it. */
export function executionContract(contract: ClaimContract): ExecutionContract {
  const { reportedValue: _value, tolerance: _tolerance, paperReference: _reference, metric, ...rest } = contract;
  return { ...rest, metric: { name: metric.name, unit: metric.unit, direction: metricDirection(metric.name) } };
}

/** A repository mapping with every form of the sealed value withheld, before it is forwarded. */
export function forwardableMapping(mapping: RepositoryMapping, sealed: SealedValues | null): RepositoryMapping {
  return sealed ? withholdSealedInJson(sealed, mapping) : mapping;
}

// ---------------------------------------------------------------------------
// The observation lock.

export type ObservationEngineer = {
  engineerAgentId: string;
  label: string;
  receiptId: string | null;
  exitCode: number | null;
  timedOut: boolean;
  stdoutSha256: string | null;
  stderrSha256: string | null;
  artifacts: Array<{ path: string; sha256: string }>;
  metricOk: boolean;
  metricSource: string | null;
  rawValue: number | null;
  observedValue: number | null;
  problem: string | null;
  /** Repeat runs of the same approved command by code (#12), present when repeats were attempted. */
  repeats?: ObservationRepeat[];
};

export type ObservationRepeat = {
  index: number;
  seed: number | null;
  receiptId: string | null;
  exitCode: number | null;
  timedOut: boolean;
  stdoutSha256: string | null;
  observedValue: number | null;
  problem: string | null;
};

export type Observation = {
  schemaVersion: 1;
  runId: string;
  round: number;
  metric: { name: string; unit: string; parser: unknown };
  planDigest: string;
  repository: { url: string; commitSha: string; manifestSha256: string | null; projectionSha256: string | null };
  environment: {
    digest: string;
    labImageId: string | null;
    labImageDigest: string | null;
    dependencyManifestSha256: string | null;
    platform: string;
  };
  datasets: Array<{ name: string; sha256: string }>;
  engineers: ObservationEngineer[];
};

export function lockObservation(observation: Observation): { canonical: string; commitment: string } {
  const canonical = canonicalJson(observation);
  return { canonical, commitment: sha256Hex(canonical) };
}

export function environmentDigest(environment: Omit<Observation["environment"], "digest">): string {
  return sha256Hex(canonicalJson(environment));
}

/** A metric value that cannot be right for its unit, or null when it is plausible. */
export function implausibleValue(value: number, unit: string): string | null {
  if (!Number.isFinite(value)) return "the metric is not a finite number";
  if (unit === "fraction" && (value < 0 || value > 1)) return `a fraction must be between 0 and 1 (got ${value})`;
  if (unit === "percent" && (value < 0 || value > 100)) return `a percentage must be between 0 and 100 (got ${value})`;
  return null;
}
