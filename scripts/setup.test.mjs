// Run with: node --test scripts/setup.test.mjs
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { after, test } from "node:test";

import { configuredProviders, formatDoctor, runDoctor } from "./doctor.mjs";
import { parseEnvLocal } from "./env-local.mjs";
import {
  applyProviderSettings,
  ask,
  describeEntries,
  promptProvider,
  providerEntries,
  providerFromEnvironment,
  SetupInputError,
  writeProviderSettings,
} from "./provider-setup.mjs";
import { parseSetupArgs } from "./setup.mjs";
import { bootstrapStatus, REQUIRED_OUTPUTS, STAMP_PATH, writeStamp } from "./setup-state.mjs";

// Obviously fake fixtures: never real keys.
const KEY = "sk-ant-test-FIXTURE-setup-0000000000";
const IMAGE = `sha256:${"2".repeat(64)}`;

const roots = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function directory() {
  const root = mkdtempSync(join(tmpdir(), "dejaml-setup-"));
  roots.push(root);
  return root;
}

function healthyProbes(overrides = {}) {
  return {
    platform: () => "darwin",
    nodeVersion: () => "v24.11.0",
    run: (command, args) => {
      if (command === "docker" && args[0] === "info") return { ok: true, stdout: "linux/aarch64", stderr: "" };
      return { ok: true, stdout: `${command} 1.0`, stderr: "" };
    },
    freeBytes: async () => 50 * 1024 ** 3,
    port: () => 8787,
    portFree: async () => true,
    providers: () => [],
    ...overrides,
  };
}

/** Collects everything written to a fake terminal. */
function capture() {
  const output = new PassThrough();
  let text = "";
  output.on("data", (chunk) => {
    text += chunk.toString();
  });
  return { output, text: () => text };
}

test("doctor passes on a ready machine and notes the missing provider without failing", async () => {
  const checks = await runDoctor(healthyProbes());
  const report = formatDoctor(checks);
  assert.equal(report.ok, true);
  assert.match(report.text, /\[note\] Model provider: No model provider/u);
  assert.match(report.text, /All required checks passed/u);
});

test("doctor reports a stopped Docker engine and an old Node in one run, each with its fix", async () => {
  const checks = await runDoctor(
    healthyProbes({
      nodeVersion: () => "v20.11.0",
      run: (command, args) => {
        if (command === "docker" && args[0] === "info") return { ok: false, stdout: "", stderr: "Cannot connect to the Docker daemon" };
        return { ok: true, stdout: "1.0", stderr: "" };
      },
    }),
  );
  const report = formatDoctor(checks);
  assert.equal(report.ok, false);
  assert.match(report.text, /\[FAIL\] Node.js: Node.js 24\+ is required; found v20.11.0/u);
  assert.match(report.text, /\[FAIL\] Docker engine: Docker is installed but its engine is not running/u);
  assert.match(report.text, /fix: Open Docker Desktop/u);
  assert.match(report.text, /fix: Install Node.js 24/u);
  assert.match(report.text, /2 problems to fix/u);
});

test("doctor reports missing tools, low disk, a busy port and Windows", async () => {
  const checks = await runDoctor(
    healthyProbes({
      platform: () => "win32",
      run: () => ({ ok: false, stdout: "", stderr: "" }),
      freeBytes: async () => 2 * 1024 ** 3,
      portFree: async () => false,
    }),
  );
  const failed = checks.filter((check) => !check.ok && check.required).map((check) => check.id);
  assert.deepEqual(failed, ["os", "npm", "python", "docker", "disk", "port"]);
  assert.match(formatDoctor(checks).text, /Windows is not supported yet/u);
});

test("doctor names configured providers but never shows a value", async () => {
  const env = { DEJAML_ANTHROPIC_API_KEY: KEY, DEJAML_CUSTOM_BASE_URL: "" };
  const checks = await runDoctor(healthyProbes({ providers: () => configuredProviders(env) }));
  const text = formatDoctor(checks).text;
  assert.match(text, /configured: DEJAML_ANTHROPIC_API_KEY \(values not shown\)/u);
  assert.equal(text.includes(KEY), false);
});

test("provider entries: defaults, fixed models and validation by name only", () => {
  assert.deepEqual(providerEntries("anthropic", { DEJAML_ANTHROPIC_API_KEY: ` ${KEY} ` }), [
    ["DEJAML_ANTHROPIC_API_KEY", KEY],
    ["DEJAML_ANTHROPIC_MODELS", "claude-opus-5-5,claude-sonnet-5-5"],
  ]);
  assert.deepEqual(providerEntries("cheaper-inference", { DEJAML_CHEAPER_INFERENCE_API_KEY: "ci-test-key-000000" }), [
    ["DEJAML_CHEAPER_INFERENCE_API_KEY", "ci-test-key-000000"],
    ["DEJAML_CHEAPER_INFERENCE_MODELS", "claude-sonnet-5.5"],
  ]);
  assert.deepEqual(providerEntries("openai", { DEJAML_OPENAI_API_KEY: "sk-test-x", DEJAML_OPENAI_MODELS: " a , b " }), [
    ["DEJAML_OPENAI_API_KEY", "sk-test-x"],
    ["DEJAML_OPENAI_MODELS", "a,b"],
  ]);
  assert.deepEqual(providerEntries("skip", {}), []);
  assert.throws(() => providerEntries("anthropic", {}), /DEJAML_ANTHROPIC_API_KEY is required/u);
  assert.throws(() => providerEntries("openai", { DEJAML_OPENAI_API_KEY: "sk-test-x" }), /DEJAML_OPENAI_MODELS is required/u);
  const bad = "sk test with spaces";
  assert.throws(
    () => providerEntries("anthropic", { DEJAML_ANTHROPIC_API_KEY: bad }),
    (error) => error instanceof SetupInputError && !error.message.includes(bad),
  );
  assert.throws(() => providerEntries("nope", {}), /unknown provider/u);
});

test("a local server on loopback gets the local-http switch; plain http elsewhere is refused", () => {
  const local = providerEntries("local", {
    DEJAML_CUSTOM_BASE_URL: "http://127.0.0.1:8080/api",
    DEJAML_CUSTOM_MODELS: "devstral",
  });
  assert.deepEqual(local, [
    ["DEJAML_CUSTOM_BASE_URL", "http://127.0.0.1:8080/api"],
    ["DEJAML_CUSTOM_MODELS", "devstral"],
    ["DEJAML_CUSTOM_ALLOW_LOCAL_HTTP", "1"],
  ]);
  const remote = providerEntries("local", { DEJAML_CUSTOM_BASE_URL: "https://models.example.com/api", DEJAML_CUSTOM_MODELS: "m" });
  assert.equal(
    remote.some(([name]) => name === "DEJAML_CUSTOM_ALLOW_LOCAL_HTTP"),
    false,
  );
  assert.throws(
    () => providerEntries("local", { DEJAML_CUSTOM_BASE_URL: "http://models.example.com/api", DEJAML_CUSTOM_MODELS: "m" }),
    /plain http only on this machine/u,
  );
});

test("settings replace an existing line or its commented placeholder and keep everything else", () => {
  const existing = [
    "# mine",
    `DEJAML_EXPECTED_IMAGE_ID=${IMAGE}`,
    "DEJAML_ANTHROPIC_MODELS=old",
    "# DEJAML_ANTHROPIC_API_KEY=",
    "PORT=9999",
    "",
  ].join("\n");
  const text = applyProviderSettings(existing, [
    ["DEJAML_ANTHROPIC_API_KEY", KEY],
    ["DEJAML_ANTHROPIC_MODELS", "claude-sonnet-5-5"],
  ]);
  assert.equal(
    text,
    [
      "# mine",
      `DEJAML_EXPECTED_IMAGE_ID=${IMAGE}`,
      "DEJAML_ANTHROPIC_MODELS=claude-sonnet-5-5",
      `DEJAML_ANTHROPIC_API_KEY=${KEY}`,
      "PORT=9999",
      "",
    ].join("\n"),
  );
  const fresh = applyProviderSettings(null, [["DEJAML_ANTHROPIC_API_KEY", KEY]]);
  assert.equal(parseEnvLocal(fresh).DEJAML_ANTHROPIC_API_KEY, KEY);
  assert.match(fresh, /^# Written by npm run setup/u);
});

test("the key reaches .env.local (mode 0600) and nothing else; the summary masks it", async () => {
  const root = directory();
  const path = join(root, ".env.local");
  const entries = providerEntries("anthropic", { DEJAML_ANTHROPIC_API_KEY: KEY });
  const names = await writeProviderSettings(path, entries);
  assert.deepEqual(names, ["DEJAML_ANTHROPIC_API_KEY", "DEJAML_ANTHROPIC_MODELS"]);
  assert.equal(parseEnvLocal(readFileSync(path, "utf8")).DEJAML_ANTHROPIC_API_KEY, KEY);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const summary = describeEntries(entries);
  assert.equal(summary.includes(KEY), false);
  assert.match(summary, /DEJAML_ANTHROPIC_API_KEY \(set, not shown\)/u);
  assert.match(summary, /DEJAML_ANTHROPIC_MODELS=claude-opus-5-5,claude-sonnet-5-5/u);
});

test("a hidden prompt on a terminal does not echo the typed key; a normal one does", async () => {
  for (const secret of [true, false]) {
    const input = new PassThrough();
    input.isTTY = true;
    input.setRawMode = () => input;
    const terminal = capture();
    terminal.output.isTTY = true;
    terminal.output.columns = 80;
    const answer = ask("Key: ", { input, output: terminal.output, secret });
    for (const character of KEY) input.write(character);
    input.write("\r");
    assert.equal(await answer, KEY);
    assert.match(terminal.text(), /Key: /u);
    assert.equal(terminal.text().includes(KEY), !secret);
  }
});

test("the interactive menu asks for the provider, hides the key, and re-asks after a bad answer", async () => {
  const input = new PassThrough();
  const terminal = capture();
  // Each answer is typed only once its question is on screen, as a person would.
  // "9" is out of range; "1" (Anthropic) with an empty key is refused; then "1", the key and the default models.
  const answers = ["9", "1", "", "", "1", KEY, ""];
  terminal.output.on("data", () => {
    if (/: $/u.test(terminal.text()) && answers.length > 0) setTimeout(() => input.write(`${answers.shift()}\n`), 0);
  });
  const { providerId, entries } = await promptProvider({ input, output: terminal.output });
  assert.equal(providerId, "anthropic");
  assert.deepEqual(entries, [
    ["DEJAML_ANTHROPIC_API_KEY", KEY],
    ["DEJAML_ANTHROPIC_MODELS", "claude-opus-5-5,claude-sonnet-5-5"],
  ]);
  assert.match(terminal.text(), /Please type a number from 1 to 5/u);
  assert.match(terminal.text(), /DEJAML_ANTHROPIC_API_KEY is required for anthropic/u);
  assert.equal(terminal.text().includes(KEY), false);
});

test("non-interactive mode reads the provider and its settings from the environment", () => {
  const env = { DEJAML_ANTHROPIC_API_KEY: KEY };
  assert.deepEqual(providerFromEnvironment("anthropic", env).entries[0], ["DEJAML_ANTHROPIC_API_KEY", KEY]);
  assert.deepEqual(providerFromEnvironment("skip", env), { providerId: "skip", entries: [] });
  assert.throws(() => providerFromEnvironment("openai", env), /DEJAML_OPENAI_API_KEY is required/u);
});

test("setup flags: CI is non-interactive and does not open a browser", () => {
  assert.deepEqual(parseSetupArgs([], {}), { full: false, provider: null, interactive: true, start: true, open: true });
  assert.deepEqual(parseSetupArgs(["--provider=skip", "--no-start"], { CI: "true" }), {
    full: false,
    provider: "skip",
    interactive: false,
    start: false,
    open: false,
  });
  assert.equal(parseSetupArgs([], { DEJAML_SETUP_PROVIDER: "openai" }).provider, "openai");
  assert.equal(parseSetupArgs(["--full", "--yes"], {}).interactive, false);
  assert.throws(() => parseSetupArgs(["--provider=nope"], {}), /unknown provider/u);
  assert.throws(() => parseSetupArgs(["--bogus"], {}), /unknown option/u);
});

test("the bootstrap is skipped only while its stamp, outputs and image still match", async () => {
  const root = directory();
  writeFileSync(join(root, "package-lock.json"), "{}\n");
  assert.deepEqual(await bootstrapStatus(root, { imageIdOf: () => IMAGE }), {
    current: false,
    reason: "the bootstrap has not completed on this machine yet",
  });
  for (const output of REQUIRED_OUTPUTS) {
    mkdirSync(join(root, output, ".."), { recursive: true });
    writeFileSync(join(root, output), "x");
  }
  writeFileSync(join(root, ".env.local"), `DEJAML_EXPECTED_IMAGE_ID=${IMAGE}\n`);
  await writeStamp(root, IMAGE, "quick");
  assert.equal(statSync(join(root, STAMP_PATH)).mode & 0o777, 0o600);
  assert.deepEqual(await bootstrapStatus(root, { imageIdOf: () => IMAGE }), { current: true });
  assert.equal((await bootstrapStatus(root, { imageIdOf: () => null })).reason, "the lab image is missing");
  assert.equal(
    (await bootstrapStatus(root, { imageIdOf: () => `sha256:${"3".repeat(64)}` })).reason,
    "the lab image differs from the verified one",
  );
  writeFileSync(join(root, "package-lock.json"), '{"changed":true}\n');
  assert.equal((await bootstrapStatus(root, { imageIdOf: () => IMAGE })).reason, "package-lock.json changed since the last bootstrap");
  writeFileSync(join(root, "package-lock.json"), "{}\n");
  rmSync(join(root, "apps/web/dist/index.html"));
  assert.equal((await bootstrapStatus(root, { imageIdOf: () => IMAGE })).reason, "apps/web/dist/index.html is missing");
});
