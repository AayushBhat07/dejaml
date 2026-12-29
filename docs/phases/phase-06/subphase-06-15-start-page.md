# Sub-phase 6.15 — Start page and detailed lab drawing

**Status:** `DONE`
**Completed:** `2026-12-30`
**Commit:** the commit that adds this note
**Owner:** `aayush`

## Objective

Let someone who has never seen DéjàML understand it from the page they upload on, add what a public site needs
around the form, and draw the exploded lab in much more detail.

## Delivered

- **Under the form** (`apps/web/src/components/home/`): how it works in five steps, with the lab drawing following
  the step in view; three real studies, each on its own scale with its tolerance; what each verdict means; which
  papers work; what happens to an upload; common questions.
- **Around it:** header links, a footer, a skip link, `/privacy`, `/terms` and a page-not-found page. A running
  study shows none of these.
- **Lab drawing** (`apps/web/src/components/lab/draw.ts`): shaded parts for every layer (image layers and chip,
  strapped packages and the dataset, one machine per engineer with a CPU meter, the braced glass frame with limit
  dials and a lock, the bolted lid with an unplugged cable, a full page with its sealed number). Picking a layer
  numbers its parts and explains them.
- The rule from 6.13 holds: a layer no event has confirmed stays a dashed outline without parts. Only New Study's
  drawing, which describes no particular study, shows every part.

## Verification

- 88 web tests pass, 7 of them new: sections, in-page link targets, the text pages, nothing extra during a study,
  and the parts list. Type check and lint pass.
- Checked in Chromium at 1440 and 390 px, including one full study through the scripted stand-in server: no page
  errors and no sideways scroll. No real study was run for this change.

## Not done

- The privacy and terms texts describe what the software does today. They need a legal check before a public launch.
- Sign-in, spending limits, a queue, deletion and hosting are still missing, so the app stays on loopback.
