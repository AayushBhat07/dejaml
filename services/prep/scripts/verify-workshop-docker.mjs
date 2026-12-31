// Real-Docker proof of the online workshop (sub-phase 6.14), about 30 s after the first image pull:
//  1. an agent's script can install from PyPI, but not reach another site, bypass the proxy, or write the original checkout;
//  2. a command over its time limit is stopped, and the workshop stays usable;
//  3. a trial runs the repaired code with no network and cannot write the data;
//  4. the inspection lists the change, the data and the packages, and the log names every site;
//  5. the frozen folders are complete, and no container, network or temporary folder remains;
//  6. a second visit continues from the frozen folders and can be frozen again.
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { hostArchitecture } from "@dejaml/contracts";

import { Workshop } from "../dist/index.js";

const lock = JSON.parse(await readFile(new URL("../../../lab-images/python-base/workshop.lock.json", import.meta.url), "utf8"));
const caBundle = process.env.DEJAML_PREP_CA_BUNDLE ?? "/root/.ccr/ca-bundle.crt";
const root = await mkdtemp(join(tmpdir(), "dejaml-workshop-proof-"));
const failures = [];
const check = (name, pass, info) => {
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${pass ? "" : `\n      ${JSON.stringify(info)}`}`);
  if (!pass) failures.push(name);
};

const checkout = join(root, "checkout");
await mkdir(checkout);
await writeFile(join(checkout, "main.py"), "import numpy as np\nprint('accuracy', np.float(0.5))\n");
const workshop = new Workshop({
  workRoot: join(root, "work"),
  policy: {
    images: Object.fromEntries(Object.entries(lock.bases).map(([python, base]) => [python, `python:${base.tag}@${base.index}`])),
    allowedHosts: ["pypi.org", "files.pythonhosted.org"],
    indexUrl: "https://pypi.org/simple",
    extraIndexUrls: [],
    cpus: 2,
    memoryMb: 2048,
    pids: 256,
    maxDiskBytes: 4 * 1024 ** 3,
    maxFiles: 200_000,
    maxTrafficBytes: 2 * 1024 ** 3,
    minFreeBytes: 256 * 1024 ** 2,
    timeoutSeconds: 900,
    ...(existsSync(caBundle) ? { caBundlePath: caBundle } : {}),
  },
});

const request = {
  runId: "run_workshop_proof",
  platform: hostArchitecture(process.arch) === "arm64" ? "linux/arm64" : "linux/amd64",
  repositoryDir: checkout,
  signal: new AbortController().signal,
};
let frozen = null;
const session = await workshop.open(request);
try {
  const run = (script, timeoutSeconds = 240) => session.run({ script, python: "3.11", timeoutSeconds });
  const installed = await run("pip install -q numpy==1.26.4 && python -c 'import numpy; print(numpy.__version__)'");
  check("installs a package from PyPI", installed.exitCode === 0 && installed.stdoutTail.includes("1.26.4"), installed);
  check("cannot reach a site that is not listed", (await run("curl -sS -m 10 https://example.com")).exitCode !== 0);
  check("cannot bypass the proxy", (await run("curl -sS -m 5 --noproxy '*' https://1.1.1.1")).exitCode !== 0);
  check("cannot write the original checkout", (await run("echo x > repo/main.py")).exitCode !== 0);
  const slow = await run("sleep 60", 3);
  check("stops a command at its time limit", slow.timedOut, slow);
  await run("sed -i 's/np.float(/float(/' work/repo/main.py && echo 1,2 > data/d.csv");

  const trial = await session.trial({ args: ["main.py"], timeoutSeconds: 60 });
  check("a trial runs the repaired code", trial.exitCode === 0 && trial.stdout.includes("accuracy 0.5"), trial);
  const threads = await session.trial({ args: ["-c", "import os; print(os.environ['OMP_NUM_THREADS'])"], timeoutSeconds: 30 });
  check("maths libraries get one thread per CPU", threads.stdout.trim() === "2", threads);
  const online = await session.trial({
    args: ["-c", "import socket; socket.create_connection(('1.1.1.1', 443), 3)"],
    timeoutSeconds: 30,
  });
  check("a trial has no network", online.exitCode !== 0, online);
  const write = await session.trial({ args: ["-c", "open('/workspace/case/data/d.csv', 'w')"], timeoutSeconds: 30 });
  check("a trial cannot write the data", write.exitCode !== 0, write);

  const { repository, data, environment } = await session.inspect(20_000);
  check(
    "the inspection lists the change, the data and the packages",
    repository.changes.length === 1 &&
      repository.diff.includes("+print('accuracy', float(0.5))") &&
      data.fileCount === 1 &&
      environment.problems.length === 0 &&
      environment.packages.some((item) => item.name === "numpy"),
    { repository, data, environment },
  );
  const sites = await session.sites();
  check(
    "the log names the sites reached and refused",
    sites.some((site) => site.host === "pypi.org" && site.allowed) && sites.some((site) => site.host === "example.com" && !site.allowed),
    sites,
  );
  frozen = await session.freeze(join(root, "frozen"));
  check(
    "the frozen folders are complete",
    (await readdir(frozen.repositoryDir)).includes("main.py") &&
      (await readdir(frozen.dataDir)).includes("d.csv") &&
      (await readdir(frozen.environmentDir)).includes("lib"),
  );
  check(
    "nothing runs after the freeze",
    await run("true").then(
      () => false,
      () => true,
    ),
  );
} finally {
  const cleanup = await session.close();
  check("no container, network or temporary folder remains", cleanup.verifiedAbsent && cleanup.tempRemoved, cleanup);
}

try {
  const adapter = { name: "wrap.py", content: "import runpy\n# it's \"quoted\" $HOME\nrunpy.run_path('main.py')\n" };
  const second = await workshop.open({ ...request, resume: { ...frozen, python: "3.11", adapter } });
  try {
    const trial = await second.trial({ args: ["/workspace/case/work/adapter/wrap.py"], timeoutSeconds: 60 });
    check(
      "a second visit continues from the frozen code and packages",
      trial.exitCode === 0 && trial.stdout.includes("accuracy 0.5"),
      trial,
    );
    check("the wrapper is back unchanged", (await second.readAdapter("wrap.py")) === adapter.content);
    const edit = await second.run({ script: "echo '# seeds' >> work/repo/main.py && cat data/d.csv", python: "3.11", timeoutSeconds: 60 });
    check("it can be changed again, with its data", edit.exitCode === 0 && edit.stdoutTail.includes("1,2"), edit);
    const { repository, environment } = await second.inspect(20_000);
    check(
      "the difference is still taken from the original checkout",
      repository.diff.includes("+print('accuracy', float(0.5))") && repository.diff.includes("+# seeds") && !environment.problems.length,
      { repository, environment },
    );
    const again = await second.freeze(join(root, "frozen"));
    check("it can be frozen again", (await readFile(join(again.repositoryDir, "main.py"), "utf8")).includes("# seeds"));
  } finally {
    const cleanup = await second.close();
    check("the second visit leaves nothing behind", cleanup.verifiedAbsent && cleanup.tempRemoved, cleanup);
  }
} finally {
  await rm(root, { recursive: true, force: true });
}
console.log(failures.length ? `${failures.length} check(s) failed` : "all workshop checks passed");
process.exitCode = failures.length ? 1 : 0;
