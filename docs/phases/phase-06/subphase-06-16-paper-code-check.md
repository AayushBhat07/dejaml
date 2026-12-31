# Sub-phase 6.16 — Paper compared with its code

**Status:** `IN PROGRESS`
**Commit:** the commit that adds this note
**Owner:** `aayush`

## Objective

Say so when a paper and its published code disagree. NGBoost on Boston housing ended not reproduced (10.4567 against
2.43) because its script picks the number of boosting rounds by RMSE, while the paper says log-likelihood. The report
showed only the gap.

## How it works

1. The Paper Analyst lists up to 12 settings the paper states for its claim, each with a verbatim quote and its rule or
   value. Code checks every quote against the page.
2. The blind Planner says, for each setting, whether the code matches, differs or cannot be found, with the deciding
   lines. It sees the settings but not the pages or quotes, which may sit next to a result.
3. Code looks for those lines in the pinned checkout. An answer whose lines are not there becomes "not found".
4. The list is fixed and logged before anything runs, so no difference can be picked because of the result. When a
   study goes on to the online workshop, the comparison with the authors' own code stands.
5. A difference caps the verdict at partially reproduced and is named in the reasons and on the result page.

Only open studies in the ordinary blind condition do this. Reviewed cases and research conditions keep their published
protocol, and a test checks that their agents are asked nothing new.

## Tolerance

It is fixed when the paper's value is sealed, before any blind agent starts.

- The paper's own ±, when it prints one for that number. A ± above a quarter of the value is ignored, because almost any
  run would pass.
- Otherwise ±2 points for percentages and ±0.02 for numbers between 0 and 1, as before. An error rate gets ±5% of the
  paper's value when that is tighter, because ±2 points around an error of 1.48% would accept any run down to 0%. It is
  never tighter than half the last digit the paper prints, so rounding alone cannot fail a run.
- Otherwise, for scores with no fixed scale such as NLL or RMSE, ±5% of the paper's value. This is a starting choice.

As before, a wider spread between the repeat runs widens the range. The page says whose tolerance was used.

## Side tests

After a result that was not reproduced, code reruns the approved command up to three times offline, each time with one
listed difference switched to what the paper says. This shows whether a difference is the reason for the gap. They also
run when the Supervisor lowers "not reproduced" to inconclusive, which it does when the code differs from the paper.

1. The result is recorded first and never changes. Side tests only add to the report.
2. A fresh Planner writes all the changes before any of them runs. It gets the listed differences and the repository, not
   the paper's value or any measurement, and it cannot read the evidence board. The check that keeps the paper's value
   out of its requests stays on after the reveal.
3. Each change is a few exact replacements, or new arguments for the same script. Code refuses text that does not occur
   exactly once, files outside the repository, another program, and a change that carries the paper's value.
4. Each test gets a fresh lab on its own edited copy of the code, with no network.
5. Every test is shown with its change and number, also when it explains nothing or fails. Differences that were not
   tested are named. All tests together may use half of the lab's time limit.

## Limits

- It finds only settings the analyst lists. A missed setting is not reported.
- Code checks that a quote exists, not that the Planner read it correctly.
- A side test is one run. It points to a reason and does not prove it, and two differences that matter only together
  are not found.
- No second agent reviews a side test's change. It is shown in full on the page for the reader to judge.
- A ± can be a standard deviation or a standard error, which differ a lot in size. The page names which one the paper
  states, and the number is used as printed.

## Verification

- Study and unit tests: `apps/api/src/study/paper-code.test.ts`, `side-tests.test.ts`, `sentinel.test.ts`, and the web tests.
- NGBoost (arXiv 1910.03225), Boston housing NLL, real agents, 2026-12-30: inconclusive. The official run and both
  repeats gave 2.6031 against 2.43 ± 0.15. Picking the boosting rounds by log-likelihood, as the paper says, gave 2.4402,
  within the tolerance. The paper's learning rate of 0.01 alone gave 22.5334. Both changes together were not tried.
- That run also showed two faults, fixed afterwards: the Supervisor wrote that the differences had not been run, because it
  answers before the side tests, and a 13-minute workshop trial was refused only after it had finished. The Supervisor is
  now told that side tests follow, and the workshop checks its rules before a trial as well as after it.
