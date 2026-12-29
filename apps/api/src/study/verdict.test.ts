import { buildPlatformSpec, type ClaimContract } from "@dejaml/contracts";
import { describe, expect, it } from "vitest";

import { canonicalJson, checkExcerpt, checkMetricPattern, findLiteral, planDigest, reconcile, reviewPolicy } from "./contract.js";
import { convertUnit, matchAllBounded, parseMetric } from "./metric.js";
import type { PaperClaim, Plan, Review } from "./roles.js";
import {
  applySupervisor,
  decideStatus,
  type EngineerOutcome,
  findConsensus,
  type RepeatRun,
  runStatusFor,
  terminalStageFor,
} from "./verdict.js";

const SHA = "a".repeat(64);
const COMMIT = "b".repeat(40);
const platform = buildPlatformSpec({ architecture: "amd64", python: "3.13" });

const claim: PaperClaim = {
  method: "Random Forest",
  dataset: "UCI Urban Land Cover",
  split: "official test set",
  preprocessing: "not stated",
  seedPolicy: "not stated",
  metric: { name: "accuracy", unit: "percent" },
  reportedValue: 81.66,
  page: 4,
  location: "Table 2",
  excerpt: "RF 81.66",
  missingFields: [],
};

const plan: Plan = {
  status: "ready",
  summary: "run train.py",
  blockedReason: null,
  entrypoint: "train.py",
  command: { argv: ["python", "train.py", "--seed", "0"], cwd: "work/repo" },
  python: "3.11",
  requirements: ["scikit-learn==1.5.2"],
  compatibilityConstraints: [],
  dataset: { name: "UCI", source: { kind: "repository", paths: ["data/train.csv"] } },
  metricParser: { source: "stdout", pattern: "accuracy: ([0-9.]+)" },
  expectedRuntimeSeconds: 60,
  stopConditions: ["exit non-zero"],
  adapter: null,
  risks: [],
};

function contractFor(changes: Partial<Plan> = {}): ClaimContract {
  const result = reconcile({
    claim,
    plan: { ...plan, ...changes },
    repository: { url: "https://github.com/x/y", commitSha: COMMIT },
    platform,
  });
  if (!result.ok) throw new Error(result.reasons.join("; "));
  return result.contract;
}

const files = new Set(["train.py", "data/train.csv", "README.md"]);
const screen = {
  screen: (requirements: string[]) => ({
    refused: requirements
      .filter((item) => /torch|cuda|rocm/iu.test(item))
      .map((requirement) => ({ requirement, code: "gpu_package", reason: "GPU packages are refused" })),
  }),
};
const dependencies = {
  ...screen,
  check: async () => ({ ok: true, detail: {} }),
  prepare: async () => {
    throw new Error("unused");
  },
  release: async () => ({ removed: true }),
};
const policy = (contract: ClaimContract, adapter: Plan["adapter"] = null, datasetHosts: string[] = []) =>
  reviewPolicy({
    contract,
    adapter,
    repository: { commitSha: COMMIT, files },
    datasetPolicy: { allowedHosts: datasetHosts, maxRedirects: 3, maxBytes: 1024, timeoutMs: 1000 } as never,
    dependencies,
    commandTimeoutSeconds: 900,
    trustedConstraints: [{ requirement: "numpy<2", reason: "the code uses np.float, removed in NumPy 1.24" }],
  });

describe("claim contract and policy review", () => {
  it("reconciles the claim and the plan into one contract with the plan's Python and the unit's tolerance", () => {
    const contract = contractFor();
    expect(contract.environment.platform).toMatchObject({ containerPlatform: "linux/amd64", python: { version: "3.11", abi: "cp311" } });
    expect(contract.tolerance).toBe(2);
    expect(contract.reportedValue).toBe(81.66);
    expect(reconcile({ claim, plan: { ...plan, entrypoint: "../x.py" }, repository: { url: "u", commitSha: COMMIT }, platform }).ok).toBe(
      false,
    );
  });

  it("applies only constraints from the trusted constraints file and reports each one", () => {
    const trusted = policy(contractFor({ compatibilityConstraints: [{ requirement: "NumPy < 2", reason: "planner's words" }] }));
    expect(trusted.outcome).toBe("approved");
    expect(trusted.warnings.join(" ")).toMatch(/numpy.*np\.float/iu);
    const untrusted = policy(contractFor({ compatibilityConstraints: [{ requirement: "scikit-learn==0.20", reason: "older API" }] }));
    expect(untrusted.outcome).toBe("policy_blocked");
    expect(untrusted.violations.join(" ")).toMatch(/not in the project's trusted constraints file/u);
  });

  it("accepts data bundled in a package only when that package is pinned exactly", () => {
    const dataset = {
      name: "UCR GunPoint",
      source: { kind: "package" as const, package: "pyts", path: "datasets/cached_datasets/UCR/GunPoint" },
    };
    expect(policy(contractFor({ dataset, requirements: ["pyts==0.10.0", "numpy==1.23.5"] })).outcome).toBe("approved");
    const loose = policy(contractFor({ dataset, requirements: ["pyts>=0.10"] }));
    expect(loose.outcome).toBe("inconclusive");
    expect(loose.violations.join(" ")).toMatch(/must pin exactly/u);
  });

  it("requires the claim's excerpt verbatim on its cited page with the reported value", () => {
    const pages = [{ pageNumber: 4, text: "Adiac ECG200 GunPoint\npyts 0.752 0.870 1.000\nTable 2: Accuracy scores" }];
    const cited = { ...claim, page: 4, excerpt: "pyts 0.752 0.870 1.000", reportedValue: 1 };
    const repository = { url: "https://github.com/x/y", commitSha: COMMIT };
    expect(reconcile({ claim: cited, plan, repository, platform, pages }).ok).toBe(true);
    expect(reconcile({ claim: { ...cited, excerpt: "pyts 0.99" }, plan, repository, platform, pages })).toMatchObject({
      ok: false,
      reasons: [expect.stringMatching(/not on page 4/u)],
    });
    expect(reconcile({ claim: { ...cited, reportedValue: 0.9 }, plan, repository, platform, pages })).toMatchObject({
      ok: false,
      reasons: [expect.stringMatching(/reported value/u)],
    });
    expect(reconcile({ claim: { ...cited, page: 9 }, plan, repository, platform, pages }).ok).toBe(false);
  });

  it("approves a faithful plan with a stable digest", () => {
    const contract = contractFor();
    const review = policy(contract);
    expect(review).toMatchObject({ outcome: "approved", violations: [] });
    expect(review.planDigest).toBe(planDigest(contract, null));
    expect(canonicalJson({ b: 1, a: { d: 2, c: 3 } })).toBe('{"a":{"c":3,"d":2},"b":1}');
  });

  it("refuses GPU packages, unlisted and unchecksummed datasets, and oversize runtimes as policy blocks", () => {
    expect(policy(contractFor({ requirements: ["torch==2.4.0+cu121"] })).outcome).toBe("policy_blocked");
    expect(
      policy(
        contractFor({
          dataset: { name: "d", source: { kind: "download", url: "https://evil.example/d.csv", sha256: SHA, extract: false } },
        }),
      ).violations.join(),
    ).toMatch(/allowlist/u);
    expect(
      policy(
        contractFor({
          dataset: { name: "d", source: { kind: "download", url: "https://data.example/d.csv", sha256: null, extract: false } },
        }),
        null,
        ["data.example"],
      ).violations.join(),
    ).toMatch(/SHA-256/u);
    expect(policy(contractFor({ expectedRuntimeSeconds: 5_000 })).outcome).toBe("policy_blocked");
  });

  it("refuses commands that do not run the entry point or adapter, and values typed into the command", () => {
    expect(policy(contractFor({ command: { argv: ["python", "-c", "print(1)"], cwd: "repo" } })).outcome).toBe("inconclusive");
    expect(policy(contractFor({ command: { argv: ["python", "other.py"], cwd: "repo" } })).violations.join()).toMatch(
      /neither the entry point/u,
    );
    expect(policy(contractFor({ command: { argv: ["python", "train.py", "--target", "81.66"], cwd: "repo" } })).violations.join()).toMatch(
      /a value it must not know/u,
    );
    expect(
      policy(contractFor({ entrypoint: "missing.py", command: { argv: ["python", "missing.py"], cwd: "repo" } })).violations.join(),
    ).toMatch(/not a file/u);
    expect(policy(contractFor({ dataset: { name: "d", source: { kind: "repository", paths: ["nope.csv"] } } })).violations.join()).toMatch(
      /not in the pinned checkout/u,
    );
  });

  it("resolves adapter and output paths from the command's cwd and names the path that was meant", () => {
    const adapter = {
      path: "work/adapter/runner.py",
      content: "import subprocess",
      why: "w",
      source: "s",
      differences: [],
    };
    const metricParser = { source: "json" as const, path: "artifacts/result.json", key: "metrics.accuracy" };
    const run = (argv: string[], cwd: "repo" | "work/repo", strictOutputPaths = true) =>
      reviewPolicy({
        contract: contractFor({ adapter, metricParser, command: { argv, cwd } }),
        adapter,
        repository: { commitSha: COMMIT, files },
        datasetPolicy: { allowedHosts: [], maxRedirects: 3, maxBytes: 1024, timeoutMs: 1000 } as never,
        dependencies,
        commandTimeoutSeconds: 900,
        trustedConstraints: [],
        strictOutputPaths,
      });
    // Every spelling that reaches the right files is accepted.
    for (const [argv, cwd] of [
      [["python", "../adapter/runner.py", "--output", "../../artifacts/result.json"], "work/repo"],
      [["python", "../work/adapter/runner.py", "--output=../artifacts/result.json"], "repo"],
      [["python", "/workspace/case/work/adapter/runner.py", "--output", "/workspace/case/artifacts/result.json"], "work/repo"],
    ] as const)
      expect(run([...argv], cwd).outcome).toBe("approved");
    // The weaker models' mistake: the `repo` example copied under the other cwd.
    const wrongScript = run(["python", "../work/adapter/runner.py", "--output", "/workspace/case/artifacts/result.json"], "work/repo");
    expect(wrongScript.outcome).toBe("inconclusive");
    expect(wrongScript.violations.join()).toMatch(
      /neither the entry point nor the declared adapter: from work\/repo it resolves to work\/work\/adapter\/runner\.py.*\/workspace\/case\/work\/adapter\/runner\.py/u,
    );
    // An output relative to cwd lands where the lab never reads the metric.
    const wrongOutput = run(["python", "../adapter/runner.py", "--output", "artifacts/result.json"], "work/repo");
    expect(wrongOutput.outcome).toBe("inconclusive");
    const missed =
      "the command writes artifacts/result.json, which from work/repo resolves to work/repo/artifacts/result.json, but the metric is read from artifacts/result.json (write /workspace/case/artifacts/result.json)";
    expect(wrongOutput.violations).toEqual([missed]);
    // The published protocol (plan revision off) only warns, as before this check existed.
    const published = run(["python", "../adapter/runner.py", "--output", "artifacts/result.json"], "work/repo", false);
    expect(published.outcome).toBe("approved");
    expect(published.warnings).toContain(missed);
  });

  it("allows a declared adapter but warns, and refuses an adapter holding the reported value", () => {
    const adapter = {
      path: "work/adapter/run.py",
      content: "import runpy\nrunpy.run_path('train.py')\n",
      why: "notebook",
      source: "train.py",
      differences: [],
    };
    const contract = contractFor({ command: { argv: ["python", "../adapter/run.py"], cwd: "work/repo" }, adapter });
    const review = policy(contract, adapter);
    expect(review.outcome).toBe("approved");
    expect(review.warnings.join()).toMatch(/adapter/u);
    expect(policy(contract, { ...adapter, content: "print('accuracy: 81.66')" }).violations.join()).toMatch(/adapter contains/u);
  });

  it("checks metric patterns for exactly one capture group", () => {
    expect(checkMetricPattern("acc: ([0-9.]+)")).toBeNull();
    expect(checkMetricPattern("acc: [0-9.]+")).toMatch(/exactly one/u);
    expect(checkMetricPattern("(a)(b)")).toMatch(/exactly one/u);
    expect(checkMetricPattern("([")).toMatch(/not a valid/u);
  });
});

describe("excerpt check", () => {
  it("accepts a decimal that PDF extraction split apart", () => {
    const pages = [{ pageNumber: 1, text: "SGC 71 . 9 on Citeseer" }];
    expect(checkExcerpt({ page: 1, excerpt: "SGC 71 . 9", reportedValue: 71.9 }, pages)).toBeNull();
    expect(checkExcerpt({ page: 1, excerpt: "SGC 71.9 on", reportedValue: 71.9 }, pages)).toBeNull();
  });
});

describe("metric parsing", () => {
  it("reads the last stdout match and JSON keys by code", async () => {
    await expect(
      parseMetric(
        { source: "stdout", pattern: "accuracy: ([0-9.]+)" },
        { stdout: "accuracy: 0.5\naccuracy: 0.79\n", artifacts: new Map() },
      ),
    ).resolves.toMatchObject({ ok: true, value: 0.79, matches: 2 });
    await expect(
      parseMetric({ source: "stdout", pattern: "accuracy: ([0-9.]+)" }, { stdout: "nothing", artifacts: new Map() }),
    ).resolves.toMatchObject({ ok: false });
    await expect(
      parseMetric(
        { source: "json", path: "artifacts/r.json", key: "m.acc" },
        { stdout: "", artifacts: new Map([["artifacts/r.json", '{"m":{"acc":79.88}}']]) },
      ),
    ).resolves.toMatchObject({ ok: true, value: 79.88 });
    await expect(
      parseMetric({ source: "json", path: "artifacts/r.json", key: "m.acc" }, { stdout: "", artifacts: new Map() }),
    ).resolves.toMatchObject({ ok: false });
    expect(convertUnit(0.7988, "fraction", "percent")).toBeCloseTo(79.88);
    expect(convertUnit(79.88, "percent", "fraction")).toBeCloseTo(0.7988);
  });

  it("stops a catastrophic pattern instead of hanging the service", async () => {
    await expect(matchAllBounded("(a+)+$", `${"a".repeat(40)}!`, 200)).rejects.toThrow(/did not finish/u);
  });
});

const review = (overrides: Partial<Review> = {}): Review => ({
  verdict: "approve",
  equivalence: "equivalent",
  rewrittenCode: [],
  summary: "ok",
  checks: [
    { name: "a", passed: true, explanation: "x" },
    { name: "b", passed: true, explanation: "x" },
    { name: "c", passed: true, explanation: "x" },
  ],
  concerns: [],
  ...overrides,
});

function outcome(value: number | null, overrides: Partial<EngineerOutcome> = {}): EngineerOutcome {
  return {
    engineerAgentId: `agt_${Math.random()}`,
    label: "engineer-1",
    agentStatus: "completed",
    agentReason: null,
    submission: { status: "measured", summary: "s", officialReceiptId: "rcp", deviations: [], failureReason: null },
    official: {
      receiptId: "rcp",
      argv: ["python", "train.py"],
      cwd: "/workspace/case/work/repo",
      exitCode: 0,
      timedOut: false,
      startedAt: "",
      endedAt: "",
      durationMs: 1,
      stdoutSha256: SHA,
    },
    metric: value === null ? { ok: false, reason: "no match" } : { ok: true, value, unit: null, source: "stdout", matches: 1 },
    value,
    review: review(),
    reviewerAgentId: "agt_r",
    dependencyRequest: null,
    ...overrides,
  };
}

describe("status from evidence", () => {
  const contract = contractFor({ requirements: [] });
  // The revealed, verified target: the only source of the paper's value and tolerance.
  const revealed = { reportedValue: contract.reportedValue, tolerance: contract.tolerance };
  const base = { cancelled: false, failure: null, policyViolations: [], stopReasons: [], adapter: false, engineersLaunched: 1, revealed };

  it("reproduces only an approved, equivalent measurement within tolerance", () => {
    expect(decideStatus({ ...base, contract, outcomes: [outcome(80.1)] }).status).toBe("reproduced");
    expect(decideStatus({ ...base, contract, outcomes: [outcome(70)] }).status).toBe("not_reproduced");
    expect(
      decideStatus({ ...base, contract, outcomes: [outcome(80.1, { review: review({ equivalence: "partially_equivalent" }) })] }).status,
    ).toBe("partially_reproduced");
    expect(decideStatus({ ...base, adapter: true, contract, outcomes: [outcome(80.1)] }).status).toBe("partially_reproduced");
    for (const [repaired, why] of [
      ["code", /the code was repaired/u],
      ["setup", /data and packages were prepared/u],
    ] as const) {
      const decision = decideStatus({ ...base, repaired, contract, outcomes: [outcome(80.1)] });
      expect(decision.status).toBe("partially_reproduced");
      expect(decision.reasons.join(" ")).toMatch(why);
    }
    expect(
      decideStatus({
        ...base,
        contract: contractFor({ requirements: [], compatibilityConstraints: [{ requirement: "numpy<2", reason: "old API" }] }),
        outcomes: [outcome(80.1)],
      }).status,
    ).toBe("partially_reproduced");
  });

  it("never compares before the reveal: an approved measurement without the revealed target is inconclusive", () => {
    const decision = decideStatus({ ...base, revealed: null, contract, outcomes: [outcome(80.1)] });
    expect(decision.status).toBe("inconclusive");
    expect(decision.absoluteDifference).toBeNull();
    expect(decision.reasons.join(" ")).toMatch(/not revealed/u);
  });

  it("caps a partially equivalent blind verdict at partially reproduced, and compares with the revealed value only", () => {
    const partial = decideStatus({
      ...base,
      contract,
      outcomes: [outcome(80.1, { review: review({ equivalence: "partially_equivalent" }) })],
    });
    expect(partial.status).toBe("partially_reproduced");
    // The contract's own numbers are never used: only the revealed comparison counts.
    expect(decideStatus({ ...base, revealed: { reportedValue: 50, tolerance: 2 }, contract, outcomes: [outcome(80.1)] }).status).toBe(
      "not_reproduced",
    );
  });

  it("names rewritten parts of the authors' code and caps the result, even when the Reviewer calls the run equivalent", () => {
    const rewritten = "The main loop of table3.py; the last size depends on it.";
    const near = decideStatus({ ...base, contract, outcomes: [outcome(80.1, { review: review({ rewrittenCode: [rewritten] }) })] });
    expect(near.status).toBe("partially_reproduced");
    expect(near.reasons.join(" ")).toContain(rewritten);
    const far = decideStatus({ ...base, contract, outcomes: [outcome(10, { review: review({ rewrittenCode: [rewritten] }) })] });
    expect(far.status).toBe("not_reproduced");
    expect(far.reasons.join(" ")).toContain(rewritten);
  });

  it("never counts a failed run, an unparsed metric, or a rejected or non-equivalent review", () => {
    const failedRun = outcome(80, {
      official: {
        receiptId: "r",
        argv: [],
        cwd: "",
        exitCode: 1,
        timedOut: false,
        startedAt: "",
        endedAt: "",
        durationMs: 1,
        stdoutSha256: SHA,
      },
    });
    expect(decideStatus({ ...base, contract, outcomes: [failedRun] }).status).toBe("inconclusive");
    expect(decideStatus({ ...base, contract, outcomes: [outcome(null)] }).status).toBe("inconclusive");
    expect(
      decideStatus({
        ...base,
        contract,
        outcomes: [outcome(80, { review: review({ equivalence: "insufficient_evidence", verdict: "reject" }) })],
      }).status,
    ).toBe("inconclusive");
    expect(decideStatus({ ...base, contract, outcomes: [outcome(80, { review: review({ equivalence: "not_equivalent" }) })] }).status).toBe(
      "inconclusive",
    );
    expect(decideStatus({ ...base, contract, outcomes: [outcome(80, { review: null })] }).status).toBe("inconclusive");
    expect(decideStatus({ ...base, contract, outcomes: [outcome(80, { official: null })] }).status).toBe("inconclusive");
  });

  it("requires agreeing engineers", () => {
    const two = { ...base, engineersLaunched: 2, contract };
    expect(decideStatus({ ...two, outcomes: [outcome(80, { label: "e1" }), outcome(80.5, { label: "e2" })] }).status).toBe("reproduced");
    expect(decideStatus({ ...two, outcomes: [outcome(80, { label: "e1" }), outcome(60, { label: "e2" })] }).status).toBe("inconclusive");
    expect(decideStatus({ ...two, outcomes: [outcome(80, { label: "e1" })] }).status).toBe("inconclusive");
  });

  it("maps cancellation, infrastructure failure, and policy blocks first", () => {
    expect(decideStatus({ ...base, cancelled: true, contract, outcomes: [outcome(80)] }).status).toBe("cancelled");
    expect(decideStatus({ ...base, failure: "docker down", contract, outcomes: [] }).status).toBe("failed");
    expect(decideStatus({ ...base, policyViolations: ["gpu"], contract: null, outcomes: [] }).status).toBe("policy_blocked");
    expect(decideStatus({ ...base, stopReasons: ["no claim"], contract: null, outcomes: [] })).toMatchObject({
      status: "inconclusive",
      reasons: ["no claim"],
    });
  });

  const repeats = (...values: Array<number | null>): RepeatRun[] =>
    values.map((value, index) => ({
      index: index + 1,
      seed: index + 1,
      receiptId: `rcp_${index + 1}`,
      exitCode: value === null ? 1 : 0,
      timedOut: false,
      durationMs: 1,
      stdoutSha256: SHA,
      value,
      problem: value === null ? "exited with 1" : null,
    }));
  const interval = { ...base, revealed: { ...revealed, interval: true } };

  it("repeat runs: identical values decide exactly as one run with the fixed tolerance", () => {
    for (const value of [80.1, 70, 79.66]) {
      const single = decideStatus({ ...base, contract, outcomes: [outcome(value)] });
      const repeated = decideStatus({ ...interval, contract, outcomes: [outcome(value, { repeats: repeats(value, value) })] });
      expect(repeated.status).toBe(single.status);
      expect(repeated.absoluteDifference).toBe(single.absoluteDifference);
      expect(repeated.reasons).toEqual(single.reasons);
      expect(repeated.spread).toMatchObject({ n: 3, mean: value, std: 0, halfWidth: 0, values: [value, value, value] });
    }
  });

  it("repeat runs: a noisy mean outside the tolerance but inside the 95% interval reproduces, with the interval in the reasons", () => {
    const decision = decideStatus({ ...interval, contract, outcomes: [outcome(78.5, { repeats: repeats(79.5, 80.5) })] });
    expect(decision.status).toBe("reproduced");
    expect(decision.absoluteDifference).toBeCloseTo(2.16, 6);
    expect(decision.spread?.halfWidth).toBeCloseTo(4.303 * Math.sqrt(1 + 1 / 3), 6);
    expect(decision.reasons.join(" ")).toMatch(/the mean of 3 runs, 79\.5 .*95% prediction interval ±4\.96.*wider than the tolerance 2/u);
    // Without repeats the same first value is outside the tolerance.
    expect(decideStatus({ ...interval, contract, outcomes: [outcome(78.5)] }).status).toBe("not_reproduced");
    // A deviation still caps it at partially reproduced.
    expect(decideStatus({ ...interval, adapter: true, contract, outcomes: [outcome(78.5, { repeats: repeats(79.5, 80.5) })] }).status).toBe(
      "partially_reproduced",
    );
  });

  it("repeat runs: a tight spread far from the paper is not reproduced", () => {
    const decision = decideStatus({ ...interval, contract, outcomes: [outcome(70.9, { repeats: repeats(71, 71.1) })] });
    expect(decision.status).toBe("not_reproduced");
    expect(decision.reasons.join(" ")).toMatch(/tolerance 2\)/u);
  });

  it("repeat runs: a spread wider than 5 tolerances is inconclusive", () => {
    const decision = decideStatus({ ...interval, contract, outcomes: [outcome(60, { repeats: repeats(80, 100) })] });
    expect(decision.status).toBe("inconclusive");
    expect(decision.reasons.join(" ")).toMatch(/run-to-run spread is too large to confirm the claim/u);
  });

  it("repeat runs: a repeat that measured nothing is reported and left out", () => {
    const decision = decideStatus({ ...interval, contract, outcomes: [outcome(80.1, { repeats: repeats(null, 80.1) })] });
    expect(decision.status).toBe("reproduced");
    expect(decision.spread?.values).toEqual([80.1, 80.1]);
    expect(decision.reasons[0]).toMatch(/engineer-1: 1 of 2 repeat run\(s\) measured nothing \(exited with 1\)/u);
  });

  it("repeat runs: engineers agree within the widest interval any of them earned", () => {
    const two = { ...interval, contract, engineersLaunched: 2 };
    const noisy = [outcome(76, { label: "e1", repeats: repeats(78, 80) }), outcome(80, { label: "e2", repeats: repeats(82, 84) })];
    expect(decideStatus({ ...two, outcomes: noisy }).consensus?.status).toBe("agreed");
    // With the fixed rule the first values (76 and 80) disagree.
    expect(decideStatus({ ...base, contract, engineersLaunched: 2, outcomes: noisy }).status).toBe("inconclusive");
  });

  it("lets the Supervisor only lower the status", () => {
    expect(applySupervisor("reproduced", "partially_reproduced")).toEqual({ status: "partially_reproduced", overridden: true });
    expect(applySupervisor("inconclusive", "reproduced")).toEqual({ status: "inconclusive", overridden: false });
    expect(applySupervisor("not_reproduced", "reproduced")).toEqual({ status: "not_reproduced", overridden: false });
    expect(applySupervisor("partially_reproduced", "reproduced")).toEqual({ status: "partially_reproduced", overridden: false });
    expect(applySupervisor("policy_blocked", "reproduced")).toEqual({ status: "policy_blocked", overridden: false });
    expect(applySupervisor("failed", "inconclusive")).toEqual({ status: "failed", overridden: false });
  });

  it("maps statuses to terminal stages and run states", () => {
    expect(terminalStageFor("partially_reproduced")).toBe("completed");
    expect(terminalStageFor("policy_blocked")).toBe("policy_blocked");
    expect(runStatusFor("policy_blocked")).toBe("inconclusive");
    expect(runStatusFor("failed")).toBe("failed");
    expect(runStatusFor("cancelled")).toBe("cancelled");
  });
});

const replicaValues = (...items: Array<[string, number]>) => items.map(([agentName, value]) => ({ agentName, value }));

describe("findConsensus", () => {
  it("agrees when a majority lies within the tolerance and picks the median agent", () => {
    expect(findConsensus(replicaValues(["agent-1", 79.9], ["agent-2", 80.4], ["agent-3", 79.2]), 2, 2)).toMatchObject({
      status: "agreed",
      agreeing: ["agent-3", "agent-1", "agent-2"],
      representative: "agent-1",
      spread: 1.2,
    });
  });

  it("keeps the agreeing pair and drops an outlier", () => {
    expect(findConsensus(replicaValues(["agent-1", 79.9], ["agent-2", 91], ["agent-3", 80.5]), 2, 2)).toMatchObject({
      status: "agreed",
      agreeing: ["agent-1", "agent-3"],
      representative: "agent-1",
    });
  });

  it("reports disagreement and too few results", () => {
    expect(findConsensus(replicaValues(["agent-1", 70], ["agent-2", 80], ["agent-3", 90]), 2, 2)).toMatchObject({
      status: "disagreed",
      representative: null,
    });
    expect(findConsensus(replicaValues(["agent-1", 80]), 2, 2)).toMatchObject({ status: "insufficient", representative: null });
  });
});

describe("findLiteral", () => {
  it("finds a measured value written out in text, but not short constants or parts of longer numbers", () => {
    expect(findLiteral(0.7988, ["acc = 0.7988"])).toBe("0.7988");
    expect(findLiteral(79.88, ["print(79.88)"])).toBe("79.88");
    expect(findLiteral(0.5, ["threshold = 0.5"])).toBeNull();
    expect(findLiteral(0.7988, ["seed = 17988"])).toBeNull();
  });
});
