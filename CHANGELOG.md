# Changelog

All notable changes to DéjàML are recorded here. The project follows
[Semantic Versioning](https://semver.org/); while it is below 1.0, minor
versions may change interfaces. Detailed records of each development phase are
in [docs/phases/](docs/phases/).

## [Unreleased]

### Added

- Next claim: when an open paper's first claim cannot run at all, the study tries
  the paper's next one, up to four in all. Every claim is sealed at the start, a
  claim that ran is never replaced, and the result page lists each claim with why
  it could not run (#14, step A).
- Download a working copy of a measured study: a zip with the authors' code, the
  repairs, the data and pinned packages, run by one Docker command.
- Public gallery on the site (`site/gallery/`), filled with
  `npm run gallery:export -w @dejaml/api`, which refuses unrevealed or unproven
  studies and takes out private details. It starts with eight studies.
  Its papers hang on a 3D wall above a searchable list, and the app's top menu
  links to it.
- Start a study from an arXiv link, a past studies page (`/studies`, on by default
  only on a loopback server), and an optional browser notification when a study ends.
- First ten gaps from the test on unseen papers (#41): a rejected repair gets one
  more visit to the workshop, settings are no longer hidden with the result,
  split repository links and repositories up to 1 GiB work, another source is
  tried when a dataset download fails, and papers with results only in charts
  get a warning. A paper that averages several runs is judged by one fixed rule.
- Side tests for open papers that were not reproduced: up to three offline reruns,
  each with one listed difference switched to what the paper says, shown beside the
  unchanged result.
- Paper compared with its code, for papers without a reviewed case: settings the
  paper states are matched to lines of code before the run, and differences are
  shown with the result. The tolerance is the paper's own ± when it prints one;
  scores with no fixed scale and small error rates otherwise get ±5% of the
  paper's value.
- Blinding checks of a rejected study, or of one with no claim to test, say "not
  reached" instead of failed.
- Start page under the upload form: how a study works, real results beside
  the papers' own, which papers work, what happens to an upload, common questions, a
  footer, and privacy, terms and page-not-found pages.
- Detailed exploded lab drawing. Picking a layer numbers its parts and explains
  each one.
- Online workshop for papers without a reviewed case (`DEJAML_WORKSHOP=1`, off by
  default): when the ordinary route cannot run a paper, one agent repairs it in
  a throwaway sandbox that reaches only listed sites. The code, data and
  environment are frozen by hash, measured once in the offline lab, and judged
  by the blind Reviewer from the full diff. At most _Partially reproduced_.
- Exploded lab interface: New Study and the live run are built around a line
  drawing of the disposable lab whose layers follow the study's own events. It
  is the default study view; the Research Campus and Dashboard stay available.
  The interface now has one dark scheme.
- Google Gemini provider (`DEJAML_GOOGLE_API_KEY`, default model
  `gemini-4-hydrogen`) at Google's fixed OpenAI-compatible endpoint. The
  adapter keeps Gemini's tool-call thought signatures and counts thinking
  tokens as output.
- `npm run setup`: one command from a fresh clone to the app in the browser
  (prerequisite doctor, hidden-key provider step, quick bootstrap skipped when
  nothing changed, start), and `npm run doctor` on its own (#30).
- Cost and time of each study: the report's `usage` keeps the priced cost and
  names unpriced agents, a new `timing` block, a "Cost and time" block on the
  result page, and `npm run report:costs -w @dejaml/api` for totals (#16).
- Repeat runs of the approved command with a 95% prediction interval: code
  reruns the command (`DEJAML_REPEAT_RUNS`, default 2), locks every value, and
  schema 2 sealed targets compare the mean with the tolerance or the interval,
  whichever is wider (#12). Schema 1 reports still verify.
- Software paper for Science of Computer Programming (`paper/scp/`),
  contributing guide, code of conduct, citation file and this changelog.

### Fixed

- Open papers wrongly refused: GitHub links without `https://`, links broken at
  a hyphen, decimals extracted as `71 . 9`, and a "won't run" verdict caused
  only by a JSON file that names a very large dataset. The authors' own
  repository now ranks above one they cite more often.
- Choosing "None: the agents choose the claim" for a paper with a reviewed case
  started the reviewed case anyway.
- Searching one file in the lab always answered "no matches", and a long evidence
  board lost its newest entries when an agent read it whole.
- Repeat runs start from the prepared lab again. Files left by the first run could
  make every repeat stop, and the result page did not say that repeats had failed.
- A paper value that the PDF splits (`0 . 98`) is now withheld from blinded agents and
  accepted as a quote. An agent that uses up its tool calls can still hand in its answer.
- A paper is no longer refused for ImageNet when its code only reads small result
  files that the repository ships in a folder of that name.
- The result page showed no measured values until a reload when it asked for the
  report just before it was saved. The Supervisor is now told about the repeat runs.
- A wrapper could redo part of the authors' code without the page saying so. The
  blind Reviewer now lists every such part, the result shows it, and the verdict
  stays at most partially reproduced.
- A repository link that the PDF splits (`https: //github.com/…`) is found again.
  The up-front check also recognises the authors' own repository in a footnote.
- Every script the online workshop runs is kept in the report and shown to the blind
  Reviewer, so how the data was fetched and converted can be checked.
- The Lab Engineer can read a workshop's code changes on the evidence board.
- A research condition was dropped for papers without a reviewed case, so a
  sighted or open-lab request ran as the normal blinded study. Conditions are
  now refused when autonomous studies are off.
- The Debugger agent did not get the study's condition or model limits, so
  sighted and decoy studies that used it failed their blinding check.
- Study reports gave the time of the report as the start and end of the run.
- Unexpected server errors are now logged.
- A study restarted during its review threw away the finished lab work and then
  failed. It now keeps the measurement, the exported artifacts, the re-plan
  guidance and the earlier edits.
- Agents and labs no longer get the repository's `.git` directory. It still held
  the notebook outputs removed from their copy, and its index made a restarted
  study fail with a changed observation.
- The service could not start again after a crash during a study with a
  downloaded dataset, because the dataset folder is read-only.
- The blinding check no longer fails a sighted or decoy study only because it
  ended before the reveal.
- A web test that compared two renders of the live clock could fail when the
  renders fell in different seconds; the test now pins the clock.
- The README reported the Urban Land Cover run as _Partially reproduced_
  within ±2 pp; its sealed tolerance is 1 pp and the recorded status is
  _Not reproduced_.

## [0.1.0] - 2026-11-01

First public development line, built from 28 September to 1 November 2026.

### Added

- PDF intake with page-anchored text and repository discovery; guarded
  repository acquisition at a pinned commit (September 2026).
- Paper and repository analysts running in parallel, and a deterministic
  policy gate for experiment plans (September 2026).
- Pinned Python CPU lab image and a Lab Manager that runs offline,
  non-root, resource-limited Docker labs and verifies their removal
  (September 2026).
- Metric verification, the web interface and an end-to-end Urban Land Cover
  vertical slice, with a one-command `npm run bootstrap` (September 2026).
- Native multi-agent study runtime with seven agents, a typed evidence board,
  SHA-256 target sealing and deterministic status decisions; Anthropic, OpenAI
  and OpenAI-compatible providers (#4, October 2026).
- Real-model acceptance cases for pyts BOSS on GunPoint, ROCKET on ECG200 and
  Urban Land Cover (October 2026).
- 3D Research Campus view of a live study (#7) and the Inside DéjàML explainer
  site (#19, #22).
- Research conditions for a blinded versus sighted study, a smoke-test
  matrix, an unguarded-lab comparison arm and released run records
  (#18, #21, #24, #25).

### Fixed

- Show Docker's own error when the lab image fails to prepare (#6).
- Save downloads whose names contain an encoded `+` under a safe name (#23).
