import { lstat, realpath, rm } from "node:fs/promises";

import type { ContainerRuntime } from "@dejaml/lab-manager";

import { PrepError, type PrepCleanupReceipt } from "./errors.js";
import type { PrepContainerIdentity } from "./identity.js";
import type { PrepImageIdentity } from "./prep-types.js";
import { parseProxyLog, type ProxyLogEntry } from "./report.js";
import {
  checkAborted,
  dockerFailure,
  hardeningArgs,
  PREP_LABEL,
  toPrepError,
  topologyLabels,
  type CallSignals,
  type Topology,
} from "./topology.js";

/**
 * The network both online sandboxes (dependency preparation and the workshop)
 * live on: an internal Docker network whose only way out is the allowlisting
 * egress proxy, and its guaranteed removal.
 */

export const PROXY_ALIAS = "egress";
export const PROXY_PORT = 3128;
const PROXY_SCRIPT_TARGET = "/opt/dejaml/egress_proxy.py";
const PROXY_IDLE_TIMEOUT_S = 60;
export const CLEANUP_OUTPUT_BYTES = 64 * 1024;

export function mountArgument(source: string, target: string, readonly: boolean): string {
  if (source.includes(",") || target.includes(",")) {
    throw new PrepError("runtime_error", "mount paths must not contain commas");
  }
  return `type=bind,src=${source},dst=${target}${readonly ? ",readonly" : ""}`;
}

export async function startEgress(
  runtime: ContainerRuntime,
  topology: Topology,
  signals: CallSignals,
  options: { identity: PrepContainerIdentity; proxyScriptPath: string; budgetBytes: number },
): Promise<void> {
  const { identity, proxyScriptPath, budgetBytes } = options;
  const docker = async (args: string[], callSignals: CallSignals, what: string): Promise<void> => {
    const result = await runtime.docker(args, { signal: callSignals.signal, maxOutputBytes: 256 * 1024 });
    if (result.aborted || callSignals.signal.aborted) throw toPrepError(undefined, callSignals);
    if (result.exitCode !== 0) throw dockerFailure(what, result.stderr.text);
  };
  const image = topology.image as PrepImageIdentity;
  const script = await realpath(proxyScriptPath).catch(() => null);
  const scriptStat = script ? await lstat(script) : null;
  if (!script || !scriptStat?.isFile()) throw new PrepError("runtime_error", "egress proxy script not found");

  await docker(["network", "create", "--internal", ...topologyLabels(topology), topology.network], signals, "network create");
  topology.networkCreated = true;

  topology.containers.push(topology.proxy);
  await docker(
    [
      "create",
      "--name",
      topology.proxy,
      "--pull",
      "never",
      "--platform",
      image.platform,
      ...topologyLabels(topology),
      "--network",
      "bridge",
      ...hardeningArgs(identity),
      "--pids-limit",
      "64",
      "--memory",
      "128m",
      "--memory-swap",
      "128m",
      "--cpus",
      "0.5",
      "--mount",
      mountArgument(script, PROXY_SCRIPT_TARGET, true),
      "--entrypoint",
      "python",
      image.digestReference,
      "-I",
      "-u",
      PROXY_SCRIPT_TARGET,
      "--listen",
      `0.0.0.0:${PROXY_PORT}`,
      ...topology.index.allowedHosts.flatMap((host) => ["--allow", host]),
      "--budget-bytes",
      String(budgetBytes),
      "--idle-timeout",
      String(PROXY_IDLE_TIMEOUT_S),
    ],
    signals,
    "egress proxy create",
  );
  await docker(["network", "connect", "--alias", PROXY_ALIAS, topology.network, topology.proxy], signals, "egress proxy network connect");
  await docker(["start", topology.proxy], signals, "egress proxy start");

  for (let attempt = 0; attempt < 80; attempt += 1) {
    const logs = await runtime.docker(["logs", topology.proxy], { signal: signals.signal, maxOutputBytes: 64 * 1024 });
    checkAborted(signals);
    if (parseProxyLog(logs.stdout.text).some((entry) => entry.event === "listening")) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new PrepError("runtime_error", "egress proxy did not start");
}

export async function readProxyLog(runtime: ContainerRuntime, topology: Topology): Promise<ProxyLogEntry[]> {
  const logs = await runtime.docker(["logs", topology.proxy], { maxOutputBytes: 4 * 1024 * 1024 });
  return parseProxyLog(logs.stdout.text).filter((entry) => entry.event !== "listening");
}

export async function listLabelled(runtime: ContainerRuntime, args: string[]): Promise<string[]> {
  const result = await runtime.docker(args, { maxOutputBytes: CLEANUP_OUTPUT_BYTES });
  if (result.exitCode !== 0) throw new PrepError("runtime_error", `docker ${args.slice(0, 2).join(" ")} failed`);
  return result.stdout.text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

/** Always runs, on every exit path, without the (possibly aborted) call signal. */
export async function removeTopology(runtime: ContainerRuntime, topology: Topology): Promise<PrepCleanupReceipt> {
  const containersRemoved: string[] = [];
  for (const name of [...topology.containers].reverse()) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = await runtime.docker(["rm", "--force", "--volumes", name], { maxOutputBytes: CLEANUP_OUTPUT_BYTES }).catch(() => null);
      if (result && (result.exitCode === 0 || /No such container/u.test(result.stderr.text))) {
        containersRemoved.push(name);
        break;
      }
    }
  }
  let networkRemoved = !topology.networkCreated;
  if (topology.networkCreated) {
    for (let attempt = 0; attempt < 3 && !networkRemoved; attempt += 1) {
      const result = await runtime.docker(["network", "rm", topology.network], { maxOutputBytes: CLEANUP_OUTPUT_BYTES }).catch(() => null);
      networkRemoved = result !== null && (result.exitCode === 0 || /not found/u.test(result.stderr.text));
      if (!networkRemoved) await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
  let tempRemoved = topology.tempDir === "";
  if (topology.tempDir !== "") {
    await rm(topology.tempDir, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
    tempRemoved = (await lstat(topology.tempDir).catch(() => null)) === null;
  }
  let verifiedAbsent = false;
  try {
    const containers = await listLabelled(runtime, [
      "ps",
      "--all",
      "--filter",
      `label=${PREP_LABEL}=${topology.prepId}`,
      "--format",
      "{{.Names}}",
    ]);
    const networks = await listLabelled(runtime, [
      "network",
      "ls",
      "--filter",
      `label=${PREP_LABEL}=${topology.prepId}`,
      "--format",
      "{{.Name}}",
    ]);
    verifiedAbsent = containers.length === 0 && networks.length === 0;
  } catch {
    verifiedAbsent = false;
  }
  return { prepId: topology.prepId, containersRemoved, networkRemoved, tempRemoved, verifiedAbsent };
}
