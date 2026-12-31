import type { RunEvent } from "@dejaml/contracts";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { appendEvents, EMPTY_LOG } from "../lib/event-log";
import { buildReport } from "../lib/lab";
import { analyzeRun } from "../lib/live-run";
import { summarizeReport, type ReportSummary } from "../lib/run-client";
import { blindedStream, byType, labOne, makeEvent, SENTINEL_TEXT, studyEvents, until } from "../test/stream";
import { LiveRun } from "./LiveRun";

afterEach(() => {
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

const logOf = (events: readonly RunEvent[]) => appendEvents(EMPTY_LOG, events);
const props = {
  runId: studyEvents[0]!.runId,
  connection: "live" as const,
  reportHref: "/api/runs/r/report",
  onDownload: () => undefined,
  initialLayout: "dashboard" as const,
};
const cards = (role: string) => screen.getAllByTestId("agent-card").filter((card) => card.getAttribute("data-role") === role);
const finalReport: ReportSummary = {
  revealed: true,
  blinding: {
    sealed: true,
    revealed: true,
    commitment: "5".repeat(64),
    sealedAt: "2026-10-01T15:17:52.000Z",
    verified: true,
    observationVerified: true,
    comparison: null,
    errors: [],
  },
  paperValue: 81.66,
  observedValue: 79.88,
  signedDifference: -1.78,
  tolerance: 2,
  unit: "percent",
  verdict: "reproduced_within_tolerance",
  checks: [{ name: "approved command", passed: true, explanation: "The approved official command ran in the sealed lab and exited 0." }],
  hypotheses: [],
  reviews: [
    {
      engineer: "engineer-1",
      verdict: "approve",
      equivalence: "equivalent",
      summary: "The approved official command ran and wrote the metric.",
      concerns: [],
    },
    { engineer: "engineer-2", verdict: "approve", equivalence: "equivalent", summary: null, concerns: [] },
  ],
};

describe("Live Run Dashboard", () => {
  it("shows every agent instance as its own card: two engineers, two cards", () => {
    render(<LiveRun {...props} log={logOf(until(byType("agent_turn", (event) => event.publicPayload.label === "engineer-2")))} />);
    const engineers = cards("lab_engineer");
    expect(engineers).toHaveLength(2);
    expect(within(engineers[0]!).getByText("engineer-1")).toBeTruthy();
    expect(within(engineers[1]!).getByText("engineer-2")).toBeTruthy();
    expect(within(engineers[1]!).getByText("Using a tool")).toBeTruthy();
    expect(within(engineers[1]!).getByText(/agt_[a-f0-9]{6}/u)).toBeTruthy();
    expect(within(engineers[1]!).getByText("Tool calls")).toBeTruthy();
  });

  it("keeps earlier agents and evidence visible as the study moves into the lab and review", () => {
    const { rerender } = render(<LiveRun {...props} log={logOf(until(byType("agent_turn")))} />);
    expect(within(cards("paper_analyst")[0]!).getByText("Using a tool")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Virtual Lab" })).toBeTruthy();

    rerender(<LiveRun {...props} log={logOf(until(byType("lab_output")))} />);
    expect(within(cards("paper_analyst")[0]!).getByText("Done")).toBeTruthy();
    expect(within(cards("reproduction_planner")[0]!).getByText("Done")).toBeTruthy();
    expect(screen.getByText(/Policy review approved the plan/u)).toBeTruthy();

    rerender(
      <LiveRun {...props} log={logOf(until(byType("agent_turn", (event) => event.publicPayload.role === "independent_reviewer")))} />,
    );
    // Reviewers are visible and reviewing; analysts, planner, engineers and the plan approval are all still on screen.
    expect(within(cards("independent_reviewer")[0]!).getByText("Reviewing")).toBeTruthy();
    expect(cards("paper_analyst")).toHaveLength(1);
    expect(cards("lab_engineer")).toHaveLength(2);
    expect(screen.getByText(/Policy review approved the plan/u)).toBeTruthy();
    expect(screen.getByTestId("current-stage").textContent).toBe("Independent review");
  });

  it("says why waiting agents wait, without animating them as working", () => {
    render(<LiveRun {...props} log={logOf(until(byType("agent_turn")))} />);
    const planner = cards("reproduction_planner")[0]!;
    expect(planner.getAttribute("data-status")).toBe("waiting");
    expect(within(planner).getByTestId("waiting-reason").textContent).toBe(
      "Waiting for the Paper Analyst and the Repository Analyst to finish.",
    );
    expect(planner.querySelector(".agent-dot")?.getAttribute("data-status")).toBe("waiting");
    expect(within(cards("lab_engineer")[0]!).getByTestId("waiting-reason").textContent).toBe("Waiting for an approved plan.");
    expect(within(cards("independent_reviewer")[0]!).getByTestId("waiting-reason").textContent).toBe(
      "Waiting for execution evidence from the Lab Engineers.",
    );
    expect(within(cards("supervisor")[0]!).getByTestId("waiting-reason").textContent).toMatch(/^Waits for checkpoints/u);
    expect(screen.getByTestId("debugger-note").textContent).toMatch(/only if a Lab Engineer asks for help/u);
    expect(screen.getByTestId("lab-waiting").textContent).toBe("Waiting for an approved plan.");
  });

  it("streams live terminal output, resource use, and the approved command into the engineer's lab", () => {
    const base = until(byType("lab_output", (event) => event.publicPayload.labId === labOne));
    const next = base.at(-1)!.sequence + 1;
    const { rerender } = render(<LiveRun {...props} log={logOf(base)} />);
    const terminal = screen.getByLabelText("Lab output for engineer-1");
    expect(terminal.textContent).toContain("stand-in progress 2/3");
    expect(screen.getByText("Running a command")).toBeTruthy();
    expect(screen.getByTestId("network-state").textContent).toContain("Off (no network interface)");

    rerender(
      <LiveRun
        {...props}
        log={logOf([
          ...base,
          makeEvent(next, {
            type: "lab_telemetry",
            actor: "lab_engineer",
            publicPayload: {
              labId: labOne,
              elapsedMs: 3000,
              cpuPercent: 150,
              memoryBytes: 300 * 1024 * 1024,
              memoryLimitBytes: 2048 * 1024 * 1024,
              pids: 12,
              limits: { cpus: 2, pids: 256 },
            },
          }),
          makeEvent(next + 1, {
            type: "lab_output",
            actor: "lab_engineer",
            publicPayload: { labId: labOne, stream: "stderr", lines: ["warning: slow"] },
          }),
        ])}
      />,
    );
    expect(screen.getByLabelText("Lab output for engineer-1").textContent).toContain("warning: slow");
    expect(screen.getByRole("meter", { name: "CPU" }).getAttribute("aria-valuenow")).toBe("150");
    expect(screen.getByRole("meter", { name: "Processes" }).getAttribute("aria-valuemax")).toBe("256");
    expect(screen.getByText("12 of 256")).toBeTruthy();
  });

  it("says how much terminal output it no longer shows", () => {
    const base = until(byType("lab_output", (event) => event.publicPayload.labId === labOne));
    let sequence = base.at(-1)!.sequence;
    const flood = Array.from({ length: 30 }, () =>
      makeEvent(++sequence, {
        type: "lab_output",
        actor: "lab_engineer",
        publicPayload: { labId: labOne, stream: "stdout", lines: Array.from({ length: 100 }, (_, index) => `epoch ${sequence}.${index}`) },
      }),
    );
    render(
      <LiveRun
        {...props}
        log={logOf([
          ...base,
          ...flood,
          makeEvent(++sequence, {
            type: "lab_output",
            actor: "lab_engineer",
            status: "warning",
            publicPayload: { labId: labOne, droppedLines: 50 },
          }),
        ])}
      />,
    );
    const notice = screen.getByTestId("terminal-truncation").textContent ?? "";
    expect(notice).toMatch(/2,052 earlier lines are not shown here; the server kept them in the bounded attempt log/u);
    expect(screen.getByLabelText("Lab output for engineer-1").textContent?.split("\n").filter(Boolean)).toHaveLength(1_000);
  });

  it("filters the stream by agent instance and by event type", () => {
    render(<LiveRun {...props} log={logOf(studyEvents)} report={finalReport} />);
    const stream = screen.getByTestId("stream-list");
    const engineer2 = cards("lab_engineer")[1]!;
    fireEvent.click(within(engineer2).getByRole("button", { name: /Show only Lab Engineer engineer-2 activity/u }));
    const rows = within(stream).getAllByRole("listitem");
    expect(rows.length).toBeGreaterThan(3);
    expect(rows.every((row) => !row.textContent?.includes("engineer-1"))).toBe(true);
    expect(rows.some((row) => row.textContent?.includes("engineer-2 ran the approved command"))).toBe(true);

    fireEvent.change(screen.getByLabelText("Agent"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: /^Tool calls/u }));
    expect(within(stream).queryAllByText(/turn \d: /u)).toEqual([]);
    expect(within(stream).getByText(/Policy review approved the plan/u)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /^Tool calls/u }));
    expect(within(stream).getAllByText(/turn \d: /u).length).toBeGreaterThan(5);
  });

  it("stops following when the viewer scrolls back, without snapping to new events", () => {
    const early = until(byType("plan_approved"));
    const { rerender } = render(<LiveRun {...props} log={logOf(early)} />);
    const list = screen.getByTestId("stream-list");
    Object.defineProperty(list, "scrollHeight", { configurable: true, value: 2000 });
    Object.defineProperty(list, "clientHeight", { configurable: true, value: 400 });
    list.scrollTop = 200;
    fireEvent.scroll(list);
    expect(screen.getByRole("button", { name: "Follow live" })).toBeTruthy();
    rerender(<LiveRun {...props} log={logOf(until(byType("lab_ready")))} />);
    expect(list.scrollTop).toBe(200);
    expect(screen.getByRole("button", { name: /new events · Jump to latest/u })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Jump to latest/u }));
    expect(list.scrollTop).toBe(2000);
    expect(screen.getByRole("button", { name: "Pause follow" })).toBeTruthy();
  });

  it("opens an evidence reference and shows it in the Virtual Lab", () => {
    render(<LiveRun {...props} log={logOf(studyEvents)} report={finalReport} />);
    const stream = screen.getByTestId("stream-list");
    const exported = within(stream)
      .getAllByText(/Exported artifacts\/result\.json/u)[1]!
      .closest("li")!;
    fireEvent.click(within(exported).getByRole("button", { name: /Artifact artifacts\/result\.json/u }));
    const detail = screen.getByRole("region", { name: "Evidence detail" });
    expect(within(detail).getByText(/^[a-f0-9]{64}$/u)).toBeTruthy();
    fireEvent.click(within(detail).getByRole("button", { name: "Show in the Virtual Lab" }));
    expect(screen.getByRole("tab", { name: "engineer-2" }).getAttribute("aria-selected")).toBe("true");
    expect(document.querySelector('.artifact-list li[data-highlight="true"]')?.textContent).toContain("artifacts/result.json");
  });

  it("shows the final result: values, delta, reviewer verdicts, deterministic status, report, and cleanup", () => {
    const onNewStudy = vi.fn();
    render(<LiveRun {...props} connection="closed" log={logOf(studyEvents)} report={finalReport} onNewStudy={onNewStudy} />);
    const result = screen.getByRole("region", { name: /Result/u });
    expect(within(result).getByText("Reproduced")).toBeTruthy();
    expect(screen.getByTestId("paper-value").textContent).toBe("81.66%");
    expect(screen.getByTestId("observed-value").textContent).toBe("79.88%");
    expect(screen.getByTestId("delta-value").textContent).toBe("-1.78 points");
    expect(screen.getByTestId("tolerance-value").textContent).toBe("±2 points");
    expect(within(screen.getByTestId("review-verdicts")).getAllByText("Approved")).toHaveLength(2);
    expect(screen.getByTestId("result-reasons").textContent).toContain("within tolerance");
    const cleanup = screen.getByTestId("cleanup-verification");
    expect(within(cleanup).getByText("Cleanup verified")).toBeTruthy();
    expect(cleanup.textContent).toContain("2 of 2 labs verified absent");
    expect(screen.getByRole("link", { name: "Download report" }).getAttribute("href")).toBe("/api/runs/r/report");
    expect(screen.getByTestId("connection-status").textContent).toBe("Run complete");
    expect(screen.queryByRole("button", { name: "Cancel study" })).toBeNull();
    // Each lab's own cleanup stays visible in the Virtual Lab.
    expect(screen.getByTestId("lab-cleanup").textContent).toContain("verified absent");
    fireEvent.click(screen.getByRole("button", { name: "New study" }));
    expect(onNewStudy).toHaveBeenCalledOnce();
  });

  it("shows the cost and time of the study, and names agents whose model has no price", () => {
    const report: ReportSummary = {
      ...finalReport,
      costTime: {
        wallMs: 754_000,
        labMs: 95_000,
        costUsd: 0.42,
        unpricedAgents: ["engineer-1 (devstral)"],
        inputTokens: 148_300,
        outputTokens: 9_643,
        modelCalls: 17,
      },
    };
    render(<LiveRun {...props} connection="closed" log={logOf(studyEvents)} report={report} />);
    expect(screen.getByTestId("cost-wall").textContent).toBe("12 min 34 s");
    expect(screen.getByTestId("cost-lab").textContent).toBe("1 min 35 s");
    expect(screen.getByTestId("cost-usd").textContent).toBe("$0.42");
    expect(screen.getByTestId("cost-tokens").textContent).toBe("148,300 / 9,643");
    expect(screen.getByTestId("cost-calls").textContent).toBe("17");
    expect(screen.getByTestId("cost-unpriced").textContent).toBe(
      "Price unknown for engineer-1 (devstral); the cost above leaves them out.",
    );
  });

  it("shows what the online workshop changed and which sites it reached", () => {
    const report: ReportSummary = {
      ...finalReport,
      workshop: {
        outcome: "frozen",
        reasons: [],
        summary: "Replaced removed library calls.",
        changes: [{ path: "utils.py", kind: "outdated_api", what: "np.float to float", why: "removed in NumPy 1.24" }],
        dataSources: [
          {
            name: "Housing",
            source: "https://www.openml.org/d/537",
            sameAsPaper: false,
            shape: "20640 rows, 9 columns",
            paperShape: "20640 rows",
            shapeMatches: true,
          },
        ],
        diff: "-np.float\n+float\n",
        scripts: [{ purpose: "Convert the data", exitCode: 0, script: "python convert.py" }],
        modelFiles: [],
        packages: 31,
        dataFiles: 1,
        dataBytes: 2_097_152,
        sites: [
          { host: "pypi.org", allowed: true, bytesDown: 5_242_880 },
          { host: "github.com", allowed: false, bytesDown: 0 },
        ],
      },
    };
    render(<LiveRun {...props} connection="closed" log={logOf(studyEvents)} report={report} />);
    const block = screen.getByTestId("workshop");
    expect(block.textContent).toContain("31 packages, 1 data file (2.0 MB)");
    expect(screen.getByTestId("workshop-changes").textContent).toContain("utils.py · Outdated library call: np.float to float");
    expect(screen.getByTestId("workshop-data-sources").textContent).toBe(
      "Data: Housing from https://www.openml.org/d/537, not the source the paper names. It has 20640 rows, 9 columns; the paper says 20640 rows.",
    );
    expect(block.textContent).toContain("github.com refused");
    expect(screen.getByTestId("workshop-scripts").textContent).toContain("# 1. Convert the data (exit 0)\npython convert.py");
  });

  it("shows where the paper and its code differ, and whose tolerance was used", () => {
    const base = { page: 5, path: "run.py", line: 81, excerpt: "best = np.argmin(rmse)", note: "It picks by RMSE." };
    const report: ReportSummary = {
      ...finalReport,
      toleranceNote: "the ±0.15 the paper prints (standard error)",
      settings: [
        { ...base, id: "s1", statement: "learning rate 0.01", status: "matches" },
        { ...base, id: "s2", statement: "rounds chosen by log-likelihood", status: "differs" },
      ],
    };
    render(<LiveRun {...props} connection="closed" log={logOf(studyEvents)} report={report} />);
    const block = screen.getByTestId("paper-code");
    expect(block.textContent).toContain("in 1 of 2 settings");
    expect(block.querySelector("li")!.textContent).toMatch(/^Differs.*run\.py:81/u);
    expect(screen.getByTestId("tolerance-note").textContent).toContain("±0.15 the paper prints");
    expect(screen.queryByTestId("side-tests")).toBeNull();
  });

  it("lists the paper's claims, with why the first one could not run", () => {
    const claim = { method: "BOSS", dataset: "GunPoint", metric: "accuracy", reasons: [] };
    const report: ReportSummary = {
      ...finalReport,
      claims: [
        { ...claim, dataset: "ImageNet", state: "could_not_run", reasons: ["it needs a GPU"] },
        { ...claim, state: "tested" },
        { ...claim, dataset: "Coffee", state: "not_tried" },
      ],
    };
    render(<LiveRun {...props} connection="closed" log={logOf(studyEvents)} report={report} />);
    const items = [...screen.getByTestId("claims").querySelectorAll("li")].map((item) => item.textContent);
    expect(items[0]).toMatch(/^Could not run.*ImageNet.*it needs a GPU$/u);
    expect(items[1]).toMatch(/^Tested/u);
    expect(items[2]).toMatch(/^Not tried/u);
  });

  it("shows every side test beside the unchanged result", () => {
    const sideTests: ReportSummary["sideTests"] = {
      tests: [
        {
          id: "s1",
          statement: "rounds by NLL",
          why: "Uses NLL.",
          value: 2.46,
          withinTolerance: true,
          problem: null,
          change: "run.py\n- a\n+ b",
        },
        {
          id: "s2",
          statement: "learning rate 0.01",
          why: "Too vague.",
          value: null,
          withinTolerance: null,
          problem: "timed out",
          change: "",
        },
      ],
      untested: ["batch size 10"],
      skipped: null,
    };
    render(<LiveRun {...props} connection="closed" log={logOf(studyEvents)} report={{ ...finalReport, sideTests }} />);
    const block = screen.getByTestId("side-tests");
    expect(block.textContent).toContain("in 1 of 2 side tests");
    expect([...block.querySelectorAll("li")].map((item) => item.textContent)).toEqual([
      expect.stringMatching(/^Within tolerance 2\.46 rounds by NLL/u),
      expect.stringMatching(/^No number.*timed out/u),
    ]);
    expect(block.textContent).toContain("Not tested: batch size 10");
  });

  it("shows repeated runs as dots with their 95% interval and the paper's value; no block in older reports", () => {
    const { unmount } = render(
      <LiveRun
        {...props}
        connection="closed"
        log={logOf(studyEvents)}
        report={{ ...finalReport, runs: { values: [78.5, 79.5, 80.5], mean: 79.5, halfWidth: 4.968922 } }}
      />,
    );
    expect(screen.getAllByTestId("run-dot")).toHaveLength(3);
    expect(screen.getByTestId("run-interval")).toBeTruthy();
    expect(screen.getByTestId("run-paper")).toBeTruthy();
    expect(screen.getByTestId("run-spread-text").textContent).toBe(
      "78.5%, 79.5%, 80.5% · mean 79.5% · 95% prediction interval ±4.9689 · dashed line: the paper's 81.66%",
    );
    expect(screen.queryByTestId("run-failed")).toBeNull();
    unmount();
    const failed = render(
      <LiveRun
        {...props}
        connection="closed"
        log={logOf(studyEvents)}
        report={{ ...finalReport, runs: { values: [100], mean: null, halfWidth: null, failed: 2 } }}
      />,
    );
    expect(screen.getByTestId("run-failed").textContent).toBe(
      "2 repeat runs failed and gave no number, so how much the result varies is unknown.",
    );
    failed.unmount();
    render(<LiveRun {...props} connection="closed" log={logOf(studyEvents)} report={finalReport} />);
    expect(screen.queryByTestId("run-spread")).toBeNull();
    expect(screen.queryByTestId("cost-time")).toBeNull();
  });

  it("shows reconnecting, cancellation requests, and a cancelled study's cleanup", () => {
    const onCancel = vi.fn();
    const running = until(byType("lab_output", (event) => event.publicPayload.labId === labOne));
    const { rerender } = render(<LiveRun {...props} connection="reconnecting" log={logOf(running)} onCancel={onCancel} />);
    expect(screen.getByTestId("connection-status").textContent).toBe("Reconnecting…");
    act(() => {
      fireEvent.click(screen.getAllByRole("button", { name: "Cancel study" })[0]!);
    });
    expect(onCancel).toHaveBeenCalledOnce();
    expect(screen.getByRole("button", { name: "Cancelling…" })).toBeTruthy();

    let sequence = running.at(-1)!.sequence;
    const tail = [
      makeEvent(++sequence, { type: "lab_cancel", actor: "lab_engineer", publicPayload: { labId: labOne } }),
      makeEvent(++sequence, {
        type: "agent_command",
        actor: "lab_engineer",
        status: "failed",
        publicPayload: { labId: labOne, step: 6, agent: "engineer-1", exitCode: null, timedOut: false },
      }),
      makeEvent(++sequence, {
        type: "lab_cleanup",
        actor: "lab_engineer",
        status: "completed",
        summary: "Disposable lab removed",
        publicPayload: { labId: labOne, verifiedAbsent: true, containerRemoved: true },
      }),
      makeEvent(++sequence, {
        type: "study_cleanup",
        status: "completed",
        summary: "Destroyed 2 lab(s) and removed prepared files; nothing from this study is left running",
        publicPayload: {
          verified: true,
          labs: [{ verifiedAbsent: true }, { verifiedAbsent: true }],
          dependenciesRemoved: true,
          datasetsRemoved: true,
          workDirRemoved: true,
          leftoverContainers: [],
          leftoverNetworks: [],
          liveAgents: [],
        },
      }),
      makeEvent(++sequence, {
        type: "study_result",
        status: "warning",
        summary: "Result: cancelled",
        publicPayload: { status: "cancelled", reasons: ["the study was cancelled"] },
      }),
      makeEvent(++sequence, {
        type: "run_finished",
        status: "warning",
        summary: "Study finished: cancelled",
        publicPayload: { runStatus: "cancelled", verdict: null },
      }),
    ];
    rerender(<LiveRun {...props} connection="closed" log={logOf([...running, ...tail])} onCancel={onCancel} />);
    expect(within(screen.getByRole("region", { name: /Result/u })).getByText("Cancelled")).toBeTruthy();
    expect(screen.getByTestId("current-stage").textContent).toBe("Finished: cancelled");
    expect(within(screen.getByTestId("cleanup-verification")).getByText("Cleanup verified")).toBeTruthy();
  });
});

describe("Live Run Dashboard: blinding", () => {
  const blinded = blindedStream();
  const revealAt = blinded.findIndex(byType("target_revealed"));
  const beforeReveal = blinded.slice(0, revealAt);
  const panel = () => screen.getByTestId("blinding-panel");
  const phaseState = (id: string) => panel().querySelector(`[data-phase="${id}"]`)?.getAttribute("data-state");

  it("never shows the paper value before target_revealed, at any point of the stream", () => {
    expect(beforeReveal.at(-1)!.type).toBe("blind_review_locked");
    expect(JSON.stringify(beforeReveal)).not.toMatch(SENTINEL_TEXT);
    const { rerender } = render(<LiveRun {...props} log={logOf(beforeReveal.slice(0, 1))} />);
    for (let index = 1; index <= beforeReveal.length; index += 1) {
      const prefix = beforeReveal.slice(0, index);
      rerender(<LiveRun {...props} log={logOf(prefix)} />);
      // Rendered text, attributes (titles, tooltips), and the state the page derives.
      expect(document.body.innerHTML).not.toMatch(SENTINEL_TEXT);
      expect(JSON.stringify(analyzeRun(prefix))).not.toMatch(SENTINEL_TEXT);
      // The downloadable event log holds only what the stream said. Its generatedAt is the wall clock,
      // which can read like the sentinel (18:30:31.418 holds "31.4"), so it is left out of the match.
      expect(JSON.stringify({ ...buildReport(props.runId, prefix, null), generatedAt: null })).not.toMatch(SENTINEL_TEXT);
    }
    // Everything up to the review lock is on screen, with no comparison.
    expect(within(panel()).getByText("Paper target sealed", { selector: "strong" })).toBeTruthy();
    expect(screen.getByTestId("value-hidden").textContent).toBe("Reported value hidden until experiment and review are locked.");
    const commitment = screen.getByTestId("target-commitment");
    expect(commitment.getAttribute("title")).toMatch(/^[a-f0-9]{64}$/u);
    expect(commitment.textContent).toMatch(/^[a-f0-9]{12}…[a-f0-9]{6}$/u);
    expect(screen.getByTestId("blinding-metric").textContent).toBe("Metric: accuracy (fraction)");
    expect(screen.getByTestId("blinding-observation").textContent).toContain("0.2875");
    expect(screen.getByTestId("observation-commitment").getAttribute("title")).toMatch(/^[a-f0-9]{64}$/u);
    expect(within(screen.getByTestId("blind-verdicts")).getAllByText("Equivalent")).toHaveLength(2);
    expect(screen.queryByTestId("blinding-reveal")).toBeNull();
    expect(screen.queryByTestId("commitment-verified")).toBeNull();
    expect(phaseState("blind_review_locked")).toBe("done");
    expect(phaseState("target_revealed")).toBe("current");
    expect(phaseState("final_status")).toBe("pending");
  });

  it("rebuilds the same sealed state after a reload or a replay with duplicates", () => {
    // The header shows a live elapsed clock; pin it so both renders read the same second.
    vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-11-01T00:00:00Z"));
    const fresh = render(<LiveRun {...props} log={logOf(beforeReveal)} />);
    const html = fresh.container.innerHTML;
    fresh.unmount();
    const replayed = appendEvents(appendEvents(EMPTY_LOG, beforeReveal.slice(0, 60)), [...beforeReveal.slice(30)].reverse());
    const again = render(<LiveRun {...props} log={replayed} />);
    expect(again.container.innerHTML).toBe(html);
    expect(html).not.toMatch(SENTINEL_TEXT);
  });

  it("after target_revealed shows the paper value, delta, tolerance, verified commitment, blind verdicts and final status", () => {
    const { rerender } = render(<LiveRun {...props} log={logOf(blinded.slice(0, revealAt + 1))} />);
    expect(panel().getAttribute("data-revealed")).toBe("true");
    expect(screen.getByTestId("blinding-paper-value").textContent).toBe("0.3142");
    expect(screen.getByTestId("blinding-observed-value").textContent).toBe("0.2875");
    expect(screen.getByTestId("blinding-delta").textContent).toBe("0.0267");
    expect(screen.getByTestId("blinding-tolerance").textContent).toBe("±0.05");
    const verified = screen.getByTestId("commitment-verified");
    expect(within(verified).getByText("Commitment verified")).toBeTruthy();
    expect(verified.querySelector("code")?.getAttribute("title")).toBe(screen.getByTestId("target-commitment").getAttribute("title"));
    expect(within(screen.getByTestId("blind-verdicts")).getAllByText("Equivalent")).toHaveLength(2);
    expect(screen.queryByTestId("value-hidden")).toBeNull();

    rerender(<LiveRun {...props} connection="closed" log={logOf(blinded)} />);
    expect(screen.getByTestId("blinding-final-status").textContent).toBe("Final status: reproduced");
    expect(screen.getByTestId("blinding-delta").textContent).toBe("0.0267");
    expect(panel().querySelectorAll('[data-state="done"]')).toHaveLength(8);
    // The result section takes the paper value from the reveal event, with no server report needed.
    expect(screen.getByTestId("paper-value").textContent).toBe("0.3142");
    expect(screen.getByTestId("observed-value").textContent).toBe("0.2875");
    expect(screen.getByTestId("tolerance-value").textContent).toBe("±0.05");
  });

  it("says the target stayed sealed when the study stops before the locks, and never shows a value", () => {
    const running = until(
      byType("lab_output", (event) => event.publicPayload.labId === labOne),
      blinded,
    );
    let sequence = running.at(-1)!.sequence;
    const tail = [
      makeEvent(++sequence, {
        type: "final_status",
        status: "failed",
        summary: "Final status: failed (the paper target stayed sealed)",
        publicPayload: { status: "failed", sealed: true },
      }),
      makeEvent(++sequence, {
        type: "study_result",
        status: "failed",
        summary: "Result: failed",
        publicPayload: { status: "failed", reasons: ["the lab failed"] },
      }),
      makeEvent(++sequence, {
        type: "run_finished",
        status: "failed",
        summary: "Study finished: failed",
        publicPayload: { runStatus: "failed", verdict: null },
      }),
    ];
    const sealedReport = summarizeReport({
      assessment: { paperValue: null, observedValue: null, tolerance: null },
      study: {
        result: { paperValue: null, observedValue: null, tolerance: null, absoluteDifference: null },
        blinding: { sealed: true, revealed: false, commitment: "c".repeat(64), reveal: null, comparison: null, errors: [] },
        engineers: [],
      },
    });
    render(<LiveRun {...props} connection="closed" log={logOf([...running, ...tail])} report={sealedReport} />);
    expect(screen.getByTestId("stayed-sealed").textContent).toBe("The paper target stayed sealed (the study stopped before the locks).");
    expect(screen.queryByTestId("value-hidden")).toBeNull();
    expect(screen.queryByTestId("blinding-reveal")).toBeNull();
    expect(screen.getByTestId("paper-value").textContent).toBe("Sealed");
    expect(screen.getByTestId("tolerance-value").textContent).toBe("–");
    expect(screen.getByTestId("blinding-final-status").textContent).toBe("Final status: failed");
    expect(panel().querySelector('[data-state="current"]')).toBeNull();
    expect(phaseState("target_revealed")).toBe("pending");
    expect(document.body.innerHTML).not.toMatch(SENTINEL_TEXT);
  });

  it("labels every blind review equivalence, in the blinding panel and in the reviewer verdicts", () => {
    const upTo = blinded.slice(0, blinded.findIndex(byType("blind_review_locked")));
    const lock = blinded.find(byType("blind_review_locked"))!;
    const verdicts = [
      { engineer: "engineer-1", equivalence: "equivalent" },
      { engineer: "engineer-2", equivalence: "partially_equivalent" },
      { engineer: "engineer-3", equivalence: "not_equivalent" },
      { engineer: "engineer-4", equivalence: "insufficient_evidence" },
      { engineer: null, equivalence: null },
    ];
    render(
      <LiveRun
        {...props}
        log={logOf([...upTo, { ...lock, publicPayload: { ...lock.publicPayload, verdicts } }])}
        report={{
          ...finalReport,
          reviews: verdicts.slice(0, 4).map((item) => ({
            engineer: item.engineer!,
            verdict: item.equivalence === "equivalent" ? "approve" : "reject",
            equivalence: item.equivalence,
            summary: null,
            concerns: [],
          })),
        }}
      />,
    );
    const labels = ["Equivalent", "Partially equivalent", "Not equivalent", "Insufficient evidence", "No verdict"];
    expect(
      within(screen.getByTestId("blind-verdicts"))
        .getAllByText(/./u, { selector: ".badge" })
        .map((badge) => badge.textContent),
    ).toEqual(labels);
    expect(screen.getAllByTestId("review-equivalence").map((item) => item.textContent?.replace(/^\s*·\s*/u, ""))).toEqual(
      labels.slice(0, 4),
    );
    expect(screen.queryByTestId("rewritten-code")).toBeNull();
  });

  it("says when part of the authors' code was rewritten for the run", () => {
    render(<LiveRun {...props} log={logOf(studyEvents)} report={{ ...finalReport, rewrittenCode: ["The main loop of table3.py."] }} />);
    expect(screen.getByTestId("rewritten-code").textContent).toContain("The main loop of table3.py.");
  });
});
