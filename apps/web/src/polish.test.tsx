import type { RunEvent } from "@dejaml/contracts";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { App } from "./App";
import type { PastStudy, RunClient, RunSubscription } from "./lib/run-client";

const config = { providers: [{ id: "p", label: "P", models: ["m"] }], arxivLinks: true, pastStudies: true };
let subscription: RunSubscription | null = null;

function liveClient(overrides: Partial<RunClient> = {}): RunClient {
  return {
    mode: "live",
    config: async () => config,
    createRun: async () => ({ runId: "run_created" }),
    subscribe: (_runId, _after, given) => {
      subscription = given;
      return () => undefined;
    },
    cancel: async () => undefined,
    reportUrl: () => null,
    ...overrides,
  };
}
const show = async (client: RunClient) => {
  await act(async () => {
    render(<App client={client} />);
  });
};
const study = (runId: string, change: Partial<PastStudy> = {}): PastStudy => ({
  runId,
  title: `Paper ${runId}`,
  arxivId: null,
  claim: null,
  startedAt: "2026-12-30T10:00:00Z",
  finishedAt: "2026-12-30T10:12:00Z",
  result: "inconclusive",
  comparison: null,
  ...change,
});

beforeEach(() => {
  subscription = null;
  window.history.replaceState(null, "", "/");
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  window.localStorage.clear();
  window.history.replaceState(null, "", "/");
});

describe("arXiv link", () => {
  it("fetches the paper and selects it like a dropped PDF", async () => {
    const arxivPaper = vi.fn(async () => new File(["%PDF-1.7\nbody"], "arXiv-2207.07048v1.pdf", { type: "application/pdf" }));
    await show(liveClient({ arxivPaper }));
    fireEvent.change(screen.getByLabelText("Or paste an arXiv link"), { target: { value: " https://arxiv.org/abs/2207.07048 " } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Get paper" }));
    });
    expect(await screen.findByText("arXiv-2207.07048v1.pdf")).toBeTruthy();
    expect(arxivPaper).toHaveBeenCalledWith("https://arxiv.org/abs/2207.07048");
  });

  it("keeps the link and says what went wrong when the paper can't be fetched", async () => {
    await show(liveClient({ arxivPaper: () => Promise.reject(new Error("arXiv has no PDF for 2207.99999. Check the ID.")) }));
    const field = screen.getByLabelText("Or paste an arXiv link") as HTMLInputElement;
    fireEvent.change(field, { target: { value: "2207.99999" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Get paper" }));
    });
    expect((await screen.findByRole("alert")).textContent).toContain("arXiv has no PDF");
    expect(field.value).toBe("2207.99999");
  });
});

describe("Past studies", () => {
  it("lists studies with their verdicts and loads older ones", async () => {
    window.history.replaceState(null, "", "/studies");
    const pastStudies = vi.fn(async (offset: number) =>
      offset === 0
        ? {
            studies: [
              study("run_2", { result: "not_reproduced", comparison: { paper: 81.66, observed: 79.88, unit: "percent" } }),
              study("run_1", { startedAt: "2026-12-30T09:00:00Z", result: null, finishedAt: null }),
            ],
            more: true,
          }
        : { studies: [study("run_0", { startedAt: "2026-12-30T08:00:00Z" })], more: false },
    );
    await show(liveClient({ pastStudies }));
    const link = await screen.findByRole("link", { name: /Paper run_2/u });
    expect(link.getAttribute("href")).toBe("/?run=run_2");
    expect(link.textContent).toContain("Not reproduced");
    expect(link.textContent).toContain("paper 81.66%, ours 79.88%");
    expect(link.textContent).toContain("took 12 min");
    expect(screen.getByRole("link", { name: /Paper run_1/u }).textContent).toContain("Running");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Show older studies" }));
    });
    expect(pastStudies).toHaveBeenLastCalledWith(2);
    expect(screen.getAllByRole("listitem")).toHaveLength(3);
    expect(screen.queryByRole("button", { name: "Show older studies" })).toBeNull();
  });

  it("is not offered, and says so, when the server keeps its list off", async () => {
    window.history.replaceState(null, "", "/studies");
    const pastStudies = vi.fn();
    await show(liveClient({ config: async () => ({ ...config, pastStudies: false }), pastStudies }));
    expect(await screen.findByText(/doesn't list its studies/u)).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Past studies" })).toBeNull();
    expect(pastStudies).not.toHaveBeenCalled();
  });
});

describe("Finished alert", () => {
  const event = (sequence: number, type: string, publicPayload: Record<string, unknown> = {}): RunEvent => ({
    id: `e${sequence}`,
    runId: "run_x",
    sequence,
    timestamp: "2026-12-30T10:00:00Z",
    actor: "system",
    type,
    status: "completed",
    summary: type,
    evidence: [],
    publicPayload,
  });
  const ending = [event(2, "study_result", { status: "not_reproduced", reasons: [] }), event(3, "run_finished", {})];
  // Two steps, because React renders what the events changed only when the first one ends.
  const send = async (events: RunEvent[], wait: number) => {
    await act(async () => {
      for (const item of events) subscription!.onEvent(item);
      await vi.advanceTimersByTimeAsync(100);
    });
    await act(async () => vi.advanceTimersByTimeAsync(wait));
  };
  let sent: string[];

  beforeEach(() => {
    vi.useFakeTimers();
    sent = [];
    class FakeNotification {
      static permission = "default";
      static requestPermission = async () => (FakeNotification.permission = "granted");
      constructor(title: string) {
        sent.push(title);
      }
    }
    vi.stubGlobal("Notification", FakeNotification);
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    window.history.replaceState(null, "", "/?run=run_x");
  });
  const askForIt = () =>
    act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Notify me when done" }));
    });

  it("notifies once when a study this page watched ends, without any value", async () => {
    await show(liveClient());
    await send([event(1, "run_created")], 2_000);
    expect(document.title).toMatch(/^Running · /u);
    await askForIt();
    expect(screen.getByRole("button", { name: "Will notify you" })).toBeTruthy();
    await send(ending, 200);
    expect(sent).toEqual(["Study finished: Not reproduced"]);
    expect(document.title).toMatch(/^Not reproduced · /u);
    expect(screen.getByRole("link", { name: "Past studies" })).toBeTruthy();
  });

  it("stays quiet when nobody asked, and when an old study is opened again", async () => {
    await show(liveClient());
    await send([event(1, "run_created")], 2_000);
    await send(ending, 200);
    expect(sent).toEqual([]);
    window.localStorage.setItem("dejaml.notifyWhenDone", "1");
    (Notification as unknown as { permission: string }).permission = "granted";
    document.body.innerHTML = "";
    await show(liveClient());
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    await send([event(1, "run_created"), ...ending], 3_000);
    expect(sent).toEqual([]);
  });
});
