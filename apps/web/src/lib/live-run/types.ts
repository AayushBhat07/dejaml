import type { Blinding } from "./blinding";

import type { RunEvent } from "@dejaml/contracts";

export type Role = RunEvent["actor"];

export type AgentStatus = "waiting" | "running" | "using_tool" | "blocked" | "reviewing" | "done" | "failed" | "cancelled";

export const TERMINAL_AGENT_STATUSES: ReadonlySet<AgentStatus> = new Set(["done", "failed", "cancelled"]);

export type AgentCard = {
  /** Stable React key: the agent id, or `role:<role>` / `engineer:<label>` before an instance exists. */
  key: string;
  agentId: string | null;
  role: Role;
  label: string | null;
  status: AgentStatus;
  startedAt: string | null;
  endedAt: string | null;
  /** The latest public activity: a summary, a tool name, a lab step. Never model text. */
  activity: string;
  /** Why the card waits or is blocked, in the study's own dependency terms. */
  waitingReason: string | null;
  /** Tool calls so far; null where the stream has no tool calls (older recorded runs). */
  toolCalls: number | null;
  turns: number;
  tokens: { input: number; output: number } | null;
  warnings: number;
  failures: number;
  failureReason: string | null;
  parentAgentId: string | null;
  /** A role with no instance yet. */
  placeholder: boolean;
};

export type TerminalLine = { stream: "stdout" | "stderr"; text: string; key: string };

export type LabState = "creating" | "ready" | "running" | "idle" | "failed" | "cancelled" | "timed_out" | "removed" | "cleanup_failed";

export type LabCard = {
  labId: string;
  /** The engineer this lab belongs to, such as `engineer-1`; null until the stream names it. */
  label: string | null;
  state: LabState;
  image: string | null;
  platform: string | null;
  isolation: {
    network: string;
    readOnlyRoot: boolean;
    sealed: boolean | null;
    cpus: number | null;
    memoryMb: number | null;
    pids: number | null;
    timeoutSeconds: number | null;
    lifetimeSeconds: number | null;
  } | null;
  createdAt: string;
  endedAt: string | null;
  /** The latest command the lab ran or is running. */
  current: {
    step: number | null;
    text: string;
    startedAt: string;
    running: boolean;
    exitCode: number | null;
    durationMs: number | null;
    timedOut: boolean;
  } | null;
  steps: number;
  /** The approved command's run, once the engineer ran it. */
  official: { exitCode: number | null; durationMs: number | null; summary: string; command: string | null } | null;
  /** The engineer asked for the approved command; before that, running commands only set the lab up or look around. */
  officialRequested: boolean;
  environment: string | null;
  lines: TerminalLine[];
  /** Lines the server held back from the live stream (kept in the bounded attempt log). */
  serverDroppedLines: number;
  /** Lines truncated inside single events by the server. */
  truncatedLines: number;
  telemetry: Array<{
    elapsedMs: number;
    cpuPercent: number;
    memoryBytes: number;
    memoryLimitBytes: number;
    pids: number;
    cpuLimit: number | null;
    pidLimit: number | null;
  }>;
  artifacts: Array<{ path: string; bytes: number | null; sha256: string | null }>;
  cleanup: { clean: boolean; summary: string; containerRemoved: boolean | null; verifiedAbsent: boolean | null } | null;
  cancelRequested: boolean;
  /** Execution round (1 unless the study re-planned). */
  round: number;
};

export type Category =
  | "agents"
  | "messages"
  | "tools"
  | "evidence"
  | "repository"
  | "claims"
  | "plan"
  | "preparation"
  | "lab"
  | "review"
  | "blinding"
  | "stages";

export type StreamItem = {
  event: RunEvent;
  category: Category;
  /** The agent card this event belongs to, if any. */
  agentKey: string | null;
  /** Public text for the row, redacted and bounded. */
  text: string;
  /** A sanitized command or tool list shown under the text. */
  detail: string | null;
  /** The lab the event belongs to, for evidence links. */
  labId: string | null;
};

export type StageStep = { id: string; label: string; state: "done" | "current" | "upcoming" | "skipped" | "failed" };

export type Preparation = {
  image: string | null;
  wheels: { count: number; manifestSha256: string | null } | null;
  dataset: string | null;
  failure: string | null;
};

export type CleanupSummary = {
  verified: boolean;
  summary: string;
  labsRemoved: number;
  labsTotal: number;
  dependenciesRemoved: boolean | null;
  datasetsRemoved: boolean | null;
  workDirRemoved: boolean | null;
  leftovers: number;
  liveAgents: number;
};

export type RunView = {
  /** The stream comes from separate native agents (as opposed to an older role-per-lane recording). */
  native: boolean;
  cards: AgentCard[];
  /** Shown instead of a Debugger card while no Debugger was needed. */
  debuggerNote: string | null;
  labs: LabCard[];
  stream: StreamItem[];
  stages: StageStep[];
  currentStage: string;
  preparation: Preparation;
  provider: string | null;
  model: string | null;
  caseId: string | null;
  /** The claim as everyone but the sealed target sees it: never a value or a page. */
  claim: { method: string; dataset: string; split: string; metric: string; unit: string } | null;
  blinding: Blinding;
  paperFileName: string | null;
  startedAt: string | null;
  endedAt: string | null;
  /** The run has finished (`run_finished`); nothing else will stream. */
  finished: boolean;
  /** The study's deterministic final status, from `study_result`. */
  result: { status: string; reasons: string[] } | null;
  runStatus: string | null;
  verdict: string | null;
  cleanup: CleanupSummary | null;
  cancelling: boolean;
};
