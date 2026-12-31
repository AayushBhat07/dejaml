# DéjàML Demo Roadmap

This roadmap decomposes the overnight demo into phases and independently restorable sub-phases. A sub-phase is complete only when its acceptance checks pass and its completion note exists.

## Status legend

- `DONE` — implemented, verified, and documented
- `IN PROGRESS` — active work; do not assume restorable completion
- `PENDING` — not started
- `BLOCKED` — requires an explicit dependency or decision

## Phase 0 — Foundation

### 0.1 Curated case feasibility — `DONE`

Prove that one real paper, repository, dataset, claim, and CPU experiment are suitable for the demo.

**Exit criteria:**

- paper directly links the repository;
- numeric paper claim identified;
- repository and dataset inspected;
- smallest matching experiment executed;
- nondeterminism and discrepancies recorded.

### 0.2 Architecture baseline — `DONE`

Define product promise, roles, trust boundaries, contracts, state machine, security posture, and acceptance tests.

### 0.3 Repository and restoration conventions — `DONE`

Initialize the repository, directory skeleton, phase-note template, restoration runbook, license, and public remote.

## Phase 1 — Deterministic reproduction core

### 1.1 Curated case package — `DONE`

Add the Urban Land Cover case manifest, dataset acquisition metadata, deterministic Random Forest runner, metric output, and case-level verification.

### 1.2 Shared contracts — `DONE`

Implement validated schemas for `Claim`, `CodeMapping`, `ExperimentPlan`, `RunEvent`, `Attempt`, `Metric`, and `Assessment`.

### 1.3 Run store and event fixture — `DONE`

Implement append-only run/event persistence and create a deterministic full-run fixture for the frontend.

## Phase 2 — Intake and research analysis

### 2.1 PDF intake — `DONE`

Validate uploads, hash the PDF, extract page-anchored text, and store extraction evidence.

### 2.2 Repository discovery and acquisition — `DONE`

Extract candidate GitHub URLs, validate targets, shallow-clone the selected repository, and pin its commit.

### 2.3 Parallel analysts — `DONE`

Implement Paper Analyst and Code Analyst as independent structured sessions with narrow capabilities.

### 2.4 Lead Researcher and policy gate — `DONE`

Reconcile both analyses, produce one `ExperimentPlan`, and reject unsupported or unsafe plans deterministically.

## Phase 3 — Disposable lab

### 3.1 Python CPU image — `DONE`

Build and pin a minimal image for the curated experiment.

### 3.2 Lab Manager — `DONE`

Implement create, prepare, execute, cancel, artifact-read, and destroy operations with resource limits and cleanup receipts.

### 3.3 Live Lab observer — `DONE`

Stream terminal output, resource telemetry, artifact changes, and approved lab actions. For genuine GUI/browser workloads, provide an authenticated read-only noVNC observer; do not simulate clicks for terminal-only experiments.

### 3.4 Metric verification — `DONE`

Extract the observed metric, normalize units, calculate differences, and generate an assessment.

## Phase 4 — Product interface

### 4.1 New Study and application shell — `DONE`

Build the PDF submission experience and common visual system.

### 4.2 Research Team — `DONE`

Render Paper Analyst, Code Analyst, and Lead Researcher progress with evidence-bearing events.

### 4.3 Virtual Lab and Findings — `DONE`

Stream bounded command output and display the paper-versus-observed comparison, discrepancy findings, cleanup status, and report download.

## Phase 5 — Integration and demo hardening

### 5.1 End-to-end vertical slice — `DONE`

Connect the uploaded PDF to real repository discovery, analysis, execution, comparison, and reporting.

Verified in the cloud with stand-ins for the model, GitHub, and Docker; the real-model run is a Mac acceptance check (see the phase note).

### 5.2 Failure and cleanup verification — `DONE`

Prove cancellation, timeout, invalid input, unsupported repository, metric failure, and orphan-lab cleanup.

### 5.3 Demo freeze — `IN PROGRESS`

Rehearse repeatedly, cache permitted inputs, retain a labelled prior-run report and backup recording, and stop feature work.

Tooling and runbook done; the real rehearsals, recording, and freeze run on the development Mac (see the phase note and `docs/runbooks/DEMO.md`).

### 5.4 One-command setup — `IN PROGRESS`

`npm run setup` takes a fresh clone to the app open in the browser: `npm run doctor` reports every missing prerequisite at once with its fix, a provider step writes the key to `.env.local` (0600) without echoing or printing it, the bootstrap runs with `--quick` and is skipped while its stamp matches, and the API (or the labelled replay) starts. Non-interactive for CI. The optional Docker Compose route was left out. Built and tested in the cloud; the clean-Mac acceptance run is pending.

See `docs/phases/phase-05/subphase-05-04-one-command-setup.md`.

## Phase 6 — Semantic audit and future auto-execution

### 6.1 Audit Agent — `DONE`

Add an LLM-based post-run step that checks whether the measured metric semantically matches what the paper claimed, beyond the seven deterministic comparability checks.

The agent is non-fatal: a model or network error does not abort the run. The `dejaml-audit` OpenClaw agent must be created on the Mac before production runs can call a real model.

> **Note (2026-09-30):** No longer applies. OpenClaw is not required and not used; the Audit Agent's model calls go through DéjàML's native provider adapters.

See `docs/phases/phase-06/subphase-06-01-audit-agent.md`.

### 6.2 Auto-execution (host preparation) — `REGRESSED / BLOCKED`

Allow reviewed dependency installation and notebook conversion before the offline lab is created, so more papers can run without hand-written adapters.

The initial unproven plumbing was removed in commit `0b4168a`: model-proposed steps bypassed the deterministic policy, referenced a checkout after it was deleted, and required tools intentionally absent from the locked lab image. Reimplementation requires a separately pinned preparation image, exact allowlisted inputs and paths, resource limits, network policy, tests, and a real end-to-end case.

See `docs/phases/phase-06/subphase-06-02-auto-execution.md`.

The dependency trust zone in 6.4 (egress-restricted wheel downloads and an offline install in the lab) meets these requirements for Python wheels.

### 6.3 Autonomous multi-agent lab (offline) — `SUPERSEDED`

An autonomous Lab Agent with a Planner, Engineer and Debugger inside each offline lab, three replicas and a Lab Reviewer. Superseded by 6.4 in the same pull request: the API now runs separate agents through the bounded agent runtime. The unused 6.3 library code and its Docker proof were removed from `packages/research-runtime`.

See `docs/phases/phase-06/subphase-06-03-autonomous-lab-agent.md`.

### 6.4 Secure multi-agent study — `IN PROGRESS`

Seven separate agents (Paper Analyst, Repository Analyst, Reproduction Planner, Lab Engineers, Debugger, Independent Reviewer, Supervisor) coordinate through a typed evidence board. Four trust zones handle repository acquisition, Python wheels, datasets and offline execution, and the final status is decided from evidence. Real OpenAI, Anthropic and custom-endpoint providers have server-side keys.

The stage machine is persisted and resumes after a restart, the claim contract and policy review are deterministic, and the PlatformSpec keeps images, wheels and labs on the host platform (Apple Silicon arm64, Intel and AWS amd64). Infrastructure is verified with real Docker, GitHub and PyPI, including the whole study on the pyts paper with a scripted model. The real-model acceptance run (`acceptance/cases/pyts-boss-gunpoint.json`) needs a provider key and is pending.

See `docs/phases/phase-06/subphase-06-04-multi-agent-study.md`.

### 6.8 Open-weight models in the study — `IN PROGRESS`

Gets an open-weight model through the blinded study without relaxing the plan review: object arguments sent as JSON strings are decoded and re-validated, and an opt-in plan revision mode (`DEJAML_PLAN_REVISION=1`) gives the Planner absolute lab paths, refuses output paths that miss the metric file, and re-plans once after a refusal. The custom endpoint takes a fixed temperature and seed. No real open-model run yet.

See `docs/phases/phase-06/subphase-06-08-open-weight-models.md`.

### 6.10 Cost and time, and repeat runs with a 95% interval — `IN PROGRESS`

Every study report now carries its cost (priced agents summed, unpriced ones named instead of the total turning null) and a `timing` block (wall, per stage, lab, official runs, preparation), the result page shows them, and `npm run report:costs -w @dejaml/api` totals stored studies (#16). After an engineer's measured run, code repeats the approved command (`DEJAML_REPEAT_RUNS`, default 2; with the plan's seed when the code has one), every value is locked before the reveal, and a schema 2 sealed target compares the runs' mean with the tolerance or the 95% prediction interval, whichever is wider; a spread over 5 tolerances is inconclusive (#12). Built and tested in the cloud with stand-in labs; the Docker proof with real repeats runs in CI and on the Mac.

See `docs/phases/phase-06/subphase-06-10-cost-time-repeat-runs.md`.

### 6.11 Google Gemini as a model provider — `IN PROGRESS`

Adds Google's Gemini API (default model Gemini 4 Hydrogen) as a provider at a fixed official endpoint, next to Anthropic, OpenAI, Cheaper Inference and custom endpoints; Claude stays the default. The OpenAI-compatible adapter now keeps Gemini's thought signatures on tool calls and counts thinking tokens as output. A 3-run Urban comparison with Sonnet is planned and needs a Gemini key.

See `docs/phases/phase-06/subphase-06-11-gemini-provider.md`.

### 6.12 Up-front runnability check — `DONE`

Before any model is called, a free static check reads the PDF and the pinned repository and says whether the paper is likely to run here: code language, GPU need, GPU-only packages, dataset reachability and size, entry point, and a rough runtime. The New Study page shows it and blocks Start on a "won't run" verdict, and the server refuses such open studies too. Reviewed cases skip it.

See `docs/phases/phase-06/subphase-06-12-runnability-check.md`.

### 6.14 Online workshop — `IN PROGRESS`

An open paper that the ordinary route cannot run gets one repair in a throwaway online sandbox with a fixed, logged list of sites. Allowed: package versions, paths, outdated library calls, GPU to CPU, data location, saving the metric. The repaired code, data and environment are frozen by hash and measured once in the offline lab; the blind Reviewer judges the full diff, and the verdict is at most partially reproduced. Success test: rerun the nine open papers tried so far and get a measured number for at least five; under four means rethinking the approach.

See `docs/phases/phase-06/subphase-06-14-online-workshop.md`.

### 6.16 Paper compared with its code — `IN PROGRESS`

For an open paper, the settings the paper states are compared with the pinned code before anything runs, with a quote and a line for each. A difference caps the verdict at partially reproduced and is named next to the result. The tolerance is the paper's own ± when it prints one. After a result that was not reproduced, up to three offline side tests each switch one listed difference to what the paper says; they never change the result.

See `docs/phases/phase-06/subphase-06-16-paper-code-check.md`.

### 6.17 Gaps found by the first-go test — `IN PROGRESS`

Ten unseen papers were run once each and four gave a number. This fixes the first ten of the gaps in issue #41: one return
to the workshop, settings hidden by mistake, optional large datasets, split repository links, the repository size limit, the
paper's facts for the repair agent, other sources for a dataset, a warning for results shown only in charts, averages over
several seeds, and slow first trials.
See `docs/phases/phase-06/subphase-06-17-first-go-gaps.md`.

### 6.18 App polish — `DONE`

A study can start from an arXiv link, past studies have their own page, and the browser can notify someone when their study ends.

See `docs/phases/phase-06/subphase-06-18-app-polish.md`.

### 6.19 Download a working copy — `DONE`

A measured study leaves a zip with the paper's code, its packages and data, every fix and one Docker command that runs it.

See `docs/phases/phase-06/subphase-06-19-working-copy.md`.

### 6.20 Public gallery — `DONE`

Chosen reports become public pages with their claim, verdict and evidence, checked and cleaned before they are copied. It starts with eight studies.

See `docs/phases/phase-06/subphase-06-20-public-gallery.md`.

### 6.21 Next claim when the first cannot run — `IN PROGRESS`

An open paper offers up to four claims, all sealed at the start. When one cannot run before any official run, the study moves to the next; a claim that ran is never replaced. This is step A of issue #14. Tested with scripted studies, not yet on a real paper.

See `docs/phases/phase-06/subphase-06-21-next-claim.md`.

## Change rule

If a completed sub-phase is later reverted or materially changed:

1. update its completion note status to `RESTORED`, `SUPERSEDED`, or `REGRESSED`;
2. record the commit that changed it;
3. state which acceptance checks must be rerun;
4. update this roadmap;
5. never delete the historical completion note.
