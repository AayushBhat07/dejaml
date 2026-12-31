import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { hostname, userInfo } from "node:os";
import { join } from "node:path";

import { StudyResultStatusSchema } from "@dejaml/contracts";
import { z } from "zod";

import type { StudyReport } from "./pipeline.js";
import { type BlindingProofCheck, compareRevealed, lockObservation, type Observation, revealTarget } from "./study/index.js";

/**
 * Copies a finished study's public report into the public gallery
 * (`site/gallery/data`). A report goes in only when its number was revealed and
 * its blinding proof holds, and only after everything about the machine it ran
 * on is taken out.
 */
export class GalleryRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GalleryRefusal";
  }
}

export const RUN_ID = /^run_[A-Za-z0-9-]{8,64}$/u;

/** What a report does not say about its paper: a report only knows the PDF's file name. */
export const PaperCreditsSchema = z.object({
  title: z.string().trim().min(1).max(300),
  authors: z.array(z.string().trim().min(1).max(200)).min(1).max(200),
  year: z.number().int().min(1900).max(2100),
  arxivId: z.string().max(40).nullable(),
});
export type PaperCredits = z.infer<typeof PaperCreditsSchema>;

export const GalleryIndexSchema = z.object({
  schemaVersion: z.literal(1),
  studies: z.array(
    PaperCreditsSchema.extend({ runId: z.string().regex(RUN_ID), verdict: StudyResultStatusSchema, addedAt: z.iso.datetime() }),
  ),
});
export type GalleryIndex = z.infer<typeof GalleryIndexSchema>;

// ---------------------------------------------------------------------------
// Which reports may be shown

/** Throws unless the report is a public one whose number was revealed under a blinding proof that still holds. */
export function assertShowable(report: StudyReport, freshProof: readonly BlindingProofCheck[] | null = null): void {
  const study = report.study;
  if (!RUN_ID.test(report.runId)) throw new GalleryRefusal("this is not a study report: it has no run ID");
  if (!study) throw new GalleryRefusal("this report has no blinded study in it");
  const { blinding } = study;
  if (blinding.sealedPayload) throw new GalleryRefusal("this is the administrator's audit report, which is never published");
  if (blinding.sealed || !blinding.revealed || !blinding.reveal || !blinding.commitment)
    throw new GalleryRefusal("the paper's number was never revealed in this study");
  if (study.condition && study.condition.targetVisibility !== "blind")
    throw new GalleryRefusal("this was a research run whose agents were shown a number, not a blind study");
  for (const proof of [report.blindingProof ?? [], ...(freshProof ? [freshProof] : [])]) {
    if (proof.length === 0) throw new GalleryRefusal("the report carries no blinding proof");
    const failed = proof.filter((check) => !check.pass);
    if (failed.length) throw new GalleryRefusal(`the blinding proof fails: ${failed.map((check) => check.name).join("; ")}`);
  }
  const broken = brokenCommitment(study);
  if (broken) throw new GalleryRefusal(broken);
}

/** Recomputes what the report alone can show, so an edited report is refused even when its proof list says "pass". */
function brokenCommitment(study: NonNullable<StudyReport["study"]>): string | null {
  const { blinding, result } = study;
  try {
    const target = revealTarget({ canonical: blinding.reveal!.canonical, commitment: blinding.commitment! });
    for (const record of blinding.records.filter((item) => item.phase === "observation_locked")) {
      const observation = (record.record as { observation?: Observation }).observation;
      if (!observation || lockObservation(observation).commitment !== record.commitment)
        return "a locked measurement does not match its commitment";
    }
    const { comparison } = blinding;
    if (!comparison) return "the report has no comparison with the paper's number";
    const again = compareRevealed(target, comparison.observedValues ?? comparison.observed);
    if (
      again.observed !== comparison.observed ||
      again.withinTolerance !== comparison.withinTolerance ||
      target.reportedValue !== result.paperValue ||
      target.tolerance !== result.tolerance
    )
      return "the comparison does not follow from the revealed number";
    const final = blinding.records.findLast((item) => item.phase === "final_status")?.record as { status?: string } | undefined;
    return final?.status === result.status ? null : "the verdict is not the one the study recorded";
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

// ---------------------------------------------------------------------------
// What is taken out

/** What identifies the computer doing the export. */
export type Machine = { usernames: string[]; hostnames: string[]; paths: string[]; secrets: string[] };

const SECRET_NAME = /(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?)$/iu;
/** Account and machine names that identify nobody, and are ordinary words in a report. */
const ORDINARY = new Set(["root", "user", "users", "ubuntu", "runner", "admin", "node", "app", "home", "shared", "localhost", "docker"]);

export function thisMachine(env: NodeJS.ProcessEnv, paths: string[]): Machine {
  const host = hostname();
  return {
    usernames: [userInfo().username],
    hostnames: [host, host.split(".")[0]!],
    paths: [...paths, userInfo().homedir],
    secrets: Object.entries(env).flatMap(([name, value]) => (SECRET_NAME.test(name) && value ? [value] : [])),
  };
}

const PATH_PART = String.raw`[^\s"'\x60<>|*?,;:()\[\]{}\\/]`;
/**
 * A path in someone's home or on their disk. Folder names may hold spaces
 * ("/Users/x/03 Projects & Code/a"), so a few words followed by another slash
 * still belong to it. Lab paths (/workspace/...) are the same for everyone and stay.
 */
const HOST_PATH = new RegExp(
  String.raw`(?<![\w.-])(?:/(?:Users|home|Volumes)/(${PATH_PART}+)|/root(?=/)|/private(?=/)|/var/folders(?=/)|[A-Za-z]:\\{1,2}Users\\{1,2}(${PATH_PART}+))` +
    String.raw`(?:[\\/]+${PATH_PART}*(?: ${PATH_PART}+){0,5}(?=[\\/])|[\\/]+${PATH_PART}*)*`,
  "gu",
);

const PATTERNS: ReadonlyArray<[RegExp, string]> = [
  [/\b((?:proxy-)?authorization)(["']?\s*[:=]\s*["']?)(?:(?:bearer|basic)\s+)?[^\s"']{8,}/giu, "$1$2[removed]"],
  [/\bbearer\s+[\w.~+/=-]{12,}/giu, "Bearer [removed]"],
  // NAME_KEY=value, but not code such as `token = tokenizer.next()`: a key has digits and letters and no call.
  [
    /\b(\w*(?:api[_-]?key|secret|token|password|passwd|credential)\w*)(["']?\s*[:=]\s*["']?)(?=[^\s"',;()[\]]*\d)(?=[^\s"',;()[\]]*[a-z])[^\s"',;()[\]]{12,}/giu,
    "$1$2[removed]",
  ],
  [/\b(?:sk|rk|pk)-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}/gu, "[removed]"],
  [/\b(?:gh[pousr]_|github_pat_|hf_|glpat-)[A-Za-z0-9_-]{16,}/gu, "[removed]"],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/gu, "[removed]"],
  [/\bAKIA[0-9A-Z]{16}\b/gu, "[removed]"],
  [/\bAIza[\w-]{30,}/gu, "[removed]"],
  // A sign-in inside a web address.
  [/(?<=:\/\/)[^\s/:@"']+:[^\s/@"']+@/gu, ""],
  [/\b(?!git@)[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[A-Za-z]{2,}\b/gu, "[email removed]"],
  [/\b[\w-]+\.(?:local|internal|lan)\b(?![.(\w])/gu, "[host removed]"],
  [/(?<![\d.])(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}(?![\d.])/gu, "[host removed]"],
];

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
const words = (values: string[]): RegExp | null =>
  values.length ? new RegExp(`(?<![A-Za-z0-9])(?:${values.map(escape).join("|")})(?![A-Za-z0-9])`, "gu") : null;

function eachString(value: unknown, change: (text: string) => string): unknown {
  if (typeof value === "string") return change(value);
  if (Array.isArray(value)) return value.map((item) => eachString(item, change));
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [change(key), eachString(item, change)]));
  return value;
}

/** The report without local paths, account names, machine names, addresses or secrets, and how many were taken out. */
export function sanitizeReport(report: StudyReport, machine: Machine): { report: StudyReport; removed: number } {
  const raw = JSON.stringify(report);
  const repository = report.repository?.url ?? "";
  // The account names in every local path the report holds: a study may have run on another computer.
  const inPaths: string[] = [];
  eachString(report, (text) => {
    for (const match of text.matchAll(HOST_PATH)) inPaths.push(match[1] ?? match[2] ?? "");
    return text;
  });
  const named = (values: string[]): string[] =>
    [...new Set(values)].filter(
      (value) => value.length >= 3 && !ORDINARY.has(value.toLowerCase()) && !repository.includes(value) && raw.includes(value),
    );
  const names = words(named([...machine.usernames, ...inPaths]));
  const hosts = words(named(machine.hostnames));
  const paths = [...new Set(machine.paths)].filter((path) => path.length > 5).sort((a, b) => b.length - a.length);
  const secrets = [...new Set(machine.secrets)].filter((secret) => secret.length >= 8);
  let removed = 0;
  const clean = (text: string): string => {
    let value = text;
    for (const secret of secrets) value = value.replaceAll(secret, "[removed]");
    for (const [pattern, replacement] of PATTERNS) value = value.replace(pattern, replacement);
    value = value.replace(HOST_PATH, "[local path]");
    for (const path of paths) value = value.replaceAll(path, "[local path]");
    if (names) value = value.replace(names, "[name removed]");
    if (hosts) value = value.replace(hosts, "[host removed]");
    if (value !== text) removed += 1;
    return value;
  };
  return { report: eachString(report, clean) as StudyReport, removed };
}

// ---------------------------------------------------------------------------
// Adding and taking down

export type GalleryCandidate = { report: StudyReport; removed: number };

/** Checks a report file's text and cleans it. Nothing is written. */
export function prepareReport(
  fileName: string,
  text: string,
  machine: Machine,
  prove?: (report: StudyReport) => BlindingProofCheck[] | null,
): GalleryCandidate {
  if (/\.audit\.json$/iu.test(fileName)) throw new GalleryRefusal("this is the administrator's audit report, which is never published");
  let report: StudyReport;
  try {
    report = JSON.parse(text) as StudyReport;
  } catch {
    throw new GalleryRefusal("this file is not a JSON report");
  }
  assertShowable(report, prove?.(report) ?? null);
  const cleaned = sanitizeReport(report, machine);
  // Taking something out must not touch what the commitments cover, or readers could no longer check them.
  try {
    assertShowable(cleaned.report);
  } catch (error) {
    throw new GalleryRefusal(
      `a private detail sits inside the study's sealed record and cannot be removed without breaking its proof (${(error as Error).message})`,
    );
  }
  return cleaned;
}

export async function readIndex(dataDir: string): Promise<GalleryIndex> {
  const text = await readFile(join(dataDir, "index.json"), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  return text === null ? { schemaVersion: 1, studies: [] } : GalleryIndexSchema.parse(JSON.parse(text));
}

async function writeWhole(path: string, text: string): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, text);
  await rename(temporary, path);
}

const writeIndex = (dataDir: string, index: GalleryIndex): Promise<void> =>
  writeWhole(join(dataDir, "index.json"), `${JSON.stringify(GalleryIndexSchema.parse(index), null, 2)}\n`);

/** Lists a study in the gallery, or replaces its earlier copy. */
export async function addToGallery(dataDir: string, candidate: GalleryCandidate, credits: PaperCredits, now = new Date()): Promise<void> {
  const { report } = candidate;
  assertShowable(report);
  const paper = PaperCreditsSchema.parse(credits);
  const index = await readIndex(dataDir);
  const entry = { runId: report.runId, ...paper, verdict: report.study!.result.status, addedAt: now.toISOString() };
  await mkdir(dataDir, { recursive: true });
  // The report first: an index line without its report would break the site's build.
  await writeWhole(join(dataDir, `${report.runId}.json`), `${JSON.stringify(report)}\n`);
  await writeIndex(dataDir, { schemaVersion: 1, studies: [...index.studies.filter((item) => item.runId !== report.runId), entry] });
}

/** Takes a study down; false when it was not listed. */
export async function removeFromGallery(dataDir: string, runId: string): Promise<boolean> {
  if (!RUN_ID.test(runId)) throw new GalleryRefusal(`"${runId}" is not a run ID`);
  const index = await readIndex(dataDir);
  const studies = index.studies.filter((item) => item.runId !== runId);
  if (studies.length === index.studies.length) return false;
  await writeIndex(dataDir, { schemaVersion: 1, studies });
  await rm(join(dataDir, `${runId}.json`), { force: true });
  return true;
}
