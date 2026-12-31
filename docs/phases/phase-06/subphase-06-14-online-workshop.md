# Sub-phase 6.14 — Online workshop, then an offline run

**Status:** `IN PROGRESS`
**Commit:** the commit that adds this note
**Owner:** `aayush`

## Objective

Let DéjàML rerun light papers that need a download, a newer library or a small code fix, without giving up what
makes a result trustworthy: the measured run stays offline, and nobody who works on it sees the paper's value.

Of nine open papers tried before this phase, two ended with a measured number. Most of the others stopped at
packages or data, not at the method.

## Decision

aayush chose "online workshop, then offline final run" (29 December 2026) over two alternatives:

- **One sandbox with internet for the whole study.** Simpler, but an agent could look up the paper's number, and the
  measured run would depend on what the internet served that minute.
- **Downloads only.** Safer still, but by the recorded reasons it would unblock about four of the nine papers.

Accepted cost: another container image, more tokens per hard paper, and a verdict that can never be better than
_Partially reproduced_ after a repair.

## How it works

1. **The ordinary route runs first.** The workshop opens only if that stops before anything was measured, for a
   paper without a reviewed case, in the ordinary blind condition, and only once per study
   (6.17 adds one return to it when the offline run is not accepted). Research studies and
   reviewed cases never use it.
2. **Workshop (online).** One agent works in a throwaway sandbox. It is not told the paper's value and has no paper
   tools. `workshop_run` runs a script; `workshop_trial` runs the final command as the lab will: no network, data
   read-only, on a fresh copy of the code.
3. **Freeze.** The agent can finish only on a state whose offline trial measured the metric. Trusted code compares the
   code with the pinned commit and hashes code, data and environment. The four hashes are part of the plan that policy
   approves, and the command, Python version and metric parser come from the trial, not from the agent's description.
4. **Final run (offline).** A new lab with no network mounts the frozen folders read-only and runs the command, then
   repeats it. Only these numbers count. The repair agent sees what its own trials print, but it does not
   know the paper's value, and no later step reads those numbers.
5. **Blind review.** The Reviewer gets every declared change, the full diff, every script the workshop ran, the data and the sites reached.

## Rules for fixes

| Allowed | Not allowed |
| --- | --- |
| Package versions | The method |
| File paths, where data is read from | The dataset, a subset, or the split |
| Calls to renamed or removed library functions | The metric |
| GPU-only code moved to the CPU | Epochs, repeats, seeds, model settings |
| A seed flag that keeps the script's own seed as its default (6.17) | Choosing or comparing seeds |
| Saving the metric to a file | A downloaded trained model or saved result, when the claim is about training |

Enforced by code: every changed code or text file is declared; the paper's own data files are untouched; the diff
fits a review (40,000 characters); no change states or tests against an expected result; nothing carries the sealed
value; every installed file matches its package; at most 200 packages. Files that look like trained models are
listed. Whether a declared change alters the method is the Reviewer's judgement, and a rejected run gives no verdict
about the paper.

## Sites

PyPI, the PyTorch wheel index, UCI, Zenodo, OpenML, Figshare, the PyTorch dataset mirror, the CIFAR page at
Toronto, the LIBSVM collection, StatLib and timeseriesclassification.com. An operator can add exact names (`DEJAML_WORKSHOP_ALLOWED_HOSTS`). GitHub
and Hugging Face are left out because they can hold saved results or finished models. Every connection, allowed or
refused, is in the report.

## Limits

One repair has 60 minutes, 3 million input tokens, 12 GB of disk and 8 GB of traffic by default, and the lab's own
CPU and memory. It is off unless `DEJAML_WORKSHOP=1`.

## Also fixed

Papers that were refused for the wrong reason: GitHub links without `https://`, links broken at a hyphen, decimals
extracted as `71 . 9`, and a "won't run" verdict caused only by a JSON file naming a very large dataset. The authors'
own repository now ranks above one they only cite more often.

## Verification

- **Study tests** (`sentinel.test.ts`): a blocked open paper is repaired once, the lab mounts the frozen folders with no
  network, the number comes from the lab and not from the trial, and no blind agent ever receives the paper's value. An
  undeclared change is sent back, a repair carrying the value is refused without saying why, and reviewed cases never
  open a workshop. Unit tests cover the repair rules and the inspector.
- **Docker proof** (`services/prep/scripts/verify-workshop-docker.mjs`, part of `verify:docker`): 13 checks on the
  sandbox's network, limits, inspection, freeze and cleanup.
- **One real paper, machinery only** (29 December 2026, linux/amd64). SGC on Cora had been blocked because of PyTorch
  and networkx 1.11. With the real sandbox, repository and lab, its own `citation.py --tuned` ran unchanged with newer
  packages: 81.0, 81.1 and 81.0 in three offline runs, against the paper's 81.0. Total 2 min 26 s, cleanup verified.
  **A script stood in for every agent**, so this shows that the machinery works, not that a model can do the repair, and
  it is not evidence about the paper. It exposed one fault, now fixed and tested: bytecode that pip recompiles counted
  as an edited package.

- **Two real papers on a Mac with real agents** (30 December 2026, Sonnet 5.6, one separate agent per role).
  - SGC on Cora: partially reproduced, 81.0, 81.1 and 81.0 against 81.0. The ordinary route was enough, so the workshop
    never opened. 14 min 42 s.
  - NGBoost on Boston housing (test NLL): the workshop opened, because the script downloads its data and two imports were
    missing. The repair added three lines and removed one, in one file, and used four listed sites. The first study then
    stopped before measuring, on a lab time limit above the allowed hour. The second ended **not reproduced**: 10.4567 in
    all three offline runs, equal to the trial, against 2.43. The published script picks the number of boosting rounds by
    validation RMSE, while the paper says validation log-likelihood. Outside the study, changing only that rule gave
    2.4605 (the paper reports 2.43 ± 0.15), and the repository's own command, with a learning rate of 0.0007, gave 2.6011:
    one dataset and one seed. Neither changes the study's result.
  - Faults these two runs exposed, now fixed and tested: a lab time limit over an hour is refused at startup, a failed or
    skipped stage is no longer ticked, a repaired study that never measured says so, a schema error reads as a sentence,
    NLL counts as lower-is-better, and the blinding checks tell "not reached" apart from "failed".

- **The success test: nine open papers** (30 December 2026, Sonnet 5.6 agents on a Mac, one attempt each; COPOD was
  restarted once because Docker hung). **Five gave a number, which meets the target**, against two before.

  | Paper | Paper | Offline runs | Result |
  | --- | --- | --- | --- |
  | SGC (Cora) | 81.0 | 81.0, 81.1, 81.0 | Partially reproduced; the workshop was not needed |
  | RRL (tic-tac-toe F1) | 100 | 100 | Partially reproduced; both repeats failed |
  | Confound-leakage (Bank Marketing AUC) | 0.98 | 0.978 three times | Partially reproduced |
  | MINIROCKET (InsectSound) | 0.7639 | 0.7691, 0.7714, 0.7677 | Partially reproduced |
  | COPOD (Cardio AUC) | 0.8974 | 0.9214 three times | Not reproduced |
  | MultiRocket | 0.792 | none | Inconclusive: DéjàML took a cited repository for the authors' own |
  | Good Classification Measures | none | none | Refused by mistake, as needing ImageNet |
  | Simple Rules, envsca | none | none | Refused as expected: R only |

  What to keep in mind when reading it: a repaired paper can be at most partially reproduced. RRL rests on one run. Confound-leakage
  used the public `julearn` instead of the authors' branch. MINIROCKET's data was converted in the workshop and that
  script was not kept. In SGC the Repository Analyst read the value in the README before the reveal, because that agent
  works before a target exists; it reached no later agent. Folder names showed agents the papers' short names.

  Faults it exposed, now fixed and tested: repeats start from the prepared lab instead of the first run's leftovers and
  the page says when they fail; the Lab Engineer can read the repair's diff; every workshop script is kept and reviewed;
  split decimals (`0 . 98`) are withheld and can be quoted; an agent that used up its tool calls can still hand in;
  searching one file in the lab works; split repository links and footnotes naming the authors' code are recognised; and
  small files in a folder named after ImageNet no longer refuse a paper.

- **Reruns with those faults fixed** (30 December 2026, same setup), counted apart from the five of nine. MultiRocket now finds
  the authors' repository by itself and is partially reproduced: 0.6639, 0.6657 and 0.6665 on PigAirwayPressure against 0.647
  (difference 0.018, limit 0.02), after a workshop repair of two lines. It exposed two smaller faults, now fixed and tested:
  the result page needed a reload to show the values, and the Supervisor was not told about the repeat runs.
  Good Classification Measures gives 8 against 8 in three runs, partially reproduced, without the workshop. That raises the
  count to **seven of nine**; the two left are R only. The authors' script ran out of the lab's 4 GB at size 9, so the second
  plan rewrote its main loop: sizes 2 to 8 are confirmed by their script, and the disagreement at size 9 only by the rewrite.
  The page did not say so. The Reviewer now lists rewritten parts and the result shows them.

## Not done

- When a paper and its code disagree, the report does not say so yet. That comparison is the next piece of work.
- R code, papers that need a GPU, and data behind a sign-in stay out.
- A service restart between the freeze and the measured run ends the study, because the frozen folders belong to it.
- The allowlist limits where a sandbox can connect, not what an allowed site serves. A dataset archive could in
  theory hold a paper's results; the site log makes that visible, not impossible.
