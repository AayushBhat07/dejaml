# Sub-phase 5.4 — One-command setup

**Status:** `IN PROGRESS` (built and tested in the cloud; the clean-Mac acceptance run is pending)
**Last updated:** `2026-12-07`
**Commit:** `fill after merge`
**Owner:** `aayush`

## Objective

Take a new user from a fresh clone to the app open in the browser with one command and no manual file
edits (GitHub issue #30). Before this, a user installed the prerequisites, ran `npm run bootstrap`, read
`.env.example`, edited `.env.local` by hand to add a key and model list, then ran `npm run start:local`.
Each missing prerequisite failed on its own, so it took several rounds to find them all. The work stays
out of the study code: only `scripts/`, `package.json` and the docs change.

## Delivered

- **`npm run setup`** (`scripts/setup.mjs`), safe to rerun. It runs four steps in order:
  1. **Doctor.** Every prerequisite is checked at once (see below). Any failed required check stops setup
     with the whole list.
  2. **Provider.** If no provider is configured in the environment or `.env.local`, a menu offers
     Anthropic, OpenAI, Cheaper Inference, a local OpenAI-compatible server (llama.cpp, Ollama) or
     "skip, replay only". The key is read with terminal echo muted. The settings, with a default model
     list where one exists, go into `.env.local` through the same atomic 0600 writer the bootstrap uses.
     An existing `NAME=` line, or its commented `# NAME=` placeholder, is replaced in place, and every
     other line is kept. A local server on `http://localhost` or `127.0.0.1` also gets
     `DEJAML_CUSTOM_ALLOW_LOCAL_HTTP=1`. Plain http to any other host is refused. An existing provider is
     kept unless `--provider` is given.
  3. **Bootstrap.** Runs `scripts/bootstrap.mjs --quick` unless the bootstrap stamp still matches (see
     below).
  4. **Start.** Starts `scripts/start-local.mjs` and opens <http://127.0.0.1:8787> once `/api/health`
     answers. With "skip" it starts the labelled replay (`npm run demo:replay`) and opens
     <http://localhost:5173>. If the API is already running, setup only opens the browser.
- **Setup flags.** `--full` (full `npm run check` in the bootstrap), `--provider=<id>`, `--yes`,
  `--no-start` and `--no-open`.
- **Non-interactive mode.** Used with `--yes`, when `CI` is set, or when stdin is not a terminal.
  `--provider` or `DEJAML_SETUP_PROVIDER` names the provider. Its values come from the same variables
  the server reads, for example `DEJAML_ANTHROPIC_API_KEY`. With no provider named and none configured,
  it chooses "skip".
- **`npm run doctor`** (`scripts/doctor.mjs`, `--json` for machine output). It checks:
  - the OS (Windows is reported as not supported yet, with WSL 2 as the fix);
  - Node.js 24+, npm and Python 3;
  - Docker installed, its engine running and Linux, on amd64 or arm64;
  - at least 8 GB of free disk;
  - that the API port (`PORT`, default 8787) is free;
  - whether a provider is configured. This one is a note, not a failure, because the replay needs none.

  Each failure carries its fix, for example "Open Docker Desktop and wait until it says it is running".
  Provider settings are named, never shown.
- **`npm run bootstrap -- --quick`** builds instead of running the full `npm run check`. The default is
  unchanged.
- **Bootstrap stamp** (`scripts/setup-state.mjs`). After success the bootstrap writes
  `artifacts/setup/bootstrap-stamp.json` (0600, git-ignored). It records the commit, a hash of
  uncommitted changes to tracked files, the lockfile hash, Node's major version and the verified image ID.
  Setup skips the bootstrap only while all of these match, every output the API needs exists (dataset,
  result, web and API builds, example paper), and the local image ID equals both the stamp and
  `.env.local`.
- **Docs.** The README Quick start now uses `npm run setup`, with the old steps under "Manual setup".
  The restore runbook (section 3) has the doctor and the stamp, and the roadmap has 5.4.

## Files changed

- `scripts/setup.mjs`: the setup command and its flags.
- `scripts/doctor.mjs`: the prerequisite checks (probes are injectable for tests).
- `scripts/provider-setup.mjs`: the provider menu, hidden prompt, validation and `.env.local` writer.
- `scripts/setup-state.mjs`: the bootstrap stamp and the "still current" check.
- `scripts/setup.test.mjs`: 13 tests, added to `npm run check:scripts`.
- `scripts/bootstrap.mjs`: `--quick`, and the stamp is written after success.
- `package.json`: `setup` and `doctor` scripts.
- `README.md`, `docs/runbooks/RESTORE.md`, `ROADMAP.md`: docs.

## Decisions and deviations

- **The provider step runs before the bootstrap, not after** as the issue lists them. The bootstrap is
  the long step, so the user answers first and can walk away. The bootstrap already keeps provider lines
  in `.env.local` when it merges.
- **Setup uses `--quick` by default.** Setup is the user path, while `npm run bootstrap` and
  `npm run setup -- --full` keep the full check for contributors.
- **No default URL for the local server.** A loopback `http://…/v1` literal in `scripts/` would trip
  `npm run check:native`, which forbids production code that targets a localhost model bridge. The URL
  the user types is a runtime setting, like `DEJAML_CUSTOM_BASE_URL` in `.env.example`, so the guard
  stays as it is.
- **Restricted key characters.** Keys and URLs may not contain spaces, quotes, `$` or backslashes,
  because `.env.local` values are taken verbatim. Errors name the setting, never the value.
- **"Skip" is not remembered.** A rerun with no provider asks again (or chooses skip in non-interactive
  mode). This adds no new setting to `.env.local`.
- **Docker Compose (optional item 3 of the issue) was left out.** It means mounting the Docker socket into
  the API container, which gives that container root on the host. The native path is the recommended
  one, and Compose can be its own change if it is wanted.
- No lab isolation check, study code or CI workflow was changed.

## Verification

```text
npm run check
```

**Observed result (cloud, Node 24.22.3, 7 Dec 2026):** passed. The output includes build, typecheck,
lint, format and the native-runtime check. `check:scripts` ran 36 tests, 13 of them new, all passing.
Every workspace test suite passed.

```text
npm run doctor                                          # healthy cloud container
DOCKER_HOST=unix:///tmp/nope.sock node22 scripts/doctor.mjs
```

**Observed result:** the first printed all checks `ok` with the provider as a note, and exited 0. The
second printed both `[FAIL] Node.js … found v22.23.5` and `[FAIL] Docker engine … not running`, each with
its fix, then `2 problems to fix`, and exited 1.

```text
CI=1 DEJAML_SETUP_PROVIDER=anthropic DEJAML_ANTHROPIC_API_KEY=<fake> node scripts/setup.mjs --no-start
npm run setup -- --yes --provider=skip --no-start
```

**Observed result:** the doctor passed. `.env.local` was written with mode 600, and the terminal showed
`DEJAML_ANTHROPIC_API_KEY (set, not shown)`. The fake key appeared 0 times in the output and once in
`.env.local`. The bootstrap then ran with `--quick` (install, build) and stopped at the dataset fetch,
because the cloud proxy blocks the UCI host. That is expected here: the full path needs a machine with
internet access.

The unit tests cover:

- the doctor on a ready machine, on Node 20 with Docker stopped, and with missing tools, low disk, a busy
  port and Windows;
- the provider entries and their validation;
- the local-http rule;
- in-place `.env.local` edits;
- the key reaching only `.env.local`, at 0600;
- no echo on a terminal for a hidden prompt, with echo for a normal one;
- the interactive menu with bad answers;
- non-interactive mode and the flags;
- every reason the stamp check reruns the bootstrap.

## Known limitations

- **The clean-Mac acceptance run has not been done.** It means a fresh clone, `npm run setup`, the app
  open in the browser, then a rerun that skips the bootstrap. It needs a Mac with internet access and
  costs $0 with "skip" or with no study started.
- Opening the browser uses `open` on macOS and `xdg-open` on Linux. If neither works, the URL is printed.
- Windows is reported as unsupported rather than handled.

## Restore procedure

1. Install Node.js 24+, Python 3 and Docker, and start Docker.
2. `npm run doctor` and fix anything it reports.
3. `npm run setup`. Delete `artifacts/setup/bootstrap-stamp.json` to force a fresh bootstrap.
4. Expected: the app opens at <http://127.0.0.1:8787> (or the replay at <http://localhost:5173>), and a
   second `npm run setup` prints "Already bootstrapped for this checkout; nothing to redo."

## Remaining work

- The clean-Mac acceptance run above.
- Optional Docker Compose route, with the socket trade-off documented.

## Next sub-phase

`#16 cost and time per study, with #12 repeat runs and a 95% interval`
