import { createWriteStream } from "node:fs";
import { lstat, mkdir, readdir, readFile, readlink, realpath, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join, posix, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";

import type { ClaimContract } from "@dejaml/contracts";
import { ZipFile } from "yazl";

import { isOpenLab } from "./condition.js";
import { LAB_LAYOUT } from "./context.js";
import { errorText } from "./stage-runner.js";
import type { EngineerRecord, Study, StudyConclusion } from "./state.js";
import type { WorkshopRecord } from "./workshop.js";

/**
 * The downloadable working copy of a measured study (sub-phase 6.19): the
 * authors' code with the applied fixes, the data, the pinned packages and one
 * command that runs what the study measured. It is saved before cleanup, from
 * the same files the labs mounted, and laid out so the approved command and
 * every path written into a fix work unchanged.
 */

/** Files of one copy together, before compression. A larger study gets no copy. */
const MAX_COPY_BYTES = 2 * 1024 ** 3;
const MAX_COPY_FILES = 60_000;
/** All copies on this server; the oldest are deleted first. */
const MAX_TOTAL_BYTES = 10 * 1024 ** 3;
const TORCH_CPU_INDEX = "https://download.pytorch.org/whl/cpu";
const PACKAGE_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/u;
const PACKAGE_VERSION = /^[A-Za-z0-9.!+_-]+$/u;

class NoWorkingCopy extends Error {}

export function workingCopiesDir(workRoot: string): string {
  return join(workRoot, "working-copies");
}

export function workingCopyPath(workRoot: string, runId: string): string {
  return join(workingCopiesDir(workRoot), `${runId}.zip`);
}

type Entry = { path: string; mode: number; bytes: number } & ({ from: string } | { link: string });

/** Files and safe links below `root`, as `prefix/relative/path`. Git's own data and links that leave `root` are left out. */
async function filesOf(root: string, prefix: string): Promise<Map<string, Entry>> {
  const entries = new Map<string, Entry>();
  const base = await realpath(root);
  const walk = async (dir: string, relative: string): Promise<void> => {
    for (const item of await readdir(dir, { withFileTypes: true })) {
      if (item.name === ".git" || item.name === "__pycache__") continue;
      const from = join(dir, item.name);
      const rel = relative ? `${relative}/${item.name}` : item.name;
      const path = `${prefix}/${rel}`;
      if (item.isDirectory()) await walk(from, rel);
      else if (item.isFile()) {
        const info = await lstat(from);
        entries.set(rel, { path, from, mode: info.mode & 0o111 ? 0o100755 : 0o100644, bytes: info.size });
      } else if (item.isSymbolicLink()) {
        const link = await readlink(from);
        const target = await realpath(from).catch(() => null);
        const inside = target?.startsWith(`${base}${sep}`) && resolve(dirname(from), link).startsWith(`${resolve(root)}${sep}`);
        if (inside && !posix.isAbsolute(link)) entries.set(rel, { path, link, mode: 0o120777, bytes: link.length });
      }
      if (entries.size > MAX_COPY_FILES) throw new NoWorkingCopy(`it has more than ${MAX_COPY_FILES} files`);
    }
  };
  await walk(root, "");
  return entries;
}

/** The original checkout with the workshop's changed files on top. */
async function codeFiles(study: Study, repair: WorkshopRecord | null): Promise<Entry[]> {
  const { ctx } = study;
  const files = await filesOf(ctx.repository!.dir, "code");
  if (repair) {
    // The workshop worked on a copy whose saved notebook outputs were removed, so only the files it changed are taken from it.
    const repaired = await filesOf(ctx.repaired!.repositoryDir, "code");
    for (const { path, change } of repair.files) {
      const file = repaired.get(path);
      if (file) files.set(path, file);
      else if (change === "removed") files.delete(path);
    }
  }
  return [...files.values()];
}

/** Repository folders the workshop installed in place (`pip install -e`), relative to the checkout. */
async function editableInstalls(environmentDir: string): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const lib = join(environmentDir, "lib");
  for (const python of await readdir(lib).catch(() => [] as string[])) {
    const site = join(lib, python, "site-packages");
    for (const name of await readdir(site).catch(() => [] as string[])) {
      if (!name.endsWith(".dist-info")) continue;
      const direct = await readFile(join(site, name, "direct_url.json"), "utf8").catch(() => null);
      if (!direct) continue;
      const { url, dir_info: info } = JSON.parse(direct) as { url?: string; dir_info?: { editable?: boolean } };
      if (!info?.editable || !url?.startsWith("file://")) continue;
      const path = posix.relative(`${LAB_LAYOUT.workdir}/${LAB_LAYOUT.workRepo}`, decodeURIComponent(new URL(url).pathname));
      if (path.startsWith("..")) throw new NoWorkingCopy("a package was installed from outside the repository");
      const metadata = await readFile(join(site, name, "METADATA"), "utf8");
      found.set(/^Name: *(.+)$/mu.exec(metadata)?.[1]?.trim() ?? name, path || ".");
    }
  }
  return found;
}

export type CopyFacts = {
  image: string;
  platform: string;
  argv: string[];
  cwd: string;
  packages: Array<{ name: string; version: string }>;
  /** Folders of the checkout installed in place. */
  editable: string[];
  /** Packages may have come from PyTorch's CPU index. */
  torchIndex: boolean;
};

/** The files that turn the folder into something `docker compose run` can start. */
export function runFiles(facts: CopyFacts): Record<string, string> {
  for (const { name, version } of facts.packages) {
    if (!PACKAGE_NAME.test(name) || !PACKAGE_VERSION.test(version)) throw new NoWorkingCopy(`the package ${name} has an unusual name`);
  }
  const requirements = [
    ...(facts.torchIndex ? [`--extra-index-url ${TORCH_CPU_INDEX}`] : []),
    ...facts.packages.map(({ name, version }) => `${name}==${version}`),
  ];
  const pip = `${LAB_LAYOUT.venv}/bin/python -m pip install --no-deps`;
  const repo = `${LAB_LAYOUT.workdir}/${LAB_LAYOUT.workRepo}`;
  const dockerfile = [
    `FROM ${facts.image}`,
    "ENV HOME=/tmp PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 PYTHONNOUSERSITE=1 PIP_DISABLE_PIP_VERSION_CHECK=1 PIP_NO_CACHE_DIR=1",
    `ENV PATH=${LAB_LAYOUT.venv}/bin:/usr/local/bin:/usr/bin:/bin`,
    `RUN python -m venv ${LAB_LAYOUT.venv}`,
    "COPY requirements.txt /tmp/requirements.txt",
    // The list is complete, so pip must not add or change anything.
    ...(facts.packages.length ? [`RUN ${pip} -r /tmp/requirements.txt`] : []),
    ...(facts.editable.length
      ? [
          `COPY code ${repo}`,
          ...facts.editable.map((path) => `RUN ${JSON.stringify([...pip.split(" "), "--editable", posix.join(repo, path)])}`),
        ]
      : []),
    `WORKDIR ${LAB_LAYOUT.workdir}`,
  ];
  // JSON is valid YAML; Compose reads `$` as a variable unless it is doubled.
  const text = (value: string): string => JSON.stringify(value.replaceAll("$", "$$$$"));
  const compose = [
    "# Runs the command the study measured: docker compose run --rm --build paper",
    "name: dejaml-working-copy",
    "services:",
    "  paper:",
    "    build: .",
    `    platform: ${facts.platform}`,
    "    init: true",
    "    # Offline, like the measured run. Remove this line if your own changes need the internet.",
    "    network_mode: none",
    `    working_dir: ${text(facts.cwd)}`,
    `    command: [${facts.argv.map(text).join(", ")}]`,
    "    volumes:",
    `      - ./code:${repo}`,
    `      - ./code:${LAB_LAYOUT.workdir}/${LAB_LAYOUT.repoDir}`,
    `      - ./wrapper:${LAB_LAYOUT.workdir}/${LAB_LAYOUT.adapterDir}`,
    `      - ./data:${LAB_LAYOUT.workdir}/${LAB_LAYOUT.dataDir}`,
    `      - ./results:${LAB_LAYOUT.workdir}/${LAB_LAYOUT.artifactsDir}`,
  ];
  const lines = (items: string[]): string => `${items.join("\n")}\n`;
  return {
    Dockerfile: lines(dockerfile),
    "compose.yaml": lines(compose),
    "requirements.txt": lines(requirements),
    ".dockerignore": lines(["*", "!requirements.txt", ...(facts.editable.length ? ["!code"] : [])]),
  };
}

const oneLine = (value: string): string => value.replace(/\s+/gu, " ").trim();

function readme(
  study: Study,
  conclusion: StudyConclusion,
  engineer: EngineerRecord,
  contract: ClaimContract,
  repair: WorkshopRecord | null,
  licence: string | null,
): string {
  const { ctx, planOut } = study;
  const { repositoryUrl, commitSha } = ctx.repository!.receipt;
  const adapter = planOut?.plan?.adapter ?? null;
  const parser = contract.metricParser;
  const observed = conclusion.decision.spread?.mean ?? engineer.value;
  const minutes = Math.max(1, Math.round((engineer.official?.durationMs ?? 0) / 60_000));
  const unit = contract.metric.unit === "percent" ? "%" : "";
  const fixes = [
    ...(repair?.changes ?? []).map((item) => `- \`${item.path}\`: ${oneLine(item.what)} Why: ${oneLine(item.why)}`),
    ...(adapter ? [`- \`wrapper/${basename(adapter.path)}\` was added. Why: ${oneLine(adapter.why)}`] : []),
  ];
  return `${[
    `# Working copy: ${oneLine(contract.method)} on ${oneLine(contract.dataset.name)}`,
    "",
    `The code of ${repositoryUrl} at commit \`${commitSha}\`, set up by DéjàML so that it runs.`,
    "",
    "## Run it",
    "",
    "You need Docker. In this folder:",
    "",
    "```",
    "docker compose run --rm --build paper",
    "```",
    "",
    `The first run downloads Python and the packages. The measured run then took about ${minutes} minute${minutes === 1 ? "" : "s"}.`,
    parser.source === "json"
      ? `The number is \`${parser.key}\` in \`results/${parser.path.replace(/^artifacts\//u, "")}\`.`
      : `The number is in the output, on the line that matches \`${parser.pattern}\`.`,
    "",
    "You can edit anything in `code/` and run the same command again.",
    "",
    "## What the study found",
    "",
    "| | |",
    "| --- | --- |",
    `| Metric | ${oneLine(contract.metric.name)} (${oneLine(contract.split)}) |`,
    `| Paper | ${study.revealed!.reportedValue}${unit} |`,
    `| DéjàML | ${observed}${unit} |`,
    `| Verdict | ${conclusion.finalStatus.replaceAll("_", " ")} |`,
    "",
    "Your number can differ a little if the code uses random numbers, or on another kind of processor.",
    "",
    "## What was changed",
    "",
    ...(fixes.length ? fixes : ["Nothing in the authors' code was changed."]),
    ...(repair?.diff ? ["", "These changes are already in `code/`. `fixes/changes.patch` shows them line by line."] : []),
    ...(repair?.scripts.length ? ["", "`fixes/setup-scripts.txt` has every script that prepared the code and data."] : []),
    "",
    "## What is here",
    "",
    "- `code/`: the authors' code",
    "- `data/`: the data the run used, when it is not part of the code",
    "- `wrapper/`: a small script that calls the authors' code, when one was needed",
    "- `results/`: what a run writes",
    "- `requirements.txt`: every package at the exact version that ran",
    "- `Dockerfile` and `compose.yaml`: the environment and the command",
    "",
    "## Licence",
    "",
    licence
      ? `The code belongs to its authors. See \`code/${licence}\`.`
      : "The code belongs to its authors, and the repository has no licence file. Ask them before you share or reuse it.",
    "The data has its own terms.",
  ].join("\n")}\n`;
}

async function writeZip(path: string, folder: string, entries: Entry[], texts: Record<string, string>): Promise<void> {
  const zip = new ZipFile();
  const done = pipeline(zip.outputStream, createWriteStream(path, { mode: 0o600 }));
  // A file that cannot be read ends the archive instead of leaving it waiting.
  zip.on("error", (error: Error) => (zip.outputStream as NodeJS.ReadableStream & { destroy(error: Error): void }).destroy(error));
  try {
    for (const name of ["data", "wrapper", "results"]) zip.addEmptyDirectory(`${folder}/${name}`);
    for (const [name, content] of Object.entries(texts))
      zip.addBuffer(Buffer.from(content, "utf8"), `${folder}/${name}`, { mode: 0o100644 });
    for (const entry of entries) {
      if ("link" in entry) zip.addBuffer(Buffer.from(entry.link, "utf8"), `${folder}/${entry.path}`, { mode: entry.mode, compress: false });
      else zip.addFile(entry.from, `${folder}/${entry.path}`, { mode: entry.mode, compressionLevel: 1 });
    }
    zip.end();
  } catch (error) {
    zip.emit("error", error);
  }
  await done;
}

/** Deletes the oldest copies above the server's limit, and anything an interrupted save left. */
export async function pruneCopies(dir: string, keep: string, maxBytes = MAX_TOTAL_BYTES): Promise<void> {
  const copies: Array<{ path: string; bytes: number; at: number }> = [];
  for (const name of await readdir(dir)) {
    const path = join(dir, name);
    if (name.endsWith(".zip.tmp")) await rm(path, { force: true });
    else if (name.endsWith(".zip")) {
      const info = await stat(path);
      copies.push({ path, bytes: info.size, at: path === keep ? Infinity : info.mtimeMs });
    }
  }
  copies.sort((a, b) => b.at - a.at);
  let total = 0;
  for (const copy of copies) {
    total += copy.bytes;
    if (total > maxBytes && copy.path !== keep) await rm(copy.path, { force: true });
  }
}

async function build(study: Study, conclusion: StudyConclusion, engineer: EngineerRecord, contract: ClaimContract): Promise<number> {
  const { runId, ctx, deps, planOut, prepOut } = study;
  const source = contract.dataset.source;
  const repair = source.kind === "workshop" ? (planOut?.workshop ?? null) : null;
  if (!ctx.repository || !prepOut?.labImage || (repair && !ctx.repaired) || (source.kind === "download" && !ctx.datasets[0]))
    throw new NoWorkingCopy("the service restarted during the study and its files are gone");
  const adapter = planOut?.plan?.adapter ?? null;
  const dataDir = repair ? (ctx.repaired!.hasData ? ctx.repaired!.dataDir : null) : (ctx.datasets[0]?.root ?? null);
  const code = await codeFiles(study, repair);
  const entries = [...code, ...(dataDir ? (await filesOf(dataDir, "data")).values() : [])];
  const bytes = entries.reduce((sum, entry) => sum + entry.bytes, 0);
  if (bytes > MAX_COPY_BYTES) throw new NoWorkingCopy("its code and data are larger than 2 GB");
  const editable = repair ? await editableInstalls(ctx.repaired!.environmentDir) : new Map<string, string>();
  const packages = (prepOut.dependencies?.packages ?? []).filter((item) => !editable.has(item.name));
  const official = engineer.official!;
  const files = runFiles({
    image: prepOut.labImage.base ?? `python:${prepOut.labImage.python}-slim-trixie`,
    platform: prepOut.labImage.containerPlatform,
    argv: official.argv,
    cwd: official.cwd,
    packages,
    editable: [...editable.values()],
    torchIndex: Boolean(repair) && packages.some((item) => /^torch/iu.test(item.name)),
  });
  const licence = code.map((entry) => entry.path.slice("code/".length)).find((path) => /^(licen[cs]e|copying)(\.[a-z]+)?$/iu.test(path));
  const repositoryName = basename(ctx.repository.receipt.repositoryUrl).replace(/[^A-Za-z0-9._-]/gu, "-");
  const target = workingCopyPath(deps.workRoot, runId);
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  await writeZip(`${target}.tmp`, `${repositoryName}-working-copy`, entries, {
    "README.md": readme(study, conclusion, engineer, contract, repair, licence ?? null),
    ...files,
    ...(adapter ? { [`wrapper/${posix.relative(LAB_LAYOUT.adapterDir, adapter.path)}`]: adapter.content } : {}),
    ...(repair?.diff ? { "fixes/changes.patch": repair.diff } : {}),
    ...(repair?.scripts.length
      ? {
          "fixes/setup-scripts.txt": repair.scripts
            .map((item, index) => `# ${index + 1}. ${oneLine(item.purpose)} (exit ${String(item.exitCode)})\n${item.script}\n`)
            .join("\n"),
        }
      : {}),
  });
  await rename(`${target}.tmp`, target);
  await pruneCopies(dirname(target), target);
  return (await stat(target)).size;
}

/**
 * Saves the working copy of a study that measured its claim and revealed the
 * paper's value. A copy that cannot be made is explained in an event and never
 * changes the study.
 */
export async function saveWorkingCopy(study: Study, conclusion: StudyConclusion): Promise<void> {
  const { runId, deps, ctx, event } = study;
  const measured = (study.execOut?.engineers ?? []).filter((item) => item.official?.exitCode === 0 && item.metric?.ok);
  const engineer = measured.find((item) => item.engineerAgentId === conclusion.decision.representative?.engineerAgentId) ?? measured[0];
  // An open lab's own edits are not kept as files, so a copy would not be what ran.
  if (!engineer || !study.revealed || !ctx.contract || isOpenLab(study.condition.labMode)) return;
  try {
    const bytes = await build(study, conclusion, engineer, ctx.contract);
    event("working_copy", "completed", `Working copy saved for download (${Math.max(1, Math.round(bytes / 1024 ** 2))} MB)`, { bytes });
  } catch (error) {
    await rm(`${workingCopyPath(deps.workRoot, runId)}.tmp`, { force: true }).catch(() => undefined);
    const reason = error instanceof NoWorkingCopy ? error.message : "it could not be written";
    if (!(error instanceof NoWorkingCopy)) console.error(`[working copy] ${runId}: ${errorText(error)}`);
    event("working_copy", "warning", `No working copy to download: ${reason}`, { reason });
  }
}
