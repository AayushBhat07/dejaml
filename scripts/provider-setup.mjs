// The provider step of `npm run setup`: asks which model provider to use, reads
// its key without echoing it, and writes the settings to `.env.local` (mode
// 0600). Key values are written to that file and nowhere else: prompts,
// summaries and errors only ever name a setting.
import { Writable } from "node:stream";
import { createInterface } from "node:readline";

import { EnvLocalError, isSecretName, parseEnvLocal, readEnvLocal, writeEnvLocalAtomic } from "./env-local.mjs";

/** The choices, in menu order. `fields` are asked in order; `fixed` values are written as they are. */
export const PROVIDERS = Object.freeze([
  {
    id: "anthropic",
    label: "Anthropic (official API)",
    fields: [
      { name: "DEJAML_ANTHROPIC_API_KEY", prompt: "Anthropic API key", secret: true, required: true },
      {
        name: "DEJAML_ANTHROPIC_MODELS",
        prompt: "Models to offer, comma-separated",
        default: "claude-opus-5-5,claude-sonnet-5-5",
        required: true,
      },
    ],
  },
  {
    id: "openai",
    label: "OpenAI",
    fields: [
      { name: "DEJAML_OPENAI_API_KEY", prompt: "OpenAI API key", secret: true, required: true },
      { name: "DEJAML_OPENAI_MODELS", prompt: "Models to offer, comma-separated", required: true },
    ],
  },
  {
    id: "cheaper-inference",
    label: "Cheaper Inference (third-party gateway in front of Claude; not the official API; prompts may be retained)",
    fields: [{ name: "DEJAML_CHEAPER_INFERENCE_API_KEY", prompt: "Cheaper Inference API key", secret: true, required: true }],
    fixed: { DEJAML_CHEAPER_INFERENCE_MODELS: "claude-sonnet-5.5" },
  },
  {
    id: "local",
    label: "Local OpenAI-compatible server (llama.cpp, Ollama, ...)",
    fields: [
      {
        name: "DEJAML_CUSTOM_BASE_URL",
        prompt: "Base URL of the server's OpenAI-compatible API (including its /v1 path)",
        required: true,
      },
      { name: "DEJAML_CUSTOM_MODELS", prompt: "Model name(s) the server serves, comma-separated", required: true },
      { name: "DEJAML_CUSTOM_API_KEY", prompt: "API key (press Enter if the server needs none)", secret: true, required: false },
    ],
  },
  { id: "skip", label: "Skip: no model, open the labelled replay only", fields: [] },
]);

export class SetupInputError extends Error {
  constructor(message) {
    super(message);
    this.name = "SetupInputError";
  }
}

export function findProvider(id) {
  const provider = PROVIDERS.find((entry) => entry.id === id);
  if (!provider) throw new SetupInputError(`unknown provider "${id}"; use one of ${PROVIDERS.map((entry) => entry.id).join(", ")}`);
  return provider;
}

function isLoopbackHttp(url) {
  return url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
}

/**
 * Validates the answers for `providerId` and returns the settings to write, as
 * ordered `[name, value]` pairs. Errors name the setting, never its value.
 */
export function providerEntries(providerId, answers) {
  const provider = findProvider(providerId);
  const entries = [];
  for (const field of provider.fields) {
    const raw = answers[field.name];
    const value = typeof raw === "string" ? raw.trim() : "";
    const chosen = value || field.default || "";
    if (!chosen) {
      if (field.required) throw new SetupInputError(`${field.name} is required for ${provider.id}`);
      continue;
    }
    if (/[\s"'`$\\]/u.test(chosen) && !/MODELS$/u.test(field.name)) {
      throw new SetupInputError(`${field.name} must not contain spaces, quotes, $ or backslashes`);
    }
    if (/[\r\n]/u.test(chosen)) throw new SetupInputError(`${field.name} must be a single line`);
    entries.push([field.name, field.name.endsWith("_MODELS") ? normalizeModels(field.name, chosen) : chosen]);
  }
  for (const [name, value] of Object.entries(provider.fixed ?? {})) entries.push([name, value]);
  if (provider.id === "local") {
    const base = entries.find(([name]) => name === "DEJAML_CUSTOM_BASE_URL")[1];
    let url;
    try {
      url = new URL(base);
    } catch {
      throw new SetupInputError("DEJAML_CUSTOM_BASE_URL is not a valid URL");
    }
    if (!["http:", "https:"].includes(url.protocol)) throw new SetupInputError("DEJAML_CUSTOM_BASE_URL must use http or https");
    if (url.protocol === "http:" && !isLoopbackHttp(url)) {
      throw new SetupInputError("DEJAML_CUSTOM_BASE_URL may use plain http only on this machine (localhost or 127.0.0.1)");
    }
    // The server refuses plain http unless this development switch is set; it only allows loopback.
    if (isLoopbackHttp(url)) entries.push(["DEJAML_CUSTOM_ALLOW_LOCAL_HTTP", "1"]);
  }
  return entries;
}

function normalizeModels(name, value) {
  const models = value
    .split(",")
    .map((model) => model.trim())
    .filter(Boolean);
  if (models.length === 0 || models.some((model) => !/^[A-Za-z0-9._:/@-]+$/u.test(model))) {
    throw new SetupInputError(`${name} must be a comma-separated list of model names`);
  }
  return models.join(",");
}

const HEADER = [
  "# Written by npm run setup (provider settings). npm run bootstrap adds the lab image ID and defaults;",
  "# every other line is kept. This file is mode 0600 and git-ignored; keys here are never printed.",
];

/**
 * Returns `.env.local` text with each entry set: an existing `NAME=` line, or a
 * commented `# NAME=` placeholder, is replaced in place; anything else is
 * appended. All other lines are kept as they are.
 */
export function applyProviderSettings(existing, entries) {
  if (existing !== null) parseEnvLocal(existing);
  const lines = existing === null ? [...HEADER] : existing.replace(/\r?\n$/u, "").split(/\r?\n/u);
  for (const [name, value] of entries) {
    if (/[\r\n]/u.test(value)) throw new EnvLocalError(`${name} must be a single line`);
    const line = `${name}=${value}`;
    const set = new RegExp(String.raw`^\s*(?:export\s+)?${name}\s*=`, "u");
    const placeholder = new RegExp(String.raw`^\s*#\s*(?:export\s+)?${name}\s*=\s*$`, "u");
    const index = lines.findIndex((raw) => set.test(raw));
    if (index >= 0) {
      lines[index] = line;
      continue;
    }
    const commented = lines.findIndex((raw) => placeholder.test(raw));
    if (commented >= 0) lines[commented] = line;
    else lines.push(line);
  }
  return `${lines.join("\n")}\n`;
}

/** Writes the entries to `.env.local` at `path`; returns the names written (never values). */
export async function writeProviderSettings(path, entries) {
  const existing = await readEnvLocal(path);
  await writeEnvLocalAtomic(path, applyProviderSettings(existing, entries));
  return entries.map(([name]) => name);
}

/** A one-line summary that names settings and masks every secret. */
export function describeEntries(entries) {
  return entries.map(([name, value]) => (isSecretName(name) ? `${name} (set, not shown)` : `${name}=${value}`)).join(", ");
}

/**
 * Asks for a line. With `secret`, typed characters are not echoed: the
 * terminal output is muted while the line is read and only the question and
 * a newline are written.
 */
export function ask(question, { input, output, secret = false }) {
  let muted = false;
  const sink = new Writable({
    write(chunk, encoding, callback) {
      if (!muted) output.write(chunk, encoding);
      callback();
    },
  });
  const terminal = Boolean(input.isTTY && output.isTTY);
  const reader = createInterface({ input, output: sink, terminal });
  return new Promise((resolvePromise, rejectPromise) => {
    let answered = false;
    reader.on("close", () => {
      if (!answered) rejectPromise(new SetupInputError("input ended before an answer was given"));
    });
    reader.question(question, (answer) => {
      answered = true;
      muted = false;
      if (secret) output.write("\n");
      reader.close();
      resolvePromise(answer);
    });
    muted = secret;
  });
}

/** The interactive provider step: menu, then each field. Returns `{ providerId, entries }`. */
export async function promptProvider({ input, output }) {
  output.write("\nWhich model provider should DéjàML use?\n");
  PROVIDERS.forEach((provider, index) => output.write(`  ${index + 1}) ${provider.label}\n`));
  for (;;) {
    const choice = (await ask(`Choose 1-${PROVIDERS.length} [1]: `, { input, output })).trim() || "1";
    const provider = PROVIDERS[Number(choice) - 1] ?? PROVIDERS.find((entry) => entry.id === choice);
    if (!provider) {
      output.write(`Please type a number from 1 to ${PROVIDERS.length}.\n`);
      continue;
    }
    const answers = {};
    for (const field of provider.fields) {
      const suffix = field.default ? ` [${field.default}]` : "";
      const note = field.secret ? " (typing is hidden)" : "";
      answers[field.name] = await ask(`${field.prompt}${note}${suffix}: `, { input, output, secret: field.secret === true });
    }
    try {
      return { providerId: provider.id, entries: providerEntries(provider.id, answers) };
    } catch (error) {
      if (!(error instanceof SetupInputError)) throw error;
      output.write(`${error.message}. Let's try again.\n`);
    }
  }
}

/**
 * The non-interactive provider step: `DEJAML_SETUP_PROVIDER` (or `--provider`)
 * names the provider and its settings come from the same environment variables
 * the server reads, for example `DEJAML_ANTHROPIC_API_KEY`.
 */
export function providerFromEnvironment(providerId, env) {
  const provider = findProvider(providerId);
  const answers = Object.fromEntries(provider.fields.map((field) => [field.name, env[field.name] ?? ""]));
  return { providerId: provider.id, entries: providerEntries(provider.id, answers) };
}
