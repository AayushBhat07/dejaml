import { posix } from "node:path";

import { type AgentLimits, defineTool, type ToolDefinition, ToolDenied } from "@dejaml/agent-runtime";
import { type MetricParser, MetricParserSchema, type PythonVersion, PythonVersionSchema } from "@dejaml/contracts";
import type { Workshop, WorkshopInspection, WorkshopSession, WorkshopSite } from "@dejaml/prep";
import { z } from "zod";

import { riggedAdapter } from "./blinding.js";
import { LAB_LAYOUT, type LabImagePort, type StudyContext } from "./context.js";
import { checkMetricPattern } from "./contract.js";
import { parseMetric } from "./metric.js";
import { SeedSchema } from "./roles.js";
import { failed, ok, tail } from "./tool-helpers.js";

/**
 * The online workshop (sub-phase 6.14): when the ordinary route cannot run an
 * open paper, one agent may install, download and patch in a throwaway sandbox
 * until the paper's own command works offline. Nothing it measures counts. Code
 * checks what it leaves, freezes it by hash, and the approved command runs once
 * more in the sealed offline lab, where the ordinary rules apply.
 */

export type WorkshopPort = {
  open: Workshop["open"];
  /** The offline lab image built from the same base as the workshop's, so frozen environments work in it. */
  images: LabImagePort;
  /** Every site the workshop may reach. */
  allowedHosts: string[];
  /** Input tokens one repair may spend (the spending cap). */
  maxInputTokens: number;
  maxMinutes: number;
};

export const REPAIR_KINDS = ["dependency", "path", "outdated_api", "gpu_to_cpu", "data_location", "output", "seed_option"] as const;

const RepoRelative = z
  .string()
  .min(1)
  .max(300)
  .refine((value) => !value.startsWith("/") && !value.includes("\\") && !value.split("/").includes(".."), "a path relative to work/repo");

const DataSourceSchema = z.object({
  name: z.string().min(1).max(200).describe("The dataset."),
  source: z.string().min(1).max(500).describe("The address it was downloaded from, or the library call and the site behind it."),
  sameAsPaper: z.boolean().describe("Whether this is where the paper or the repository says to get it."),
  shape: z.string().min(1).max(200).describe("Rows and columns, counted in the file you downloaded."),
  paperShape: z.string().min(1).max(200).nullable().describe("Rows and columns the paper or repository states, or null when neither does."),
  shapeMatches: z.boolean().nullable().describe("Whether the two agree; null when nothing is stated."),
});

export const RepairSchema = z.object({
  status: z.enum(["ready", "blocked"]),
  summary: z.string().min(1).max(2_000).describe("What stopped the paper from running and how you fixed it. No measured numbers."),
  blockedReason: z.string().max(1_000).nullable().describe("When blocked: what is missing and why no allowed repair can supply it."),
  entrypoint: RepoRelative.nullable().describe("The repository's own script or notebook that computes the claim."),
  datasetName: z.string().min(1).max(300),
  dataSources: z.array(DataSourceSchema).max(20).default([]).describe("One entry for each dataset you downloaded."),
  changes: z
    .array(
      z.object({
        path: RepoRelative.describe("The changed file, relative to work/repo."),
        kind: z.enum(REPAIR_KINDS),
        what: z.string().min(1).max(500),
        why: z.string().min(1).max(500),
      }),
    )
    .max(60)
    .describe("Every code or text file that differs from the original checkout."),
  adapter: z
    .object({
      why: z.string().min(1).max(1_000),
      source: z.string().min(1).max(500),
      differences: z.array(z.string().max(500)).max(20),
    })
    .nullable()
    .describe("Only when the trial ran a wrapper from work/adapter: why it is needed and how it differs from the official code."),
  seed: SeedSchema.nullable()
    .default(null)
    .describe("The seed option the official script has, or the one you added as a declared seed_option; otherwise null."),
  runsInCommand: z
    .number()
    .int()
    .min(1)
    .max(1_000)
    .default(1)
    .describe("How many runs with different seeds or data draws one run of the authors' script averages; 1 for a single run."),
  risks: z.array(z.string().max(500)).max(10),
});
export type Repair = z.infer<typeof RepairSchema>;

export type RepairTrial = {
  script: string;
  args: string[];
  python: PythonVersion;
  metricParser: MetricParser;
  adapter: { name: string; content: string } | null;
  durationMs: number;
  inspection: WorkshopInspection;
};

/** The open workshop of a study: its sandbox and the last offline trial that worked on the state as it is now. */
export type LiveWorkshop = {
  session: WorkshopSession;
  trial: RepairTrial | null;
  commands: number;
  trials: number;
  /** Every script that ran, in order: how the data was fetched and converted can only be checked from these. */
  scripts: WorkshopScript[];
};

export type WorkshopScript = { purpose: string; exitCode: number | null; script: string };

/** The scripts as the record keeps them: whole up to a total size, then by name only, so a gap is always visible. */
export function keptScripts(scripts: readonly WorkshopScript[], maxChars = 80_000): WorkshopScript[] {
  let left = maxChars;
  return scripts.map((item) => {
    if (item.script.length > left) return { ...item, script: `(not kept: ${item.script.length} characters, over the record's size limit)` };
    left -= item.script.length;
    return item;
  });
}

/** The frozen result, mounted read-only into the offline lab. */
export type FrozenRepair = { repositoryDir: string; dataDir: string; environmentDir: string; hasData: boolean };

/** What the report keeps about a workshop. */
export type WorkshopRecord = {
  outcome: "frozen" | "blocked" | "refused";
  reasons: string[];
  /** Why the ordinary route could not run the paper. */
  blockers: string[];
  python: string | null;
  commands: number;
  trials: number;
  summary: string | null;
  changes: Repair["changes"];
  /** Where each dataset came from and its counted size, as the agent declared them. */
  dataSources: Repair["dataSources"];
  runsInCommand: number;
  /** Files that differ from the pinned checkout, found by code. */
  files: Array<{ path: string; change: string; bytes: number; sha256: string | null }>;
  diff: string;
  diffSha256: string | null;
  scripts: WorkshopScript[];
  data: { fileCount: number; bytes: number; sha256: string; files: Array<{ path: string; bytes: number; sha256: string | null }> } | null;
  /** Files that look like finished models; the Reviewer must judge them. */
  modelFiles: string[];
  packages: Array<{ name: string; version: string; recordSha256: string }>;
  repositorySha256: string | null;
  environmentSha256: string | null;
  /** Every site the sandbox reached or was refused. */
  sites: WorkshopSite[];
  cleanupVerified: boolean;
  /** The visit this one replaced: what was run then, and why it was not accepted. */
  earlier?: { reason: string; measured: Array<number | null>; record: WorkshopRecord };
};

/** A repair larger than this cannot be reviewed, so it is refused. */
export const DIFF_CAP = 40_000;
const MAX_PACKAGES = 200;
const DATA_FILE = /\.(csv|tsv|arff|npz|npy|parquet|feather|h5|hdf5|pkl|pickle|joblib|mat|ts|libsvm|data|xlsx?|json|jsonl|gz|zip)$/iu;
const CODE_FILE = /\.(py|ipynb|pyx|c|cc|cpp|h|sh|cfg|toml|ini|ya?ml|txt|md|rst)$/iu;
const MODEL_FILE = /\.(pt|pth|ckpt|safetensors|onnx|bin|h5|keras|pkl|pickle|joblib|model)$/iu;

/** Lines a unified diff adds, without their marker. */
export function addedLines(diff: string): string {
  return diff
    .split("\n")
    .filter((line) => line.startsWith("+") && !line.startsWith("+++ "))
    .map((line) => line.slice(1))
    .join("\n");
}

/** Whether a changed file is code or text the agent must declare; other added files are listed as data by code. */
function mustDeclare(item: WorkshopInspection["repository"]["changes"][number]): boolean {
  // Metadata pip writes for an editable install of the repository.
  if (item.change === "added" && /(^|\/)[^/]+\.egg-info\//u.test(item.path)) return false;
  return item.change !== "added" || CODE_FILE.test(item.path) || (item.text && !DATA_FILE.test(item.path));
}

/**
 * The rules code can check on its own, reported back to the agent after each
 * trial. Whether a declared change alters the method is the Reviewer's call.
 */
export function repairProblems(inspection: WorkshopInspection): string[] {
  const { repository, environment } = inspection;
  const problems: string[] = [];
  for (const item of repository.changes) {
    if (item.kind === "special") problems.push(`${item.path} is not a regular file`);
    else if (item.change !== "added" && (DATA_FILE.test(item.path) || !item.text))
      problems.push(`${item.path} is the paper's own data or a binary file and was ${item.change}; restore it from /workspace/case/repo`);
  }
  if (repository.changeCount > repository.changes.length)
    problems.push(`${repository.changeCount} files differ from the checkout, too many to review; remove what the run does not need`);
  if (repository.diffTruncated)
    problems.push(`the code changes are larger than ${DIFF_CAP} characters, too large to review; make them smaller`);
  if (riggedAdapter(addedLines(repository.diff))) problems.push("a change states or tests against an expected result");
  problems.push(...environment.problems.slice(0, 10));
  if (environment.packages.length > MAX_PACKAGES)
    problems.push(`${environment.packages.length} packages are installed; at most ${MAX_PACKAGES} can be recorded`);
  return problems;
}

/** Changed files the agent did not declare. */
export function undeclaredChanges(inspection: WorkshopInspection, changes: Repair["changes"]): string[] {
  const declared = new Set(changes.map((item) => posix.normalize(item.path)));
  return inspection.repository.changes.filter((item) => mustDeclare(item) && !declared.has(item.path)).map((item) => item.path);
}

export function modelFiles(inspection: WorkshopInspection): string[] {
  return [
    ...inspection.repository.changes.filter((item) => item.change === "added").map((item) => item.path),
    ...inspection.data.files.map((item) => `data/${item.path}`),
  ].filter((path) => MODEL_FILE.test(path));
}

/** The agent can finish `ready` only on a state whose offline trial worked, with every change declared. */
export function repairSchemaFor(live: LiveWorkshop): z.ZodType<Repair> {
  return RepairSchema.superRefine((repair, context) => {
    const issue = (message: string): void => context.addIssue({ code: "custom", message });
    if (repair.status === "blocked") {
      if (!repair.blockedReason) issue("say in blockedReason what is missing");
      return;
    }
    const trial = live.trial;
    if (!trial)
      return issue("run workshop_trial after your last workshop_run: only a state whose offline trial measured the metric can be frozen");
    if (!repair.entrypoint) issue("name the repository's entrypoint");
    const undeclared = undeclaredChanges(trial.inspection, repair.changes);
    if (undeclared.length) issue(`declare these changed files in changes: ${undeclared.slice(0, 20).join(", ")}`);
    if (trial.adapter && !repair.adapter) issue("the trial ran a wrapper from work/adapter: describe it in adapter");
    if (trial.inspection.data.fileCount > 0 && repair.dataSources.length === 0)
      issue("name in dataSources where each downloaded dataset came from, with its rows and columns");
  }) as z.ZodType<Repair>;
}

export const WORKSHOP_GRANTS = [
  "board_read",
  "repo_list",
  "repo_read",
  "repo_search",
  "dependency_discover",
  "workshop_run",
  "workshop_trial",
] as const;

export function workshopLimits(port: Pick<WorkshopPort, "maxInputTokens" | "maxMinutes">): Partial<AgentLimits> {
  return {
    maxIterations: 70,
    maxToolCalls: 90,
    maxInputTokens: port.maxInputTokens,
    maxWallMs: port.maxMinutes * 60_000,
    finishReminderTurns: 6,
    finishOnlyTurns: 2,
  };
}

export const WORKSHOP_INSTRUCTIONS = [
  "The ordinary route could not run this paper's code (see `blockers`). You are in an online workshop: a throwaway Linux sandbox where you may install packages, download the paper's data and patch the code until the repository's own command measures the claim's metric on a CPU. Nothing you measure here counts; your repaired state is frozen and code runs it once more in a sealed offline lab.",
  "Layout, the same as in that lab: /workspace/case/repo is the original checkout (read-only), /workspace/case/work/repo is your writable copy, /workspace/case/data holds everything you download, /workspace/case/work/adapter may hold one small wrapper, and /workspace/case/artifacts takes a JSON metric. workshop_run runs a bash script from /workspace/case with the environment's `python` and `pip` active; only files under /workspace/case persist, and /tmp is empty in the lab, so never leave data in a home or cache folder.",
  "The network reaches only the hosts in `allowedHosts`, over HTTPS; other sites are refused and logged. Compilers and git are present. Install the repository itself, if it needs that, with `pip install -e work/repo`. Prefer the versions the repository names; when they do not exist for a supported Python, take the closest ones that work.",
  "Data: use the source the paper or repository names. When a download fails, try it once more, then look for the same dataset on another allowed host (for example OpenML, UCI, Zenodo or the LIBSVM collection). Count the rows and columns of what you got and compare them with `paperSettings` and the repository. A dataset whose counts or value range differ from what the paper states is a different dataset: do not use it. Fill dataSources for each dataset.",
  "Allowed repairs: package versions, file paths, calls to renamed or removed library functions, GPU-only code that can run on a CPU, where data is read from, and saving the metric to artifacts/. Never change the method, the data, the split, the metric, the number of epochs or repeats, a seed the paper or code fixes, or any model setting; never use a subset or a smaller stand-in; never download a trained model or saved results when the claim is about training. If only such a change would make it run, finish blocked and say so. Keep every change as small as possible.",
  "Runs over several seeds: when `paperRuns` is given and the script runs one fixed seed with no option to change it, add a command-line flag for that seed whose default is the script's own seed, declare it with kind seed_option, pass the script's own seed in the trial's args and name the flag in seed. Code then repeats the command with other seeds and reports the mean and spread. Never choose, compare or report seeds yourself, and never loop over them in the script or a wrapper: the approved command stays one run of the authors' script. When the script already loops over the paper's seeds, leave it alone.",
  "Time: a trial has `lab.commandTimeoutSeconds`. Before the first trial, read what the script computes. When its own options allow it, run only the claimed result (its dataset, model and row), not the whole grid or every table. Maths libraries already use `lab.cpus` threads; set a library's own n_jobs or thread count above that only when the paper fixes it.",
  "workshop_trial runs your command as the lab will: offline, on a copy of work/repo, with data read-only. Use it, not workshop_run, for the full command, so that no output or cached result is left behind in work/repo. It must exit 0 and its metricParser must read the number. A wrapper in work/adapter may only call the official code and save what it computes.",
  "Finish ready after a trial that worked with no change since, and declare every changed file. The command, Python version and metric parser are taken from that trial.",
  "When `previousAttempt` is given, your sandbox holds the state it names (checkout, data, environment and wrapper): its offline run was not accepted for the reason in `previousAttempt.reason`. Change only what that reason asks for, run workshop_trial again, and declare every changed file, the earlier ones too. If no allowed repair can answer the reason, finish blocked.",
  "A setting shown as [withheld] is hidden on purpose: never guess it. Use the value the repository gives that setting; when it gives none and the run needs it, finish blocked and name the setting.",
  "The study is blinded: you are not told the value the paper reports and must not look for it. Do not write any measured or expected number in your result.",
].join("\n");

/** Added to the Lab Engineer's instructions when the lab runs a repaired checkout. */
export const WORKSHOP_ENGINEER =
  'This checkout was repaired in an online workshop and is not a git repository, so `git diff` cannot work here. The full diff is on the board: board_read with kinds ["adapter_record"]. The claim_contract entry\'s `workshop` block lists every declared change.';

/** Added to the Reviewer's instructions when the lab ran a repaired checkout. */
export const WORKSHOP_REVIEW =
  "This run used a checkout repaired in an online workshop. The claim_contract entry's `workshop` block lists every declared change, every file that differs from the pinned commit, the downloaded data and the sites reached; the full diff is in the adapter_record entries, and so is every script the workshop ran (keys `workshop-scripts-1` and up). Read those scripts to check how the data was fetched, converted, ordered and split, and check each `dataSources` entry against them and the files. Repeats with other seeds are made by code and listed in repeatRuns. repo_read shows the repaired code. Judge each change yourself, whatever its description says: library versions, paths, renamed library calls, GPU to CPU, data location, saving the metric and an added seed flag that keeps the script's own seed as its default (`seed_option`) are acceptable and make the run at most `partially_equivalent`. Any change to the method, data, split, metric, epochs, repeats, the seed's default or model settings, a downloaded trained model or saved result where the claim is about training, or data that is not the paper's dataset makes it `not_equivalent`.";

/** A trial's script as an argument from work/repo, or why it is refused. */
function trialScript(script: string): { argument: string; adapter: string | null } {
  const caseRoot = `${LAB_LAYOUT.workdir}/`;
  const resolved = posix.isAbsolute(script) ? posix.normalize(script) : posix.join(LAB_LAYOUT.workdir, LAB_LAYOUT.workRepo, script);
  const adapter = /^work\/adapter\/([A-Za-z0-9_.-]{1,80}\.py)$/u.exec(resolved.replace(caseRoot, ""))?.[1] ?? null;
  if (adapter) return { argument: resolved, adapter };
  const repo = `${caseRoot}${LAB_LAYOUT.workRepo}/`;
  if (!resolved.startsWith(repo) || !resolved.endsWith(".py"))
    throw new ToolDenied("script must be a .py file inside work/repo, or a wrapper directly inside work/adapter");
  return { argument: resolved.slice(repo.length), adapter: null };
}

export function workshopTools(ctx: StudyContext): ToolDefinition[] {
  const open = (): LiveWorkshop => {
    if (!ctx.workshop) throw new ToolDenied("the workshop is not open");
    return ctx.workshop;
  };
  return [
    defineTool({
      name: "workshop_run",
      description:
        "Run a bash script in the online workshop, from /workspace/case, with the environment's python and pip active. Changing `python` starts a new, empty environment. Returns the exit code and the start and end of the output.",
      input: z.object({
        purpose: z.string().min(3).max(200).describe("One short line for the person watching, such as `Install the pinned packages`."),
        script: z.string().min(1).max(40_000),
        python: PythonVersionSchema.describe("The environment's Python version."),
        timeoutSeconds: z.number().int().min(5).max(1_200).default(600),
      }),
      async run(input, context) {
        const live = open();
        live.trial = null;
        live.commands += 1;
        const run = await live.session.run({ ...input, signal: context.signal });
        live.scripts.push({ purpose: input.purpose, exitCode: run.exitCode, script: input.script });
        const summary = `${input.purpose}: exit ${String(run.exitCode)}${run.timedOut ? " (timed out)" : ""}`;
        ctx.event("workshop_command", run.exitCode === 0 ? "progress" : "warning", `Workshop: ${summary}`, {
          exitCode: run.exitCode,
          durationMs: run.durationMs,
        });
        const view = { exitCode: run.exitCode, seconds: Math.round(run.durationMs / 1000), stdout: run.stdoutTail, stderr: run.stderrTail };
        return (run.exitCode === 0 ? ok : failed)(summary, view, { exitCode: run.exitCode });
      },
    }),
    defineTool({
      name: "workshop_trial",
      description:
        "Try the full command as the sealed lab will run it: `python <script> <args>` from work/repo, with no network, read-only data and a fresh copy of the checkout. Reports whether the metric could be read, the files you changed and anything that would stop the result from being accepted.",
      input: z.object({
        script: z.string().min(1).max(300).describe("A .py file relative to work/repo, or /workspace/case/work/adapter/<name>.py."),
        args: z.array(z.string().min(1).max(500)).max(38).default([]),
        metricParser: MetricParserSchema,
      }),
      async run(input, context) {
        const live = open();
        const python = live.session.python();
        if (!python) throw new ToolDenied("set up the environment with workshop_run first");
        const script = trialScript(input.script);
        if (input.metricParser.source === "stdout") {
          const problem = checkMetricPattern(input.metricParser.pattern);
          if (problem) throw new ToolDenied(problem);
        }
        live.trial = null;
        const check = async () => {
          const adapter = script.adapter ? await live.session.readAdapter(script.adapter) : null;
          const inspection = await live.session.inspect(DIFF_CAP);
          const problems = [
            ...repairProblems(inspection),
            ...(script.adapter && adapter === null ? ["the wrapper must be a text file of at most 16 KB"] : []),
            ...(adapter && riggedAdapter(adapter) ? ["the wrapper states or tests against an expected result"] : []),
          ];
          return { adapter, inspection, problems };
        };
        // A full run can take many minutes, so what would be refused after it is refused before it.
        const before = await check();
        if (before.problems.length) {
          const summary = "Offline trial not started: the changes cannot be accepted yet";
          ctx.event("workshop_trial", "warning", summary, { exitCode: null, durationMs: 0, metricRead: false, accepted: false });
          return failed(summary, { mustFix: before.problems, canFinish: false }, { exitCode: null, metricRead: false, accepted: false });
        }
        live.trials += 1;
        const args = [script.argument, ...input.args];
        const trial = await live.session.trial({ args, timeoutSeconds: ctx.config.commandTimeoutSeconds, signal: context.signal });
        const artifacts = new Map<string, string | null>();
        if (input.metricParser.source === "json") artifacts.set(input.metricParser.path, await trial.readArtifact(input.metricParser.path));
        const metric = trial.exitCode === 0 ? await parseMetric(input.metricParser, { stdout: trial.stdout, artifacts }) : null;
        const worked = metric?.ok === true;
        const view: Record<string, unknown> = {
          exitCode: trial.exitCode,
          seconds: Math.round(trial.durationMs / 1000),
          metricRead: worked ? "yes" : metric && !metric.ok ? `no: ${metric.reason}` : "no: the command failed",
          stdout: tail(trial.stdoutTail),
          stderr: tail(trial.stderrTail),
        };
        let accepted = false;
        if (worked) {
          const { adapter, inspection, problems } = await check();
          view.changedFiles = inspection.repository.changes.slice(0, 60).map((item) => `${item.change} ${item.path} (${item.bytes} bytes)`);
          view.dataFiles = inspection.data.files.slice(0, 40).map((item) => `${item.path} (${item.bytes} bytes)`);
          view.mustFix = problems;
          accepted = problems.length === 0;
          if (accepted)
            live.trial = {
              script: script.argument,
              args: input.args,
              python,
              metricParser: input.metricParser,
              adapter: script.adapter && adapter !== null ? { name: script.adapter, content: adapter } : null,
              durationMs: trial.durationMs,
              inspection,
            };
        }
        view.canFinish = accepted;
        const summary = accepted
          ? "Offline trial worked and can be frozen"
          : worked
            ? "Offline trial worked, but the changes cannot be accepted yet"
            : `Offline trial did not measure the metric (exit ${String(trial.exitCode)}${trial.timedOut ? ", timed out" : ""})`;
        ctx.event("workshop_trial", accepted ? "completed" : "warning", summary, {
          exitCode: trial.exitCode,
          durationMs: trial.durationMs,
          metricRead: worked,
          accepted,
        });
        return (accepted ? ok : failed)(summary, view, { exitCode: trial.exitCode, metricRead: worked, accepted });
      },
    }),
  ];
}
