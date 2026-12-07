#!/usr/bin/env node
// `npm run setup`: from a fresh clone to the app open in the browser.
//
//   1. doctor    every prerequisite checked at once, each problem with its fix
//   2. provider  which model to use; the key is read without echo into .env.local (0600)
//   3. bootstrap the existing bootstrap with --quick, skipped when nothing changed
//   4. start     the live API (or the labelled replay) and the browser
//
// Safe to rerun. Flags:
//   --full            run the full `npm run check` inside the bootstrap (contributors)
//   --provider=<id>   anthropic | openai | cheaper-inference | local | skip
//   --yes             non-interactive: settings come from environment variables
//   --no-start        stop after setting up (CI)
//   --no-open         do not open a browser
// Non-interactive mode is also used when stdin is not a terminal or CI is set;
// DEJAML_SETUP_PROVIDER may stand in for --provider.
import { spawn } from "node:child_process";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { configuredProviders, formatDoctor, machineProbes, runDoctor } from "./doctor.mjs";
import { parseEnvLocal, readEnvLocal } from "./env-local.mjs";
import { describeEntries, findProvider, promptProvider, providerFromEnvironment, writeProviderSettings } from "./provider-setup.mjs";
import { bootstrapStatus } from "./setup-state.mjs";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const environmentPath = join(root, ".env.local");
const REPLAY_URL = "http://localhost:5173";

export function parseSetupArgs(argv, env = {}) {
  const options = {
    full: false,
    provider: env.DEJAML_SETUP_PROVIDER?.trim() || null,
    interactive: true,
    start: true,
    open: !env.CI,
  };
  for (const argument of argv) {
    if (argument === "--full") options.full = true;
    else if (argument === "--yes" || argument === "-y") options.interactive = false;
    else if (argument === "--no-start") options.start = false;
    else if (argument === "--no-open") options.open = false;
    else if (argument.startsWith("--provider=")) options.provider = argument.slice("--provider=".length).trim();
    else throw new Error(`unknown option ${argument} (see the top of scripts/setup.mjs)`);
  }
  if (options.provider) findProvider(options.provider);
  if (env.CI) options.interactive = false;
  return options;
}

function heading(message) {
  process.stdout.write(`\n==> ${message}\n`);
}

async function localSettings() {
  const text = await readEnvLocal(environmentPath);
  return text === null ? {} : parseEnvLocal(text);
}

function run(command, args) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, { cwd: root, stdio: "inherit" });
    child.on("error", rejectPromise);
    child.on("close", (code) =>
      code === 0 ? resolvePromise() : rejectPromise(new Error(`${command} exited with status ${String(code)}`)),
    );
  });
}

async function healthy(url) {
  try {
    const response = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(2_000) });
    return response.ok;
  } catch {
    return false;
  }
}

async function reachable(url) {
  try {
    await fetch(url, { signal: AbortSignal.timeout(2_000) });
    return true;
  } catch {
    return false;
  }
}

async function waitFor(check, seconds) {
  for (let elapsed = 0; elapsed < seconds; elapsed += 1) {
    if (await check()) return true;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 1_000));
  }
  return false;
}

function openBrowser(url) {
  const command = process.platform === "darwin" ? "open" : "xdg-open";
  const child = spawn(command, [url], { stdio: "ignore", detached: true });
  child.on("error", () => process.stdout.write(`Open ${url} in your browser.\n`));
  child.unref();
}

/** Runs a long-lived child in the foreground, passing Ctrl-C through, and exits with it. */
function foreground(command, args, url, ready, options) {
  const child = spawn(command, args, { cwd: root, stdio: "inherit" });
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal));
  child.on("error", (error) => {
    process.stderr.write(`SETUP FAILED: ${error.message}\n`);
    process.exit(1);
  });
  child.on("close", (code, signal) => process.exit(signal ? 0 : (code ?? 1)));
  void waitFor(ready, 120).then((up) => {
    if (!up) return;
    process.stdout.write(`\nDéjàML is running at ${url} (Ctrl-C stops it).\n`);
    if (options.open) openBrowser(url);
  });
}

async function main() {
  const options = parseSetupArgs(process.argv.slice(2), process.env);
  if (options.interactive && !process.stdin.isTTY) options.interactive = false;

  const local = await localSettings();
  const host = process.env.HOST ?? local.HOST ?? "127.0.0.1";
  const port = process.env.PORT ?? local.PORT ?? "8787";
  const apiUrl = `http://${host}:${port}`;

  if (options.start && (await healthy(apiUrl))) {
    process.stdout.write(`DéjàML is already running at ${apiUrl}.\n`);
    if (options.open) openBrowser(apiUrl);
    return;
  }

  heading("Checking prerequisites (npm run doctor)");
  const report = formatDoctor(await runDoctor(await machineProbes(root)));
  process.stdout.write(report.text);
  if (!report.ok) {
    process.stderr.write("\nSETUP STOPPED: fix the problems above, then rerun `npm run setup`.\n");
    process.exit(1);
  }

  heading("Model provider");
  let providerId;
  const already = configuredProviders({ ...local, ...process.env });
  if (options.provider === null && already.length > 0) {
    providerId = "configured";
    process.stdout.write(`Already configured: ${already.join(", ")} (values not shown). Keeping it.\n`);
  } else {
    const choice =
      options.interactive && options.provider === null
        ? await promptProvider({ input: process.stdin, output: process.stdout })
        : providerFromEnvironment(options.provider ?? "skip", process.env);
    providerId = choice.providerId;
    if (choice.entries.length > 0) {
      await writeProviderSettings(environmentPath, choice.entries);
      process.stdout.write(`Wrote to .env.local (mode 0600): ${describeEntries(choice.entries)}\n`);
    } else {
      process.stdout.write("No provider: setup will open the labelled replay. Rerun `npm run setup` later to add one.\n");
    }
  }

  heading("Bootstrap");
  const status = await bootstrapStatus(root);
  if (status.current) {
    process.stdout.write("Already bootstrapped for this checkout; nothing to redo.\n");
  } else {
    process.stdout.write(`Running the bootstrap: ${status.reason}.\n`);
    await run(process.execPath, ["scripts/bootstrap.mjs", ...(options.full ? [] : ["--quick"])]);
  }

  if (!options.start) {
    heading("Setup complete");
    process.stdout.write(providerId === "skip" ? "Start the replay with npm run demo:replay\n" : "Start DéjàML with npm run start:local\n");
    return;
  }
  if (providerId === "skip") {
    heading(`Starting the labelled replay at ${REPLAY_URL}`);
    foreground("npm", ["run", "demo:replay"], REPLAY_URL, () => reachable(REPLAY_URL), options);
  } else {
    heading(`Starting DéjàML at ${apiUrl}`);
    foreground(process.execPath, ["scripts/start-local.mjs"], apiUrl, () => healthy(apiUrl), options);
  }
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  main().catch((error) => {
    process.stderr.write(`\nSETUP FAILED: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
