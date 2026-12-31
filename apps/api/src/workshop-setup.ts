import { join } from "node:path";

import { type ImageReadiness, loadBaseImageLock } from "@dejaml/lab-manager";
import { parseAllowedHosts } from "@dejaml/net-guard";
import { AllowedHostSchema, type PrepPolicy, Workshop, type WorkshopPolicy } from "@dejaml/prep";

import { readinessLabImagePort, type ResourceBudget, type WorkshopPort } from "./study/index.js";

/**
 * Sites the online workshop may reach: package indexes and public dataset
 * archives. GitHub and model hubs are left out on purpose, because they can
 * hold the paper's saved results or a finished model.
 */
export const WORKSHOP_HOSTS = [
  "pypi.org",
  "files.pythonhosted.org",
  "download.pytorch.org",
  "download-r2.pytorch.org",
  "archive.ics.uci.edu",
  "zenodo.org",
  "www.openml.org",
  "api.openml.org",
  "data.openml.org",
  "ndownloader.figshare.com",
  "ossci-datasets.s3.amazonaws.com",
  "www.cs.toronto.edu",
  "www.csie.ntu.edu.tw",
  "lib.stat.cmu.edu",
  "timeseriesclassification.com",
  "www.timeseriesclassification.com",
];

const GIB = 1024 ** 3;

/** The online workshop from the server's environment; null unless DEJAML_WORKSHOP=1. */
export async function workshopFromEnv(
  env: NodeJS.ProcessEnv,
  input: { projectRoot: string; workRoot: string; prepPolicy: PrepPolicy; readiness: ImageReadiness; resources: ResourceBudget },
): Promise<WorkshopPort | null> {
  if (env.DEJAML_WORKSHOP !== "1") return null;
  const maxMinutes = positive(env.DEJAML_WORKSHOP_MAX_MINUTES, 60);
  const context = join(input.projectRoot, "lab-images/python-base");
  const lock = await loadBaseImageLock(join(context, "workshop.lock.json"));
  const allowedHosts = [
    ...new Set([
      ...WORKSHOP_HOSTS,
      // The proxy matches exact names only, so a wildcard is refused here.
      ...parseAllowedHosts(env.DEJAML_WORKSHOP_ALLOWED_HOSTS).map((host) => AllowedHostSchema.parse(host)),
    ]),
  ];
  const policy: WorkshopPolicy = {
    images: Object.fromEntries(Object.entries(lock.bases).map(([python, base]) => [python, `python:${base.tag}@${base.index}`])),
    allowedHosts,
    indexUrl: "https://pypi.org/simple",
    extraIndexUrls: ["https://download.pytorch.org/whl/cpu"],
    // The lab's own limits, so a trial that fits here fits there.
    cpus: input.resources.cpus,
    memoryMb: input.resources.memoryMb,
    pids: input.resources.pids,
    maxDiskBytes: 12 * GIB,
    maxFiles: 400_000,
    maxTrafficBytes: 8 * GIB,
    minFreeBytes: input.prepPolicy.minFreeBytes,
    timeoutSeconds: (maxMinutes + 10) * 60,
    ...(input.prepPolicy.caBundlePath ? { caBundlePath: input.prepPolicy.caBundlePath } : {}),
  };
  const workshop = new Workshop({ policy, workRoot: input.workRoot, imageProvider: input.readiness });
  return {
    open: (request) => workshop.open(request),
    images: readinessLabImagePort({ readiness: input.readiness, lock, contextDir: context }),
    allowedHosts,
    maxInputTokens: positive(env.DEJAML_WORKSHOP_MAX_INPUT_TOKENS, 3_000_000),
    maxMinutes,
  };
}

function positive(value: string | undefined, fallback: number): number {
  const parsed = Number(value ?? "");
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}
