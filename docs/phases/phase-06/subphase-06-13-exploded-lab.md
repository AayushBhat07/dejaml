# Sub-phase 6.13 — Exploded lab interface

**Status:** `DONE`
**Completed:** `2026-12-22`
**Commit:** the commit that adds this note
**Owner:** `aayush`

## Objective

Give the working app the exploded lab design aayush chose from four mockups, with nothing staged: a person
uploads a paper, starts a study, and the drawing follows the real run.

## Delivered

- **Lab model** (`apps/web/src/lib/exploded-lab.ts`). Six layers derived from the run's events: the paper,
  no network, read-only system, the runs, verified inputs, fixed system image. A layer is an outline until an
  event confirms it, and becomes one again when the lab is destroyed. Reported isolation that is missing shows
  as a problem, never as in place.
- **Drawing** (`apps/web/src/components/lab/`). A 2D canvas with real text labels. The box closes when the lab
  is created and opens when it is removed; the reader can take over with a slider and turn it by dragging.
- **Screens.** New Study puts the upload first and keeps Start in reach. The live run opens on the **Lab**
  layout: current stage, the three numbers (sealed until the reveal), lab output, agents, latest events, and the
  full result. Campus and Dashboard are unchanged in content and one click away.
- **Theme.** One dark scheme, Hanken Grotesk (bundled, OFL-1.1), no text under 13 px outside the campus.

## Verification

- Web tests cover the layer states, the open and closed box, failed preparation, missing isolation, label
  placement, the default layout, the slider, and that the paper's value never renders before the reveal.
- Full studies were driven in Chromium at 1440 and 390 px through the real API with the scripted stand-in
  server (`apps/web/scripts/stand-in-study-server.mjs`): upload, start, run, result. No page errors and no
  sideways scroll. Stand-in runs check the interface only; they are not evidence about any paper.

- One real study (22 Dec 2026, `run_e824f8f9`, Urban Land Cover, `claude-sonnet-5.5`) was started from this page on
  the development Mac: 79.88 in all 3 runs against the paper's 81.66, tolerance ±1, **Not reproduced**, 2 min 23 s,
  $0.33, cleanup verified. The drawing's packages, dataset, limits and network matched the Dashboard. It exposed
  display faults now fixed and tested: an engineer listed twice once code repeated its run, setup commands shown as
  the run, a cleanup command shown as the experiment, output not following its newest line, and the server's reasons
  repeated as hypotheses.

## Not done

- The public site (`site/`) keeps its current design.
