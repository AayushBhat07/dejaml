import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { App } from "../../App";
import { LAYER_PARTS, plannedLab } from "../../lib/exploded-lab";
import type { RunClient } from "../../lib/run-client";
import { BEATS, labAtBeat, timelinePosition } from "./HowItWorks";
import { gapOf, ResultsChart, STUDIES } from "./ResultsChart";
import { ExplodedLab } from "../lab/ExplodedLab";

const client = (mode: "live" | "replay"): RunClient => ({
  mode,
  createRun: async () => ({ runId: "run_x" }),
  subscribe: () => () => undefined,
  cancel: async () => undefined,
  reportUrl: () => null,
});

afterEach(() => {
  document.body.innerHTML = "";
  window.history.replaceState(null, "", "/");
});

describe("start page", () => {
  it("explains the product under the form, and every in-page link has a target", () => {
    render(<App client={client("live")} />);
    for (const name of ["New study", "How it works", "What you get back", "Which papers work", "What happens to your paper", "Questions"])
      expect(screen.getByRole("heading", { name })).toBeTruthy();
    const anchors = [...document.querySelectorAll<HTMLAnchorElement>('a[href^="/#"]')].map((link) => link.getAttribute("href")!.slice(2));
    expect(anchors.length).toBeGreaterThan(4);
    for (const id of anchors) expect(document.getElementById(id), id).toBeTruthy();
    const menu = within(screen.getByRole("navigation", { name: "Main" }));
    expect(menu.getByRole("link", { name: "Gallery" }).getAttribute("href")).toMatch(/\/dejaml\/gallery\/$/u);
    const footer = within(screen.getByRole("contentinfo"));
    expect(footer.getByRole("link", { name: "Privacy" }).getAttribute("href")).toBe("/privacy");
    expect(footer.getByRole("link", { name: "Report a problem" }).getAttribute("href")).toMatch(/\/issues$/u);
  });

  it("marks one line of a list at a time while it has the focus", () => {
    render(<App client={client("live")} />);
    const lines = within(document.getElementById("papers")!).getAllByRole("listitem");
    expect(lines).toHaveLength(8);
    const picked = () => lines.filter((line) => line.dataset.picked === "true");
    expect(picked()).toEqual([]);
    fireEvent.focus(lines[5]!);
    expect(picked()).toEqual([lines[5]]);
    fireEvent.blur(lines[5]!);
    expect(picked()).toEqual([]);
  });

  it("leaves the explanation and footer out of a study", () => {
    window.history.replaceState(null, "", "/?run=run_x");
    render(<App client={client("live")} />);
    expect(screen.queryByRole("contentinfo")).toBeNull();
    expect(screen.queryByRole("heading", { name: "How it works" })).toBeNull();
  });
});

describe("text pages", () => {
  it.each([
    ["/privacy", "Privacy"],
    ["/terms", "Terms"],
    ["/no-such-page", "Page not found"],
  ])("serves %s", (path, name) => {
    window.history.replaceState(null, "", path);
    render(<App client={client("live")} />);
    expect(screen.getByRole("heading", { name, level: 1 })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "New study" })).toBeNull();
  });

  it("opens the start page at any path in a replay build", () => {
    window.history.replaceState(null, "", "/somewhere/dejaml");
    render(<App client={client("replay")} />);
    expect(screen.getByRole("heading", { name: "New study" })).toBeTruthy();
  });
});

describe("layer parts", () => {
  it("lists the parts of the picked layer, and none for a layer with a problem", () => {
    const model = plannedLab(false);
    const { rerender } = render(<ExplodedLab model={model} label="lab" />);
    fireEvent.click(within(screen.getByTestId("layer-network")).getByRole("button"));
    for (const part of LAYER_PARTS.network) expect(within(screen.getByTestId("layer-parts")).getByText(part.name)).toBeTruthy();

    const failed = { ...model, layers: model.layers.map((layer) => ({ ...layer, state: "failed" as const })) };
    rerender(<ExplodedLab model={failed} label="lab" />);
    expect(screen.queryByTestId("layer-parts")).toBeNull();
  });
});

describe("how it works", () => {
  it("brightens one layer at a time, and ends with the lab gone and the number open", () => {
    BEATS.forEach((_, index) => {
      expect(labAtBeat(index).layers.filter((layer) => layer.state === "active").length).toBeLessThanOrEqual(1);
      if (index) expect(BEATS[index]!.at).toBeGreaterThan(BEATS[index - 1]!.at);
    });
    const end = labAtBeat(BEATS.length - 1);
    expect(end.revealed).toBe(true);
    expect(end.layers.filter((layer) => layer.id !== "paper").every((layer) => layer.state === "removed")).toBe(true);
  });

  it("measures the reader's place between the timeline's markers", () => {
    const markers = [100, 300, 500];
    expect(timelinePosition(40, markers, 700)).toBe(0);
    expect(timelinePosition(200, markers, 700)).toBe(0.5);
    expect(timelinePosition(300, markers, 700)).toBe(1);
    expect(timelinePosition(600, markers, 700)).toBe(2.5);
    expect(timelinePosition(9000, markers, 700)).toBe(3);
  });
});

describe("results chart", () => {
  it("calls a study not reproduced exactly when its gap is larger than allowed", () => {
    expect(STUDIES.map(gapOf)).toEqual([-1.78, -0.6, 0.4, -0.1, 0.03, 0]);
    for (const study of STUDIES) expect(Math.abs(gapOf(study)) > study.allowed, study.name).toBe(study.status === "not_reproduced");
  });

  it("goes to the section named in the address when it opens", () => {
    const seen: string[] = [];
    const before = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (this: Element) {
      seen.push(this.id);
    };
    try {
      window.history.replaceState(null, "", "/#questions");
      render(<App client={client("live")} />);
    } finally {
      Element.prototype.scrollIntoView = before;
    }
    expect(seen).toEqual(["questions"]);
  });

  it("numbers the questions and keeps at most one answer open", () => {
    render(<App client={client("live")} />);
    const questions = [...document.querySelectorAll<HTMLButtonElement>(".accordion button")];
    const open = () => questions.flatMap((button, index) => (button.getAttribute("aria-expanded") === "true" ? [index + 1] : []));
    expect(questions.map((button) => button.querySelector(".accordion-number")!.textContent)).toEqual(
      questions.map((_, index) => String(index + 1).padStart(2, "0")),
    );
    for (const button of questions) expect(document.getElementById(button.getAttribute("aria-controls")!)).not.toBeNull();
    expect(open()).toEqual([1]);
    // The seventh question is in another group than the first.
    fireEvent.click(questions[6]!);
    expect(open()).toEqual([7]);
    fireEvent.click(questions[6]!);
    expect(open()).toEqual([]);
  });

  it("sorts, and shows a study's details from the keyboard", () => {
    render(<ResultsChart />);
    const order = () => screen.getAllByRole("rowheader").map((cell) => cell.textContent);
    expect(order()[0]).toBe("Urban Land Cover");
    const chart = screen.getByRole("group", { name: /^The paper's result and ours/u });
    fireEvent.keyDown(chart, { key: "ArrowDown" });
    expect(screen.getByRole("status").textContent).toBe(
      "Urban Land Cover: paper's result 81.66%, our result 79.88%, 1.78 lower, Not reproduced",
    );
    expect(document.querySelector(".dumbbell-card")!.textContent).toContain("Allowed±1");
    fireEvent.keyDown(chart, { key: "Escape" });
    expect(document.querySelector(".dumbbell-card")).toBeNull();
    fireEvent.keyDown(chart, { key: "s" });
    expect(order()[0]).toBe("pyts BOSS");
    fireEvent.click(screen.getByRole("button", { name: "Name" }));
    expect(order()[0]).toBe("GCM");
  });
});
