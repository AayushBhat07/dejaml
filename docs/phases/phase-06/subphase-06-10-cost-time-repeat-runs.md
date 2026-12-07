# Sub-phase 6.10 — Cost and time, and repeat runs with a 95% interval

**Status:** `IN PROGRESS` (built and tested in the cloud with stand-in labs; the Docker proof with real repeats runs in CI and on the Mac)
**Last updated:** `2026-12-08`
**Commit:** `fill after merge`
**Owner:** `aayush`

## Objective

Two GitHub issues, done together because repeat runs multiply lab time and need the numbers:

- **#16:** show what each study cost and how long it took, and give totals across studies. A study's cost
  must not disappear because one model has no price.
- **#12:** stop judging a claim by one measured value against a fixed tolerance. The approved official
  command runs more than once, every value is locked before the reveal, and the paper's value is accepted
  inside the runs' 95% prediction interval or the tolerance, whichever is wider. This follows CORE-Bench
  (Siegel et al., TMLR 2024, https://arxiv.org/abs/2409.11363).

## Delivered

### Cost and time (#16)

- **`report.study.usage`** sums every agent's tokens, model calls and tool calls.
  - `costUsd` is the cost of the priced agents.
  - `unpricedAgents` names each agent that called a model with no price, as `label or role (model)`.
  - The total is `null` only when no agent that called a model had a price. Before this change it was
    `null` as soon as one agent was unpriced.
  - `DEJAML_MODEL_PRICES` already adds or overrides prices without a code change (`registry.test.ts`).
- **`report.study.timing`** has these fields:
  - `wallMs`: from the run's creation to the final status.
  - `stageMs`: each work stage, start to end. A skipped stage is 0, and a re-run stage shows its last
    attempt.
  - `labMs`: every lab command's duration, from the command receipts on the board.
  - `officialRunMs`: official runs only, which means the engineers' runs, their repeats and any control
    rerun.
  - `prepMs`: the preparing stage.

  All of these come from persisted records, so a resumed study still gets the right numbers.
- **Result page.** A "Cost and time" block shows total time, lab time, model cost, tokens in and out, and
  model calls. When an agent's model has no price it adds "Price unknown for …". Older reports show no
  block.
- **`npm run report:costs -w @dejaml/api -- [--since <date>] [--json] [--dir <reports dir>]`** reads the
  public reports in `<DEJAML_DATA_DIR>/reports/`, never the audit ones. It prints each study's status,
  wall time, lab time, cost and tokens, then totals and medians. Reports from before this change have no
  lab time, so their wall time comes from `startedAt` and `finishedAt`.

### Repeat runs and the interval (#12)

- **Repeats by code.** In a locked lab, after an engineer's official run exits 0 and its metric parses,
  the orchestrator reruns the same approved argv `DEJAML_REPEAT_RUNS` more times. The default is 2, which
  gives 3 values; 0 turns repeats off and 4 is the maximum. Each repeat:
  - runs in the same lab, after the engineer finishes and before the lab is destroyed;
  - starts from an empty artifacts directory;
  - has its own command receipt (`official: true` on the board) and its own parsed metric.

  The engineer's outputs are copied back afterwards, so the official run stays the one the Reviewer
  reads and the export holds. No agent decides whether to repeat. A `repeat_runs` event names each
  receipt but no value, because values are published only with the observation lock.
- **Seeds.** The plan has an optional `seed`, either `{ argName }` (an existing flag such as `--seed`) or
  `{ env }` (an existing variable). The Planner is told to fill it only when the repository already
  exposes a seed, never to add one.
  - With a flag, repeat `i` passes the original seed + `i`, or `i` when the command set none.
  - With a variable, repeat `i` sets it to `i`.
  - Without a seed, repeats run unchanged, which still measures unseeded randomness.
- **Time budget.** Repeats are skipped, with the reason in the report (`repeatsSkipped`) and a
  `repeat_runs_skipped` event, when `first run × repeats` would exceed half the lab time limit
  (`repeatMaxShare`, default 0.5).
- **Everything locked before the reveal.** Each `ObservationEngineer` carries `repeats`: index, seed,
  receipt, exit code, stdout hash, value and problem. So the observation commitment covers every run, and
  changing any repeat value changes it. The blind Reviewer gets the repeat receipts (`repeatRuns`), never
  their values or the paper's.
- **Schema 2 sealed target.** New studies seal `schemaVersion: 2` with
  `comparisonRule: "within_tolerance_or_prediction_interval"`. With `n` runs, mean `m` and sample standard
  deviation `s`, the half-width is `h = t(0.975, n−1) · s · √(1 + 1/n)`, with t hard-coded for n−1 = 1..4.
  A run is within when `|reported − m| ≤ max(tolerance, h)`. Identical runs give `h = 0` and keep their
  exact value, which is exactly the old rule. `compareRevealed`, `decideStatus` and the blinding proof all
  use `runSpread` and `acceptanceBound` from `interval.ts`.
- **Verdict.**
  - Each engineer stands for the mean of its runs. Engineers agree within the widest bound any of them
    earned, and the representative engineer's runs are compared.
  - Repeats that measured nothing are named in the reasons and left out.
  - A half-width over 5 × the tolerance gives `inconclusive`, with "the method's run-to-run spread is too
    large to confirm the claim", so a wide interval cannot make anything reproduce.
  - When the interval decides, the reasons say so.
- **Report and UI.** `result` gains `observedValues`, `observedMean`, `observedStd` and
  `intervalHalfWidth`. `observedValue` is now the mean, which is the single value when there was one run.
  The result page draws the runs as dots, with the interval as a band and the paper's value as a dashed
  line once it is revealed.
- **Schema 1 still verifies.** `compareRevealed` applies the old rule to a schema 1 target and refuses
  more than one value. A test re-proves a recorded 30 Oct report from `acceptance/blinding/results/` with
  it.

## Files changed

- `apps/api/src/study/interval.ts` (new): t table, `runSpread`, `acceptanceBound`, `spreadTooWide`,
  `seededCommand`.
- `apps/api/src/study/blinding.ts`: schema 2 seal, `INTERVAL_RULE`, `compareRevealed` over several runs,
  and `repeats` in the observation.
- `apps/api/src/study/verdict.ts`: `RepeatRun`, `runValues`, and the interval decision with the spread
  cap.
- `apps/api/src/study/study.ts`: repeats in the engineer's lab, observation, Reviewer inputs, comparison,
  `studyUsage`, `studyTiming`, and the new report fields.
- `apps/api/src/study/blinding-proof.ts`: every compared value must be a locked one, and the comparison
  recomputes for either schema.
- `apps/api/src/study/roles.ts`: the plan's `seed` and the Planner instruction.
- `apps/api/src/study/context.ts`, `apps/api/src/main.ts`, `.env.example`: `repeatRuns` /
  `DEJAML_REPEAT_RUNS`.
- `apps/api/scripts/report-costs.mjs` (new), with its test.
- `apps/api/scripts/verify-study-docker.mjs`: runs with repeats (default 2) and checks they were run and
  locked.
- `apps/api/scripts/accept-real-paper.mjs`: recomputes a schema 2 comparison.
- `apps/web/src/lib/run-client.ts`, `apps/web/src/components/live/Completion.tsx`: the cost and time
  block and the runs plot.
- Tests:
  - `interval.test.ts` and `usage.test.ts` (new);
  - `verdict.test.ts`, `blinding.test.ts` and `sentinel.test.ts`, extended;
  - `LiveRun.test.tsx` and `run-client.test.ts`, extended.

## Decisions and deviations

- **Repeats run in the engineer's own lab, not in fresh labs.** The issue asked for fresh containers. A
  fresh lab means a second venv install from the wheelhouse for every repeat. The same-lab pattern already
  exists for the open-lab final-setup replay. The lab is locked (read-only checkout, integrity-checked
  venv), and each repeat starts from an empty artifacts directory. The cost is that a cache the first run
  wrote in scratch or `work/repo` is visible to the repeats. The agent-free control rerun remains the
  fresh-lab check.
- **Open-lab studies get no repeats.** There the Engineer's edits are the subject of the study, and the
  final-setup replay already reruns the last setup.
- **Spread cap is 5 × the sealed tolerance.** The issue suggested the default tolerance. For a reviewed
  case the sealed tolerance is the reviewed one (1 point for Urban Land Cover), which is the right scale
  for that claim.
- **Engineer agreement uses the widest interval.** A noisy method no longer makes independent engineers
  "disagree" when each one's runs overlap. With deterministic code this is the old tolerance.
- **`observedValue` is now the mean.** Downstream readers (the acceptance script, the result page) then
  match `comparison.observed`. With one run, or identical runs, nothing changes.
- **Record and replay.** The plan schema (`seed`), the Planner instruction and the Reviewer inputs
  (`repeatRuns`) changed. A tape recorded before this change will show request drift, and new tapes are
  needed for the 6.9 checks.
- **README comparison line not added yet.** The issue asks for real medians next to PaperBench and
  CORE-Bench. The 9 recorded Sonnet studies on r-STSF and GCM (30 Oct) give a median of 5.1 min and $0.62
  per study by `report:costs`. Those runs predate `timing`, so there is no lab time, and one of them
  ended `policy_blocked`. The line should wait for runs with full timing.

## Verification

```text
npm run check
```

**Observed result (cloud, Node 24.22.3, 8 Dec 2026):** passed. That covers build, typecheck, lint,
format, the native-runtime check and every workspace suite: API 169 tests, web 67. `check:scripts` ran
`report-costs.test.mjs` too.

- New API tests:
  - the interval maths and seeds;
  - deterministic, noisy-within, noisy-outside, too-wide and failed-repeat verdicts;
  - engineer agreement;
  - schema 2 seal and compare;
  - the observation commitment changing with any repeat value;
  - a schema 1 recorded report re-proved;
  - priced and unpriced usage, and timing.
- Scripted end-to-end study with stand-in labs (`sentinel.test.ts`, "repeat runs"). The stand-in returns
  28, 29 and 30 % against the sealed 31.4159…:
  - all three values are locked;
  - the Reviewer gets only receipts;
  - the mean 0.29 lies outside the 0.02 tolerance but inside the ±0.0497 interval, so the result is
    `partially_reproduced` (the Reviewer said partially equivalent);
  - stage times add up to the wall time within 5 s;
  - every unpriced scripted agent is named;
  - every blinding proof check passes.

  The same study without repeats is `not_reproduced`.
- `node apps/api/scripts/report-costs.mjs --dir acceptance/blinding/results/07-rstsf-gcm/reports`
  printed the 9 studies: 54.2 min in total, $6.92, median 5.1 min and $0.62.

**Not run here.** `verify-study-docker.mjs` (real Docker, GitHub and PyPI) cannot reach PyPI or GitHub
from the cloud container. It now runs with 2 repeats and checks them. The "Docker isolation proofs" CI
job runs it, and the Mac can too.

## Known limitations

- Repeats share the engineer's lab (see Decisions).
- One engineer's repeats measure the spread; the t table stops at 5 runs.
- Older reports have no `timing`, so `report:costs` shows no lab time for them.

## Restore procedure

1. `npm ci && npm run check`.
2. `node apps/api/scripts/verify-study-docker.mjs` on a machine with Docker and network access, with
   `DEJAML_REPEAT_RUNS=2` (the default). Expected: the check "code repeated the approved command 2
   time(s) in the lab and locked every value" passes, along with every blinding check.
3. After a real study: `npm run report:costs -w @dejaml/api`.

## Remaining work

- The Docker proof with repeats in CI or on the Mac, and one real-model study with repeats.
- The README time and cost comparison, once studies with `timing` exist.

## Next sub-phase

`#14 step A: try the next claim when the first is blocked`
