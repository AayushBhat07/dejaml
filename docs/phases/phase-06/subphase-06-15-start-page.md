# Sub-phase 6.15 — Start page and detailed lab drawing

**Status:** `DONE`
**Completed:** `2026-12-30`
**Commit:** the commit that adds this note
**Owner:** `aayush`

## Objective

Let someone who has never seen DéjàML understand it from the page they upload on, add what a public site needs
around the form, and draw the exploded lab in much more detail.

## Delivered

- **Under the form** (`apps/web/src/components/home/`): how it works as a five-step timeline that fills
  with scrolling while the lab drawing builds beside it, one layer at a time; six real studies in a
  chart of the paper's result against ours, with what each test is about in everyday words and details on hover; what
  each verdict means; which papers work, as a gate that lets a paper through and one that stays shut, with an object
  for each line of the two lists that lights up with it; what is sent, kept and deleted, as models in the lab's style; 17 numbered questions in three
  groups, one answer open at a time.
  Privacy and terms use the page's whole width in the same cells.
- **Around it:** header links, a footer, a skip link, `/privacy`, `/terms` and a page-not-found page. A running
  study shows none of these.
- **Lab drawing** (`apps/web/src/components/lab/draw.ts`): shaded parts for every layer (image layers and chip,
  strapped packages and the dataset, one machine per engineer with a CPU meter, the braced glass frame with limit
  dials and a lock, the bolted lid with an unplugged cable, a full page with its sealed number). Picking a layer
  numbers its parts and explains them.
- Layers fade from one look to the next, in the timeline and in a live study, instead of switching at once.
- The rule from 6.13 holds: a layer no event has confirmed stays a dashed outline without parts. Only New Study's
  drawing, which describes no particular study, shows every part.

- The chart's rows are blind studies from `acceptance/blinding/results/`. In `01-smoke-open-lab`: Urban Land Cover
  `run_168baafd`, ROCKET `run_1a387043` and `run_d838f9c7`, pyts BOSS `run_890835bd`. In `07-rstsf-gcm`, which ran
  in the unguarded lab: r-STSF `run_a1fe5e96` and GCM `run_9ae593cb`. GCM's percentage is an inconsistency rate, not
  an accuracy. What each test is about comes from the reports (GCM) and the datasets' own pages: UCI for Urban Land
  Cover, timeseriesclassification.com for ECG200 (normal heartbeat or myocardial infarction) and GunPoint. The README's 0.904 for ROCKET is not the final value of any report there, so the page does not use it.

## Verification

- 95 web tests pass, 14 of them new: sections, the lists of papers that work, the questions, the results chart, the timeline's order and position, in-page link targets and opening at one, the text pages, nothing extra during a study,
  and the parts list. Type check and lint pass.
- Checked in Chromium at 1900, 1440, 800 and 390 px, including one full study through the scripted stand-in server: no page
  errors and no sideways scroll. No real study was run for this change.

## Not done

- The privacy and terms texts describe what the software does today. They need a legal check before a public launch.
- Sign-in, spending limits, a queue, deletion and hosting are still missing, so the app stays on loopback.
