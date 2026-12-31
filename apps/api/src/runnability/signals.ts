import { hostMatchesAllowlist } from "@dejaml/net-guard";
import { findAcceleratorRequirements, type DependencyDiscovery } from "@dejaml/prep";

/**
 * Up-front runnability check: cheap, static signals from the paper text and the
 * pinned repository, computed before any model is called or any lab is built.
 * It never runs repository code and never downloads a dataset.
 *
 * Only hard failures say a paper won't run (the New Study page and the server
 * refuse those): no usable paper text, no repository, no Python code, GPU-only
 * packages that the CPU-only policy refuses, or a very large dataset named in
 * the code. Everything softer is a warning, because the study's own gates
 * (claim choice, policy review, plan review) still decide later.
 */

export type FindingStatus = "ok" | "warn" | "block";
export type Verdict = "likely" | "uncertain" | "blocked";
export type RuntimeBucket = "minutes" | "under_an_hour" | "hours" | "unknown";

export type Finding = {
  id: "paper" | "repository" | "language" | "dependencies" | "gpu" | "dataset" | "entrypoint" | "runtime";
  label: string;
  status: FindingStatus;
  detail: string;
  /** Where the signal came from: "page 4", "requirements.txt", "train.py". At most a few. */
  evidence: string[];
};

export type RepoFile = { path: string; bytes: number };

export type RepoSnapshot = {
  files: RepoFile[];
  /** Text of files worth scanning, by path (already size-capped by the caller). */
  texts: ReadonlyMap<string, string>;
  dependencies: DependencyDiscovery | null;
};

export type RunnabilitySignals = {
  languages: { name: string; files: number }[];
  frameworks: string[];
  runtime: { bucket: RuntimeBucket; maxEpochs: number | null };
  datasetHosts: string[];
};

const LANGUAGE_BY_EXTENSION: Record<string, string> = {
  ".py": "Python",
  ".ipynb": "Python notebook",
  ".r": "R",
  ".rmd": "R",
  ".jl": "Julia",
  ".m": "MATLAB",
  ".cpp": "C/C++",
  ".cc": "C/C++",
  ".c": "C/C++",
  ".cu": "CUDA",
  ".java": "Java",
  ".scala": "Scala",
  ".lua": "Lua",
  ".rs": "Rust",
  ".go": "Go",
};

const DATA_EXTENSIONS = /\.(csv|tsv|arff|npz|npy|parquet|feather|h5|hdf5|pkl|pickle|mat|ts|libsvm|data|xlsx?)$/iu;

/** Very large datasets that no CPU lab here can fetch or train on. */
const HEAVY_DATASETS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bimage[- ]?net(?!te)\b|\bilsvrc/iu, "ImageNet"],
  [/\bms[- ]?coco\b|\bcoco[_ -]?(dataset|20(14|17)|detection|captions)\b|pycocotools/iu, "MS COCO"],
  [/\bkinetics[- _]?(400|600|700)\b/iu, "Kinetics"],
  [/\blaion[- _]?(400m|2b|5b|aesthetics)?\b/iu, "LAION"],
  [/\bopenwebtext\b/iu, "OpenWebText"],
  [/\bthe pile\b/iu, "The Pile"],
  [/\bcommon ?crawl\b/iu, "Common Crawl"],
  [/\bcityscapes\b/iu, "Cityscapes"],
  [/\byoutube-?8m\b/iu, "YouTube-8M"],
  [/\bplaces365\b/iu, "Places365"],
];

/** Titles in nearly every bibliography; citing them is not using the dataset. */
const HEAVY_TITLES = /image ?net classification with deep|image ?net: a large[- ]scale|image ?net large scale visual recognition/giu;

const CLASSIC_FRAMEWORKS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^(scikit-learn|sklearn)$/u, "scikit-learn"],
  [/^xgboost$/u, "XGBoost"],
  [/^lightgbm$/u, "LightGBM"],
  [/^catboost$/u, "CatBoost"],
  [/^(sktime|aeon|tslearn|pyts)$/u, "time-series ML"],
  [/^statsmodels$/u, "statsmodels"],
];

const DEEP_FRAMEWORKS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^torch$/u, "PyTorch"],
  [/^(tensorflow|tensorflow-cpu|keras|tf-keras)$/u, "TensorFlow/Keras"],
  [/^(jax|jaxlib|flax)$/u, "JAX"],
  [/^(pytorch-lightning|lightning)$/u, "PyTorch Lightning"],
  [/^transformers$/u, "Hugging Face Transformers"],
];

const IMPORT_NAMES: Record<string, string> = {
  sklearn: "scikit-learn",
  xgboost: "xgboost",
  lightgbm: "lightgbm",
  catboost: "catboost",
  sktime: "sktime",
  aeon: "aeon",
  tslearn: "tslearn",
  statsmodels: "statsmodels",
  torch: "torch",
  tensorflow: "tensorflow",
  keras: "keras",
  jax: "jax",
  flax: "flax",
  pytorch_lightning: "pytorch-lightning",
  lightning: "lightning",
  transformers: "transformers",
};

/** Hosts that commonly serve research datasets (for spotting dataset links, not for allowing them). */
const DATA_HOSTS =
  /(^|\.)(archive\.ics\.uci\.edu|zenodo\.org|figshare\.com|kaggle\.com|huggingface\.co|openml\.org|physionet\.org|timeseriesclassification\.com|drive\.google\.com|dropbox\.com|amazonaws\.com|storage\.googleapis\.com|osf\.io|dataverse\.harvard\.edu|cs\.ucr\.edu)$/iu;
const DATA_PATH = /\.(zip|csv|tsv|gz|tgz|tar|bz2|xz|arff|npz|parquet|h5|mat|7z)(\?|$)/iu;
/** Hosts that need a sign-in or a browser, so a script can't fetch from them. */
const INTERACTIVE_HOSTS = /(^|\.)(kaggle\.com|drive\.google\.com)$/iu;

const RUNTIME_DOWNLOADERS =
  /torchvision\.datasets|tensorflow_datasets|\btfds\.load|\bload_dataset\(|sklearn\.datasets\.fetch_|\bfetch_openml\(|keras\.datasets|openml\.datasets/u;

const HARD_CUDA =
  /\.cuda\(\)|device\s*=\s*["']cuda|default\s*=\s*["']cuda|torch\.device\(\s*["']cuda["']\s*\)|\.to\(\s*["']cuda|backend\s*=\s*["']nccl/u;
const CUDA_FALLBACK = /cuda\.is_available\(\)|["']cpu["']/u;

const PAPER_GPU = /\b(A100|V100|H100|P100|T4 GPU|RTX ?\d{4}|TITAN ?(X|V|RTX)|TPU ?v?\d|GPU[- ]hours?|GPU days?|\d+\s*(x\s*)?GPUs?)\b/iu;
const PAPER_LONG_TRAINING = /\btrain(ed|ing)?\b[^.]{0,60}\bfor\s+(\d+(\.\d+)?)\s*(days?|weeks?)\b|\b(\d+)\s*GPU[- ]days?\b/iu;

function extension(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot) : "";
}

function clip(text: string, max = 120): string {
  const flat = text.replace(/\s+/gu, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

const RESULT_WORD =
  /\b(accurac\w*|f1|auc|auroc|roc|precision|recall|rmse|mse|mae|r2|r²|nll|log-?likelihood|crps|errors?|loss|scores?|coverage|sensitivity|specificity|mape|iou|nmi|ari)\b/iu;

/** Whether any sentence or table reports a result as a number; false when the results are only in charts. */
export function reportsNumbers(pages: readonly { text: string }[]): boolean {
  return pages.some((page) => {
    // Some PDFs put spaces around the decimal point.
    const text = page.text.replace(/(\d) ?\. ?(\d)/gu, "$1.$2");
    if (/(?:(?<![\w.])\d{1,3}\.\d+(?: ?± ?\d+\.\d+| ?\(\d+\.\d+\))?\s+){3}/u.test(text)) return true;
    return [...text.matchAll(/(?<![\w.])(?:\d{1,3}\.\d{1,4}(?![\w./])|\d{1,3} ?%)/gu)].some((match) =>
      RESULT_WORD.test(text.slice(Math.max(0, match.index - 80), match.index + match[0].length + 40)),
    );
  });
}

function firstPaperMatch(pages: readonly { pageNumber: number; text: string }[], pattern: RegExp): string | null {
  for (const page of pages) {
    const match = pattern.exec(page.text);
    if (match) {
      const start = Math.max(0, match.index - 40);
      return `page ${page.pageNumber}: "${clip(page.text.slice(start, match.index + match[0].length + 40))}"`;
    }
  }
  return null;
}

function list(values: readonly string[], max = 3): string {
  const shown = values.slice(0, max);
  return values.length > max ? `${shown.join(", ")} and ${values.length - max} more` : shown.join(", ");
}

function isDocOrConfig(path: string): boolean {
  return /(^|\/)readme(\.[a-z]+)?$/iu.test(path) || /\.(md|ya?ml|json|cfg|toml|ini|sh|txt)$/iu.test(path);
}

function isCode(path: string): boolean {
  return /\.(py|ipynb)$/iu.test(path);
}

/** URLs in a text, trimmed of trailing punctuation. */
function urls(text: string): string[] {
  return [...text.matchAll(/https?:\/\/[^\s"'<>()[\]{}`]+/giu)].map((match) => match[0].replace(/[.,;:!?]+$/u, ""));
}

function datasetLinks(text: string): URL[] {
  const found: URL[] = [];
  for (const raw of urls(text)) {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      continue;
    }
    const host = url.hostname.toLowerCase();
    if (/(^|\.)(github\.com|arxiv\.org|doi\.org|githubusercontent\.com)$/u.test(host) && !DATA_PATH.test(url.pathname)) continue;
    if (DATA_HOSTS.test(host) || DATA_PATH.test(url.pathname)) found.push(url);
  }
  return found;
}

export function assessSignals(input: {
  pages: readonly { pageNumber: number; text: string }[];
  repo: RepoSnapshot;
  datasetAllowedHosts: readonly string[];
  labTimeoutSeconds: number;
}): { findings: Finding[]; signals: RunnabilitySignals } {
  const { pages, repo } = input;
  const findings: Finding[] = [];
  const add = (finding: Finding): void => {
    findings.push({ ...finding, evidence: finding.evidence.slice(0, 4) });
  };

  // Language.
  const languageCounts = new Map<string, number>();
  for (const file of repo.files) {
    const language = LANGUAGE_BY_EXTENSION[extension(file.path)];
    if (language) languageCounts.set(language, (languageCounts.get(language) ?? 0) + 1);
  }
  const languages = [...languageCounts.entries()].map(([name, files]) => ({ name, files })).sort((a, b) => b.files - a.files);
  const pythonFiles = (languageCounts.get("Python") ?? 0) + (languageCounts.get("Python notebook") ?? 0);
  const other = languages.filter((item) => !item.name.startsWith("Python"));
  const otherFiles = other.reduce((sum, item) => sum + item.files, 0);
  if (pythonFiles === 0) {
    add({
      id: "language",
      label: "Code language",
      status: "block",
      detail:
        other.length > 0
          ? `The repository has no Python code (${list(other.map((item) => `${item.name}: ${item.files} files`))}). The lab runs Python only.`
          : "The repository has no source code that the lab can run (no Python files or notebooks).",
      evidence: other.map((item) => item.name),
    });
  } else if (languageCounts.has("CUDA")) {
    add({
      id: "language",
      label: "Code language",
      status: "warn",
      detail: `Python code, but also ${languageCounts.get("CUDA")} custom CUDA kernel file(s), which need a GPU unless the experiment avoids them.`,
      evidence: repo.files.filter((file) => extension(file.path) === ".cu").map((file) => file.path),
    });
  } else if (otherFiles > pythonFiles) {
    add({
      id: "language",
      label: "Code language",
      status: "warn",
      detail: `Mostly ${other[0]!.name} code (${otherFiles} files) with ${pythonFiles} Python file(s). The experiment may not be in Python.`,
      evidence: other.map((item) => `${item.name}: ${item.files}`),
    });
  } else {
    add({
      id: "language",
      label: "Code language",
      status: "ok",
      detail: `Python (${pythonFiles} file${pythonFiles === 1 ? "" : "s"}${languageCounts.get("Python notebook") ? `, including ${languageCounts.get("Python notebook")} notebook(s)` : ""}).`,
      evidence: [],
    });
  }

  // Dependencies and frameworks.
  const deps = repo.dependencies;
  const packageNames = new Set((deps?.requirements ?? []).map((item) => item.name.toLowerCase().replaceAll("_", "-")));
  const codeTexts = [...repo.texts.entries()].filter(([path]) => isCode(path));
  for (const [, text] of codeTexts) {
    for (const match of text.matchAll(/^\s*(?:from|import)\s+([A-Za-z_][A-Za-z0-9_]*)/gmu)) {
      const mapped = IMPORT_NAMES[match[1]!];
      if (mapped) packageNames.add(mapped);
    }
  }
  const frameworks = new Set<string>();
  let deep = false;
  for (const name of packageNames) {
    for (const [pattern, label] of CLASSIC_FRAMEWORKS) if (pattern.test(name)) frameworks.add(label);
    for (const [pattern, label] of DEEP_FRAMEWORKS) {
      if (pattern.test(name)) {
        frameworks.add(label);
        deep = true;
      }
    }
  }
  const accelerators = findAcceleratorRequirements(deps?.requirements ?? []);
  // GPU programming libraries have no CPU build; a GPU build of a framework (tensorflow-gpu,
  // torch==x+cu121, nvidia-* pins from a pip freeze) can be swapped for its CPU build by the planner.
  const gpuOnly = accelerators.filter((item) =>
    /^(pycuda|cupy-(cuda|rocm).*|tensorrt.*|torch-tensorrt|cuda-python|numba-cuda)$/u.test(item.name),
  );
  const acceleratorFiles = (names: readonly string[]) =>
    [...new Set((deps?.requirements ?? []).filter((item) => names.includes(item.name)).map((item) => item.source?.file ?? ""))].filter(
      Boolean,
    );
  if (gpuOnly.length > 0) {
    add({
      id: "dependencies",
      label: "Dependencies",
      status: "block",
      detail: `The code depends on GPU programming libraries with no CPU version: ${list(gpuOnly.map((item) => item.spec))}. The lab is CPU-only.`,
      evidence: acceleratorFiles(gpuOnly.map((item) => item.name)),
    });
  } else if (accelerators.length > 0) {
    add({
      id: "dependencies",
      label: "Dependencies",
      status: "warn",
      detail: `The requirements pin GPU builds (${list(accelerators.map((item) => item.spec))}). The lab refuses them, so the plan must use the CPU builds instead (for example tensorflow for tensorflow-gpu).`,
      evidence: acceleratorFiles(accelerators.map((item) => item.name)),
    });
  } else if (!deps || deps.ecosystem === "none") {
    add({
      id: "dependencies",
      label: "Dependencies",
      status: "warn",
      detail: "No requirements file was found, so the agents will have to infer the packages from the imports.",
      evidence: [],
    });
  } else if (deps.ecosystem === "unsupported") {
    add({
      id: "dependencies",
      label: "Dependencies",
      status: "warn",
      detail: `Only unsupported dependency files were found (${list(deps.unsupported.map((item) => `${item.path}: ${item.reason}`))}). The lab installs pip packages only.`,
      evidence: deps.unsupported.map((item) => item.path),
    });
  } else {
    add({
      id: "dependencies",
      label: "Dependencies",
      status: "ok",
      detail: `${deps.requirements.length} Python requirement(s) declared, none GPU-only.`,
      evidence: deps.files.map((item) => item.path),
    });
  }

  // GPU use in the code and the paper.
  const hardCuda: string[] = [];
  for (const [path, text] of codeTexts) {
    if (HARD_CUDA.test(text) && !CUDA_FALLBACK.test(text)) hardCuda.push(path);
  }
  const paperGpu = firstPaperMatch(pages, PAPER_GPU);
  const paperLong = firstPaperMatch(pages, PAPER_LONG_TRAINING);
  if (hardCuda.length > 0 || paperGpu) {
    const parts = [
      hardCuda.length > 0 ? `${hardCuda.length} file(s) call CUDA with no CPU fallback` : null,
      paperGpu ? "the paper describes GPU hardware" : null,
    ].filter(Boolean);
    add({
      id: "gpu",
      label: "GPU need",
      status: "warn",
      detail: `${parts.join(" and ")}. The lab is CPU-only, so the run may fail or be too slow unless a small claim avoids the GPU path.`,
      evidence: [...hardCuda, ...(paperGpu ? [paperGpu] : [])],
    });
  } else {
    add({ id: "gpu", label: "GPU need", status: "ok", detail: "No sign that the experiment needs a GPU.", evidence: [] });
  }

  // Dataset. A heavy dataset used by code or configs blocks; one named only in docs, or only as
  // the source of pretrained weights ("ImageNet-pretrained"), is a warning.
  const repoHeavy: string[] = [];
  const heavyEvidence: string[] = [];
  const docHeavy: string[] = [];
  const usedFor = (pattern: RegExp, text: string): boolean => {
    for (const match of text.matchAll(new RegExp(pattern.source, "giu"))) {
      const around = text.slice(Math.max(0, match.index - 40), match.index + match[0].length + 40);
      if (!/pre-?train/iu.test(around)) return true;
    }
    return false;
  };
  // `data/imagenet/` in the repository itself is what the authors shipped (often saved predictions), not the dataset.
  const shippedFolders = [
    ...new Set(
      repo.files
        .filter((file) => file.bytes > 0 && (DATA_EXTENSIONS.test(file.path) || /\.(json|jsonl|txt)$/iu.test(file.path)))
        .map((file) => file.path.slice(0, file.path.lastIndexOf("/") + 1))
        .filter((folder) => folder && HEAVY_DATASETS.some(([pattern]) => pattern.test(folder))),
    ),
  ];
  const withoutShipped = (text: string): string => shippedFolders.reduce((rest, folder) => rest.replaceAll(folder, ""), text);
  for (const [pattern, name] of HEAVY_DATASETS) {
    const inCode = [...repo.texts.entries()].find(
      ([path, text]) => (isCode(path) || /\.(ya?ml|cfg|toml|sh)$/iu.test(path)) && usedFor(pattern, withoutShipped(text)),
    );
    if (inCode) {
      repoHeavy.push(name);
      heavyEvidence.push(inCode[0]);
    } else if ([...repo.texts.entries()].some(([path, text]) => isDocOrConfig(path) && usedFor(pattern, text))) {
      docHeavy.push(name);
    }
  }
  const named = HEAVY_DATASETS.filter(([pattern]) => pages.some((page) => usedFor(pattern, page.text.replace(HEAVY_TITLES, "")))).map(
    ([, name]) => name,
  );
  // A library may only offer a loader for a dataset; it stops a study only when the paper itself works with it.
  const blockingHeavy = repoHeavy.filter((name) => named.includes(name));
  const optionalHeavy = repoHeavy.filter((name) => !named.includes(name));
  const paperHeavy = [...new Set([...docHeavy, ...named])];
  const bundled = repo.files.filter((file) => DATA_EXTENSIONS.test(file.path) && file.bytes > 0);
  const links: URL[] = [];
  for (const page of pages) links.push(...datasetLinks(page.text));
  for (const [path, text] of repo.texts) if (isCode(path) || isDocOrConfig(path)) links.push(...datasetLinks(text));
  const hosts = [...new Set(links.map((url) => url.hostname.toLowerCase()))];
  const allowedHosts = hosts.filter((host) => hostMatchesAllowlist(host, input.datasetAllowedHosts));
  const interactive = hosts.filter((host) => INTERACTIVE_HOSTS.test(host));
  const downloaders = codeTexts.filter(([, text]) => RUNTIME_DOWNLOADERS.test(text)).map(([path]) => path);

  if (blockingHeavy.length > 0) {
    add({
      id: "dataset",
      label: "Dataset",
      status: "block",
      detail: `The paper and its code use ${list(blockingHeavy)}, far too large to fetch and train on in a CPU lab.`,
      evidence: heavyEvidence,
    });
  } else if (bundled.length > 0) {
    add({
      id: "dataset",
      label: "Dataset",
      status: "ok",
      detail: `The repository ships ${bundled.length} data file(s), so ${hosts.length > 0 || downloaders.length > 0 ? "some experiments may need no download" : "nothing has to be downloaded"}.`,
      evidence: bundled.map((file) => file.path),
    });
  } else if (allowedHosts.length > 0) {
    add({
      id: "dataset",
      label: "Dataset",
      status: "ok",
      detail: `A dataset link points at a host this server may fetch from (${list(allowedHosts)}). It is downloaded and hash-checked before the run.`,
      evidence: links.filter((url) => allowedHosts.includes(url.hostname.toLowerCase())).map((url) => url.href),
    });
  } else if (hosts.length > 0) {
    const blockedHosts = hosts.filter((host) => !interactive.includes(host));
    add({
      id: "dataset",
      label: "Dataset",
      status: "warn",
      detail: [
        blockedHosts.length > 0
          ? `Dataset links point at ${list(blockedHosts)}, which ${input.datasetAllowedHosts.length === 0 ? "this server does not fetch from (no dataset hosts are allowed)" : "is not on this server's dataset allowlist"}. An administrator can add it to DEJAML_DATASET_ALLOWED_HOSTS.`
          : null,
        interactive.length > 0 ? `${list(interactive)} need a sign-in or a browser, so a script can't fetch from them.` : null,
      ]
        .filter(Boolean)
        .join(" "),
      evidence: links.map((url) => url.href),
    });
  } else if (downloaders.length > 0) {
    add({
      id: "dataset",
      label: "Dataset",
      status: "warn",
      detail:
        "The code downloads its data with a library loader at run time. The lab is offline while it runs, so the data must come from an allowed host first.",
      evidence: downloaders,
    });
  } else {
    add({
      id: "dataset",
      label: "Dataset",
      status: "warn",
      detail: "No dataset file or download link was found. The agents will have to find the data themselves.",
      evidence: [],
    });
  }
  if (blockingHeavy.length === 0 && optionalHeavy.length > 0) {
    const finding = findings.at(-1)!;
    finding.detail += ` The code can also load ${list(optionalHeavy)}, which the paper does not mention; an experiment that needs it won't fit on a CPU.`;
    finding.evidence = [...finding.evidence, ...heavyEvidence].slice(0, 4);
    if (finding.status === "ok") finding.status = "warn";
  }
  if (blockingHeavy.length === 0 && paperHeavy.length > 0) {
    const finding = findings.at(-1)!;
    finding.detail += ` The paper or README also mentions ${list(paperHeavy)}; if the claim uses it, the run won't fit on a CPU.`;
    if (finding.status === "ok") finding.status = "warn";
  }

  // Entry point.
  const entrypoints = repo.files
    .map((file) => file.path)
    .filter((path) => {
      const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
      if (name.endsWith(".ipynb")) return true;
      if (!name.endsWith(".py")) return false;
      if (/^(main|train|run|experiment|experiments|eval|evaluate|reproduce|demo)([_-].*)?\.py$/u.test(name)) return true;
      return /if __name__ == ["']__main__["']/u.test(repo.texts.get(path) ?? "");
    });
  add(
    entrypoints.length > 0
      ? { id: "entrypoint", label: "Entry point", status: "ok", detail: `Runnable scripts or notebooks found.`, evidence: entrypoints }
      : pythonFiles > 0
        ? {
            id: "entrypoint",
            label: "Entry point",
            status: "warn",
            detail: "No script with a main block, train/run script or notebook was found. The code may be a library only.",
            evidence: [],
          }
        : { id: "entrypoint", label: "Entry point", status: "warn", detail: "No runnable entry point.", evidence: [] },
  );

  // Runtime estimate.
  let maxEpochs: number | null = null;
  const epochPatterns = [/\bepochs?\b["']?\s*[:=]\s*(\d{1,5})\b/giu, /--epochs?\b[^\n]{0,80}?default\s*=\s*(\d{1,5})/giu];
  for (const [path, text] of repo.texts) {
    if (!isCode(path) && !isDocOrConfig(path)) continue;
    for (const pattern of epochPatterns) for (const match of text.matchAll(pattern)) maxEpochs = Math.max(maxEpochs ?? 0, Number(match[1]));
  }
  for (const page of pages) {
    for (const match of page.text.matchAll(/\b(\d{1,5})\s+epochs\b/giu)) maxEpochs = Math.max(maxEpochs ?? 0, Number(match[1]));
  }
  const bigModel = firstPaperMatch(pages, /\b(BERT[- ]large|GPT-?[234J]|LLaMA|Llama ?\d|ViT-[BLH]|ResNet-?(101|152)|T5-(large|3B|11B))\b/u);
  let bucket: RuntimeBucket;
  if (pythonFiles === 0) bucket = "unknown";
  else if (!deep) bucket = "minutes";
  else if (paperLong || bigModel || (maxEpochs !== null && maxEpochs > 50)) bucket = "hours";
  else bucket = "under_an_hour";
  const limitMinutes = Math.round(input.labTimeoutSeconds / 60);
  const runtimeText: Record<RuntimeBucket, string> = {
    minutes: `Classic machine learning${frameworks.size ? ` (${list([...frameworks])})` : ""}: probably a few minutes on a CPU.`,
    under_an_hour: `Deep learning (${list([...frameworks].filter((name) => DEEP_FRAMEWORKS.some(([, label]) => label === name)))})${maxEpochs ? ` with up to ${maxEpochs} epochs` : ""}: rough guess, under an hour on a CPU for a small claim.`,
    hours: `Deep learning${maxEpochs ? ` with up to ${maxEpochs} epochs` : ""}${bigModel ? ", a large model" : ""}${paperLong ? ", and training measured in days" : ""}: likely hours on a CPU, over the lab's ${limitMinutes}-minute command limit unless a small claim is chosen.`,
    unknown: "No runnable code to estimate from.",
  };
  add({
    id: "runtime",
    label: "Runtime estimate",
    status: bucket === "hours" ? "warn" : bucket === "unknown" ? "warn" : "ok",
    detail: runtimeText[bucket],
    evidence: [paperLong, bigModel].filter((item): item is string => Boolean(item)),
  });

  return {
    findings,
    signals: { languages, frameworks: [...frameworks], runtime: { bucket, maxEpochs }, datasetHosts: hosts },
  };
}

export function verdictOf(findings: readonly Finding[]): Verdict {
  if (findings.some((item) => item.status === "block")) return "blocked";
  const warns = findings.filter((item) => item.status === "warn");
  // GPU, dataset and runtime warnings are the ones that sank past open studies; any one of them, or two of anything, is uncertain.
  if (
    warns.length >= 2 ||
    warns.some(
      (item) =>
        ["paper", "gpu", "dataset", "runtime", "repository", "language", "dependencies"].includes(item.id) &&
        !/^No requirements file/u.test(item.detail),
    )
  ) {
    return "uncertain";
  }
  return "likely";
}

export function summaryOf(verdict: Verdict, findings: readonly Finding[]): string {
  const blocks = findings.filter((item) => item.status === "block");
  const warns = findings.filter((item) => item.status === "warn");
  if (verdict === "blocked") return `Won't run here: ${blocks.map((item) => item.detail).join(" ")}`;
  if (verdict === "uncertain")
    return `Might run. Check ${list(
      warns.map((item) => item.label.toLowerCase()),
      4,
    )} before spending on a study.`;
  return "Likely to run: Python code, CPU-friendly, data reachable.";
}
