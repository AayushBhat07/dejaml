import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { App } from "../../App";
import { LAYER_PARTS, plannedLab } from "../../lib/exploded-lab";
import type { RunClient } from "../../lib/run-client";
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
    const footer = within(screen.getByRole("contentinfo"));
    expect(footer.getByRole("link", { name: "Privacy" }).getAttribute("href")).toBe("/privacy");
    expect(footer.getByRole("link", { name: "Report a problem" }).getAttribute("href")).toMatch(/\/issues$/u);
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
