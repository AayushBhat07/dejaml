# Sub-phase 6.19 — Download a working copy

**Status:** `DONE`
**Completed:** `2026-12-31`
**Commit:** the commit that adds this note
**Owner:** `aayush`

## Objective

Give the person what the study worked out: the paper's code in a state that runs, not only a report about it.

## Delivered

- **The zip** (`apps/api/src/study/working-copy.ts`), saved as `<data dir>/working-copies/<runId>.zip` before the
  study's files are deleted. It holds the authors' code at the studied commit with the workshop's repairs on top, the
  data, the wrapper script if there was one, exact package versions, the measured output, the repairs as a patch, a
  Dockerfile and a README.
- **One command**: `docker compose run --rm --build paper`. It uses the same Python base (pinned by digest), packages
  and folder layout as the lab, and runs without internet once built. Edits in `code/` take effect on the next run.
- **When there is one**: only after an official run exited 0 with a readable metric, in the locked lab, and after the
  target was revealed. The README names the paper's value, so an unrevealed study never gets a copy.
- **Limits**: 2 GB or 60,000 files a copy, 10 GB in all with the oldest deleted first. A copy that cannot be saved adds
  a warning to the study and never changes its result.
- `GET` and `HEAD /api/runs/:id/working-copy`, a **Download working copy** button on a finished study, and privacy text
  saying that the zip is kept.

![The button on a finished study](../../media/gallery/working-copy-button.png)

## Verification

- New tests: the README and run files, the size limits, a repaired file in the zip, no copy without a measurement or a
  reveal, the route and the button.
- The Docker proof (`apps/api/scripts/verify-study-docker.mjs`, also run in CI) unzips the copy, runs its one command
  and gets the lab's number: 1 and 1 on pyts BOSS, GunPoint.

## Not done

- A copy of a real paper that the workshop repaired has not been run yet; that path is covered by a test with a
  stand-in workshop.
- Studies finished before this change have no copy, because their files are gone.
- The copy needs Docker. It carries the authors' code under the authors' licence.
