import { useEffect } from "react";

import { LINKS } from "../../lib/site-links";
import { Badge } from "../Badge";
import { RESULTS } from "../live/Completion";
import { HowItWorks } from "./HowItWorks";
import { Accordion, type AccordionGroup } from "./Accordion";
import { Fit } from "./Fit";
import { Icon } from "./Icon";
import { ResultsChart } from "./ResultsChart";
import { YourPaper } from "./YourPaper";

/** The verdicts in everyday words. The result page of a study gives the exact rule. */
const VERDICTS: Array<[id: string, meaning: string]> = [
  ["reproduced", "We ran the authors' code without changing it and got the paper's number."],
  [
    "partially_reproduced",
    "We got the paper's number, but something had to change first, such as a newer library version. The report lists each change.",
  ],
  ["not_reproduced", "The run was fair, but the number came out too far from the paper's."],
  ["inconclusive", "We couldn't measure it fairly, so we don't guess."],
  ["policy_blocked", "A safety rule stopped the study before it could measure anything."],
];

const NOT_YET = [
  "Scanned papers",
  "Experiments that need a GPU or a very large dataset",
  "Code in R, MATLAB or other languages",
  "Checking a whole paper at once: a study tests one claim",
];
const WORKS = [
  "A PDF up to 20 MB with text you can select",
  "Python code in a public GitHub repository, linked in the paper or named by you",
  "An experiment an ordinary processor can finish",
  "Data that is in the repository or free to download",
];

const QUESTIONS: AccordionGroup[] = [
  {
    about: "The basics",
    items: [
      {
        ask: "What does DéjàML do?",
        answer:
          "It checks one number from a machine-learning paper. AI agents find the paper's code, run it again in a sealed lab and compare the new number with the one in the paper. You get a verdict and the evidence behind it.",
      },
      {
        ask: "What is a claim?",
        answer:
          "One result that a paper reports, such as “our program gets 81.66% of the test right”. A study checks one claim. It doesn't judge the whole paper.",
      },
      {
        ask: "Do I need to know how to code?",
        answer:
          "Not to use this page. You upload a PDF, choose a model and start, and the agents work out the commands. Setting up a DéjàML server of your own does take some command-line work.",
      },
      {
        ask: "Is it free?",
        answer: (
          <>
            The software is free and open source: <a href={LINKS.source}>the code is on GitHub</a>. The AI models that do the work usually
            charge for each study, and that bill goes to whoever runs this server.
          </>
        ),
      },
      {
        ask: "How long does a study take, and what does it cost?",
        answer:
          "It depends on the paper and the model. The Urban Land Cover study took 2 minutes 23 seconds and $0.33 in model fees when we last ran it, and earlier runs of the same paper cost up to $2.21. Papers that train for longer take longer.",
      },
    ],
  },
  {
    about: "Your paper",
    items: [
      {
        ask: "How do I know if my paper will work?",
        answer:
          "Choose the PDF and the form checks it before you start. It looks at the paper and its code, and tells you whether the study is likely to run, might run or won't run. The check is free and runs none of the code.",
      },
      {
        ask: "What if the paper doesn't link to its code?",
        answer:
          "Paste the address of the GitHub repository into the form. If the code isn't public anywhere, DéjàML has nothing to run, so it can't check the paper.",
      },
      {
        ask: "Can I check my own paper before I submit it?",
        answer:
          "Yes, if its code is in a public GitHub repository. The paper's text is sent to the model provider you choose, so make sure you are allowed to share it.",
      },
      {
        ask: "Does it work for papers outside machine learning?",
        answer:
          "It is built for machine-learning papers. Another paper could run if its number comes out of public Python code, but don't count on it.",
      },
      {
        ask: "Is it safe to run a stranger's code?",
        answer:
          "The code never runs directly on the server's system. It runs in a throwaway container with no network, no extra privileges and fixed limits, and the container is deleted when the study ends.",
      },
    ],
  },
  {
    about: "The results",
    items: [
      {
        ask: "What do I get at the end?",
        answer:
          "The verdict and the reasons for it, both numbers side by side, what the reviewer said, and how long it took and cost. You can download all of it as a report file, with the evidence for each step.",
      },
      {
        ask: "How close does our number have to be?",
        answer:
          "Within 2 percentage points, unless the paper has a reviewed case with its own limit. The limit is fixed before the paper's number is opened. If repeat runs of the same code differ by more than that, the limit widens to match. If they differ far too much, the study ends as inconclusive.",
      },
      {
        ask: "Does “not reproduced” mean the paper is wrong?",
        answer:
          "No. It means this code, with this data and these library versions, gave a different number from the one printed. Old library versions, a missing random seed or a different data split can all cause that. The report shows what was run, so you or the authors can look into it.",
      },
      {
        ask: "My paper came back as inconclusive. Why?",
        answer:
          "DéjàML could not measure the claim fairly, so it did not guess. The usual reasons are missing data, code that needs a GPU, or a repository with no clear way to run the experiment. The result page names the reason.",
      },
      {
        ask: "Can the agents cheat to hit the paper's number?",
        answer:
          "They are built not to have the chance. The number is sealed before they start, and you can check the seal afterwards. Any change they make to the code is recorded, and a changed run cannot be called fully reproduced.",
      },
      {
        ask: "Can I close the page while a study runs?",
        answer: "Yes. The study keeps running on the server. Keep the page's address, because it opens the same study again.",
      },
      {
        ask: "What if a study fails, or I stop it?",
        answer:
          "The lab is deleted either way, and the page says what happened. You can start again with the same paper. Model fees from the first try still count.",
      },
    ],
  },
];

/** Everything under the upload form: what a study does, what it returns, what it can take, and what happens to the paper. */
export function HomeSections() {
  // The browser looks for a link's target before these sections exist, so a link from another page needs help.
  useEffect(() => {
    if (window.location.hash) document.getElementById(window.location.hash.slice(1))?.scrollIntoView?.({ behavior: "instant" });
  }, []);
  return (
    <div className="home">
      <HowItWorks />

      <section className="home-section" id="results" aria-labelledby="results-title">
        <h2 id="results-title">What you get back</h2>
        <p className="home-lede">
          Each paper below reports a score for its program. We ran the authors' code again on the same data and wrote down the score we got.
          If the two are close, the result held up.
        </p>
        <ResultsChart />
        <p className="muted home-note">
          For example, the Urban Land Cover paper says its program gets 81.66% right. When we ran it, it got 79.88%. That is 1.78 points
          lower, and the limit for this paper is 1 point, so it didn't match. The four that matched each needed a small change to run, such
          as newer library versions or a wrapper script. ROCKET uses random numbers, so its score moves a little each time. The scale starts
          at 77%, not 0. <a href={LINKS.records}>See the full run records</a>
        </p>
        <h3 className="home-subhead">What each verdict means</h3>
        <dl className="cells verdicts" data-count="5">
          {VERDICTS.map(([id, meaning]) => (
            <div key={id}>
              <dt>
                <Badge tone={RESULTS[id]!.tone}>{RESULTS[id]!.label}</Badge>
              </dt>
              <dd>{meaning}</dd>
            </div>
          ))}
        </dl>
      </section>

      <section className="home-section" id="papers" aria-labelledby="papers-title">
        <h2 id="papers-title">Which papers work</h2>
        <div className="cells fit">
          <Fit title="Not supported yet" items={NOT_YET} />
          <Fit good title="Good to upload" items={WORKS} />
        </div>
        <div className="fit-foot">
          <dl>
            <div>
              <dt>largest PDF</dt>
              <dd>20 MB</dd>
            </div>
            <div>
              <dt>checked per study</dt>
              <dd>1 claim</dd>
            </div>
            <div>
              <dt>needed</dt>
              <dd>No GPU</dd>
            </div>
          </dl>
          <a className="button secondary" href="/#new-study">
            Upload a paper <Icon name="arrow" />
          </a>
        </div>
      </section>

      <section className="home-section" id="your-paper" aria-labelledby="your-paper-title">
        <h2 id="your-paper-title">What happens to your paper</h2>
        <YourPaper />
      </section>

      <section className="home-section" id="questions" aria-labelledby="questions-title">
        <h2 id="questions-title">Questions</h2>
        <Accordion groups={QUESTIONS} />
      </section>
    </div>
  );
}
