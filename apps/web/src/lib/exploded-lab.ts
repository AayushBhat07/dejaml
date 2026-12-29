import type { CampusModel } from "./campus";
import { formatElapsed, type LabCard, type RunView } from "./live-run";

/**
 * The exploded lab is a drawing of the one disposable lab a study runs in,
 * taken apart into the layers that keep it honest. Every layer's state and
 * text comes from the run's own events (through `analyzeRun`): a layer is
 * drawn solid only after an event confirmed it, and as an outline before that
 * and after the lab was destroyed.
 */

export type LayerId = "paper" | "network" | "system" | "runs" | "inputs" | "image";
export type LayerState = "waiting" | "active" | "set" | "failed" | "removed";

export type LabLayer = { id: LayerId; title: string; detail: string; state: LayerState };

/** One engineer's run of the experiment, drawn as one block on the runs layer. */
export type RunBlock = { key: string; state: LayerState; load: number };

export type ExplodedLabModel = {
  /** Top to bottom, the order they are read in. */
  layers: LabLayer[];
  packages: number;
  dataset: boolean;
  runs: RunBlock[];
  /** How far apart the study itself holds the layers: 1 is fully apart, 0 is a closed box. */
  openness: number;
  running: boolean;
  /** The paper's number, once the study revealed it. */
  revealed: boolean;
  /** Describes labs in general, not one study: every part is drawn, and nothing is claimed to exist yet. */
  illustration?: boolean;
};

/** What each layer is made of, numbered as in the drawing. True of every lab, so it never needs an event. */
export const LAYER_PARTS: Record<LayerId, Array<{ name: string; text: string }>> = {
  paper: [
    { name: "The number", text: "Sealed under a hash before any agent starts, and opened only for the final comparison." },
    { name: "The text", text: "Read page by page, so every quote points back to its page." },
  ],
  network: [
    { name: "The lid", text: "The lab is created with no network at all, not with a firewall that could be opened." },
    { name: "The unplugged cable", text: "The experiment cannot download, upload or call anything." },
    { name: "The bolts", text: "The setting is fixed when the lab is made. A running command cannot change it." },
  ],
  system: [
    { name: "The glass", text: "The system files can be read but not changed." },
    { name: "The dials", text: "Limits on CPU, memory, number of processes and time." },
    { name: "The lock", text: "Commands run as an ordinary user with every extra privilege removed." },
  ],
  runs: [
    { name: "One machine per engineer", text: "Each engineer works in a separate lab and cannot see the others." },
    { name: "The command", text: "The one the approved plan names, with its output recorded." },
    { name: "The meter", text: "While a study runs, the lit bars are the share of the CPU limit in use." },
  ],
  inputs: [
    { name: "The packages", text: "Downloaded before the lab exists, each checked against its hash." },
    { name: "The dataset", text: "Fetched from an approved host before the run, with its hash on record." },
    { name: "The tray", text: "Everything the experiment may use is here before it starts." },
  ],
  image: [
    { name: "The layers", text: "A small Linux system, the same for every run." },
    { name: "Python", text: "The version the plan asks for." },
    { name: "The stamp", text: "The image is pinned by its digest, so it cannot change unnoticed." },
  ],
};

const DEAD = new Set<LabCard["state"]>(["removed", "cleanup_failed"]);

const count = (value: number, one: string) => `${value} ${one}${value === 1 ? "" : "s"}`;

/** The experiment itself, not the setup commands before it. Older recordings only ever ran the experiment. */
const experimenting = (lab: LabCard) => lab.officialRequested || lab.label === null;
/** Commands that run before `lab_ready` install the verified inputs. */
const settingUp = (lab: LabCard) => (lab.state === "running" || lab.state === "idle") && lab.environment === null && !experimenting(lab);

function runState(lab: LabCard): LayerState {
  if (lab.official) return lab.official.exitCode === 0 ? "set" : "failed";
  if (lab.state === "running" && experimenting(lab)) return "active";
  if (lab.state === "failed" || lab.state === "timed_out" || lab.state === "cancelled") return "failed";
  return "waiting";
}

function runText(lab: LabCard, now: number): string {
  const name = lab.label ?? "The lab";
  if (lab.official)
    return lab.official.exitCode === null
      ? `${name} stopped before it finished`
      : `${name} finished with exit code ${lab.official.exitCode}`;
  if (settingUp(lab)) return `${name} is setting up its lab`;
  if (lab.current?.running && experimenting(lab))
    return `${name} running, ${formatElapsed(Math.max(0, now - Date.parse(lab.current.startedAt)))}`;
  if (lab.state === "timed_out") return `${name} timed out`;
  if (lab.state === "failed" || lab.state === "cancelled") return `${name} ${lab.state}`;
  return `${name} is ready`;
}

/** Share of the lab's CPU limit in the last telemetry sample, 0 to 1. */
function cpuLoad(lab: LabCard): number {
  const sample = lab.telemetry.at(-1);
  if (!sample) return 0;
  return Math.min(1, Math.max(0, sample.cpuPercent / ((sample.cpuLimit ?? 1) * 100)));
}

export function explodedLab(view: RunView, campus: CampusModel, now: number): ExplodedLabModel {
  const round = Math.max(1, ...view.labs.map((lab) => lab.round));
  const labs = view.labs.filter((lab) => lab.round === round);
  const lab = labs.find((item) => item.isolation) ?? null;
  const { preparation } = view;
  const destroyed = campus.labPresence === "removed";
  const preparing = !lab && view.stages.some((step) => step.id === "preparing" && step.state === "current");
  /** What a confirmed layer looks like now: solid while the lab exists, an outline once it is gone. */
  const kept: LayerState = destroyed ? "removed" : "set";
  const pending: LayerState = preparing ? "active" : "waiting";

  const image = lab?.image ?? preparation.image;
  const packages = preparation.wheels?.count ?? 0;
  const dataset = preparation.dataset !== null;
  const inputs = [packages ? count(packages, "package") : null, dataset ? "one dataset" : null].filter(Boolean).join(" and ");
  const isolation = lab?.isolation ?? null;
  const offline = isolation?.network === "none";
  const limits = isolation
    ? [
        isolation.cpus !== null ? count(isolation.cpus, "CPU") : null,
        isolation.memoryMb !== null ? `${isolation.memoryMb} MB` : null,
        isolation.timeoutSeconds !== null ? `${isolation.timeoutSeconds} s limit` : null,
      ].filter(Boolean)
    : [];
  const engineer = view.cards.find((card) => card.role === "lab_engineer" && card.placeholder);
  const states = labs.map(runState);
  const running = labs.some((item) => !DEAD.has(item.state) && item.state === "running" && experimenting(item));
  const installing = labs.some(settingUp);

  return {
    layers: [
      {
        id: "paper",
        title: "Paper",
        detail: campus.paper.value
          ? `Reports ${campus.paper.value}`
          : campus.paper.sealed
            ? "Its number is sealed, outside the lab"
            : "Its number is shown after the comparison",
        state: campus.paper.value ? "set" : "active",
      },
      {
        id: "network",
        title: "No network",
        detail: !isolation ? "Checked when the lab is made" : offline ? "Nothing gets in or out" : `Network is ${isolation.network}`,
        state: !isolation ? "waiting" : offline ? kept : "failed",
      },
      {
        id: "system",
        title: "Read-only system",
        detail: !isolation
          ? "Checked when the lab is made"
          : isolation.readOnlyRoot
            ? limits.join(", ") || "The system cannot be changed"
            : "The system could be changed",
        state: !isolation ? "waiting" : isolation.readOnlyRoot ? kept : "failed",
      },
      {
        id: "runs",
        title: labs.length > 1 ? `${labs.length} independent runs` : "The run",
        detail: labs.length
          ? labs.map((item) => runText(item, now)).join("; ")
          : (engineer?.waitingReason ?? "Starts when the lab is ready").replace(/\.$/u, ""),
        state: states.includes("active")
          ? "active"
          : states.includes("failed")
            ? "failed"
            : states.length && states.every((state) => state === "set")
              ? kept
              : "waiting",
      },
      {
        id: "inputs",
        title: "Verified inputs",
        detail: preparation.failure
          ? preparation.failure
          : inputs
            ? `${inputs[0]!.toUpperCase()}${inputs.slice(1)}, checked by hash${installing ? ", being installed" : ""}`
            : lab
              ? "No packages or data were added"
              : "Packages and data, checked by hash",
        state: preparation.failure ? "failed" : installing ? "active" : inputs || lab ? kept : pending,
      },
      {
        id: "image",
        title: "Fixed system image",
        detail: image ?? "The same image for every run",
        state: image ? kept : pending,
      },
    ],
    packages,
    dataset,
    runs: labs.map((item) => ({ key: item.labId, state: runState(item), load: cpuLoad(item) })),
    openness: lab && !destroyed ? 0.08 : preparing ? 0.5 : 0.8,
    running,
    revealed: campus.paper.value !== null,
  };
}

/** The lab before any study: what each layer is for. `chosen` is true once a paper is picked. */
export function plannedLab(chosen: boolean, starting = false): ExplodedLabModel {
  const layer = (id: LayerId, title: string, detail: string): LabLayer => ({ id, title, detail, state: "waiting" });
  return {
    layers: [
      {
        id: "paper",
        title: "Your paper",
        detail: chosen ? "Ready. Its number stays outside the lab" : "Its number stays outside the lab",
        state: chosen ? "set" : "waiting",
      },
      layer("network", "No network", "Nothing gets in or out"),
      layer("system", "Read-only system", "Capped CPU, memory and time"),
      layer("runs", "The runs", "Engineers who never see the number"),
      layer("inputs", "Verified inputs", "Packages and data, checked by hash"),
      layer("image", "Fixed system image", "The same image for every run"),
    ],
    packages: 0,
    dataset: false,
    runs: [],
    openness: starting ? 0.08 : chosen ? 0.62 : 0.8,
    running: false,
    revealed: false,
    illustration: true,
  };
}
