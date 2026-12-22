#!/usr/bin/env node
// `npm run doctor`: checks every prerequisite of a local DéjàML install at once
// and prints each problem with its fix. The output is safe to paste into a bug
// report: provider settings are named, never shown.
//
// usage: node scripts/doctor.mjs [--json]
import { spawnSync } from "node:child_process";
import { statfs } from "node:fs/promises";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { parseEnvLocal, readEnvLocal } from "./env-local.mjs";

export const MINIMUM_NODE_MAJOR = 24;
/** The lab image, the wheel cache and the dataset need a few GB; 8 GB leaves room for a study. */
export const MINIMUM_FREE_GB = 8;
export const DEFAULT_PORT = 8787;

/** Settings that enable a model provider; any one of them is enough. */
export const PROVIDER_SETTINGS = Object.freeze([
  "DEJAML_ANTHROPIC_API_KEY",
  "DEJAML_OPENAI_API_KEY",
  "DEJAML_CHEAPER_INFERENCE_API_KEY",
  "DEJAML_CUSTOM_BASE_URL",
]);

/** Names of the provider settings present in `env` (values are never returned). */
export function configuredProviders(env) {
  return PROVIDER_SETTINGS.filter((name) => typeof env[name] === "string" && env[name].trim() !== "");
}

function result(id, label, ok, detail, fix = null, { required = true } = {}) {
  return { id, label, ok, required, detail, fix };
}

/**
 * Runs every check with the given probes and returns one entry per check:
 * `{ id, label, ok, required, detail, fix }`. Nothing stops at the first
 * failure, so the user sees every problem in one run. Probes are injected so
 * the checks can be tested without the real machine.
 */
export async function runDoctor(probes) {
  const checks = [];
  const platform = probes.platform();

  if (platform === "win32") {
    checks.push(
      result(
        "os",
        "Operating system",
        false,
        "Windows is not supported yet.",
        "Use macOS or Linux, or run DéjàML inside WSL 2 with Docker Desktop's WSL integration.",
      ),
    );
  } else {
    checks.push(result("os", "Operating system", true, platform === "darwin" ? "macOS" : platform));
  }

  const nodeVersion = probes.nodeVersion();
  const nodeMajor = Number(nodeVersion.replace(/^v/u, "").split(".")[0]);
  checks.push(
    Number.isInteger(nodeMajor) && nodeMajor >= MINIMUM_NODE_MAJOR
      ? result("node", "Node.js", true, nodeVersion)
      : result(
          "node",
          "Node.js",
          false,
          `Node.js ${MINIMUM_NODE_MAJOR}+ is required; found ${nodeVersion}.`,
          `Install Node.js ${MINIMUM_NODE_MAJOR} or newer (https://nodejs.org, or \`nvm install ${MINIMUM_NODE_MAJOR}\`), then rerun.`,
        ),
  );

  const npm = probes.run("npm", ["--version"]);
  checks.push(
    npm.ok
      ? result("npm", "npm", true, npm.stdout)
      : result("npm", "npm", false, "npm was not found.", "npm ships with Node.js; reinstall Node.js."),
  );

  const python = probes.run("python3", ["--version"]);
  checks.push(
    python.ok
      ? result("python", "Python 3", true, python.stdout || python.stderr)
      : result(
          "python",
          "Python 3",
          false,
          "python3 was not found; it fetches the checksum-pinned dataset.",
          platform === "darwin"
            ? "Install Python 3 (`xcode-select --install` or `brew install python`), then rerun."
            : "Install Python 3 with your package manager (for example `sudo apt install python3`), then rerun.",
        ),
  );

  const dockerVersion = probes.run("docker", ["--version"]);
  if (!dockerVersion.ok) {
    checks.push(
      result(
        "docker",
        "Docker",
        false,
        "Docker was not found.",
        platform === "darwin"
          ? "Install Docker Desktop (https://www.docker.com/products/docker-desktop/), open it, then rerun."
          : "Install Docker Engine (https://docs.docker.com/engine/install/), start it, then rerun.",
      ),
    );
  } else {
    const engine = probes.run("docker", ["info", "--format", "{{.OSType}}/{{.Architecture}}"]);
    if (!engine.ok) {
      checks.push(
        result(
          "docker",
          "Docker engine",
          false,
          "Docker is installed but its engine is not running (or this user cannot reach it).",
          platform === "darwin"
            ? "Open Docker Desktop and wait until it says it is running, then rerun."
            : "Start Docker (`sudo systemctl start docker`) and make sure this user may use it, then rerun.",
        ),
      );
    } else {
      const [osType, architecture] = engine.stdout.split("/");
      checks.push(
        osType === "linux"
          ? result("docker", "Docker engine", true, `running, ${engine.stdout}`)
          : result(
              "docker",
              "Docker engine",
              false,
              `The Docker engine runs ${engine.stdout || "an unknown platform"}; the labs need a Linux engine.`,
              "Switch Docker to Linux containers, then rerun.",
            ),
      );
      if (osType === "linux" && architecture && !["x86_64", "amd64", "aarch64", "arm64"].includes(architecture)) {
        checks.push(
          result(
            "docker-platform",
            "Docker platform",
            false,
            `Docker reports architecture ${architecture}; only amd64 and arm64 labs are supported.`,
            "Use an Intel or Apple Silicon Mac, or an amd64/arm64 Linux machine.",
          ),
        );
      }
    }
  }

  const freeBytes = await probes.freeBytes();
  if (freeBytes === null) {
    checks.push(result("disk", "Free disk space", true, "could not be measured; skipped", null, { required: false }));
  } else {
    const freeGb = freeBytes / 1024 ** 3;
    checks.push(
      freeGb >= MINIMUM_FREE_GB
        ? result("disk", "Free disk space", true, `${freeGb.toFixed(1)} GB free`)
        : result(
            "disk",
            "Free disk space",
            false,
            `${freeGb.toFixed(1)} GB free; at least ${MINIMUM_FREE_GB} GB is needed for the lab image, wheels and dataset.`,
            "Free some disk space (for example `docker system prune` removes unused images), then rerun.",
          ),
    );
  }

  const port = probes.port();
  const portFree = await probes.portFree(port);
  checks.push(
    portFree
      ? result("port", `Port ${port}`, true, "free")
      : result(
          "port",
          `Port ${port}`,
          false,
          `Port ${port} is already in use (DéjàML may already be running).`,
          `Stop the process on port ${port} (\`lsof -i :${port}\`), or set PORT in .env.local, then rerun.`,
        ),
  );

  const providers = probes.providers();
  checks.push(
    providers.length > 0
      ? result("provider", "Model provider", true, `configured: ${providers.join(", ")} (values not shown)`, null, {
          required: false,
        })
      : result(
          "provider",
          "Model provider",
          false,
          "No model provider is configured; only the labelled replay can run.",
          "Run `npm run setup` and pick a provider, or add a DEJAML_*_API_KEY to .env.local (see .env.example).",
          { required: false },
        ),
  );

  return checks;
}

/** Text report; `ok` is false when any required check failed. */
export function formatDoctor(checks) {
  const lines = ["DéjàML doctor", ""];
  for (const check of checks) {
    const mark = check.ok ? "ok  " : check.required ? "FAIL" : "note";
    lines.push(`[${mark}] ${check.label}: ${check.detail}`);
    if (!check.ok && check.fix) lines.push(`       fix: ${check.fix}`);
  }
  const failed = checks.filter((check) => !check.ok && check.required);
  lines.push("");
  lines.push(
    failed.length === 0
      ? "All required checks passed."
      : `${failed.length} problem${failed.length === 1 ? "" : "s"} to fix before setup can finish.`,
  );
  return { text: `${lines.join("\n")}\n`, ok: failed.length === 0 };
}

function run(command, args, cwd) {
  const outcome = spawnSync(command, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 20_000 });
  return {
    ok: outcome.status === 0,
    stdout: (outcome.stdout ?? "").trim(),
    stderr: (outcome.stderr ?? "").trim(),
  };
}

function portFree(port, host) {
  return new Promise((resolvePromise) => {
    const server = createServer();
    server.once("error", () => resolvePromise(false));
    server.listen(port, host, () => server.close(() => resolvePromise(true)));
  });
}

/** Probes for this machine, reading `.env.local` under `root` (malformed lines are reported by number only). */
export async function machineProbes(root, env = process.env) {
  const text = await readEnvLocal(join(root, ".env.local"));
  const local = text === null ? {} : parseEnvLocal(text);
  const merged = { ...local, ...env };
  const port = Number(merged.PORT ?? DEFAULT_PORT);
  const host = merged.HOST ?? "127.0.0.1";
  return {
    platform: () => process.platform,
    nodeVersion: () => process.version,
    run: (command, args) => run(command, args, root),
    freeBytes: async () => {
      const info = await statfs(root).catch(() => null);
      return info === null ? null : info.bavail * info.bsize;
    },
    port: () => (Number.isInteger(port) && port > 0 ? port : DEFAULT_PORT),
    portFree: (value) => portFree(value, host),
    providers: () => configuredProviders(merged),
  };
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
  try {
    const checks = await runDoctor(await machineProbes(root));
    if (process.argv.includes("--json")) {
      process.stdout.write(`${JSON.stringify(checks, null, 2)}\n`);
      process.exit(checks.some((check) => !check.ok && check.required) ? 1 : 0);
    }
    const report = formatDoctor(checks);
    process.stdout.write(report.text);
    process.exit(report.ok ? 0 : 1);
  } catch (error) {
    process.stderr.write(`DOCTOR FAILED: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}
