import { describe, expect, it } from "vitest";

import { studyTiming, studyUsage } from "./report.js";

const usage = (costUsd: number | null, tokens = 100) => ({
  inputTokens: tokens,
  outputTokens: tokens / 2,
  cacheReadTokens: 10,
  costUsd,
  providerAttempts: 2,
  toolCalls: 3,
});

describe("study usage (#16)", () => {
  it("keeps the priced cost and names unpriced agents instead of dropping the total", () => {
    const total = studyUsage([
      { name: "paper analyst (claude-sonnet-5-5)", usage: usage(0.25) },
      { name: "engineer-1 (devstral)", usage: usage(null) },
      { name: "reviewer-engineer-1 (claude-sonnet-5-5)", usage: usage(0.125) },
    ]);
    expect(total).toEqual({
      inputTokens: 300,
      outputTokens: 150,
      cacheReadTokens: 30,
      costUsd: 0.375,
      unpricedAgents: ["engineer-1 (devstral)"],
      providerAttempts: 6,
      toolCalls: 9,
    });
  });

  it("is null only when no agent that called a model had a price; an idle agent is not unpriced", () => {
    expect(studyUsage([{ name: "a (m)", usage: usage(null) }]).costUsd).toBeNull();
    const idle = { ...usage(null, 0), providerAttempts: 0 };
    expect(studyUsage([{ name: "idle (m)", usage: idle }])).toMatchObject({ costUsd: 0, unpricedAgents: [] });
    expect(studyUsage([])).toMatchObject({ costUsd: 0, unpricedAgents: [] });
  });
});

describe("study timing (#16)", () => {
  it("sums stage, lab and official-run time; a skipped stage is 0", () => {
    const timing = studyTiming({
      createdAt: "2026-12-07T10:00:00.000Z",
      endedAt: "2026-12-07T10:10:00.000Z",
      stages: [
        { stage: "ingesting", status: "completed", startedAt: "2026-12-07T10:00:00.000Z", endedAt: "2026-12-07T10:01:00.000Z" },
        { stage: "preparing", status: "completed", startedAt: "2026-12-07T10:01:00.000Z", endedAt: "2026-12-07T10:04:00.000Z" },
        { stage: "executing", status: "completed", startedAt: "2026-12-07T10:04:00.000Z", endedAt: "2026-12-07T10:09:00.000Z" },
        { stage: "reviewing", status: "skipped", startedAt: "2026-12-07T10:09:00.000Z", endedAt: "2026-12-07T10:09:30.000Z" },
        { stage: "deciding", status: "pending", startedAt: null, endedAt: null },
      ],
      commands: [{ durationMs: 1000, official: false }, { durationMs: 60_000, official: true }, { durationMs: 59_000, official: true }, {}],
    });
    expect(timing).toEqual({
      wallMs: 600_000,
      stageMs: { ingesting: 60_000, preparing: 180_000, executing: 300_000, reviewing: 0, deciding: 0 },
      labMs: 120_000,
      officialRunMs: 119_000,
      prepMs: 180_000,
    });
  });
});
