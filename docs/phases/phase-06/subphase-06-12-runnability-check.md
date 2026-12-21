# Sub-phase 6.12 — Up-front runnability check

**Status:** `DONE`
**Completed:** `2026-12-19`
**Commit:** the commit that adds this note
**Owner:** `aayush`

## Objective

Tell the person, before anything is spent, whether a paper is likely to run in DéjàML and why not. Until now
there was no up-front answer: the Paper Analyst preferred CPU-feasible claims, the policy gate refused GPU
packages, unfetchable or unhashed datasets and missing repositories, and plan review refused sloppy plans.
A paper that failed any of them ended `policy_blocked` or inconclusive, but only after the model calls had
been paid for. Of the 7 real open studies in October, 6 ended that way.

## Delivered

- **The check** (`apps/api/src/runnability/`). It reads the PDF (`ingestPdf`), finds the repository (the
  form's URL wins over links in the paper; with several links, the most-cited one), pins and fetches it with
  the same guarded clone a study uses (`acquireGithubRepository`), scans it statically and deletes the
  checkout. No repository code runs, no dataset is downloaded and no model is called, so it costs nothing.
  On the real repositories below it took 0.6 to 1.8 s.
- **Findings**, each `ok`, `warn` or `block`, with evidence (file paths, paper pages, URLs):

  | Finding | Blocks when | Warns when |
  | --- | --- | --- |
  | Paper | The PDF has no readable text or can't be read | |
  | Repository | No GitHub link and none given; private, missing, too large, unsafe | Several links; fetch failed for a network reason (code not inspected) |
  | Code language | No Python files or notebooks | Mostly another language; custom CUDA kernels (`.cu`) |
  | Dependencies | GPU programming libraries with no CPU build (`pycuda`, `cupy-cuda*`, TensorRT) | GPU builds the planner can swap (`tensorflow-gpu`, `torch==…+cu121`, `nvidia-*` pins); only conda/R files; no requirements file |
  | GPU need | | CUDA used with no CPU fallback; the paper describes GPU hardware |
  | Dataset | Code or configs use a very large dataset (ImageNet, MS COCO, Kinetics, LAION, …), not counting "pretrained on ImageNet" | Links to hosts not on `DEJAML_DATASET_ALLOWED_HOSTS`; Kaggle or Google Drive (need a sign-in); a library loader that downloads at run time; no source found; the paper or README names a large dataset |
  | Entry point | | No main block, train/run script or notebook |
  | Runtime estimate | | Deep learning with more than 50 epochs, a large model or training measured in days: likely over the lab's command limit |

- **Verdict.** Any `block` → **Won't run**. A warning about the repository, language, dependencies, GPU,
  dataset or runtime, or any two warnings → **Might run**. Otherwise **Likely to run**. Only hard failures
  block, because aayush chose that a "won't run" verdict blocks Start fully (19 Dec 2026); softer signals stay
  warnings and the study's own gates still decide.
- **API.** `POST /api/runnability` (multipart `paper`, optional `repositoryUrl`) returns the report;
  `GET /api/config` says `runnabilityCheck: true`. `POST /api/runs` runs the check for open studies and
  refuses a "won't run" paper with `422` before any model is called; reviewed cases skip it. Reports are
  cached for 30 minutes by paper hash and repository field, so the check at Start reuses the one the page
  showed. At most two checks run at once (`429` beyond that). `DEJAML_RUNNABILITY_CHECK=0` turns it off.
- **New Study page.** After a PDF is chosen for an open study, a "Will it run?" panel shows the verdict and
  each finding. Changing the repository field re-checks on blur, and "Check again" re-runs it. Start is
  disabled while the check runs and on a "won't run" verdict. If the check itself fails (network, busy),
  Start stays available and the server checks again.

## Results on real repositories (cloud, real GitHub clones, stand-in PDF)

| Repository | Verdict | Why |
| --- | --- | --- |
| `mtesha/tdl-vs-ml-urbanlandcover` (Urban Land Cover case) | Likely to run | Python notebook, scikit-learn, UCI link on the allowlist |
| `johannfaouzi/pyts` (BOSS case) | Likely to run | Python, bundled UEA data files |
| `angus924/rocket` (ROCKET) | Likely to run | Python; warning: no requirements file |
| `hfawaz/InceptionTime` | Might run | `tensorflow-gpu==1.12.0` pinned; must use the CPU build |
| `facebookresearch/detr` | Won't run | Code loads MS COCO; 300 epochs |
| `cran/randomForest` | Won't run | R and C only, no Python |

The repositories of the two reviewed cases (Urban Land Cover, BOSS on GunPoint) both came out "Likely to run".

## Verification

- `npm run check` passes (build, typecheck, lint, format, native, scripts, all tests).
- New tests: `apps/api/src/runnability/runnability.test.ts` (10), the API route and Start refusal in
  `apps/api/src/api.test.ts`, and the New Study panel in `apps/web/src/App.test.tsx` (3).

## Limits

- The signals are heuristics over text. The runtime estimate is a coarse bucket, not a measurement.
- R code is blocked because the lab runs Python only. If R lab support (PR #10) lands, the language rule
  must allow R.
- The dataset check does not download or hash anything; "Likely" means a link points at an allowed host,
  not that the file is there.
- The check looks at one repository. When a paper links several, the study's agents may pick another one.
