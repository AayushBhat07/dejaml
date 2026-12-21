import { posix } from "node:path";

import type { ArgvCommandSchema } from "@dejaml/contracts";
import type { z } from "zod";

import { LabError } from "./types.js";

/** Variable names a command may never set: they look like credentials or configure a provider. */
const CREDENTIAL_ENV_PREFIXES = [
  "DEJAML_",
  "AWS_",
  "AZURE_",
  "GOOGLE_",
  "GCP_",
  "GCLOUD_",
  "GITHUB_",
  "GH_",
  "GITLAB_",
  "OPENAI_",
  "ANTHROPIC_",
  "DOCKER_",
  "KUBE",
  "SSH_",
  "NPM_",
  "PIP_INDEX",
  "PIP_EXTRA_INDEX",
];
const CREDENTIAL_ENV_PATTERN = /(?:^|_)(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|CREDENTIALS?|ACCESS_KEY|PRIVATE_KEY|AUTH)(?:_|$)/u;
const EXECUTABLE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/u;
const ENV_KEY_PATTERN = /^[A-Z_][A-Z0-9_]*$/u;
const FORBIDDEN_ENV_PREFIXES = ["LD_", "DYLD_"];
const FORBIDDEN_ENV_KEYS = new Set(["PATH", "HOME", "PYTHONPATH", "PYTHONSTARTUP", "PYTHONHOME"]);

/** Whether a variable name looks like a credential or configures a provider, cloud, or registry. */
export function isCredentialEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  return CREDENTIAL_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix)) || CREDENTIAL_ENV_PATTERN.test(upper);
}

export function validateCommand(workdir: string, command: z.infer<typeof ArgvCommandSchema>): void {
  if (!EXECUTABLE_PATTERN.test(command.executable)) {
    throw new LabError("command_rejected", "executable must be a bare program name");
  }
  const cwd = posix.normalize(command.cwd);
  if (cwd !== command.cwd || (cwd !== workdir && !cwd.startsWith(`${workdir}/`))) {
    throw new LabError("command_rejected", `working directory must stay inside ${workdir}`);
  }
  for (const argument of command.args) {
    if (argument.includes("\0")) throw new LabError("command_rejected", "arguments must not contain NUL");
  }
  for (const [key, value] of Object.entries(command.env)) {
    if (
      !ENV_KEY_PATTERN.test(key) ||
      FORBIDDEN_ENV_KEYS.has(key) ||
      FORBIDDEN_ENV_PREFIXES.some((prefix) => key.startsWith(prefix)) ||
      value.includes("\0")
    ) {
      throw new LabError("command_rejected", `environment variable ${key} is not allowed`);
    }
    if (isCredentialEnvKey(key)) {
      throw new LabError("command_rejected", `environment variable ${key} looks like a credential and is not allowed in labs`);
    }
  }
}

export function describeCommand(command: z.infer<typeof ArgvCommandSchema>): string {
  const text = [command.executable, ...command.args].join(" ");
  return text.length > 160 ? `${text.slice(0, 157)}...` : text;
}
