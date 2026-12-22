import type { RunEvent } from "@dejaml/contracts";

import type { Blinding } from "./blinding";
import type { AgentCard, LabCard, Preparation, RunView, StreamItem } from "./types";

/** The dashboard as built so far, while the events are read in order. */
export type RunState = {
  /** The stream comes from separate native agents. */
  readonly native: boolean;
  readonly cards: Map<string, AgentCard>;
  /** The live card for an engineer label (`engineer-1`): its agent id, or a placeholder key before it starts. */
  readonly byLabel: Map<string, string>;
  /** A waiting engineer card that became a running agent: events filed under the old key move with it. */
  readonly aliases: Map<string, string>;
  readonly labs: Map<string, LabCard>;
  readonly labLabel: Map<string, string>;
  readonly stream: StreamItem[];
  readonly startedStages: Set<string>;
  readonly failedStages: Set<string>;
  latestStage: string | null;
  executingRound: number;
  readonly preparation: Preparation;
  readonly blinding: Blinding;
  readonly view: Omit<RunView, "cards" | "debuggerNote" | "labs" | "stream" | "stages" | "currentStage" | "preparation">;
};

/** One event and what the reducers have found out about its row in the stream. */
export type EventRow = {
  readonly event: RunEvent;
  readonly payload: Record<string, unknown>;
  agentKey: string | null;
  lab: LabCard | null;
  text: string;
  detail: string | null;
};
