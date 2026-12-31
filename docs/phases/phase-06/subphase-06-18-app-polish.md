# Sub-phase 6.18 — App polish: arXiv links, past studies, finished alert

**Status:** `DONE`
**Completed:** `2026-12-31`
**Commit:** the commit that adds this note
**Owner:** `aayush`

## Objective

Close three everyday gaps: a study could start only from a PDF file, a finished study could be reopened only by
someone who had kept its address, and nobody learned that a study had ended without watching the tab.

## Delivered

- **arXiv link** (`POST /api/arxiv`, `apps/api/src/arxiv.ts`): a link or ID becomes the PDF, which the page then
  treats exactly like a dropped file, including the reviewed-case match and the runnability check. Only the parsed ID
  reaches a request, never the typed link. The download uses the guarded fetch: https, `export.arxiv.org` and
  `arxiv.org` only, 20 MB, 60 s. The title and exact version come from the abstract page and are optional.
  arXiv's query API is not used, because it answered "Rate exceeded" during testing.
- **Past studies** (`GET /api/runs`, `/studies`): 20 studies at a time, newest first, with verdict, time and length.
  Both values are shown only for a verdict that rests on an accepted measurement, and only after that study's reveal.
  There are no accounts, so the list is on by default only while `HOST` is a loopback address
  (`DEJAML_PAST_STUDIES=1` or `0` decides it either way).
- **Finished alert** (`apps/web/src/lib/finish-alert.ts`): the tab's title says "Running" or the verdict. A person can
  ask for a browser notification, sent when the study ends while the page is not in focus. It holds the paper's title
  and the verdict, never a value, and is not sent for a study that had already ended when the page opened.
- The privacy page names arXiv, the stored title and ID, the list, and the remembered choice.

## Verification

- New tests: link parsing and refusals, the abstract page, the list's values and paging, both routes on and off, the
  form field, the page, and the alert.
- `npm run check` passes.
- Checked in Chromium at 1440 and 390 px against the scripted stand-in server, with a real download from arXiv.
  Notifications were checked with a stand-in for the browser's own; a real one has not been seen yet.

## Not done

- The alert needs the tab to stay open. There is no email or phone message.
- Studies cannot be deleted or searched from the list, and a second study still has to wait for the first.
