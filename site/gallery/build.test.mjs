// The gallery's pages, built from twelve sample studies made out of one real report that is already in the repository.
//   node --test site/gallery/build.test.mjs
//   node site/gallery/build.test.mjs --preview=DIR   builds the sample gallery into DIR instead, to look at it
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { buildGallery, checkVerdicts, readStudies, VERDICTS } from "./build.mjs";

const source = readFileSync(
  fileURLToPath(new URL("../../acceptance/blinding/results/01-smoke-open-lab/reports/run_168baafd-ce3b-42d7-87bd-21504134a2cb.json", import.meta.url)),
  "utf8",
).replaceAll(/\/Users\/[^"\\]*/g, "[local path]");
const STATUSES = ["reproduced", "partially_reproduced", "not_reproduced", "inconclusive", "policy_blocked", "failed"];
const idOf = (i) => `run_sample-${String(i).padStart(4, "0")}`;

function sampleData(folder, change = () => {}) {
  mkdirSync(folder, { recursive: true });
  const studies = Array.from({ length: 12 }, (_, i) => {
    const report = JSON.parse(source);
    const status = STATUSES[i % STATUSES.length];
    report.runId = idOf(i);
    report.finishedAt = `2026-12-${String(i + 10)}T10:00:00.000Z`;
    report.study.result.status = status;
    report.study.provider.model = i % 3 ? "model-one" : "model-two";
    if (i % 6 > 2) report.study.result.observedValue = null;
    const entry = {
      runId: report.runId,
      title: `Sample paper ${i + 1} on <b>forests</b> & trees`,
      authors: ["Ada Example", "Zoë Sample"],
      year: 2010 + i,
      arxivId: null,
      verdict: status,
      addedAt: "2026-12-31T00:00:00.000Z",
    };
    change(i, report, entry);
    writeFileSync(join(folder, `${idOf(i)}.json`), JSON.stringify(report));
    return entry;
  });
  writeFileSync(join(folder, "index.json"), JSON.stringify({ schemaVersion: 1, studies }));
  return folder;
}

const preview = process.argv.find((item) => item.startsWith("--preview="))?.slice(10);
if (preview) {
  const data = sampleData(mkdtempSync(join(tmpdir(), "gallery-")));
  console.log(`${buildGallery({ dataDir: data, outDir: preview })} sample studies in ${preview}`);
  rmSync(data, { recursive: true });
} else {
  const temporary = (t) => {
    const folder = mkdtempSync(join(tmpdir(), "gallery-"));
    t.after(() => rmSync(folder, { recursive: true, force: true }));
    return folder;
  };

  test("lists every study and gives each its own page, report and verdict", (t) => {
    const folder = temporary(t);
    const outDir = join(folder, "out");
    assert.equal(buildGallery({ dataDir: sampleData(join(folder, "data")), outDir }), 12);
    const list = readFileSync(join(outDir, "index.html"), "utf8");
    assert.equal(list.match(/<li class="study"/g).length, 12);
    assert.ok(list.indexOf(idOf(11)) < list.indexOf(idOf(0)), "newest first");
    assert.ok(!list.includes("<b>forests</b>"), "a title is text, never markup");
    for (const status of STATUSES) assert.ok(list.includes(`data-verdict-choice="${status}"`) && list.includes(VERDICTS[status].means.slice(0, 30).replaceAll("'", "&#39;")));
    assert.match(list, /not a judgement of the authors/);
    assert.match(list, /issues\/new/);
    assert.ok(list.indexOf('id="wall"') > 0 && list.indexOf('id="wall"') < list.indexOf('id="studies"'), "the 3D wall is above the list");
    assert.ok(existsSync(join(outDir, "wall.js")));
    const page = readFileSync(join(outDir, idOf(2), "index.html"), "utf8");
    for (const heading of ["The claim", "The plan", "The official command", "The result", "The Reviewer's judgement", "Why this verdict"]) assert.ok(page.includes(`>${heading}</h2>`), heading);
    assert.match(page, /Page \d+/);
    assert.match(page, /href="https:\/\/github\.com\/[^"]+\/tree\/[a-f0-9]{40}"/);
    assert.equal(JSON.parse(readFileSync(join(outDir, idOf(2), "report.json"), "utf8")).runId, idOf(2));
  });

  test("stops when a verdict on a page is not the report's", (t) => {
    const folder = temporary(t);
    const outDir = join(folder, "out");
    const dataDir = sampleData(join(folder, "data"));
    buildGallery({ dataDir, outDir });
    const studies = readStudies(dataDir);
    for (const file of ["index.html", join(idOf(2), "index.html")]) {
      const path = join(outDir, file);
      const good = readFileSync(path, "utf8");
      writeFileSync(path, good.replace(/data-verdict="not_reproduced">Not reproduced/, 'data-verdict="not_reproduced">Reproduced'));
      assert.throws(() => checkVerdicts(outDir, studies), /but its report says not_reproduced/);
      writeFileSync(path, good);
    }
    checkVerdicts(outDir, studies);
  });

  test("refuses reports that do not belong in the gallery", (t) => {
    const folder = temporary(t);
    const refuses = (name, pattern, change) =>
      assert.throws(() => readStudies(sampleData(join(folder, name), (i, report, entry) => i === 4 && change(report, entry))), pattern);
    refuses("listed", /is listed as reproduced/, (_, entry) => (entry.verdict = "reproduced"));
    refuses("unrevealed", /never revealed/, (report) => (report.study.blinding.revealed = false));
    refuses("audit", /never revealed/, (report) => (report.study.blinding.sealedPayload = "{}"));
    refuses("proof", /fails its blinding proof/, (report) => (report.blindingProof[0].pass = false));
    refuses("seal", /does not match its seal/, (report) => (report.study.blinding.reveal.canonical += " "));
    refuses("path", /local path/, (report) => (report.failure = "/Users/someone/project"));
    const stray = sampleData(join(folder, "stray"));
    writeFileSync(join(stray, "run_x.audit.json"), "{}");
    assert.throws(() => readStudies(stray), /not in index\.json/);
  });

  test("a study that was taken down leaves nothing behind, and an empty gallery still builds", (t) => {
    const folder = temporary(t);
    const outDir = join(folder, "out");
    buildGallery({ dataDir: sampleData(join(folder, "data")), outDir });
    assert.equal(buildGallery({ dataDir: join(folder, "missing"), outDir }), 0);
    assert.ok(!existsSync(join(outDir, idOf(0))));
    const empty = readFileSync(join(outDir, "index.html"), "utf8");
    assert.match(empty, /No studies are shown here yet/);
    assert.ok(!empty.includes("wall.js"), "no wall without papers");
  });
}
