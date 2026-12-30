import { useEffect, useRef, useState } from "react";

import type { ExplodedLabModel, LayerId, LayerState } from "../../lib/exploded-lab";
import { ExplodedLab } from "../lab/ExplodedLab";

const STEPS = [
  {
    when: "Read",
    title: "It reads the paper and finds the code",
    text: "One agent looks for a number the paper reports, with the page it is on. Another opens the paper's GitHub repository and finds the code behind that number. The number itself is then sealed, so the agents who run and judge the experiment never see it.",
  },
  {
    when: "Plan",
    title: "It plans the run, and fixed rules check the plan",
    text: "A planner writes down the exact command, packages and data. Ordinary code, not a model, then approves or refuses the plan. It refuses GPUs, unknown download sites and any plan that mentions the result it expects. Packages and data are fetched and checked before the lab exists.",
  },
  {
    when: "Run",
    title: "It closes the lab and runs the experiment",
    text: "The code runs in a sealed container with no network, a read-only system, and limits on CPU, memory and time. You watch its output live. The approved command is run again to see how much the result moves by itself.",
  },
  {
    when: "Review",
    title: "A reviewer judges the run without the answer",
    text: "The measured result is locked first. Then a separate agent checks whether the run was a fair repeat of the paper's experiment. It still has not seen the paper's number, so it cannot favour a result that happens to match.",
  },
  {
    when: "Compare",
    title: "It opens the number, compares, and destroys the lab",
    text: "Code compares the two numbers and sets the verdict. A supervising agent can make the verdict more cautious, never more generous. The lab is deleted and checked to be gone. You get the result with its evidence, and a report to download.",
  },
];

const NAMES: Array<[LayerId, string]> = [
  ["paper", "Your paper"],
  ["network", "No network"],
  ["system", "Read-only system"],
  ["runs", "The run"],
  ["inputs", "Verified inputs"],
  ["image", "Fixed system image"],
];

type Beat = {
  /** Where on the timeline this happens: 1.5 is halfway from the second step to the third. */
  at: number;
  openness?: number;
  running?: boolean;
  revealed?: boolean;
  layers: Partial<Record<LayerId, [LayerState, string]>>;
};

/**
 * What changes in the drawing, in order. Each beat keeps everything before it, and
 * at most one layer is bright at a time, so the eye always has one place to look.
 */
export const BEATS: Beat[] = [
  {
    at: 0,
    openness: 0.9,
    layers: {
      paper: ["active", "Being read. Its number is sealed"],
      network: ["waiting", "Closes the lab later"],
      system: ["waiting", "Added when the lab is made"],
      runs: ["waiting", "Waits for the plan"],
      inputs: ["waiting", "Not fetched yet"],
      image: ["waiting", "Not chosen yet"],
    },
  },
  { at: 1, layers: { paper: ["set", "Its number stays outside the lab"], image: ["active", "Chosen by the plan"] } },
  {
    at: 1.45,
    openness: 0.75,
    layers: { image: ["set", "The same image for every run"], inputs: ["active", "Packages and data, being checked"] },
  },
  {
    at: 2,
    openness: 0.55,
    layers: { inputs: ["set", "Packages and data, checked by hash"], system: ["active", "Capped CPU, memory and time"] },
  },
  { at: 2.25, openness: 0.3, layers: { system: ["set", "Capped CPU, memory and time"], network: ["active", "Nothing gets in or out"] } },
  {
    at: 2.5,
    openness: 0.08,
    running: true,
    layers: { network: ["set", "Nothing gets in or out"], runs: ["active", "Running the paper's own code"] },
  },
  { at: 3, openness: 0.6, running: false, layers: { runs: ["set", "Finished. Its result is locked"] } },
  { at: 4, openness: 0.8, revealed: true, layers: { paper: ["active", "Its number is open"] } },
  { at: 4.26, layers: { paper: ["set", "Its number is open"], network: ["removed", "Deleted"] } },
  { at: 4.32, layers: { system: ["removed", "Deleted"] } },
  { at: 4.38, layers: { runs: ["removed", "Its result is in your report"] } },
  { at: 4.44, layers: { inputs: ["removed", "Deleted with the lab"] } },
  { at: 4.52, layers: { image: ["removed", "The lab is gone"] } },
];

/** The drawing at one beat: every beat up to it, applied in order. */
export function labAtBeat(index: number): ExplodedLabModel {
  const layers = {} as Record<LayerId, [LayerState, string]>;
  const lab = { openness: 1, running: false, revealed: false };
  for (const beat of BEATS.slice(0, index + 1)) {
    Object.assign(layers, beat.layers);
    lab.openness = beat.openness ?? lab.openness;
    lab.running = beat.running ?? lab.running;
    lab.revealed = beat.revealed ?? lab.revealed;
  }
  return {
    ...lab,
    layers: NAMES.map(([id, title]) => ({ id, title, state: layers[id][0], detail: layers[id][1] })),
    packages: 7,
    dataset: true,
    runs: [{ key: "run", state: layers.runs[0], load: 0.7 }],
  };
}

/**
 * How far a reading line has come down the timeline, from 0 at the first step's
 * marker. Past the last marker it goes on to the end of the list.
 */
export function timelinePosition(line: number, markers: readonly number[], end: number): number {
  const stops = [...markers, end];
  let position = 0;
  for (let index = 0; index < markers.length; index += 1) {
    const [from, to] = [stops[index]!, stops[index + 1]!];
    if (line < from) break;
    position = index + Math.min(1, (line - from) / Math.max(1, to - from));
  }
  return position;
}

/** A study as a timeline, read beside the same drawing a real study uses. Scrolling fills the line and builds the lab. */
export function HowItWorks() {
  const list = useRef<HTMLOListElement | null>(null);
  const [beat, setBeat] = useState(0);
  const [step, setStep] = useState(0);

  useEffect(() => {
    let frame = 0;
    const measure = () => {
      frame = 0;
      const node = list.current;
      if (!node) return;
      const markers = [...node.querySelectorAll(".how-marker")].map((marker) => {
        const box = marker.getBoundingClientRect();
        return box.top + box.height / 2;
      });
      const box = node.getBoundingClientRect();
      if (!markers.length || !box.height) return;
      const line = window.innerHeight * (window.innerWidth > 820 ? 0.62 : 0.68);
      const position = timelinePosition(line, markers, box.bottom);
      const last = markers.at(-1)!;
      node.style.setProperty("--line-top", `${markers[0]! - box.top}px`);
      node.style.setProperty("--line-height", `${last - markers[0]!}px`);
      node.style.setProperty("--line-filled", String(Math.min(1, Math.max(0, (line - markers[0]!) / Math.max(1, last - markers[0]!)))));
      setStep(Math.min(STEPS.length - 1, Math.floor(position)));
      setBeat(BEATS.findLastIndex((item) => item.at <= position));
    };
    const queue = () => {
      if (!frame) frame = requestAnimationFrame(measure);
    };
    measure();
    window.addEventListener("scroll", queue, { passive: true });
    window.addEventListener("resize", queue);
    void document.fonts?.ready.then(queue);
    return () => {
      window.removeEventListener("scroll", queue);
      window.removeEventListener("resize", queue);
      if (frame) cancelAnimationFrame(frame);
    };
  }, []);

  return (
    <section className="home-section" id="how-it-works" aria-labelledby="how-title">
      <h2 id="how-title">How it works</h2>
      <div className="how">
        <ol className="how-steps" ref={list}>
          {STEPS.map((item, index) => (
            <li key={item.title} data-state={index === step ? "current" : index < step ? "done" : "ahead"}>
              <span className="how-marker" aria-hidden="true" />
              <p className="how-when">{item.when}</p>
              <h3>{item.title}</h3>
              <p>{item.text}</p>
            </li>
          ))}
        </ol>
        <div className="how-lab">
          <ExplodedLab model={labAtBeat(beat)} label={`The lab at this step: ${STEPS[step]!.title}`} controls={false} />
        </div>
      </div>
    </section>
  );
}
