// Builds the public gallery from the studies in data/ (put there by `npm run gallery:export -w @dejaml/api`).
//   gallery/index.html          every study, with filters and a search
//   gallery/<runId>/index.html  one study, at a permanent address
//   gallery/<runId>/report.json its public report, as exported
// site/build.mjs runs it; it needs no install, network or server. The build stops when a report does not belong here
// or when a verdict on a page is not the one in its report.
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL("./", import.meta.url));
const REPO = "https://github.com/AayushBhat07/dejaml";

/** Each verdict's label and what it means, in the order the page explains them. */
export const VERDICTS = {
  reproduced: {
    label: "Reproduced",
    means: "The authors' code ran as planned and the number landed within the allowed distance of the paper's.",
  },
  partially_reproduced: {
    label: "Partially reproduced",
    means:
      "The number landed within the allowed distance, but something differed from the paper: a small wrapper, other package versions, a repaired file. The study's page lists what.",
  },
  not_reproduced: {
    label: "Not reproduced",
    means:
      "A valid run gave a number outside the allowed distance. This is a finding about one claim in one setup. It is not a judgement of the authors, and it does not say the paper is wrong.",
  },
  inconclusive: {
    label: "Inconclusive",
    means: "The study could not tell: nothing valid was measured, or the run was not close enough to the paper's experiment to compare.",
  },
  policy_blocked: {
    label: "Policy blocked",
    means: "The plan broke one of DéjàML's safety or fairness rules, so it was never run.",
  },
  failed: { label: "Failed", means: "The run broke before it could finish. This says nothing about the paper's claim." },
  cancelled: { label: "Cancelled", means: "Someone stopped the study before it finished." },
};

const esc = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const num = (value) => (typeof value === "number" && Number.isFinite(value) ? value : null);
const show = (value) => String(Number(value.toPrecision(5)));
const sentence = (text) => {
  const trimmed = String(text ?? "").trim();
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
};
const day = (iso) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
const time = (ms) => {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return "under a minute";
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
};
const authorsOf = (authors) => (authors.length > 4 ? `${authors.slice(0, 3).join(", ")} and ${authors.length - 3} others` : authors.join(", "));

/** Reads the index and its reports; throws on anything that must not be shown. */
export function readStudies(dataDir) {
  const file = join(dataDir, "index.json");
  const index = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { schemaVersion: 1, studies: [] };
  const listed = new Set(index.studies.map((entry) => entry.runId));
  for (const name of existsSync(dataDir) ? readdirSync(dataDir) : []) {
    if (name !== "index.json" && !listed.has(name.replace(/\.json$/, ""))) throw new Error(`gallery: ${name} is not in index.json`);
  }
  if (listed.size !== index.studies.length) throw new Error("gallery: a study is listed twice");
  return index.studies
    .map((entry) => {
      const refuse = (why) => {
        throw new Error(`gallery: ${entry.runId} ${why}`);
      };
      if (!/^run_[A-Za-z0-9-]{8,64}$/.test(entry.runId)) refuse("is not a run ID");
      const raw = readFileSync(join(dataDir, `${entry.runId}.json`), "utf8");
      const report = JSON.parse(raw);
      // arXiv titles are typed in TeX, where a dash is two hyphens.
      entry.title = entry.title.replace(/\s+-{2,3}\s+/g, " – ");
      const { blinding, result } = report.study ?? refuse("has no study in its report");
      if (report.runId !== entry.runId) refuse("holds another study's report");
      if (blinding.sealedPayload || !blinding.revealed || !blinding.reveal) refuse("was never revealed");
      if (createHash("sha256").update(blinding.reveal.canonical).digest("hex") !== blinding.commitment) refuse("does not match its seal");
      if (!report.blindingProof?.length || report.blindingProof.some((check) => !check.pass)) refuse("fails its blinding proof");
      if (/(?<![\w.-])\/(?:Users|home)\/\w/.test(raw)) refuse("still holds a local path");
      if (!VERDICTS[result.status]) refuse(`has an unknown verdict, ${result.status}`);
      if (entry.verdict !== result.status) refuse(`is listed as ${entry.verdict}, but its report says ${result.status}`);
      return { entry, report, raw };
    })
    .sort((a, b) => b.report.finishedAt.localeCompare(a.report.finishedAt));
}

/** What both pages show about a study, read from its report. */
function factsOf({ entry, report }) {
  const { study } = report;
  const { result, contract } = study;
  const percent = /percent|%/i.test(contract?.metric?.unit ?? "");
  const paper = num(result.paperValue);
  const measured = num(result.observedValue);
  const comparison = study.blinding.comparison;
  return {
    entry,
    report,
    study,
    contract,
    verdict: result.status,
    label: VERDICTS[result.status].label,
    paper,
    measured,
    bound: num(comparison?.bound) ?? num(result.tolerance),
    within: comparison?.withinTolerance ?? null,
    value: (value) => `${show(value)}${percent ? "%" : ""}`,
    claim: [sentence(contract?.metric?.name), contract?.dataset?.name].filter(Boolean).join(" on "),
    model: study.provider.model,
    took: num(study.timing?.wallMs),
    cost: num(study.usage?.costUsd),
  };
}

const badge = (f) => `<span class="badge ${f.verdict}" data-verdict="${f.verdict}">${esc(f.label)}</span>`;

/** The paper's number, ours, the difference and the limit. The difference is red when it is past the limit. */
function numbers(f) {
  const cell = (name, value, exact, look = "") => `<div${look}><dt>${name}</dt><dd${exact === null ? "" : ` title="${exact}"`}>${value}</dd></div>`;
  const cells = [
    cell("Paper", f.paper === null ? "Not given" : f.value(f.paper), f.paper),
    cell("Ours", f.measured === null ? "None" : f.value(f.measured), f.measured),
  ];
  if (f.paper !== null && f.measured !== null) {
    const gap = f.measured - f.paper;
    const size = Number(Math.abs(gap).toPrecision(3));
    cells.push(cell("Difference", Math.abs(gap) < 1e-9 ? "0" : `${gap < 0 ? "−" : "+"}${size}`, gap, f.within === false ? ' class="over"' : ""));
    if (f.bound !== null) cells.push(cell("Limit", `±${Number(f.bound.toPrecision(4))}`, f.bound));
  }
  return `<dl class="nums">${cells.join("")}</dl>`;
}

function page({ title, description, up, body, script = "" }) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}">
<meta name="color-scheme" content="light">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Newsreader:ital,opsz,wght@0,6..72,400..600;1,6..72,400..600&amp;family=Schibsted+Grotesk:wght@400..700&amp;family=JetBrains+Mono:wght@400;500;600&amp;display=swap">
<link rel="stylesheet" href="${up}style.css">
</head>
<body>
<a class="skip" href="#main">Skip to the content</a>
<header class="topbar"><a class="word" href="${up}../" aria-label="DéjàML, home"><i>Déjà</i><b>ML</b></a><nav aria-label="Site"><ul class="navlist"><li><a href="${up}../">How it works</a></li><li><a href="${up}"${up === "./" ? ' aria-current="page"' : ""}>Gallery</a></li><li><a href="${REPO}">GitHub ↗</a></li></ul></nav></header>
<main id="main">
${body}
</main>
${script}</body>
</html>
`;
}

const takedown = (runId) =>
  `${REPO}/issues/new?title=${encodeURIComponent(runId ? `Gallery: about study ${runId}` : "Gallery: about a study")}`;
const contact = (runId) => `<section class="note" aria-labelledby="h-contact">
<h2 id="h-contact">Is this your paper?</h2>
<p>If something here is wrong, or you want a study of your paper taken down, <a href="${esc(takedown(runId))}">open an issue on GitHub</a> with the study's link. We'll correct it or take it down.</p>
</section>`;

function row(f) {
  const { entry } = f;
  const facts = [f.model, day(f.report.finishedAt), f.took === null ? null : time(f.took), f.cost === null ? null : `$${f.cost.toFixed(2)}`];
  return `<li class="study" data-run="${esc(entry.runId)}" data-verdict-filter="${f.verdict}" data-model="${esc(f.model)}" data-text="${esc(`${entry.title} ${entry.authors.join(" ")}`.toLowerCase())}">
<div class="what">${badge(f)}
<h2><a href="${esc(entry.runId)}/">${esc(entry.title)}</a></h2>
<p class="by">${esc(authorsOf(entry.authors))}, ${entry.year}</p>
<p class="claim">${esc(f.claim)}</p></div>
${numbers(f)}
<p class="facts">${facts
    .filter(Boolean)
    .map((fact) => `<span>${esc(fact)}</span>`)
    .join("")}</p>
</li>`;
}

/** The 3D wall above the list. wall.js fills it from the list's own rows, and takes it away where 3D cannot run. */
const WALL = `<section class="wall" id="wall" aria-label="Gallery wall">
<canvas id="stage" tabindex="0" role="img" aria-label="The papers in frames on a wall. The left and right arrow keys move along it. The same papers are in the list below."></canvas>
<div class="plate"><div aria-live="polite"><span class="badge" id="wall-badge"></span>
<h2 id="wall-title"></h2>
<p id="wall-claim"></p>
<dl class="nums" id="wall-nums"></dl></div>
<div class="walk"><button type="button" id="wall-prev" aria-label="Previous paper">←</button><button type="button" id="wall-next" aria-label="Next paper">→</button><span id="wall-count"></span><a class="button" id="wall-open" href="#studies">Open study</a></div></div>
</section>
<script>if (!window.WebGL2RenderingContext) document.getElementById("wall").remove();</script>
<noscript><style>main > .wall { display: none; }</style></noscript>`;
const WALL_SCRIPTS = `<script type="importmap">{ "imports": { "three": "https://cdn.jsdelivr.net/npm/three@0.169.0/build/three.module.min.js" } }</script>
<script type="module" src="wall.js" onerror="document.getElementById('wall')?.remove()"></script>
`;

function listPage(all) {
  const count = (verdict) => all.filter((f) => f.verdict === verdict).length;
  const models = [...new Set(all.map((f) => f.model))].sort();
  const chip = (value, label, n) =>
    `<button type="button" data-verdict-choice="${value}" aria-pressed="${value === ""}">${esc(label)} <span>${n}</span></button>`;
  const controls = `<form class="controls" id="controls" hidden>
<label>Search<input type="search" id="q" autocomplete="off" placeholder="Title or author"></label>
<label>Model<select id="model"><option value="">All models</option>${models.map((model) => `<option>${esc(model)}</option>`).join("")}</select></label>
<div class="chips" role="group" aria-label="Verdict">${chip("", "All", all.length)}${Object.entries(VERDICTS)
    .filter(([key]) => count(key))
    .map(([key, { label }]) => chip(key, label, count(key)))
    .join("")}</div>
</form>
<p class="count" id="count" role="status" hidden></p>`;
  const list = all.length
    ? `${controls}\n<ol class="studies" id="studies">\n${all.map(row).join("\n")}\n</ol>
<p class="none" id="none" hidden>No study matches. <button type="button" id="clear">Clear the filters</button></p>`
    : `<p class="none">No studies are shown here yet.</p>`;
  const guide = `<section class="note" id="how-to-read" aria-labelledby="h-read">
<h2 id="h-read">How to read this</h2>
<p>Each study takes one number from one paper, runs the authors' code on an ordinary computer without a graphics card, and compares. The agents that ran it did not see the paper's number until their own measurement was locked.</p>
<dl class="verdicts">${Object.entries(VERDICTS)
    .filter(([key]) => key !== "cancelled" || count(key))
    .map(([key, { label, means }]) => `<div><dt><span class="badge ${key}">${esc(label)}</span></dt><dd>${esc(means)}</dd></div>`)
    .join("")}</dl>
<p>The limit is how far off our number may be and still count as a match. It is set before the run, and it widens only when repeat runs disagree with each other.</p>
</section>`;
  return page({
    title: "Gallery of checked papers · DéjàML",
    description: "Machine-learning papers DéjàML has rerun: the claim, the paper's number, the measured number and the verdict.",
    up: "./",
    body: `<div class="intro"><h1>Papers we ran again</h1>
<p>One claim from each paper, rerun from the authors' own code. Open a study to see the plan, the command, the result and how it was judged. <a href="#how-to-read">How to read the verdicts</a></p></div>
${all.length ? WALL : ""}
${list}
${guide}
${contact(null)}`,
    script: all.length ? `<script src="gallery.js" defer></script>\n${WALL_SCRIPTS}` : "",
  });
}

const facts = (pairs) =>
  `<dl class="table">${pairs
    .filter(([, value]) => value)
    .map(([name, value]) => `<div><dt>${esc(name)}</dt><dd>${value}</dd></div>`)
    .join("")}</dl>`;
const bullets = (items) => (items.length ? `<ul>${items.map((item) => `<li>${esc(sentence(item))}</li>`).join("")}</ul>` : "");
const section = (id, title, body) => (body ? `<section aria-labelledby="h-${id}"><h2 id="h-${id}">${title}</h2>\n${body}</section>` : "");
const checks = (items) =>
  `<ul class="checks">${items.map((item) => `<li class="${item.ok ? "yes" : "no"}"><b>${esc(sentence(item.name))}</b><span class="sr">${item.ok ? ": yes." : ": no."}</span>${item.info ? `<p>${esc(item.info)}</p>` : ""}</li>`).join("")}</ul>`;

/** A repository link only when it is a plain GitHub address with a full commit. */
function codeLink(repository) {
  if (!repository) return null;
  const { url, commitSha } = repository;
  if (!/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/.test(url) || !/^[a-f0-9]{40}$/.test(commitSha)) return `${esc(url)} at ${esc(commitSha)}`;
  return `<a href="${esc(url)}">${esc(url.replace("https://github.com/", ""))}</a> at commit <a href="${esc(url.replace(/\.git$/, ""))}/tree/${commitSha}"><code>${commitSha.slice(0, 10)}</code></a>`;
}

function studyPage(f) {
  const { entry, report, study, contract } = f;
  const reference = contract?.paperReference;
  const plan = study.board.findLast((item) => item.kind === "plan")?.payload ?? null;
  const command = contract?.command ?? report.plan?.command ?? null;
  const quote = (part) => (/^[\w@%+=:,./-]+$/.test(part) ? part : `'${part.replaceAll("'", `'\\''`)}'`);
  const runs = (study.result.observedValues ?? []).map(f.value);
  const official = study.engineers.find((item) => item.official)?.official ?? null;
  const workshop = study.workshop?.outcome === "frozen" ? study.workshop : null;
  const reviews = study.engineers.filter((item) => item.review);
  const paperLink = entry.arxivId ? `<a href="https://arxiv.org/abs/${esc(entry.arxivId)}">arXiv ${esc(entry.arxivId)}</a>` : null;
  const body = `<p class="back"><a href="../">All studies</a></p>
<div class="intro">${badge(f)}
<h1>${esc(entry.title)}</h1>
<p class="by">${esc(entry.authors.join(", "))}, ${entry.year}${paperLink ? ` · ${paperLink}` : ""}</p></div>
<div class="outcome">${numbers(f)}${f.measured === null ? `<p>${esc(VERDICTS[f.verdict].means)}</p>` : ""}</div>
${f.verdict === "not_reproduced" ? `<p class="aside">${esc(VERDICTS.not_reproduced.means)} Released code, data or package versions may differ from what the authors used.</p>` : ""}
${section(
  "claim",
  "The claim",
  facts([
    ["Metric", esc(sentence(contract?.metric?.name))],
    ["Method", esc(contract?.method)],
    ["Dataset", esc(contract?.dataset?.name)],
    ["Split", esc(contract?.split)],
    ["Where in the paper", reference ? esc(`Page ${reference.page}${reference.location ? `, ${reference.location}` : ""}`) : null],
    ["Quoted text", reference?.excerpt ? `<q>${esc(reference.excerpt)}</q>` : null],
    ["Code", codeLink(report.repository)],
  ]),
)}
${section(
  "plan",
  "The plan",
  `${plan?.summary ? `<p>${esc(plan.summary)}</p>` : ""}${
    study.adapter ? `<h3>Wrapper around the authors' code</h3><p>${esc(study.adapter.why)}</p>${bullets(study.adapter.differences ?? [])}` : ""
  }${
    workshop
      ? `<h3>Repairs before the run</h3><p>${workshop.files?.length ? `These files were changed to make the code run: ${workshop.files.map((file) => `<code>${esc(typeof file === "string" ? file : file.path)}</code>`).join(", ")}. The full change is in the report.` : "None of the authors' files were changed. Data and packages were prepared online first, then the run itself had no internet."}</p>`
      : ""
  }`,
)}
${section(
  "command",
  "The official command",
  command ? `<pre tabindex="0"><code>${esc(command.argv.map(quote).join(" "))}</code></pre><p class="small">Run in <code>${esc(command.cwd)}</code>, in a sealed container with no internet.</p>` : "",
)}
${section(
  "result",
  "The result",
  facts([
    ["Paper", f.paper === null ? null : esc(f.value(f.paper))],
    ["Measured", f.measured === null ? "Nothing that could be compared" : esc(f.value(f.measured))],
    [runs.length > 1 ? `All ${runs.length} runs` : "", runs.length > 1 ? esc(runs.join(", ")) : null],
    ["Allowed distance", f.bound === null ? null : esc(show(f.bound))],
    ["Run time", official ? esc(official.durationMs < 60_000 ? `${Math.max(1, Math.round(official.durationMs / 1000))} s` : time(official.durationMs)) : null],
    ["Whole study", f.took === null ? null : esc(time(f.took))],
    ["Cost", f.cost === null ? "Not recorded" : esc(`$${f.cost.toFixed(2)}`)],
    ["Model", `<code>${esc(f.model)}</code>`],
    ["Date", `<time datetime="${esc(report.finishedAt)}">${day(report.finishedAt)}</time>`],
  ]),
)}
${section(
  "review",
  "The Reviewer's judgement",
  reviews.length
    ? `<p class="small">The Reviewer judged the run before the paper's number was revealed.</p>${reviews
        .map(
          ({ review }) =>
            `<p><b>${esc(sentence(String(review.equivalence).replaceAll("_", " ")))}.</b> ${esc(review.summary)}</p>${checks(
              (review.checks ?? []).map((item) => ({ name: item.name, ok: item.passed, info: item.explanation })),
            )}`,
        )
        .join("")}`
    : "",
)}
${section("reasons", "Why this verdict", bullets(study.result.reasons ?? []))}
<section aria-labelledby="h-proof"><details><summary><h2 id="h-proof">Was the study really blind?</h2></summary>
<p>These checks were made from the study's stored records after it finished. All of them passed.</p>
${checks(report.blindingProof.map((item) => ({ name: item.name, ok: item.pass })))}</details></section>
<p class="download"><a class="button" href="report.json" download="dejaml-${esc(entry.runId)}.json">Download the full report (JSON)</a><span>Local paths and private details of the computer it ran on are taken out.</span></p>
${contact(entry.runId)}`;
  return page({
    title: `${entry.title} · DéjàML`,
    description: `${f.label}: ${f.claim}. Paper ${f.paper ?? "not given"}, measured ${f.measured ?? "nothing"}.`,
    up: "../",
    body,
  });
}

/** Reads the finished pages back: every verdict a visitor sees must be the one in that study's report. */
export function checkVerdicts(outDir, studies) {
  const list = readFileSync(join(outDir, "index.html"), "utf8");
  const shown = (html, where) => {
    const found = [...html.matchAll(/<span class="badge (\w+)" data-verdict="(\w+)">([^<]*)<\/span>/g)];
    if (found.length !== 1) throw new Error(`gallery: ${where} shows ${found.length} verdicts instead of one`);
    return found[0];
  };
  const rows = new Map([...list.matchAll(/<li class="study" data-run="([^"]+)"[\s\S]*?<\/li>/g)].map((match) => [match[1], match[0]]));
  if (rows.size !== studies.length) throw new Error(`gallery: the list shows ${rows.size} of ${studies.length} studies`);
  for (const { entry } of studies) {
    const folder = join(outDir, entry.runId);
    const { status } = JSON.parse(readFileSync(join(folder, "report.json"), "utf8")).study.result;
    for (const [where, html] of [
      ["the list", rows.get(entry.runId) ?? ""],
      ["its page", readFileSync(join(folder, "index.html"), "utf8")],
    ]) {
      const [, look, verdict, label] = shown(html, `${entry.runId} on ${where}`);
      if (verdict !== status || look !== status || label !== esc(VERDICTS[status].label))
        throw new Error(`gallery: ${entry.runId} reads "${label}" on ${where}, but its report says ${status}`);
    }
  }
}

/** Builds the gallery and returns how many studies it shows. */
export function buildGallery({ dataDir = join(here, "data"), outDir }) {
  const studies = readStudies(dataDir);
  const all = studies.map(factsOf);
  // A study that was taken down must not survive in an earlier build's folder.
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  for (const name of ["style.css", "gallery.js", "wall.js"]) copyFileSync(join(here, name), join(outDir, name));
  writeFileSync(join(outDir, "index.html"), listPage(all));
  all.forEach((f, i) => {
    const folder = join(outDir, f.entry.runId);
    mkdirSync(folder);
    writeFileSync(join(folder, "index.html"), studyPage(f));
    writeFileSync(join(folder, "report.json"), studies[i].raw);
  });
  checkVerdicts(outDir, studies);
  return all.length;
}
