import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { buildRepositoryManifest, RepositoryIntakeError, type RepositoryReceipt } from "@dejaml/repository-intake";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { paperPdf } from "../stand-ins.js";
import { cachedChecker, checkRunnability, rankCandidates, type RunnabilityReport } from "./check.js";
import { assessSignals, type Finding, reportsNumbers, verdictOf } from "./signals.js";

const COMMIT = "a".repeat(40);
let work: string;
beforeEach(async () => {
  work = await mkdtemp(join(tmpdir(), "dejaml-runnability-"));
});
afterEach(async () => {
  await rm(work, { recursive: true, force: true });
});

/** A stand-in for the guarded clone: writes the given files into a managed checkout. */
function fakeAcquire(files: Record<string, string>, seen: string[] = []) {
  return async (input: { repositoryUrl: string; destinationRoot: string }): Promise<RepositoryReceipt> => {
    seen.push(input.repositoryUrl);
    await mkdir(input.destinationRoot, { recursive: true });
    const destination = await mkdtemp(join(input.destinationRoot, "dejaml-repo-"));
    for (const [path, content] of Object.entries(files)) {
      await mkdir(dirname(join(destination, path)), { recursive: true });
      await writeFile(join(destination, path), content);
    }
    const manifest = await buildRepositoryManifest(destination);
    return {
      schemaVersion: 1,
      repositoryUrl: input.repositoryUrl,
      commitSha: COMMIT,
      defaultBranch: "main",
      repositorySizeKb: 1,
      destination,
      acquiredAt: new Date().toISOString(),
      metadataSource: "unavailable",
      fileCount: manifest.entries.length,
      totalBytes: manifest.bytes,
      manifestSha256: manifest.sha256,
      manifest: manifest.entries,
    } as RepositoryReceipt;
  };
}

async function check(files: Record<string, string>, options: { repositoryUrl?: string; hosts?: string[]; pdf?: Uint8Array } = {}) {
  return checkRunnability(
    {
      fileName: "paper.pdf",
      data: options.pdf ?? (await paperPdf()),
      ...(options.repositoryUrl ? { repositoryUrl: options.repositoryUrl } : {}),
    },
    {
      workRoot: join(work, "checks"),
      datasetAllowedHosts: options.hosts ?? ["archive.ics.uci.edu"],
      labTimeoutSeconds: 900,
      acquire: fakeAcquire(files) as never,
    },
  );
}

const byId = (report: RunnabilityReport, id: Finding["id"]) => report.findings.find((item) => item.id === id);

describe("up-front runnability check", () => {
  it("rates a small scikit-learn repository with bundled data as likely to run, and removes the checkout", async () => {
    const report = await check({
      "requirements.txt": "scikit-learn==1.5.2\npandas==2.2.3\n",
      "train.py":
        "from sklearn.ensemble import RandomForestClassifier\nimport pandas as pd\nif __name__ == '__main__':\n    pd.read_csv('data/train.csv')\n",
      "data/train.csv": "a,b\n1,2\n",
    });
    expect(report.verdict).toBe("likely");
    expect(report.costUsd).toBe(0);
    expect(report.repository).toMatchObject({
      url: "https://github.com/mtesha/tdl-vs-ml-urbanlandcover",
      source: "paper",
      commitSha: COMMIT,
    });
    expect(report.signals?.runtime.bucket).toBe("minutes");
    expect(report.signals?.frameworks).toContain("scikit-learn");
    expect(byId(report, "dataset")?.status).toBe("ok");
    expect(await readdir(join(work, "checks"))).toEqual([]);
  });

  it("sees a result printed as a number, and none in a paper that shows results only in charts", () => {
    const says = (text: string) => reportsNumbers([{ text }]);
    expect(says("The model reaches an accuracy of 93.4 on the test set.")).toBe(true);
    expect(says("The coverage tells us that 96 . 4% of the sets contain the label.")).toBe(true);
    expect(says("k-means 0.5490 0.0065 0.0123 0.1689")).toBe(true);
    expect(says("Fold values 0.7859531772575251 0.6923076923076923 0.6337792642140468 Average")).toBe(true);
    expect(says("Figure 3 compares the models. All were trained with Adam, learning rate 0.001, for 20 epochs.")).toBe(false);
    expect(says("Learning by back-propagating errors. DOI 10.1038/323533a0")).toBe(false);
  });

  it("takes the repository the authors call their own over one they only cite more often", () => {
    const candidate = (name: string, pages: number[]) => ({
      repositoryUrl: `https://github.com/x/${name}`,
      owner: "x",
      name,
      occurrences: pages.map((pageNumber) => ({ pageNumber, rawUrl: name })),
    });
    const pages = ["We compare with github.com/x/baseline.", "Our code is available at\ngithub.com/x/ours."];
    const paper = { pages: pages.map((text, index) => ({ pageNumber: index + 1, text, charCount: text.length })) } as never;
    expect(rankCandidates(paper, [candidate("baseline", [1, 1]), candidate("ours", [2])]).map((item) => item.name)).toEqual([
      "ours",
      "baseline",
    ]);

    // The phrase can point at a footnote further down the page.
    const noted = [
      "Code for our experiments can be found on GitHub. 5 We test 12 measures. 5 https://github.com/x/ours 8",
      "See 6 https://github.com/x/baseline and 6 https://github.com/x/baseline",
    ];
    const footnotes = { pages: noted.map((text, index) => ({ pageNumber: index + 1, text, charCount: text.length })) } as never;
    expect(rankCandidates(footnotes, [candidate("baseline", [2, 2]), candidate("ours", [1])])[0]?.name).toBe("ours");
  });

  it("blocks R-only code", async () => {
    const report = await check({ "analysis.R": "library(randomForest)\n", DESCRIPTION: "Package: x\n" });
    expect(report.verdict).toBe("blocked");
    expect(byId(report, "language")).toMatchObject({ status: "block" });
    expect(report.summary).toMatch(/^Won't run here: .*no Python code/u);
  });

  it("blocks GPU programming libraries, but only warns about GPU builds of a framework the planner can swap", async () => {
    const cupy = await check({ "requirements.txt": "cupy-cuda12x==13.3.0\nnumpy\n", "train.py": "import cupy\n" });
    expect(cupy.verdict).toBe("blocked");
    expect(byId(cupy, "dependencies")).toMatchObject({ status: "block", evidence: ["requirements.txt"] });

    const tfGpu = await check({
      "requirements.txt": "tensorflow-gpu==1.12.0\n",
      "train.py": "import tensorflow\n",
      "data/a.csv": "x\n1\n",
    });
    expect(tfGpu.verdict).toBe("uncertain");
    expect(byId(tfGpu, "dependencies")?.detail).toMatch(/tensorflow-gpu==1\.12\.0.*CPU builds/u);
  });

  it("blocks a very large dataset used by the code, but only warns when the paper merely mentions it", async () => {
    const pdf = await paperPdf(true, undefined, " We train on ImageNet.");
    const loader = { "train.py": "from torchvision.datasets import ImageNet\nds = ImageNet('/data/imagenet')\n" };
    const used = await check(loader, { pdf });
    expect(used.verdict).toBe("blocked");
    expect(byId(used, "dataset")?.detail).toMatch(/ImageNet/u);

    // A library with a loader for it, in a paper that never uses the dataset, may still run.
    const cited = await paperPdf(true, undefined, " [1] ImageNet: A large-scale hierarchical image database.");
    for (const other of [undefined, cited]) {
      const optional = await check({ ...loader, "data/x.csv": "a\n1\n" }, other ? { pdf: other } : {});
      expect(byId(optional, "dataset")).toMatchObject({ status: "warn", evidence: ["data/x.csv", "train.py"] });
      expect(byId(optional, "dataset")?.detail).toMatch(/can also load ImageNet/u);
      expect(optional.verdict).toBe("uncertain");
    }

    const findings = assessSignals({
      pages: [{ pageNumber: 1, text: "Unlike prior work on ImageNet, we study tabular data." }],
      repo: {
        files: [
          { path: "main.py", bytes: 10 },
          { path: "data.csv", bytes: 5 },
        ],
        texts: new Map([["main.py", "import pandas\n"]]),
        dependencies: null,
      },
      datasetAllowedHosts: [],
      labTimeoutSeconds: 900,
    }).findings;
    expect(findings.find((item) => item.id === "dataset")?.status).toBe("warn");
    expect(verdictOf(findings)).toBe("uncertain");

    // A results or metadata JSON that names ImageNet is not code that trains on it.
    const mentioned = await check({
      "train.py": "import pandas\n",
      "meta/datasets.json": '{"name": "ImageNet"}\n',
      "data/x.csv": "a\n1\n",
    });
    expect(byId(mentioned, "dataset")?.status).not.toBe("block");

    // Saved predictions the repository ships in `data/imagenet/` are not the dataset; loading the dataset itself still blocks.
    const shipped = { "data/imagenet/model.json": "{}\n", "table.py": "for fn in glob(f'data/imagenet/*.json'):\n  pass\n" };
    expect(byId(await check(shipped), "dataset")?.status).not.toBe("block");
    const both = await check({ ...shipped, "train.py": "from torchvision.datasets import ImageNet\n" }, { pdf });
    expect(byId(both, "dataset")).toMatchObject({ status: "block", evidence: ["train.py"] });

    // ImageNet as the source of pretrained weights is not training on ImageNet.
    const pretrained = await check({ "train.py": "# backbone: ResNet-18 pretrained on ImageNet\nimport torch\n", "data/x.csv": "a\n1\n" });
    expect(byId(pretrained, "dataset")?.status).not.toBe("block");
    expect(pretrained.verdict).not.toBe("blocked");
  });

  it("warns about hard-coded CUDA, unreachable data hosts and long deep-learning runs without blocking", async () => {
    const report = await check(
      {
        "requirements.txt": "torch==2.3.0\n",
        "train.py":
          "import torch\nparser.add_argument('--device', default='cuda')\nEPOCHS = 300\n# data: https://www.kaggle.com/datasets/x/y and https://example.org/files/data.zip\n",
      },
      { hosts: [] },
    );
    expect(report.verdict).toBe("uncertain");
    expect(byId(report, "gpu")).toMatchObject({ status: "warn", evidence: ["train.py"] });
    expect(byId(report, "dataset")?.detail).toMatch(/example\.org.*DEJAML_DATASET_ALLOWED_HOSTS.*www\.kaggle\.com need a sign-in/su);
    expect(report.signals?.runtime).toEqual({ bucket: "hours", maxEpochs: 300 });
    expect(byId(report, "runtime")?.detail).toMatch(/15-minute command limit/u);
  });

  it("treats a dataset link on an allowed host as reachable", async () => {
    const report = await check({
      "run_experiment.py": "import pandas as pd\nURL = 'https://archive.ics.uci.edu/static/public/295/urban+land+cover.zip'\n",
      "requirements.txt": "pandas\n",
    });
    expect(byId(report, "dataset")).toMatchObject({ status: "ok" });
    expect(report.signals?.datasetHosts).toEqual(["archive.ics.uci.edu"]);
    expect(report.verdict).toBe("likely");
  });

  it("blocks a paper with no repository link and no repository given, without fetching anything", async () => {
    const seen: string[] = [];
    const report = await checkRunnability(
      { fileName: "paper.pdf", data: await paperPdf(false) },
      { workRoot: join(work, "checks"), datasetAllowedHosts: [], labTimeoutSeconds: 900, acquire: fakeAcquire({}, seen) as never },
    );
    expect(report.verdict).toBe("blocked");
    expect(byId(report, "repository")?.status).toBe("block");
    expect(seen).toEqual([]);
  });

  it("uses the repository named in the form over the paper's link", async () => {
    const seen: string[] = [];
    await checkRunnability(
      { fileName: "paper.pdf", data: await paperPdf(), repositoryUrl: "https://github.com/someone/other.git" },
      {
        workRoot: join(work, "checks"),
        datasetAllowedHosts: [],
        labTimeoutSeconds: 900,
        acquire: fakeAcquire({ "a.py": "" }, seen) as never,
      },
    );
    expect(seen).toEqual(["https://github.com/someone/other"]);
  });

  it("blocks an unreadable PDF and a private repository, but only warns when the fetch fails for a network reason", async () => {
    const bad = await check({}, { pdf: new TextEncoder().encode("not a pdf") });
    expect(bad.verdict).toBe("blocked");
    expect(byId(bad, "paper")?.status).toBe("block");

    const data = await paperPdf();
    const failing = (error: Error) =>
      checkRunnability(
        { fileName: "paper.pdf", data },
        {
          workRoot: join(work, "checks"),
          datasetAllowedHosts: [],
          labTimeoutSeconds: 900,
          acquire: (async () => {
            throw error;
          }) as never,
        },
      );
    const privateRepo = await failing(new RepositoryIntakeError("private repositories are not supported", "private_repository"));
    expect(privateRepo.verdict).toBe("blocked");
    const offline = await failing(new RepositoryIntakeError("git fetch timed out", "acquisition_failed"));
    expect(offline.verdict).toBe("uncertain");
    expect(byId(offline, "repository")?.detail).toMatch(/could not be fetched/u);
  });

  it("caches reports by paper and repository field, but not fetch failures", async () => {
    let calls = 0;
    const report = (repository: RunnabilityReport["repository"]): RunnabilityReport => ({
      schemaVersion: 1,
      verdict: "uncertain",
      summary: "",
      paper: null,
      repository,
      findings: [],
      signals: null,
      checkedAt: "",
      costUsd: 0,
    });
    const repo = { url: "https://github.com/a/b", commitSha: COMMIT, source: "paper" as const, fileCount: 1, totalBytes: 1 };
    const cached = cachedChecker(async (input) => {
      calls += 1;
      return report(input.repositoryUrl === "offline" ? null : repo);
    });
    const data = new Uint8Array([1, 2, 3]);
    await cached({ fileName: "p.pdf", data });
    await cached({ fileName: "p.pdf", data });
    expect(calls).toBe(1);
    await cached({ fileName: "p.pdf", data, repositoryUrl: "offline" });
    await cached({ fileName: "p.pdf", data, repositoryUrl: "offline" });
    expect(calls).toBe(3);
  });
});
