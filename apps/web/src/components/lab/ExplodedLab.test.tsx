import type { RunEvent } from "@dejaml/contracts";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { campusModel } from "../../lib/campus";
import { appendEvents, EMPTY_LOG } from "../../lib/event-log";
import { explodedLab } from "../../lib/exploded-lab";
import { analyzeRun } from "../../lib/live-run";
import { LiveRun } from "../../screens/LiveRun";
import { blindedStream, byType, labOne, makeEvent, SENTINEL_TEXT, studyEvents, until } from "../../test/stream";
import { spreadLabels } from "./draw";

afterEach(() => {
  window.localStorage.clear();
  document.body.innerHTML = "";
});

const NOW = Date.parse("2026-11-01T00:00:00Z");
const logOf = (events: readonly RunEvent[]) => appendEvents(EMPTY_LOG, events);
const props = { runId: studyEvents[0]!.runId, connection: "live" as const, reportHref: null, onDownload: () => undefined };
const labOf = (events: readonly RunEvent[]) => {
  const view = analyzeRun(events);
  const model = explodedLab(view, campusModel(view, null), NOW);
  return { ...model, layer: (id: string) => model.layers.find((layer) => layer.id === id)! };
};

describe("exploded lab model", () => {
  it("leaves every layer an outline until an event confirms it", () => {
    const lab = labOf(until(byType("plan_approved")));
    for (const id of ["network", "system", "runs", "image"]) expect(lab.layer(id).state).toBe("waiting");
    expect(lab.openness).toBeGreaterThan(0.4);
  });

  it("closes the box while the lab runs, and opens it once the lab is destroyed", () => {
    const running = labOf(until(byType("lab_output")));
    expect(running.openness).toBeLessThan(0.2);
    expect(running.running).toBe(true);
    expect(running.layer("network")).toMatchObject({ state: "set", detail: "Nothing gets in or out" });
    expect(running.layer("system").state).toBe("set");
    expect(running.layer("runs").state).toBe("active");

    const done = labOf(studyEvents);
    expect(done.runs).toHaveLength(2);
    expect(done.openness).toBeGreaterThan(0.4);
    expect(done.layer("network").state).toBe("removed");
    expect(done.layer("runs").detail).toMatch(/engineer-1 finished with exit code 0/u);
  });

  it("counts the packages and dataset the study prepared, and shows a failed preparation", () => {
    const base = until(byType("plan_approved"));
    const next = base.at(-1)!.sequence;
    const prepared = labOf([
      ...base,
      makeEvent(next + 1, { type: "dependencies_prepared", status: "completed", publicPayload: { packages: 7 } }),
      makeEvent(next + 2, { type: "dataset_acquired", status: "completed", summary: "Downloaded dataset", publicPayload: {} }),
    ]);
    expect(prepared.layer("inputs")).toMatchObject({ state: "set", detail: "7 packages and one dataset, checked by hash" });

    const failed = labOf([...base, makeEvent(next + 1, { type: "preparation_failed", status: "failed", summary: "A checksum differs" })]);
    expect(failed.layer("inputs")).toMatchObject({ state: "failed", detail: "A checksum differs" });
  });

  it("does not call setup commands the experiment", () => {
    const setup = labOf(until(byType("agent_command")));
    expect(setup.running).toBe(false);
    expect(setup.layer("runs")).toMatchObject({ state: "waiting", detail: expect.stringContaining("engineer-1 is setting up its lab") });
    expect(setup.layer("inputs").state).toBe("active");
  });

  it("keeps one card per engineer, and the experiment's command, when code repeats the run after the engineer finished", () => {
    const base = until(byType("agent_finished", (event) => event.publicPayload.label === "engineer-2"));
    const next = base.at(-1)!.sequence;
    const repeat = { labId: labOne, agent: "engineer-1", step: 9 };
    const view = analyzeRun([
      ...base,
      makeEvent(next + 1, {
        type: "agent_command",
        actor: "lab_engineer",
        status: "started",
        publicPayload: { ...repeat, executable: "python", args: ["cleanup.py"] },
      }),
      makeEvent(next + 2, {
        type: "agent_command",
        actor: "lab_engineer",
        status: "completed",
        publicPayload: { ...repeat, exitCode: 0, durationMs: 5 },
      }),
    ]);
    const engineers = view.cards.filter((card) => card.role === "lab_engineer");
    expect(engineers.map((card) => [card.label, card.status])).toEqual([
      ["engineer-1", "done"],
      ["engineer-2", "done"],
    ]);
    expect(view.labs[0]!.official?.command).toMatch(/train\.py/u);
  });

  it("never claims isolation the lab did not report", () => {
    const events = until(byType("lab_output")).map((event) =>
      event.type === "lab_create" && event.status === "completed"
        ? { ...event, publicPayload: { ...event.publicPayload, network: "bridge", readOnlyRoot: false } }
        : event,
    );
    expect(labOf(events).layer("network")).toMatchObject({ state: "failed", detail: "Network is bridge" });
    expect(labOf(events).layer("system").state).toBe("failed");
  });
});

describe("label placement", () => {
  it("keeps labels in order, apart, and inside the stage", () => {
    const heights = [50, 50, 70, 50];
    const centres = spreadLabels([100, 102, 104, 390], heights, 0, 400);
    centres.forEach((centre, index) => {
      expect(centre - heights[index]! / 2).toBeGreaterThanOrEqual(0);
      expect(centre + heights[index]! / 2).toBeLessThanOrEqual(400);
      if (index) expect(centre - centres[index - 1]!).toBeGreaterThanOrEqual((heights[index - 1]! + heights[index]!) / 2);
    });
  });
});

describe("Lab view", () => {
  it("is the default layout, and remembers another choice", () => {
    render(<LiveRun {...props} log={logOf(studyEvents)} />);
    expect(screen.getByTestId("lab-view")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Lab" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "Campus" }));
    expect(screen.queryByTestId("lab-view")).toBeNull();
    expect(window.localStorage.getItem("dejaml.liveRunLayout")).toBe("campus");
  });

  it("lets the reader open the lab by hand and hand it back to the study", () => {
    render(<LiveRun {...props} log={logOf(until(byType("lab_output")))} />);
    const slider = screen.getByLabelText("Take the lab apart") as HTMLInputElement;
    expect(slider.value).toBe("8");
    fireEvent.change(slider, { target: { value: "90" } });
    expect(slider.value).toBe("90");
    fireEvent.click(screen.getByRole("button", { name: "Follow the study" }));
    expect(slider.value).toBe("8");
  });

  it("never renders the paper value before the reveal", () => {
    const events = blindedStream();
    const reveal = events.findIndex(byType("target_revealed"));
    const { rerender } = render(<LiveRun {...props} log={logOf(events.slice(0, 1))} />);
    for (let end = 2; end <= reveal; end += 1) {
      act(() => rerender(<LiveRun {...props} log={logOf(events.slice(0, end))} />));
      expect(screen.getByTestId("lab-paper-value").textContent).toBe("Sealed");
      expect(document.body.innerHTML).not.toMatch(SENTINEL_TEXT);
    }
    act(() => rerender(<LiveRun {...props} log={logOf(events)} />));
    expect(screen.getByTestId("lab-paper-value").textContent).toMatch(SENTINEL_TEXT);
    expect(within(screen.getByTestId("layer-paper")).getByText(/^Reports /u)).toBeTruthy();
  });
});
