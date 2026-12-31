import { access, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { readAbstractCredits } from "./arxiv.js";
import { addToGallery, type Machine, prepareReport, readIndex, removeFromGallery, sanitizeReport } from "./gallery-export.js";
import type { StudyReport } from "./pipeline.js";

const REPORTS = fileURLToPath(new URL("../../../acceptance/blinding/results/01-smoke-open-lab/reports/", import.meta.url));
const read = (runId: string): Promise<string> => readFile(join(REPORTS, `${runId}.json`), "utf8");
/** A real blind study, and a real one that a rule blocked before the reveal. */
const GOOD = "run_168baafd-ce3b-42d7-87bd-21504134a2cb";
const UNREVEALED = "run_482ba41f-aa8f-4fa9-b7c4-e88d475e2623";
const DECOY = "run_03243ddf-ff8c-443c-a73a-e00d0fa532e9";
const SECRET = "correct-horse-battery-staple";
const machine: Machine = {
  usernames: ["jdoe42"],
  hostnames: ["jdoes-laptop"],
  paths: ["/srv/private/dejaml"],
  secrets: [SECRET],
};
const credits = { title: "A paper", authors: ["Ada Example"], year: 2013, arxivId: null };

let good: string;
let folder: string;
beforeAll(async () => {
  good = await read(GOOD);
  folder = await mkdtemp(join(tmpdir(), "gallery-export-"));
});
afterAll(() => rm(folder, { recursive: true, force: true }));

const changed = (change: (report: StudyReport) => void): string => {
  const report = JSON.parse(good) as StudyReport;
  change(report);
  return JSON.stringify(report);
};
const refusal =
  (text: string, name = `${GOOD}.json`) =>
  () =>
    prepareReport(name, text, machine);

describe("which reports may be shown", () => {
  it("refuses the audit report by its name and by what it holds", () => {
    expect(refusal(good, `${GOOD}.audit.json`)).toThrow(/audit report/u);
    expect(refusal(changed((report) => (report.study!.blinding.sealedPayload = "{}")))).toThrow(/audit report/u);
  });

  it("refuses a study whose number was never revealed, and one whose agents were shown a number", async () => {
    expect(refusal(await read(UNREVEALED))).toThrow(/never revealed/u);
    expect(refusal(await read(DECOY))).toThrow(/research run/u);
  });

  it("refuses a report whose blinding proof fails, is missing, or fails when checked again", () => {
    expect(refusal(changed((report) => (report.blindingProof![3]!.pass = false)))).toThrow(/blinding proof fails/u);
    expect(refusal(changed((report) => delete report.blindingProof))).toThrow(/no blinding proof/u);
    expect(() => prepareReport("x.json", good, machine, () => [{ name: "sealed first", pass: false, info: "" }])).toThrow(/sealed first/u);
  });

  it("refuses a report that was edited after the study, though its proof list still passes", () => {
    expect(refusal(changed((report) => (report.study!.result.status = "reproduced")))).toThrow(/verdict is not the one/u);
    expect(refusal(changed((report) => (report.study!.result.paperValue = 79.9)))).toThrow(/does not follow/u);
    expect(refusal(changed((report) => (report.study!.blinding.reveal!.canonical += " ")))).toThrow(/commitment/u);
    expect(refusal("not json")).toThrow(/not a JSON report/u);
  });
});

describe("what is taken out", () => {
  const dirty = (text: string): string =>
    JSON.stringify(sanitizeReport({ ...(JSON.parse(good) as StudyReport), failure: text }, machine).report.failure);

  it("leaves no path, account name, machine name, address or secret in the file", () => {
    expect(good).toContain("/Users/");
    const text = changed((report) => {
      report.failure = [
        "/Users/someone1/Desktop/03 Projects & Code/dejaml/run.py failed for someone1",
        "/home/jdoe42/data, C:\\Users\\jdoe42\\data and /srv/private/dejaml/artifacts",
        "on jdoes-laptop (Studio-Mac.local, 192.168.1.20)",
        `DEJAML_ANTHROPIC_API_KEY=${SECRET} OTHER_TOKEN=abc123def456ghi7`,
        "https://jdoe42:hunter2pass@example.org/x mailto someone@example.org",
      ].join("\n");
      report.events[0]!.publicPayload = { "/Users/someone1/key": "ghp_abcdefghijklmnopqrstuvwx" };
    });
    const { report, removed } = prepareReport(`${GOOD}.json`, text, machine);
    const out = JSON.stringify(report);
    expect(removed).toBeGreaterThan(2);
    expect(out).not.toMatch(
      /\/Users\/|\/home\/|C:\\+Users|\/srv\/private|Projects & Code|someone|jdoe|Studio-Mac|192\.168|hunter2|abc123def|ghp_|battery/u,
    );
  });

  it("keeps lab paths, versions, code and web addresses", () => {
    for (const text of [
      "/workspace/case/work/repo/run.py",
      "numpy 10.3.0 and tokens: 4096",
      "token = tokenizer.next_token(x1)",
      "https://example.org/home/page and git@github.com:a/b.git",
      "python -m pkg.internals",
    ])
      expect(dirty(text)).toBe(JSON.stringify(text));
  });
});

describe("listing", () => {
  it("writes the report and its index line, replaces an earlier copy, and takes it down", async () => {
    const data = join(folder, "data");
    const candidate = prepareReport(`${GOOD}.json`, good, machine);
    await addToGallery(data, candidate, credits);
    await addToGallery(data, candidate, { ...credits, title: "A better title" });
    expect((await readIndex(data)).studies).toMatchObject([{ runId: GOOD, title: "A better title", verdict: "not_reproduced" }]);
    expect((await readdir(data)).sort()).toEqual(["index.json", `${GOOD}.json`]);
    await expect(addToGallery(data, candidate, { ...credits, authors: [] })).rejects.toThrow();
    expect(await removeFromGallery(data, GOOD)).toBe(true);
    expect(await removeFromGallery(data, GOOD)).toBe(false);
    await expect(removeFromGallery(data, "../index")).rejects.toThrow(/not a run ID/u);
    await expect(access(join(data, `${GOOD}.json`))).rejects.toThrow();
  });

  it("reads authors and year from an arXiv abstract page", () => {
    const html = `<meta name="citation_author" content="Chouraqui, Gabriella" /><meta name="citation_author" content="O&#39;Neil, A." /><meta name="citation_date" content="2022/06/23" />`;
    expect(readAbstractCredits(html)).toEqual({ authors: ["Gabriella Chouraqui", "A. O'Neil"], year: 2022 });
  });
});
