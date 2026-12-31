# Sub-phase 6.17 — Gaps found by the first-go test

**Status:** `IN PROGRESS`
**Commit:** the commit that adds this note
**Owner:** `aayush`

## Objective

Ten papers that DéjàML had never seen were run once each, with nothing typed in and no code changes in between. Four gave
a measured number, against a target of eight. Issue #41 lists the 13 gaps. This sub-phase fixes the first ten.

## What changed

1. **One return to the workshop.** When the offline run of a repaired paper measures nothing or the blind Reviewer rejects
   it, the Supervisor may send it back once. The new sandbox starts from the frozen checkout, data, packages and wrapper,
   and the agent gets the reason, with the paper's value withheld. The repair is then checked, frozen and run again. The
   Reviewer judges the new run without being told about the first. The report and the page show both attempts. This
   happens before the reveal, and a second rejection ends the study.
2. **Settings stay readable.** With a result of 0.884 hidden, its rounding 0.9 was hidden too, including in `beta=0.9`. A
   rounding of one or two digits now stays where it is plainly a named setting, and is hidden everywhere else. The value
   itself and its close roundings are still hidden everywhere. When a setting is still hidden, the planners must read it
   from the repository or stop and name it, never guess.
3. **Optional datasets only warn.** A very large dataset in the code blocks a paper only when the paper also uses it.
   A library with an ImageNet loader is no longer refused. Citing the ImageNet papers does not count as using it.
4. **Split links are found.** The paper's clickable links are read first. A link the text breaks at a space is also put
   together, but used only after GitHub shows that the repository exists.
5. **Larger repositories.** The limit is 1 GiB, up from 250 MiB, for the checkout and for the size GitHub reports. The
   file-count limit is the same. A server with under 3 GiB of free disk space says so before it fetches anything.
6. **The repair agent gets the paper's facts.** It now sees the settings the paper states (dataset size, split, value
   range), as the first planner does, with the paper's value withheld.
7. **Another source when a download fails.** The agent tries once more, then looks for the same dataset on another allowed
   site. The LIBSVM collection and StatLib are now allowed. For each dataset it must name the source and compare the rows
   and columns with the paper. The report and the page show this, and the Reviewer checks it against the scripts.
8. **Results only in charts.** The upload check warns when no table or sentence gives a result as a number.
9. **Averages over seeds.** The Paper Analyst records how many runs the paper averages. When the command takes a seed, code
   runs it with that many seeds, at most ten, and the page shows the mean and spread. If the script fixes its seed, the
   repair agent may add a flag that keeps the script's own seed as its default, as a declared change. Code picks the
   seeds, never an agent. The approved command stays one run of the authors' script, and the Reviewer may not reject it for
   making fewer runs than the paper. The result says how many runs it averages, and with fewer than the paper it is at most
   partially reproduced.
10. **Slow first trials.** Maths libraries use as many threads as the lab has CPUs, in the workshop and in every lab. The
    repair agent runs only the claimed result when the script's own options allow it. When not all repeats fit in half the
    lab's time limit, code makes as many as fit.

Also fixed from the same test (gap 13): a study that was rejected, or that found no claim to test, no longer reports its
blinding checks as failed. A check with nothing to look at says "not reached". The check that the blind verdicts were
locked before the reveal now also runs on rejected studies.

## Limits

- The dataset sizes are the agent's own count. The Reviewer can check them; code does not.
- A paper that averages over more than ten runs is repeated ten times at most.
- With one repeat, a result that varies gives a very wide interval, so a slow and noisy paper can end as inconclusive.
- The chart warning looks for numbers near result words or in table rows. A paper about run time only is also warned about.

- What counts as a setting is decided by its name and how it is written. An unknown name in a plain sentence is treated
  as a result and hidden.
- A method name written like a variable (`my_model = 0.9`) would show a one-digit rounding of a result.
- A paper that uses a very large dataset only in one side experiment is still blocked.
- If the server restarts between the two visits, the frozen files are gone and the second visit starts from the original code.

## Verification

- Unit and study tests: `blinding.test.ts`, `sentinel.test.ts` (a return that succeeds, and two rejections),
  `runnability.test.ts`, `interval.test.ts`, and `packages/repository-intake/src/index.test.ts`.
- Real Docker: `services/prep/scripts/verify-workshop-docker.mjs` opens a second visit from the frozen folders, changes the
  code and freezes it again.
- On the PDF of arXiv 2206.11562, the missed repository is found from the clickable link, and separately from the text.
- On the 22 PDFs of the two test lists, the chart warning appears for two: arXiv 2504.18771 (charts only) and
  arXiv 2404.02629 (a software paper that reports run times).
- No paper has been run with gaps 6 to 10 fixed yet.
