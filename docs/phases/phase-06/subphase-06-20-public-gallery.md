# Sub-phase 6.20 — Public gallery

**Status:** `DONE`
**Completed:** `2026-12-31`
**Commit:** the commit that adds this note
**Owner:** `aayush`

## Objective

Show checked papers and their verdicts on the public site, from chosen reports, with no server (issue #31).

## Delivered

- **Export** (`npm run gallery:export -w @dejaml/api -- <runId...>`, `apps/api/src/gallery-export.ts`): copies a public
  report to `site/gallery/data/<runId>.json` and lists it in `index.json`. It asks about each study and the default is
  no. `--all-finished` asks about every finished study, `--report <file>` takes a report saved elsewhere, and
  `--remove <runId>` takes a study down.
- **What it refuses**: the audit report, a study whose number was never revealed, a research run whose agents were
  shown a number, and a failing blinding proof. The proof is made again from the run store when this computer has the
  run. The seal, the locked measurement, the comparison and the recorded verdict are recomputed from the report, so an
  edited report is refused too.
- **What it takes out**: local paths, account and machine names, private addresses, emails, keys, and the values of the
  server's own keys. The checks run again on the cleaned copy.
- **Gallery wall** (`site/gallery/wall.js`): each paper hangs in a frame on a 3D wall above the list, moved along with
  buttons, arrow keys, a drag or a swipe. It reads the list below, so both say the same, and the page is the plain list
  where 3D or three.js is missing.
- **Pages** (`site/gallery/`, built by `site/build.mjs`): a list with verdict and model filters and a search, and a
  permanent page for each study at `gallery/<runId>/` with the claim, code link, plan, command, result, the
  Reviewer's judgement, the reasons and the report to download. They explain each verdict and say how to ask for a
  correction or a takedown.
- **Build checks**: the build stops if a listed study is unrevealed, fails its proof, does not match its seal or holds
  a local path, and if a verdict on any page differs from the one in that study's report.

![A study's page](../../media/gallery/gallery-study.png)

## Verification

- New tests: refusals, cleaning, listing and taking down (`gallery-export.test.ts`); pages, wrong verdicts, bad data and
  the empty gallery with 12 sample studies (`site/gallery/build.test.mjs`, part of `npm run check`).
- Filters and search were checked in Chromium with the 12 samples; the list and a study page at 1280 and 390 px with
  real reports. The pages use the public site's colours and fonts; the app keeps its own dark look.
- `npm run check` passes.

## Not done

- The gallery starts with eight chosen studies: two not reproduced, six partially reproduced. The explainer links to it
  while it shows at least one.
- A study that a rule blocked, or that failed before the reveal, cannot be listed, because its number was never
  revealed. The pages still know how to show those verdicts.
- A report does not know its paper's title, authors or year. They come from arXiv or are typed in at export.
- Reports are 0.2 to 1.4 MB each and live in the repository.
