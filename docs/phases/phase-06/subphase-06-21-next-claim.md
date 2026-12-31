# Sub-phase 6.21 — Next claim when the first cannot run

**Status:** `IN PROGRESS`
**Commit:** the commit that adds this note
**Owner:** `aayush`

## Objective

A study tested one claim and stopped when that claim could not run, even when the paper had others that could. Now it
moves on to the paper's next claim. This is step A of issue #14; checking several claims in one study is step B.

## How it works

1. The Paper Analyst gives its first choice as before, and up to three more claims to fall back on, each with its own
   page and quote. A fallback whose quote is not in the paper is left out. It never costs the first claim.
2. Code seals every claim at the same moment, before any blind agent starts, each with its own commitment. The agents only
   see the claim being tried. The values of all the claims are withheld from them.
3. When a claim stops before any official run, in the ordinary route and in the online workshop, the study records why and
   plans the next one from the start. Each claim gets its own re-plans and its own visit to the workshop.
4. Once an official run has started, the claim stays, whatever comes out: a crash, a rejection or a number that does not
   match. The blinding ledger refuses the move, so a better result can never be picked.
5. A new claim starts only in the first half of the study's time limit, so that it can finish.
6. The result page and the report list every claim: tested, could not run (with the reason), or not tried.

Only open studies in the ordinary blind condition do this. Reviewed cases and research conditions keep their one claim.

## Limits

- A script that starts and then crashes counts as an official run, so the study stops there.
- The status is for the tested claim only. When none could run, it comes from the last one tried.
- The values of claims that were not tested stay sealed and are not in the public report.
- A paper whose claims all fail for the same reason, such as code only in R, costs one more plan for each claim.

## Verification

- `packages/run-store/src/blinding.test.ts`: the order of the claims, and no move after an official run.
- `apps/api/src/study/sentinel.test.ts`, "next claim": the second claim is measured, a measured or rejected claim is never
  replaced, no claim can run, one workshop visit for each claim, a restart, and the time limit. Two sealed values are
  searched for in everything the blind agents received.
- `apps/web/src/screens/LiveRun.test.tsx`: the list on the result page.
- Not yet tried on a real paper with real agents.
