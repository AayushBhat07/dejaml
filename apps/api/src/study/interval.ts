/**
 * Run-to-run spread of the official command (#12). The approved command runs
 * more than once; the paper's value is accepted when it lies inside the 95%
 * prediction interval of those runs, or inside the fixed tolerance, whichever
 * is wider. With identical runs (deterministic code) the interval is zero and
 * the rule is exactly the fixed-tolerance rule.
 */

/** Two-sided 95% Student t quantiles, t(0.975, df), for df = 1..9 (at most 10 runs). */
export const T_975: Readonly<Record<number, number>> = Object.freeze({
  1: 12.706,
  2: 4.303,
  3: 3.182,
  4: 2.776,
  5: 2.571,
  6: 2.447,
  7: 2.365,
  8: 2.306,
  9: 2.262,
});

/** Most runs one engineer makes: the first official run and up to nine repeats. */
export const MAX_RUNS = 10;

/** A spread wider than this many tolerances cannot confirm or refute a claim. */
export const SPREAD_CAP_TOLERANCES = 5;

export type RunSpread = {
  n: number;
  mean: number;
  /** Sample standard deviation (n − 1); 0 for a single run. */
  std: number;
  /** Half-width of the 95% prediction interval for one more run: t(0.975, n−1) · s · √(1 + 1/n); 0 for one run or no spread. */
  halfWidth: number;
};

const round = (value: number): number => Math.round(value * 1e9) / 1e9;

export function runSpread(values: readonly number[]): RunSpread {
  if (values.length === 0) throw new Error("no values");
  if (values.length > MAX_RUNS) throw new Error(`at most ${MAX_RUNS} runs are supported`);
  const n = values.length;
  // Identical runs keep their exact value, so deterministic code compares exactly as with one run.
  const identical = values.every((value) => value === values[0]);
  const mean = identical ? values[0]! : values.reduce((sum, value) => sum + value, 0) / n;
  if (identical) return { n, mean, std: 0, halfWidth: 0 };
  const variance = values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (n - 1);
  const std = Math.sqrt(variance);
  // Rounding noise in identical values must not open an interval.
  const halfWidth = std < 1e-12 ? 0 : T_975[n - 1]! * std * Math.sqrt(1 + 1 / n);
  return { n, mean, std: round(std), halfWidth: round(halfWidth) };
}

/** The bound the paper's value must fall within: the tolerance, or the interval when it is wider. */
export function acceptanceBound(tolerance: number, spread: RunSpread): number {
  return Math.max(tolerance, spread.halfWidth);
}

/** True when the runs spread so widely that no comparison can be trusted. */
export function spreadTooWide(tolerance: number, spread: RunSpread): boolean {
  return spread.halfWidth > SPREAD_CAP_TOLERANCES * tolerance + 1e-9;
}

/**
 * How many repeats to make: the configured number, or enough to match the runs
 * the paper averages when each repeat can take its own seed, and never more
 * than fit in the time budget. A configured 0 turns repeats off.
 */
export function repeatCount(input: {
  configured: number;
  paperRuns: number | null;
  seeded: boolean;
  firstRunMs: number;
  budgetMs: number;
}): { wanted: number; count: number } {
  const configured = Math.min(4, Math.max(0, Math.floor(input.configured)));
  const asPaper = configured > 0 && input.seeded && input.paperRuns ? Math.min(MAX_RUNS, input.paperRuns) - 1 : 0;
  const wanted = Math.max(configured, asPaper);
  return { wanted, count: Math.min(wanted, Math.floor(input.budgetMs / Math.max(1, input.firstRunMs))) };
}

/** Where the approved command takes its seed (the plan's `seed`). */
export type SeedSpec = { argName: string } | { env: string };

/**
 * The approved argv for repeat `index` (1, 2, ...). With a seed flag, repeat i
 * passes the original seed + i (or i when the command set none); with a seed
 * variable, it sets that variable. Without a seed the command is unchanged.
 */
export function seededCommand(
  argv: readonly string[],
  seed: SeedSpec | null,
  index: number,
): { argv: string[]; env: Record<string, string>; seed: number | null } {
  if (!seed) return { argv: [...argv], env: {}, seed: null };
  if ("env" in seed) return { argv: [...argv], env: { [seed.env]: String(index) }, seed: index };
  const out = [...argv];
  const flag = seed.argName;
  const at = out.indexOf(flag);
  if (at >= 0 && at + 1 < out.length) {
    const base = Number(out[at + 1]);
    const value = Number.isInteger(base) ? base + index : index;
    out[at + 1] = String(value);
    return { argv: out, env: {}, seed: value };
  }
  const joined = out.findIndex((item) => item.startsWith(`${flag}=`));
  if (joined >= 0) {
    const base = Number(out[joined]!.slice(flag.length + 1));
    const value = Number.isInteger(base) ? base + index : index;
    out[joined] = `${flag}=${value}`;
    return { argv: out, env: {}, seed: value };
  }
  out.push(flag, String(index));
  return { argv: out, env: {}, seed: index };
}
