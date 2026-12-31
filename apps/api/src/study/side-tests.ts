import { chmodSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { cp } from "node:fs/promises";
import { join, sep } from "node:path";

import type { ClaimContract, ResultStatus } from "@dejaml/contracts";
import { z } from "zod";

import { launch, stableAgentId } from "./agents.js";
import { carriesTargetValue, withhold } from "./blinding-session.js";
import { executionContract, riggedAdapter } from "./blinding.js";
import { LAB_LAYOUT } from "./context.js";
import { createStudyLab, finishLab, measureOfficial, setUpLab } from "./engineer-lab.js";
import { orchestratorActor, runInLab } from "./lab-tools.js";
import { comparesCode, type SettingCheck } from "./paper-code.js";
import type { Plan } from "./roles.js";
import { errorText } from "./stage-runner.js";
import type { Study } from "./state.js";

/**
 * Side tests (6.16). After an open study ends not reproduced, code reruns the
 * approved command up to three times offline, each time with one of the
 * differences listed before the run switched to what the paper says. The
 * changes are all written before any of them runs, by an agent that knows no
 * result, and every test is shown. The official result is already recorded
 * and never changes.
 */

const MAX_SIDE_TESTS = 3;
/** All side tests together may use this share of the lab's time limit. */
const MAX_SHARE = 0.5;

const EditSchema = z.object({
  path: z.string().min(1).max(300).describe("A text file relative to the repository root, or the adapter's own path."),
  find: z.string().min(1).max(2_000).describe("The exact current text, copied verbatim; it must occur exactly once in that file."),
  replace: z.string().max(2_000).describe("The text that takes its place."),
});
const SideTestSchema = z.object({
  id: z.string().min(1).max(10),
  status: z
    .enum(["ready", "cannot"])
    .describe("cannot when the paper's setting is too unclear to apply, or needs more than a small change."),
  why: z.string().min(1).max(500).describe("What this change does, or why it cannot be made, in plain words."),
  edits: z.array(EditSchema).max(4),
  argv: z.array(z.string().max(500)).max(60).nullable().describe("The whole command when only its arguments change; otherwise null."),
});
export type ProposedSideTest = z.infer<typeof SideTestSchema>;
export const SideTestPlanSchema = z.object({ tests: z.array(SideTestSchema).max(MAX_SIDE_TESTS) });

export const SIDE_TEST_GRANTS = ["repo_list", "repo_read", "repo_search"] as const;
export const SIDE_TEST_INSTRUCTIONS = [
  "The code of a paper differs from its text in the settings listed in `differences`. For each one, write the smallest change that makes the code do what the paper says, so that code can run the approved command again with that one change.",
  "Each test is separate and starts from the unchanged code: change only its own setting, and never combine two. Do exactly what `paperSays` states. Do not tune, do not pick another value, and do not fix anything else you notice. If the statement does not say precisely enough what to do, answer cannot.",
  "Read the files before you edit. `find` must be copied verbatim and occur exactly once. Change the command's arguments instead of a file when the code already has an option for it; keep the program and the script the same.",
  "You are not told any result, from the paper or from a run, and must not state or guess one.",
].join("\n");

/** One side test as the report shows it. */
export type SideTest = {
  id: string;
  statement: string;
  status: "measured" | "not_measured" | "not_run";
  why: string;
  edits: ProposedSideTest["edits"];
  argv: string[] | null;
  value: number | null;
  withinTolerance: boolean | null;
  problem: string | null;
  receiptId: string | null;
};
export type SideTests = {
  tests: SideTest[];
  /** Listed differences that got no test, because of the limit or the time they would take. */
  untested: string[];
  /** Why no test ran at all, when none did. */
  skipped: string | null;
};

/** The files one test changes, with their new text; throws a sentence the agent can act on. */
export function changedFiles(root: string, adapter: Plan["adapter"], edits: ProposedSideTest["edits"]): Map<string, string> {
  const files = new Map<string, string>();
  const base = realpathSync(root);
  for (const { path, find, replace } of edits) {
    let text = files.get(path);
    if (text === undefined) {
      if (adapter?.path === path) text = adapter.content;
      else {
        try {
          const real = realpathSync(join(base, path));
          if (!real.startsWith(base + sep)) throw new Error("outside");
          text = readFileSync(real, "utf8");
        } catch {
          throw new Error(`${path} is not a file in the repository`);
        }
      }
    }
    const parts = text.split(find);
    if (parts.length !== 2) throw new Error(`the text to replace occurs ${parts.length - 1} times in ${path}; it must occur exactly once`);
    files.set(path, parts.join(replace));
  }
  return files;
}

/** Why a proposed test cannot be used, or null. */
export function sideTestProblem(test: ProposedSideTest, root: string, contract: ClaimContract, adapter: Plan["adapter"]): string | null {
  if (test.status === "cannot") return null;
  if (!test.edits.length && !test.argv) return "a ready test needs an edit or a changed command";
  if (test.argv) {
    // The program and script stay; only what follows them may change.
    const { argv } = contract.command;
    const script = argv.findIndex((item, index) => index > 0 && !item.startsWith("-"));
    const fixed = argv.slice(0, script < 0 ? 1 : script + 1);
    if (fixed.some((item, index) => test.argv![index] !== item)) return `argv must start with ${JSON.stringify(fixed)}`;
  }
  try {
    changedFiles(root, adapter, test.edits);
  } catch (error) {
    return errorText(error);
  }
  return null;
}

/** Whether a computed status leads to side tests: a missed number of a study that lists differences. */
export function willSideTest(study: Study, computed: ResultStatus): boolean {
  return (
    computed === "not_reproduced" && comparesCode(study) && (study.planOut?.settingChecks ?? []).some((item) => item.status === "differs")
  );
}

/** Runs the side tests of a study whose number missed the paper's; null when it has nothing to test. */
export async function runSideTests(study: Study): Promise<SideTests | null> {
  const { ctx, config, event } = study;
  const differences = (study.planOut?.settingChecks ?? []).filter((item) => item.status === "differs");
  const contract = ctx.contract;
  if (!comparesCode(study) || !study.revealed || !contract || !differences.length) return null;
  const statements = (items: SettingCheck[]): string[] => items.map((item) => item.statement);
  const none = (skipped: string): SideTests => ({ tests: [], untested: statements(differences), skipped });
  const official = study.execOut?.engineers.find((item) => item.official?.exitCode === 0)?.official;
  const root = ctx.repaired?.repositoryDir ?? ctx.projection?.dir;
  if (!official || !root) return none("the files of the run are gone");
  // A study resumed after its labs ran has no prepared files; the result stands without side tests.
  if (study.prepOut?.dependencies && !ctx.prepared && !ctx.repaired) return none("the service restarted after the run");
  const affordable = Math.floor((MAX_SHARE * config.resources.timeoutSeconds * 1000) / Math.max(1, official.durationMs));
  if (affordable < 1) return none("one more run would take too long");
  const chosen = differences.slice(0, Math.min(MAX_SIDE_TESTS, affordable));
  const untested = statements(differences.slice(chosen.length));
  const adapter = study.planOut?.plan?.adapter ?? null;

  try {
    const handle = await launch(study, "reproduction_planner", {
      stage: "deciding",
      label: "side-tests",
      sideTests: true,
      objective: "Write one small change per listed difference, so the code does what the paper says.",
      inputs: {
        resultKind: "side_tests",
        differences: withhold(study, chosen).map(({ id, kind, statement, path, line, excerpt, note }) => ({
          id,
          kind,
          paperSays: statement,
          codeDoes: note,
          path,
          line,
          excerpt,
        })),
        contract: executionContract(contract),
        adapter: adapter ? { path: adapter.path, content: adapter.content } : null,
      },
      schema: SideTestPlanSchema.superRefine(({ tests }, issues) => {
        for (const { id } of chosen) {
          const test = tests.find((item) => item.id === id);
          const problem = test ? sideTestProblem(test, root, contract, adapter) : "no entry";
          if (problem) issues.addIssue({ code: "custom", path: ["tests"], message: `${id}: ${problem}` });
        }
      }),
    });
    const outcome = await handle.done;
    const proposed = outcome.status === "completed" ? (outcome.result?.tests ?? null) : null;
    if (!proposed) return none(`the changes were not written (${outcome.reason ?? outcome.status})`);
    event("side_tests_planned", "completed", `Side tests: ${chosen.length} listed difference(s) will be tried one at a time`, {
      ids: chosen.map((item) => item.id),
    });
    const tests: SideTest[] = [];
    // One at a time: each needs a lab as large as the study's own.
    for (const difference of chosen) {
      const test = proposed.find((item) => item.id === difference.id)!;
      tests.push(await runSideTest(study, contract, root, adapter, difference, test));
    }
    return { tests, untested, skipped: null };
  } catch (error) {
    return none(`the side tests failed: ${errorText(error)}`);
  }
}

async function runSideTest(
  study: Study,
  contract: ClaimContract,
  root: string,
  adapter: Plan["adapter"],
  difference: SettingCheck,
  test: ProposedSideTest,
): Promise<SideTest> {
  const { runId, config, ctx, event } = study;
  const result: SideTest = {
    id: difference.id,
    statement: difference.statement,
    status: "not_run",
    why: test.why,
    edits: test.edits,
    argv: test.argv,
    value: null,
    withinTolerance: null,
    problem: null,
    receiptId: null,
  };
  if (test.status === "cannot") return { ...result, edits: [], argv: null, problem: "no change could be written for it" };
  if (study.signal.aborted) return { ...result, problem: "the study was stopped first" };
  const written = [...test.edits.map((item) => item.replace), ...(test.argv ?? [])].join("\n");
  if (carriesTargetValue(study, written) || riggedAdapter(written))
    return { ...result, problem: "the change contains a value or a comparison it must not contain" };
  const agentId = `side_${stableAgentId(runId, "side-test", difference.id).slice(4)}`;
  try {
    const files = changedFiles(root, adapter, test.edits);
    const changedAdapter = adapter && files.has(adapter.path) ? { ...adapter, content: files.get(adapter.path)! } : adapter;
    if (adapter) files.delete(adapter.path);
    // The lab mounts an edited copy, so a wrapper that reads either copy of the checkout sees the change.
    const directory = join(study.workDir, `side-test-${difference.id}`);
    await cp(root, directory, { recursive: true, verbatimSymlinks: true });
    for (const [path, content] of files) {
      const file = realpathSync(join(directory, path));
      chmodSync(file, 0o644);
      writeFileSync(file, content);
    }
    const lab = await createStudyLab(study, agentId, `side-test-${difference.id}`, study.prepOut!.labImage!, directory);
    try {
      await setUpLab(study, lab, contract, changedAdapter, { control: true });
      const [, ...args] = test.argv ?? contract.command.argv;
      await runInLab(
        ctx,
        lab,
        orchestratorActor(),
        [`${LAB_LAYOUT.venv}/bin/python`, ...args],
        `${LAB_LAYOUT.workdir}/${contract.command.cwd}`,
        {},
        Math.min(config.commandTimeoutSeconds, Math.max(120, contract.expectedRuntimeSeconds * 4)),
        { official: true },
      );
    } finally {
      await finishLab(study, agentId, "side test finished");
    }
    const measured = await measureOfficial(lab.official, contract, ctx.exports.get(agentId) ?? []);
    const { reportedValue, tolerance } = study.revealed!;
    result.receiptId = measured.official?.receiptId ?? null;
    result.value = measured.value;
    if (measured.value === null) {
      result.status = "not_measured";
      result.problem = measured.official?.timedOut
        ? "timed out"
        : measured.official && measured.official.exitCode !== 0
          ? `exited with ${String(measured.official.exitCode)}`
          : measured.metric && !measured.metric.ok
            ? measured.metric.reason
            : "the command did not run";
    } else {
      result.status = "measured";
      result.withinTolerance = Math.abs(measured.value - reportedValue) <= tolerance + 1e-9;
    }
  } catch (error) {
    result.status = "not_measured";
    result.problem = errorText(error);
  }
  event(
    "side_test",
    result.status === "measured" ? "completed" : "warning",
    result.status === "measured" ? `Side test ${difference.id} measured the metric` : `Side test ${difference.id} measured nothing`,
    { id: difference.id, statement: difference.statement, receiptId: result.receiptId, problem: result.problem },
  );
  return result;
}
