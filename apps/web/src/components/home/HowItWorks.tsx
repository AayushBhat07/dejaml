import { useEffect, useRef, useState } from "react";

import type { ExplodedLabModel, LayerId, LayerState } from "../../lib/exploded-lab";
import { ExplodedLab } from "../lab/ExplodedLab";

type Step = {
  title: string;
  text: string;
  openness: number;
  running?: boolean;
  revealed?: boolean;
  /** What each layer says and how it is drawn at this step, in the same code as a real study. */
  layers: Record<LayerId, [LayerState, string]>;
};

const NAMES: Array<[LayerId, string]> = [
  ["paper", "Your paper"],
  ["network", "No network"],
  ["system", "Read-only system"],
  ["runs", "The run"],
  ["inputs", "Verified inputs"],
  ["image", "Fixed system image"],
];

const STEPS: Step[] = [
  {
    title: "It reads the paper and finds the code",
    text: "One agent looks for a number the paper reports, with the page it is on. Another opens the paper's GitHub repository and finds the code behind that number. The number itself is then sealed, so the agents who run and judge the experiment never see it.",
    openness: 0.9,
    layers: {
      paper: ["active", "Being read. Its number is sealed"],
      network: ["waiting", "Made once the plan is approved"],
      system: ["waiting", "Made once the plan is approved"],
      runs: ["waiting", "Made once the plan is approved"],
      inputs: ["waiting", "Not fetched yet"],
      image: ["waiting", "Not chosen yet"],
    },
  },
  {
    title: "It plans the run, and fixed rules check the plan",
    text: "A planner writes down the exact command, packages and data. Ordinary code, not a model, then approves or refuses the plan. It refuses GPUs, unknown download sites and any plan that mentions the result it expects. Packages and data are fetched and checked before the lab exists.",
    openness: 0.62,
    layers: {
      paper: ["set", "Its number stays outside the lab"],
      network: ["waiting", "Made once the plan is approved"],
      system: ["waiting", "Made once the plan is approved"],
      runs: ["waiting", "Waiting for the plan"],
      inputs: ["active", "Packages and data, being checked"],
      image: ["set", "Chosen by the plan"],
    },
  },
  {
    title: "It closes the lab and runs the experiment",
    text: "The code runs in a sealed container with no network, a read-only system, and limits on CPU, memory and time. You watch its output live. The approved command is run again to see how much the result moves by itself.",
    openness: 0.08,
    running: true,
    layers: {
      paper: ["set", "Its number stays outside the lab"],
      network: ["set", "Nothing gets in or out"],
      system: ["set", "Capped CPU, memory and time"],
      runs: ["active", "Running the paper's own code"],
      inputs: ["set", "Packages and data, checked by hash"],
      image: ["set", "The same image for every run"],
    },
  },
  {
    title: "A reviewer judges the run without the answer",
    text: "The measured result is locked first. Then a separate agent checks whether the run was a fair repeat of the paper's experiment. It still has not seen the paper's number, so it cannot favour a result that happens to match.",
    openness: 0.55,
    layers: {
      paper: ["set", "Still sealed"],
      network: ["set", "Nothing gets in or out"],
      system: ["set", "Capped CPU, memory and time"],
      runs: ["set", "Finished. Its result is locked"],
      inputs: ["set", "Packages and data, checked by hash"],
      image: ["set", "The same image for every run"],
    },
  },
  {
    title: "It opens the number, compares, and destroys the lab",
    text: "Code compares the two numbers and sets the verdict. A supervising agent can make the verdict more cautious, never more generous. The lab is deleted and checked to be gone. You get the result with its evidence, and a report to download.",
    openness: 0.85,
    revealed: true,
    layers: {
      paper: ["set", "Its number is open"],
      network: ["removed", "The lab is gone"],
      system: ["removed", "The lab is gone"],
      runs: ["removed", "Its result is in your report"],
      inputs: ["removed", "Deleted with the lab"],
      image: ["removed", "The lab is gone"],
    },
  },
];

const modelOf = (step: Step): ExplodedLabModel => ({
  layers: NAMES.map(([id, title]) => ({ id, title, state: step.layers[id][0], detail: step.layers[id][1] })),
  packages: step.layers.inputs[0] === "waiting" ? 0 : 7,
  dataset: step.layers.inputs[0] !== "waiting",
  runs: [{ key: "run", state: step.layers.runs[0], load: 0.7 }],
  openness: step.openness,
  running: step.running ?? false,
  revealed: step.revealed ?? false,
});

/** The five steps of a study, read beside the same drawing a real study uses. The step in view sets the drawing. */
export function HowItWorks() {
  const list = useRef<HTMLOListElement | null>(null);
  const [current, setCurrent] = useState(0);

  useEffect(() => {
    if (typeof IntersectionObserver === "undefined" || !list.current) return;
    const items = [...list.current.children];
    // A step is current while it crosses a thin band a little below the middle of the window.
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) if (entry.isIntersecting) setCurrent(items.indexOf(entry.target));
      },
      { rootMargin: "-55% 0px -40% 0px" },
    );
    items.forEach((item) => observer.observe(item));
    return () => observer.disconnect();
  }, []);

  return (
    <section className="home-section" id="how-it-works" aria-labelledby="how-title">
      <h2 id="how-title">How it works</h2>
      <div className="how">
        <ol className="how-steps" ref={list}>
          {STEPS.map((step, index) => (
            <li key={step.title} data-current={index === current}>
              <h3>{step.title}</h3>
              <p>{step.text}</p>
            </li>
          ))}
        </ol>
        <div className="how-lab">
          <ExplodedLab model={modelOf(STEPS[current]!)} label={`The lab at this step: ${STEPS[current]!.title}`} controls={false} />
        </div>
      </div>
    </section>
  );
}
