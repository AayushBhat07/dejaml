import type { ReactNode } from "react";

import { LINKS } from "../../lib/site-links";
import { Badge } from "../Badge";
import { RESULTS } from "../live/Completion";
import { HowItWorks } from "./HowItWorks";

/** Real studies run with DéjàML. The full records are in the repository, linked under the figure. */
const STUDIES = [
  {
    paper: "Urban Land Cover",
    method: "Random forest, test accuracy",
    said: 81.66,
    got: 79.88,
    tolerance: 1,
    digits: 2,
    unit: "%",
    status: "not_reproduced",
  },
  {
    paper: "ROCKET",
    method: "ECG200, mean accuracy over 10 runs",
    said: 0.906,
    got: 0.904,
    tolerance: 0.0053,
    digits: 3,
    unit: "",
    status: "partially_reproduced",
  },
  {
    paper: "pyts BOSS",
    method: "GunPoint, test accuracy",
    said: 1,
    got: 1,
    tolerance: 0.02,
    digits: 3,
    unit: "",
    status: "partially_reproduced",
  },
] as const;

/** One study on its own scale: the paper's number, how far off still counts, and what the rerun measured. */
function StudyRow({ study }: { study: (typeof STUDIES)[number] }) {
  const reach = Math.max(study.tolerance, Math.abs(study.got - study.said)) * 1.7;
  const at = (value: number) => `${50 + ((value - study.said) / reach) * 50}%`;
  const show = (value: number) => `${value.toFixed(study.digits)}${study.unit}`;
  const result = RESULTS[study.status]!;
  return (
    <li className="study-row">
      <div>
        <h3>{study.paper}</h3>
        <p className="muted">{study.method}</p>
      </div>
      <div className="study-line">
        <span
          className="study-band"
          style={{ left: at(study.said - study.tolerance), right: `calc(100% - ${at(study.said + study.tolerance)})` }}
        />
        <span className="study-mark" data-kind="paper" style={{ left: at(study.said) }}>
          <span>Paper {show(study.said)}</span>
        </span>
        <span className="study-mark" data-kind="rerun" style={{ left: at(study.got) }}>
          <span>Rerun {show(study.got)}</span>
        </span>
      </div>
      <div>
        <Badge tone={result.tone}>{result.label}</Badge>
      </div>
    </li>
  );
}

const VERDICTS = ["reproduced", "partially_reproduced", "not_reproduced", "inconclusive", "policy_blocked"] as const;

const QUESTIONS: Array<{ ask: string; answer: ReactNode }> = [
  {
    ask: "Does “not reproduced” mean the paper is wrong?",
    answer:
      "No. It means this code, with this data and these library versions, gave a different number from the one printed. Old library versions, a missing random seed or a different data split can all cause that. The report shows what was run, so you or the authors can look into it.",
  },
  {
    ask: "How long does a study take, and what does it cost?",
    answer:
      "It depends on the paper and the model. The Urban Land Cover study above took 2 minutes 23 seconds and $0.33 in model fees when we last ran it, and earlier runs of the same paper cost up to $2.21. Papers that train for longer take longer. Model fees go to whoever runs this server.",
  },
  {
    ask: "Can the agents cheat to hit the paper's number?",
    answer:
      "They are built not to have the chance. The number is sealed before they start, and the seal is a hash you can check afterwards. Any change they make to the code is recorded, and a changed run cannot be called fully reproduced.",
  },
  {
    ask: "My paper came back as inconclusive. Why?",
    answer:
      "DéjàML could not measure the claim fairly, so it did not guess. The usual reasons are missing data, code that needs a GPU, or a repository with no clear way to run the experiment. The result page names the reason.",
  },
  {
    ask: "Can I close the page while a study runs?",
    answer: "Yes. The study keeps running on the server. Keep the page's address, because it opens the same study again.",
  },
  {
    ask: "Is it safe to run a stranger's code?",
    answer:
      "The code never runs directly on the server's system. It runs in a throwaway container with no network, no extra privileges and fixed limits, and the container is deleted when the study ends.",
  },
];

/** Everything under the upload form: what a study does, what it returns, what it can take, and what happens to the paper. */
export function HomeSections() {
  return (
    <div className="home">
      <HowItWorks />

      <section className="home-section" id="results" aria-labelledby="results-title">
        <h2 id="results-title">What you get back</h2>
        <p className="home-lede">
          Two numbers side by side, a verdict, and the evidence behind it. These are three real studies. The shaded band is how far off the
          rerun may be and still match.
        </p>
        <ul className="studies">
          {STUDIES.map((study) => (
            <StudyRow key={study.paper} study={study} />
          ))}
        </ul>
        <p className="muted">
          The two matching studies are marked partial because each needed a declared change to run.{" "}
          <a href={LINKS.records}>See the full run records</a>
        </p>
        <h3 className="home-subhead">What each verdict means</h3>
        <dl className="verdicts">
          {VERDICTS.map((id) => (
            <div key={id}>
              <dt>{RESULTS[id]!.label}</dt>
              <dd>{RESULTS[id]!.explanation}</dd>
            </div>
          ))}
        </dl>
      </section>

      <section className="home-section" id="papers" aria-labelledby="papers-title">
        <h2 id="papers-title">Which papers work</h2>
        <div className="fit">
          <div>
            <h3>Good to upload</h3>
            <ul>
              <li>A PDF up to 20 MB with text you can select</li>
              <li>Python code in a public GitHub repository, linked in the paper or named by you</li>
              <li>An experiment an ordinary processor can finish</li>
              <li>Data that is in the repository or free to download</li>
            </ul>
          </div>
          <div>
            <h3>Not supported yet</h3>
            <ul>
              <li>Scanned papers</li>
              <li>Experiments that need a GPU or a very large dataset</li>
              <li>Code in R, MATLAB or other languages</li>
              <li>Checking a whole paper at once: a study tests one claim</li>
            </ul>
          </div>
        </div>
      </section>

      <section className="home-section" id="your-paper" aria-labelledby="your-paper-title">
        <h2 id="your-paper-title">What happens to your paper</h2>
        <div className="keeping">
          <p>
            The text of your paper is sent to the model provider you choose in the form. That provider's own rules decide how long it keeps
            it, so don't upload a paper you are not allowed to share.
          </p>
          <p>
            This server keeps the study's record: the file name, what the agents read and wrote, the logs and the report. The lab and its
            copies of the code and data are deleted when the study ends.
          </p>
          <p>
            There are no adverts, no tracking and no cookies. <a href="/privacy">Read the privacy page</a>
          </p>
        </div>
      </section>

      <section className="home-section" id="questions" aria-labelledby="questions-title">
        <h2 id="questions-title">Questions</h2>
        <div className="questions">
          {QUESTIONS.map((item) => (
            <details key={item.ask}>
              <summary>{item.ask}</summary>
              <p>{item.answer}</p>
            </details>
          ))}
        </div>
      </section>
    </div>
  );
}
