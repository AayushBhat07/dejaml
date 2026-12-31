// Puts chosen finished studies in the public gallery (site/gallery/data), one question per study.
//
//   npm run gallery:export -w @dejaml/api -- <runId...>          studies of this computer's server
//   npm run gallery:export -w @dejaml/api -- --all-finished      asks about each finished study
//   npm run gallery:export -w @dejaml/api -- --report <file>     a public report saved elsewhere
//   npm run gallery:export -w @dejaml/api -- --remove <runId>    takes a study down again
//
// The paper's title, authors and year come from arXiv when the study has an arXiv ID (or --arxiv ID), else from
// --title, --authors "A; B" and --year, else they are asked for. --yes answers the question for the named studies.
// Nothing is committed or published: the site shows a study once site/gallery/data is merged into main.
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { RunStore } from "@dejaml/run-store";

import { readEnvLocal, parseEnvLocal } from "../../../scripts/env-local.mjs";
import {
  addToGallery,
  fetchArxivCredits,
  GalleryRefusal,
  PaperCreditsSchema,
  parseArxivId,
  prepareReport,
  proveBlinding,
  readIndex,
  removeFromGallery,
  RUN_ID,
  thisMachine,
} from "../dist/index.js";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    "all-finished": { type: "boolean", default: false },
    report: { type: "string", multiple: true, default: [] },
    remove: { type: "string", multiple: true, default: [] },
    title: { type: "string" },
    authors: { type: "string" },
    year: { type: "string" },
    arxiv: { type: "string" },
    yes: { type: "boolean", default: false },
    "data-dir": { type: "string" },
    out: { type: "string" },
  },
});
const say = (text) => process.stdout.write(`${text}\n`);
const stop = (text) => {
  process.stderr.write(`${text}\n`);
  process.exit(2);
};
// npm runs this in apps/api; a path the person typed is relative to where they typed it.
const from = process.env.INIT_CWD ?? process.cwd();
// The server's keys, so that none of them can reach a published file. An unreadable .env.local stops the export.
const env = { ...parseEnvLocal((await readEnvLocal(join(repoRoot, ".env.local"))) ?? ""), ...process.env };
const serverDir = values["data-dir"] ? resolve(from, values["data-dir"]) : resolve(repoRoot, env.DEJAML_DATA_DIR ?? "artifacts/api");
const galleryDir = values.out ? resolve(from, values.out) : join(repoRoot, "site/gallery/data");

for (const runId of values.remove) say((await removeFromGallery(galleryDir, runId)) ? `${runId}: taken down` : `${runId}: was not listed`);

const named = positionals.map((id) => (RUN_ID.test(id) ? id : stop(`"${id}" is not a run ID`)));
const files = [...named.map((id) => join(serverDir, "reports", `${id}.json`)), ...values.report.map((path) => resolve(from, path))];
if (values["all-finished"]) {
  if (values.yes) stop("--yes needs the studies by name: --all-finished always asks about each one.");
  const all = await readdir(join(serverDir, "reports")).catch(() => []);
  files.push(...all.filter((name) => /^run_[\w-]+\.json$/u.test(name)).map((name) => join(serverDir, "reports", name)));
}
const chosen = [...new Set(files)];
if (chosen.length === 0) {
  if (values.remove.length) process.exit(0);
  if (values["all-finished"])
    stop(`No finished studies in ${join(serverDir, "reports")}. Set --data-dir if the server keeps them elsewhere.`);
  stop("Name the studies to show: gallery:export -- <runId...>, --all-finished or --report <file>.");
}
if (chosen.length > 1 && (values.title || values.authors || values.year || values.arxiv))
  stop("--title, --authors, --year and --arxiv describe one paper; export one study at a time with them.");
if (!values.yes && !process.stdin.isTTY) stop("Each study needs a yes: run this in a terminal, or name the studies and add --yes.");

const terminal = values.yes ? null : createInterface({ input: process.stdin, output: process.stdout });
const ask = async (question) => {
  if (!terminal) return "";
  // Ctrl-C or Ctrl-D at a question stops the export; studies already added stay.
  const answer = await terminal.question(question).catch(() => stop("\nStopped."));
  return answer.trim();
};
// The server's own record re-proves the blinding when this computer has it; a report from elsewhere carries its proof.
const database = join(serverDir, "runs.sqlite");
const store = existsSync(database) ? new RunStore(database) : null;
const stored = (runId) => {
  try {
    return store?.getRun(runId) ?? null;
  } catch {
    return null;
  }
};
const machine = thisMachine(env, [repoRoot.replace(/\/$/u, ""), serverDir]);

let added = 0;
let refused = 0;
for (const file of chosen) {
  const name = basename(file);
  try {
    const text = await readFile(file, "utf8").catch(() => {
      throw new GalleryRefusal("there is no finished report for this study here");
    });
    const candidate = prepareReport(name, text, machine, (report) =>
      stored(report.runId) ? proveBlinding({ store, runId: report.runId, report: report.study }) : null,
    );
    const { report } = candidate;
    const { contract, result, provider } = report.study;
    const input = stored(report.runId)?.input ?? {};
    const arxivId = parseArxivId(values.arxiv ?? "") ?? parseArxivId(String(input.arxivId ?? ""));
    if (values.arxiv && !arxivId) stop(`"${values.arxiv}" is not an arXiv ID`);
    const page = arxivId ? await fetchArxivCredits(arxivId) : null;
    const listed = (await readIndex(galleryDir)).studies.find((item) => item.runId === report.runId);

    say(`\n${values.title ?? page?.title ?? input.title ?? listed?.title ?? report.paper?.name ?? name}`);
    say(`  run      ${report.runId}${listed ? " (already listed; this replaces it)" : ""}`);
    say(`  claim    ${contract?.metric?.name ?? "?"} on ${contract?.dataset?.name ?? "?"}: ${contract?.method ?? "?"}`);
    say(`  result   ${result.status}: paper ${result.paperValue}, measured ${result.observedValue ?? "nothing"} (${provider.model})`);
    say(`  cleaned  private details taken out of ${candidate.removed} place(s)`);
    if (result.status === "not_reproduced")
      say("  note     Check this one by hand first: it says in public that a claim did not hold here.");
    if (!values.yes && !/^y(?:es)?$/iu.test(await ask("Show this study in the public gallery? [y/N] "))) {
      say("  left out");
      continue;
    }
    const credits = PaperCreditsSchema.safeParse({
      title: values.title ?? page?.title ?? input.title ?? listed?.title ?? (await ask("Paper title: ")),
      authors: (values.authors?.split(";") ?? page?.authors ?? listed?.authors ?? (await ask("Authors, separated by ;: ")).split(";"))
        .map((author) => author.trim())
        .filter(Boolean),
      year: Number(values.year ?? page?.year ?? listed?.year ?? (await ask("Year: "))),
      arxivId: arxivId ?? listed?.arxivId ?? null,
    });
    if (!credits.success) throw new GalleryRefusal("the paper's title, authors and year are needed (--title, --authors, --year)");
    await addToGallery(galleryDir, candidate, credits.data);
    added += 1;
    say("  added");
  } catch (error) {
    if (!(error instanceof GalleryRefusal)) throw error;
    refused += 1;
    say(`\n${name}\n  refused  ${error.message}`);
  }
}
terminal?.close();
store?.close();
say(`\n${added} added, ${refused} refused. Preview with: node site/build.mjs`);
if (refused && !values["all-finished"]) process.exitCode = 1;
